/**
 * Gemini's own REST format (`generateContent`) on Google Cloud, for a "Google Cloud Gemini (API key)" connection (provider type `google-vertex`) that holds
 * an API key.
 *
 * Google's OpenAI-compatible endpoint on Google Cloud accepts only short-lived OAuth tokens; an API key works
 * on the native endpoint alone. turn/provider.ts builds every request in the chat-completions shape, so this
 * module sits at the fetch: it turns that request into a native one, sends it with the key in
 * `x-goog-api-key`, and hands back a response in the chat-completions shape (JSON, or server-sent events when
 * streaming). The rest of the dispatch (receipts, retries, usage, tool calls) is unchanged.
 */
import { createHash, randomUUID } from 'node:crypto';

type Json = Record<string, unknown>;

/** Global endpoint, no project or location in the path: what an API key uses. */
export const GEMINI_NATIVE_DEFAULT_BASE = 'https://aiplatform.googleapis.com/v1';

const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/**
 * A Vertex connection speaks the native format unless its URL is the OpenAI-compatible endpoint
 * (`…/endpoints/openapi`), which a connection made before 2026-12 may still hold with an OAuth token.
 */
export function usesGeminiNative(providerType: string, baseUrl?: string | null): boolean {
	return providerType === 'google-vertex' && !/\/endpoints\//i.test(baseUrl ?? '');
}

export function geminiModelId(model: string): string {
	return model.trim().replace(/^(?:publishers\/google\/models\/|google\/|models\/)/i, '');
}

/**
 * `…/publishers/google/models/{model}:generateContent` under the connection's URL. The default is the global
 * endpoint; a URL that ends in `/projects/{project}/locations/{location}` uses that project and place.
 */
export function geminiNativeEndpoint(baseUrl: string | null | undefined, model: string, stream = false): string {
	return geminiNativeMethodEndpoint(baseUrl, model, stream ? 'streamGenerateContent?alt=sse' : 'generateContent');
}

function geminiNativeMethodEndpoint(baseUrl: string | null | undefined, model: string, method: GeminiNativeMethod): string {
	const base = (baseUrl?.trim() || GEMINI_NATIVE_DEFAULT_BASE).replace(/\/+$/, '');
	return `${base}/publishers/google/models/${encodeURIComponent(geminiModelId(model))}:${method}`;
}

type GeminiNativeMethod = 'generateContent' | 'streamGenerateContent?alt=sse' | 'predict';

