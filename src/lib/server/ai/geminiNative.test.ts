import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromGeminiResponse, fromGeminiStreamEvent, geminiNativeEndpoint, geminiNativeFetch, geminiSchema, resetGeminiProjects, toGeminiRequest, usesGeminiNative } from './geminiNative';

describe('where a Vertex connection sends its requests', () => {
	it('uses the native endpoint with a key, and keeps a saved OpenAI-compatible URL as it was', () => {
		expect(usesGeminiNative('google-vertex', '')).toBe(true);
		expect(usesGeminiNative('google-vertex', 'https://aiplatform.googleapis.com/v1/projects/p/locations/global')).toBe(true);
		expect(usesGeminiNative('google-vertex', 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/us-central1/endpoints/openapi')).toBe(false);
		expect(usesGeminiNative('google-ai-studio', '')).toBe(false);
	});

	it('builds the model path, with or without a project', () => {
		expect(geminiNativeEndpoint(null, 'google/gemini-2.5-flash')).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent');
		expect(geminiNativeEndpoint('https://aiplatform.googleapis.com/v1/projects/p/locations/global/', 'models/gemini-4-argon', true))
			.toBe('https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse');
	});
});

describe('a chat-completions request as a native one', () => {
	it('moves the system prompt, renames roles and merges neighbours', () => {
		const { model, stream, request } = toGeminiRequest({ model: 'google/gemini-2.5-flash', temperature: 0.8, max_tokens: 900, stream: true, reasoning_effort: 'low',
			messages: [
				{ role: 'system', content: [{ type: 'text', text: 'You are the narrator.' }] },
				{ role: 'assistant', content: 'The gate stands open.' },
				{ role: 'user', content: 'I walk in.' },
				{ role: 'user', content: 'I look around.' },
			] });
		expect(model).toBe('gemini-2.5-flash');
		expect(stream).toBe(true);
		expect(request.systemInstruction).toEqual({ parts: [{ text: 'You are the narrator.' }] });
		expect(request.contents).toEqual([
			{ role: 'user', parts: [{ text: '(The story so far follows.)' }] },
			{ role: 'model', parts: [{ text: 'The gate stands open.' }] },
			{ role: 'user', parts: [{ text: 'I walk in.' }, { text: 'I look around.' }] },
		]);
		expect(request.generationConfig).toEqual({ temperature: 0.8, maxOutputTokens: 900, thinkingConfig: { thinkingBudget: 1024 } });
	});

	it('asks later models for a thinking level and plain JSON, never a schema', () => {
		const { request } = toGeminiRequest({ model: 'gemini-4-argon', reasoning_effort: 'none', messages: [{ role: 'user', content: 'x' }],
			response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } } });
		expect(request.generationConfig).toEqual({ responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'LOW' } });
		expect(toGeminiRequest({ model: 'gemini-2.5-pro', reasoning_effort: 'none', messages: [] }).request.generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 128 } });
		expect(toGeminiRequest({ model: 'gemini-4-argon', messages: [] }).request).not.toHaveProperty('generationConfig');
	});

	it('declares tools, answers a call by name, and returns the model its own parts', () => {
		const kept = [{ thoughtSignature: 'c2ln', functionCall: { name: 'gmRollDice', args: { notation: '1d20' } } }];
		const { request } = toGeminiRequest({ model: 'gemini-3.8-flash', tool_choice: 'none', messages: [
			{ role: 'user', content: 'Roll.' },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'gmRollDice', arguments: '{"notation":"1d20"}' } }],
				reasoning_details: [{ type: 'gemini.parts', parts: kept }] },
			{ role: 'tool', tool_call_id: 'call_1', content: '{"total":14}' },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'askUserQuestion', arguments: '{"q":"Left?"}' } }] },
			{ role: 'tool', tool_call_id: 'call_2', content: 'left' },
		], tools: [
			{ type: 'function', function: { name: 'gmRollDice', description: 'Roll dice.', parameters: { type: 'object', additionalProperties: false, properties: { notation: { type: 'string' } }, required: ['notation'] } } },
			{ type: 'function', function: { name: 'noArgs', parameters: { type: 'object', properties: {} } } },
		] });
		expect(request.contents).toEqual([
			{ role: 'user', parts: [{ text: 'Roll.' }] },
			{ role: 'model', parts: kept },
			{ role: 'user', parts: [{ functionResponse: { name: 'gmRollDice', response: { output: { total: 14 } } } }] },
			{ role: 'model', parts: [{ functionCall: { name: 'askUserQuestion', args: { q: 'Left?' } } }] },
			{ role: 'user', parts: [{ functionResponse: { name: 'askUserQuestion', response: { output: 'left' } } }] },
		]);
		expect(request.tools).toEqual([{ functionDeclarations: [
			{ name: 'gmRollDice', description: 'Roll dice.', parameters: { type: 'object', properties: { notation: { type: 'string' } }, required: ['notation'] } },
			{ name: 'noArgs' },
		] }]);
		expect(request.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
	});

	it('gives tool results a turn of their own, apart from the text that follows them', () => {
		const { request } = toGeminiRequest({ model: 'gemini-4-argon', messages: [
			{ role: 'user', content: 'I lkl.' },
			{ role: 'assistant', content: null, tool_calls: [
				{ id: 'q1', type: 'function', function: { name: 'askUserQuestion', arguments: '{"prompt":"Which?"}' } },
				{ id: 'r1', type: 'function', function: { name: 'gmRollDice', arguments: '{"notation":"1d6"}' } }] },
			{ role: 'tool', tool_call_id: 'q1', content: '{"optionId":"north"}' },
			{ role: 'tool', tool_call_id: 'r1', content: 'Skipped.' },
			{ role: 'user', content: 'The player answered the persisted question. Continue.' },
			{ role: 'user', content: 'And hurry.' },
		] });
		expect((request.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>).map(content => [content.role, content.parts.map(part => Object.keys(part)[0])])).toEqual([
			['user', ['text']],
			['model', ['functionCall', 'functionCall']],
			['user', ['functionResponse', 'functionResponse']],
			['user', ['text', 'text']],
		]);
	});

	it('keeps only the schema keywords Gemini accepts', () => {
		expect(geminiSchema({ $schema: 'x', type: 'object', additionalProperties: false, propertyNames: { pattern: '^a' }, required: ['kind', 'gone'], properties: {
			kind: { const: 'attack' }, count: { type: ['integer', 'null'], default: 1 }, level: { enum: [1, 2] }, target: { oneOf: [{ type: 'string' }, { type: 'number' }] },
		} })).toEqual({ type: 'object', required: ['kind'], properties: {
			kind: { enum: ['attack'] }, count: { type: 'integer', nullable: true }, level: {}, target: { anyOf: [{ type: 'string' }, { type: 'number' }] } } });
	});
});