export function geminiNativeHeaders(apiKey: string): Record<string, string> {
	return { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
}

function textOf(content: unknown): string {
	if (typeof content === 'string') return content;
	return list(content).map(part => typeof part === 'string' ? part : typeof record(part).text === 'string' ? record(part).text as string : '').join('');
}

const SCHEMA_KEYS = new Set(['type', 'format', 'description', 'nullable', 'enum', 'items', 'properties', 'required',
	'minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'anyOf']);

/**
 * Function parameters as the subset of OpenAPI 3.0 that Gemini accepts. Keywords outside it (`$schema`,
 * `additionalProperties`, `propertyNames`, `const`, `oneOf`, …) are refused with "invalid argument", so they
 * are dropped or rewritten; the caller still validates the arguments against its own schema.
 */
export function geminiSchema(schema: unknown): Json {
	const source = record(schema);
	const output: Json = {};
	for (const [key, value] of Object.entries(source)) {
		if (!SCHEMA_KEYS.has(key)) continue;
		if (key === 'properties') output.properties = Object.fromEntries(Object.entries(record(value)).map(([name, child]) => [name, geminiSchema(child)]));
		else if (key === 'items') output.items = geminiSchema(value);
		else if (key === 'anyOf') output.anyOf = list(value).map(geminiSchema);
		else if (key === 'type' && Array.isArray(value)) {
			const types = value.filter(type => type !== 'null');
			if (types.length) output.type = types[0];
			if (types.length !== value.length) output.nullable = true;
		} else if (key === 'enum') {
			// Gemini's enum is for strings only.
			if (list(value).every(item => typeof item === 'string')) output.enum = value;
		} else output[key] = value;
	}
	if (!('anyOf' in output) && Array.isArray(source.oneOf)) output.anyOf = source.oneOf.map(geminiSchema);
	if (!('enum' in output) && typeof source.const === 'string') output.enum = [source.const];
	if (Array.isArray(output.required)) {
		const known = new Set(Object.keys(record(output.properties)));
		output.required = output.required.filter(name => typeof name === 'string' && known.has(name));
		if (!(output.required as unknown[]).length) delete output.required;
	}
	return output;
}

function thinkingConfig(model: string, effort: unknown): Json | null {
	if (typeof effort !== 'string' || !effort) return null;
	// Gemini 2.5 takes a token budget (Pro cannot switch thinking off); later models take a level and refuse a budget.
	if (/gemini-2\.5/i.test(model)) {
		const budget = effort === 'none' ? (/pro/i.test(model) ? 128 : 0) : effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 8192;
		return { thinkingBudget: budget };
	}
	if (!/gemini-(?:[3-9]|\d{2})/i.test(model)) return null;
	return { thinkingLevel: effort === 'high' ? 'HIGH' : effort === 'medium' ? 'MEDIUM' : 'LOW' };
}

/** The parts Gemini returned for a tool-calling turn, kept so its thought signatures go back unchanged. */
const NATIVE_PARTS = 'gemini.parts';

export function toGeminiRequest(body: Json): { model: string; stream: boolean; request: Json } {
	const model = geminiModelId(String(body.model ?? ''));
	const system: string[] = [];
	const contents: Array<{ role: 'user' | 'model'; parts: Json[] }> = [];
	const toolNames = new Map<string, string>();
	// Neighbours of one role are merged, except across a tool result: Gemini refuses a user turn that holds a
	// functionResponse together with text ("Requests ending with a model turn are not supported", live 2026-11-30,
	// when a player's answer to the GM's question was followed by the line that says so). Two user turns in a row are accepted.
	const isResult = (parts: Json[]) => parts.some(part => part.functionResponse != null);
	const push = (role: 'user' | 'model', parts: Json[]) => {
		if (!parts.length) return;
		const previous = contents.at(-1);
		if (previous?.role === role && isResult(previous.parts) === isResult(parts)) previous.parts.push(...parts);
		else contents.push({ role, parts });
	};
	for (const entry of list(body.messages)) {
		const message = record(entry);
		const text = textOf(message.content);
		if (message.role === 'system' || message.role === 'developer') {
			if (text) system.push(text);
		} else if (message.role === 'tool') {
			let output: unknown = text;
			try { output = JSON.parse(text); } catch { /* plain text result */ }
			push('user', [{ functionResponse: { name: toolNames.get(String(message.tool_call_id)) ?? 'tool', response: { output } } }]);
		} else if (message.role === 'assistant') {
			const calls = list(message.tool_calls).map(record);
			for (const call of calls) toolNames.set(String(call.id), String(record(call.function).name));
			const kept = list(message.reasoning_details).map(record).find(detail => detail.type === NATIVE_PARTS);
			if (kept && Array.isArray(kept.parts)) push('model', structuredClone(kept.parts) as Json[]);
			else push('model', [
				...(text ? [{ text }] : []),
				...calls.map(call => {
					let args: unknown = {};
					try { args = JSON.parse(String(record(call.function).arguments ?? '{}')); } catch { /* sent as no arguments */ }
					return { functionCall: { name: String(record(call.function).name), args: record(args) } };
				}),
			]);
		} else if (text) push('user', [{ text }]);
	}
	// A conversation opens with the user; a story's first entry can be the narrator's.
	if (contents[0]?.role === 'model') contents.unshift({ role: 'user', parts: [{ text: '(The story so far follows.)' }] });
	if (!contents.length) contents.push({ role: 'user', parts: [{ text: ' ' }] });

	const declarations = list(body.tools).map(tool => record(record(tool).function)).filter(tool => typeof tool.name === 'string').map(tool => {
		const parameters = geminiSchema(tool.parameters);
		const hasProperties = Object.keys(record(parameters.properties)).length > 0;
		return { name: tool.name, ...(tool.description ? { description: tool.description } : {}), ...(hasProperties ? { parameters } : {}) };
	});
	const format = record(body.response_format).type;
	const thinking = thinkingConfig(model, body.reasoning_effort);
	const generationConfig: Json = {
		...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
		...(typeof body.max_tokens === 'number' ? { maxOutputTokens: body.max_tokens } : {}),
		// A schema is not passed on: Gemini refuses much of JSON Schema, and every caller validates the reply.
		...(format === 'json_object' || format === 'json_schema' ? { responseMimeType: 'application/json' } : {}),
		...(thinking ? { thinkingConfig: thinking } : {}),
	};
	return {
		model,
		stream: body.stream === true,
		request: {
			...(system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] } } : {}),
			contents,
			...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
			...(declarations.length && body.tool_choice === 'none' ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } } : {}),
			...(Object.keys(generationConfig).length ? { generationConfig } : {}),
		},
	};
}

function openAiUsage(usageMetadata: unknown): Json | null {
	const usage = record(usageMetadata);
	const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
	const prompt = number(usage.promptTokenCount);
	if (prompt === null && number(usage.candidatesTokenCount) === null) return null;
	const thoughts = number(usage.thoughtsTokenCount) ?? 0;
	const completion = (number(usage.candidatesTokenCount) ?? 0) + thoughts;
	return {
		prompt_tokens: prompt ?? 0,
		completion_tokens: completion,
		total_tokens: number(usage.totalTokenCount) ?? (prompt ?? 0) + completion,
		prompt_tokens_details: { cached_tokens: number(usage.cachedContentTokenCount) ?? 0 },
		completion_tokens_details: { reasoning_tokens: thoughts },
	};
}

const FILTERED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_SAFETY', 'LANGUAGE']);

function finishReason(native: unknown, hasText: boolean, hasCalls: boolean): string | null {
	if (typeof native !== 'string' || !native) return null;
	const reason = native.replace(/^FINISH_REASON_/, '');
	if (hasCalls) return 'tool_calls';
	if (reason === 'STOP') return 'stop';
	if (reason === 'MAX_TOKENS') return 'length';
	if (FILTERED.has(reason)) return 'content_filter';
	// A malformed call or an unexplained stop with nothing returned is a failed attempt, not a reply.
	return hasText ? 'stop' : 'error';
}

function candidateParts(data: Json): { parts: Json[]; text: string; calls: Json[]; native: unknown } {
	const candidate = record(list(data.candidates)[0]);
	const parts = list(record(candidate.content).parts).map(record);
	return {
		parts,
		text: parts.filter(part => typeof part.text === 'string' && part.thought !== true).map(part => part.text as string).join(''),
		calls: parts.filter(part => part.functionCall).map(part => record(part.functionCall)),
		native: candidate.finishReason,
	};
}