describe('a native reply as a chat completion', () => {
	const usageMetadata = { promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 30, cachedContentTokenCount: 800, totalTokenCount: 1080 };

	it('joins the text, leaves thoughts out and counts cached and thinking tokens', () => {
		const reply = fromGeminiResponse({ responseId: 'r1', modelVersion: 'gemini-2.5-flash', usageMetadata,
			candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text: 'The hall ' }, { text: 'is quiet.' }] } }] }, 'gemini-2.5-flash') as any;
		expect(reply.id).toBe('r1');
		expect(reply.choices[0]).toMatchObject({ finish_reason: 'stop', message: { role: 'assistant', content: 'The hall is quiet.' } });
		expect(reply.choices[0].message).not.toHaveProperty('reasoning_details');
		expect(reply.usage).toEqual({ prompt_tokens: 1000, completion_tokens: 80, total_tokens: 1080, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 30 } });
	});

	it('returns tool calls with arguments as text and keeps the raw parts for the next request', () => {
		const parts = [{ thoughtSignature: 'c2ln', functionCall: { name: 'gmRollDice', args: { notation: '2d6' } } }];
		const message = (fromGeminiResponse({ candidates: [{ finishReason: 'STOP', content: { parts } }] }, 'm') as any).choices[0];
		expect(message.finish_reason).toBe('tool_calls');
		expect(message.message.tool_calls).toEqual([{ id: expect.stringMatching(/^call_/), type: 'function', function: { name: 'gmRollDice', arguments: '{"notation":"2d6"}' } }]);
		expect(message.message.reasoning_details).toEqual([{ type: 'gemini.parts', parts }]);
	});

	it('reports a cut-off, a filter, a blocked prompt and an empty stop for what they are', () => {
		const reason = (data: unknown) => (fromGeminiResponse(data, 'm') as any).choices[0].finish_reason;
		expect(reason({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'cut' }] } }] })).toBe('length');
		expect(reason({ candidates: [{ finishReason: 'FINISH_REASON_SAFETY', content: {} }] })).toBe('content_filter');
		expect(reason({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', content: {} }] })).toBe('error');
		const blocked = fromGeminiResponse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'm') as any;
		expect(blocked.choices[0]).toMatchObject({ finish_reason: 'error', error: { code: 422, message: expect.stringContaining('PROHIBITED_CONTENT') } });
	});

	it('turns stream events into chunks and drops empty ones', () => {
		expect(fromGeminiStreamEvent({ candidates: [{ content: { parts: [{ text: 'Steel ' }] } }] }, 'm')).toMatchObject({ choices: [{ delta: { content: 'Steel ' }, finish_reason: null }] });
		expect(fromGeminiStreamEvent({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'rings.' }] } }], usageMetadata }, 'm'))
			.toMatchObject({ choices: [{ delta: { content: 'rings.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000 } });
		expect(fromGeminiStreamEvent({ candidates: [{ content: { parts: [{ text: 'hm', thought: true }] } }] }, 'm')).toBeNull();
		expect(fromGeminiStreamEvent({ error: { code: 429, message: 'Quota' } }, 'm')).toMatchObject({ choices: [{ finish_reason: 'error' }], error: { code: 429 } });
		const toolEvent = fromGeminiStreamEvent({
			candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'search', args: { query: 'Qarth' } }, thoughtSignature: 'sig-1' }] } }],
		}, 'm') as any;
		expect(toolEvent.choices[0].finish_reason).toBe('tool_calls');
		expect(toolEvent.choices[0].delta.tool_calls[0].function).toEqual({ name: 'search', arguments: '{"query":"Qarth"}' });
		expect(toolEvent.choices[0].delta.reasoning_details[0]).toMatchObject({ type: 'gemini.parts', parts: [{ functionCall: { name: 'search' }, thoughtSignature: 'sig-1' }] });
	});
});