/** A `generateContent` reply as a chat completion. */
export function fromGeminiResponse(data: unknown, model: string): Json {
	const source = record(data);
	const { parts, text, calls, native } = candidateParts(source);
	const blocked = record(source.promptFeedback).blockReason;
	const toolCalls = calls.map(call => ({ id: typeof call.id === 'string' && call.id ? call.id : `call_${randomUUID()}`, type: 'function',
		function: { name: String(call.name ?? ''), arguments: JSON.stringify(record(call.args)) } }));
	const reason = !list(source.candidates).length && blocked ? 'error' : finishReason(native, text.length > 0, toolCalls.length > 0) ?? (toolCalls.length ? 'tool_calls' : 'stop');
	const failure = reason === 'error'
		? { code: blocked ? 422 : 502, message: blocked ? `Google blocked the prompt (${String(blocked)}).` : `Gemini stopped without a reply (${String(native ?? 'no finish reason')}).` } : null;
	const usage = openAiUsage(source.usageMetadata);
	// Thought signatures must return with the call they came with, so a tool-calling turn keeps its raw parts.
	const keepParts = toolCalls.length > 0 || parts.some(part => part.thoughtSignature != null || part.thought_signature != null);
	return {
		id: typeof source.responseId === 'string' ? source.responseId : null,
		object: 'chat.completion',
		model: typeof source.modelVersion === 'string' ? source.modelVersion : model,
		choices: [{ index: 0, finish_reason: reason, ...(failure ? { error: failure } : {}), message: {
			role: 'assistant', content: text,
			...(toolCalls.length ? { tool_calls: toolCalls } : {}),
			...(keepParts ? { reasoning_details: [{ type: NATIVE_PARTS, parts }] } : {}),
		} }],
		...(usage ? { usage } : {}),
		...(failure ? { error: failure } : {}),
	};
}

/** One `streamGenerateContent?alt=sse` event as a chat-completion chunk; null when it carries nothing to pass on. */
export function fromGeminiStreamEvent(data: unknown, model: string): Json | null {
	const source = record(data);
	if (source.error) return { choices: [{ index: 0, delta: {}, finish_reason: 'error', error: record(source.error) }], error: record(source.error) };
	const { parts, text, calls, native } = candidateParts(source);
	const blocked = record(source.promptFeedback).blockReason;
	const usage = openAiUsage(source.usageMetadata);
	const keepParts = calls.length > 0 || parts.some(part => part.thoughtSignature != null || part.thought_signature != null);
	if (!text && !calls.length && !keepParts && !native && !usage && !blocked) return null;
	const failure = blocked && !list(source.candidates).length ? { code: 422, message: `Google blocked the prompt (${String(blocked)}).` } : null;
	const toolCalls = calls.map((call, index) => ({
		index,
		id: typeof call.id === 'string' && call.id ? call.id : `call_${randomUUID()}`,
		type: 'function',
		function: { name: String(call.name ?? ''), arguments: JSON.stringify(record(call.args)) },
	}));
	// Whether any text came is known only to the reader; a filtered or cut-off stream still ends as a reply there.
	const reason = failure ? 'error' : native ? finishReason(native, true, toolCalls.length > 0) : null;
	const delta: Json = {
		...(text ? { content: text } : {}),
		...(toolCalls.length ? { tool_calls: toolCalls } : {}),
		...(keepParts ? { reasoning_details: [{ type: NATIVE_PARTS, parts }] } : {}),
	};
	return {
		id: typeof source.responseId === 'string' ? source.responseId : null,
		object: 'chat.completion.chunk',
		model: typeof source.modelVersion === 'string' ? source.modelVersion : model,
		choices: [{ index: 0, delta, finish_reason: reason, ...(native ? { native_finish_reason: String(native) } : {}), ...(failure ? { error: failure } : {}) }],
		...(usage ? { usage } : {}),
		...(failure ? { error: failure } : {}),
	};
}

function openAiStream(upstream: Response, model: string): Response {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const reader = upstream.body!.getReader();
	let buffer = '';
	const emit = (controller: ReadableStreamDefaultController<Uint8Array>, eventText: string) => {
		for (const line of eventText.split(/\r?\n/)) {
			if (!line.startsWith('data:')) continue;
			let data: unknown;
			try { data = JSON.parse(line.slice(5).trim()); } catch { continue; }
			const chunk = fromGeminiStreamEvent(data, model);
			if (chunk) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
		}
	};
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { value, done } = await reader.read();
			if (done) {
				buffer += decoder.decode();
				if (buffer.trim()) emit(controller, buffer);
				controller.enqueue(encoder.encode('data: [DONE]\n\n'));
				controller.close();
				return;
			}
			buffer += decoder.decode(value, { stream: true });
			let boundary = /\r?\n\r?\n/.exec(buffer);
			while (boundary) {
				emit(controller, buffer.slice(0, boundary.index));
				buffer = buffer.slice(boundary.index + boundary[0].length);
				boundary = /\r?\n\r?\n/.exec(buffer);
			}
		},
		cancel(reason) { return reader.cancel(reason); },
	});
	return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/**
 * The Google Cloud project behind each key, learned from Google's own reply and kept for the life of the process.
 * A URL with no project runs in the region the key was created in (us-central1 for most), where the Gemini 4
 * models do not exist: they are served at `global`, and that location can only be named together with the project.
 * Google names the project in its "model not found" reply, so the first such refusal is resent at
 * `…/projects/{project}/locations/global`, and later requests with that key go there directly.
 */