describe('the fetch itself', () => {
	afterEach(() => { vi.unstubAllGlobals(); resetGeminiProjects(); });

	it('moves to the global location once Google names the project, and stays there for that key', async () => {
		const urls: string[] = [];
		const reply = '{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"OK"}]}}]}';
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			urls.push(url);
			return url.includes('/locations/global/') ? new Response(reply, { status: 200 })
				: new Response('{"error":{"code":404,"message":"Publisher model `projects/929/locations/us-central1/publishers/google/models/gemini-4-argon` was not found"}}', { status: 404 });
		}));
		const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'Go.' }] };
		expect((await geminiNativeFetch({ apiKey: 'key-a', body })).status).toBe(200);
		expect((await geminiNativeFetch({ apiKey: 'key-a', body })).status).toBe(200);
		expect(urls).toEqual([
			'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-4-argon:generateContent',
			'https://aiplatform.googleapis.com/v1/projects/929/locations/global/publishers/google/models/gemini-4-argon:generateContent',
			'https://aiplatform.googleapis.com/v1/projects/929/locations/global/publishers/google/models/gemini-4-argon:generateContent',
		]);
		// Another key starts from the plain endpoint, and a connection that names its project is never moved.
		await geminiNativeFetch({ apiKey: 'key-b', body });
		expect(urls[3]).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-4-argon:generateContent');
		urls.length = 0;
		const pinned = await geminiNativeFetch({ apiKey: 'key-c', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p/locations/us', body });
		expect(pinned.status).toBe(404);
		expect(urls).toHaveLength(1);
	});

	it('sends the key in a header, never in the URL, and translates a streamed reply', async () => {
		const seen: Array<{ url: string; init: RequestInit }> = [];
		const encoder = new TextEncoder();
		vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
			seen.push({ url, init });
			return new Response(new ReadableStream({ start(controller) {
				controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"Steel "}]}}]}\r\n\r\ndata: {"candidates":[{"finishRea'));
				controller.enqueue(encoder.encode('son":"STOP","content":{"parts":[{"text":"rings."}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3}}\n\n'));
				controller.close();
			} }), { status: 200 });
		}));
		const response = await geminiNativeFetch({ apiKey: 'secret-key', body: { model: 'gemini-2.5-flash', stream: true, messages: [{ role: 'user', content: 'Go.' }] } });
		expect(seen[0].url).toBe('https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
		expect(seen[0].url).not.toContain('secret-key');
		expect(seen[0].init.headers).toMatchObject({ 'x-goog-api-key': 'secret-key' });
		const events = (await response.text()).split('\n\n').filter(Boolean).map(line => line.replace(/^data: /, ''));
		expect(events.at(-1)).toBe('[DONE]');
		expect(events.slice(0, -1).map(event => JSON.parse(event).choices[0].delta.content)).toEqual(['Steel ', 'rings.']);
		expect(JSON.parse(events[1]).usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 3 });
	});

	it('hands a refusal back as Google sent it', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"code":403,"message":"API key not valid","status":"PERMISSION_DENIED"}}', { status: 403 })));
		const response = await geminiNativeFetch({ apiKey: 'k', body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'Go.' }] } });
		expect(response.status).toBe(403);
		expect(await response.text()).toContain('API key not valid');
	});
});