const projectByKey = new Map<string, string>();
const keyId = (apiKey: string) => createHash('sha256').update(apiKey).digest('hex');
const NAMED_PROJECT = /projects\/([a-z0-9][a-z0-9:.-]*)\/locations\/[a-z0-9-]+\/publishers\/google\/models\//i;

export function resetGeminiProjects(): void { projectByKey.clear(); }

/** Share the API-key project cache and one-time global retry across native text and image requests. */
export async function requestGeminiNative(input: {
	baseUrl?: string | null;
	apiKey: string;
	model: string;
	method?: GeminiNativeMethod;
	send: (endpoint: string) => Promise<Response>;
	readError?: (response: Response) => Promise<string>;
}): Promise<{ response: Response; endpoint: string }> {
	const base = (input.baseUrl?.trim() || GEMINI_NATIVE_DEFAULT_BASE).replace(/\/+$/, '');
	const projectless = !/\/projects\//i.test(base);
	const globalRoot = base.replace(/^https:\/\/[a-z0-9-]+-aiplatform\.googleapis\.com(?=\/|$)/i, 'https://aiplatform.googleapis.com');
	const atGlobal = (project: string) => `${globalRoot}/projects/${project}/locations/global`;
	const key = projectless ? keyId(input.apiKey) : undefined;
	const known = key ? projectByKey.get(key) : undefined;
	const endpointFor = (root: string) => input.method === 'predict'
		? geminiNativeMethodEndpoint(root, input.model, 'predict')
		: geminiNativeEndpoint(root, input.model, input.method === 'streamGenerateContent?alt=sse');
	let endpoint = endpointFor(known ? atGlobal(known) : base);
	let response = await input.send(endpoint);
	if (response.status === 404 && key && !known) {
		const readError = input.readError ?? ((res: Response) => res.text());
		const project = NAMED_PROJECT.exec(await readError(response.clone()).catch(() => ''))?.[1];
		if (project) {
			void response.body?.cancel().catch(() => {});
			projectByKey.set(key, project);
			endpoint = endpointFor(atGlobal(project));
			response = await input.send(endpoint);
		}
	}
	return { response, endpoint };
}

/**
 * Sends a chat-completions request body to Gemini's native endpoint and returns a chat-completions response.
 * A refusal (4xx, 5xx) is returned as Google sent it, so the caller's status handling and retries apply.
 */
export async function geminiNativeFetch(input: { baseUrl?: string | null; apiKey: string; body: Json; signal?: AbortSignal }): Promise<Response> {
	const { model, stream, request } = toGeminiRequest(input.body);
	const body = JSON.stringify(request);
	const { response: upstream } = await requestGeminiNative({
		baseUrl: input.baseUrl, apiKey: input.apiKey, model, method: stream ? 'streamGenerateContent?alt=sse' : 'generateContent',
		send: url => fetch(url, { method: 'POST', headers: geminiNativeHeaders(input.apiKey), body, signal: input.signal }),
	});
	if (!upstream.ok) return upstream;
	if (stream && upstream.body) return openAiStream(upstream, model);
	const data = await upstream.json();
	return new Response(JSON.stringify(fromGeminiResponse(data, model)), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
