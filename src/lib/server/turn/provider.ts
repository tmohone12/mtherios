import { createHash, randomInt, randomUUID } from 'node:crypto';
import { getMtheriosAppConfig } from '$lib/server/app/config';
import { requestScope } from '$lib/server/requestScopes';
import { isJevModel } from './jev';
import { secretNoteOnWire } from './secretWire';
import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
import { anthropicModelRules } from '$lib/services/ai/sdk/claudeModelRules';
import type { TurnRequest } from '$lib/contracts/memory';
import { isImageOnlyProviderType, isModelServiceTier, type ModelServiceTier } from '$lib/contracts/modelTasks';
import type { ProviderType } from '$lib/types';
import { getModelContextWindowInfo } from '$lib/services/ai/context/modelWindows';
import {
	getGoogleAgentPlatformBaseUrl,
	getGoogleAgentPlatformHeaders,
} from '$lib/server/ai/googleAgentPlatform';
import { geminiNativeEndpoint, geminiNativeFetch, usesGeminiNative } from '$lib/server/ai/geminiNative';
import { toWellFormedText } from './wellFormedText';
import { countTokens } from '$lib/utils/tokens';
import { asRecord } from '$lib/server/values';

type ProviderProfile = NonNullable<TurnRequest['providerProfile']>;

export type PromptCacheRetention = 'in_memory' | 'in-memory' | '24h';

export interface PromptCacheOptions {
	key: string;
	retention?: PromptCacheRetention;
}

export interface ResponseSchemaOptions {
	name: string;
	schema: Record<string, unknown>;
	strict?: boolean;
}

export interface NativeToolDefinition { name: string; description: string; parameters: Record<string, unknown> }
export interface NativeToolCall { id: string; name: string; arguments: Record<string, unknown> }

/** Ordered native history. Continuation fields are private provider protocol data. */
export type ServerGenerationMessage =
	| { role: 'user'; content: string }
	| { role: 'assistant'; content: string; toolCalls?: NativeToolCall[]; providerContinuation?: Record<string, unknown> }
	| { role: 'tool'; content: string; toolCallId: string; toolName?: string; isError?: boolean };

export interface ServerGenerationRequest {
	body: Record<string, unknown>;
	serializedBody: string;
	inputTokens: number;
	reservedOutputTokens: number;
	contextWindowTokens: number;
	/** Verified conservative price, when the transport can provide one (e.g. image catalog). */
	reservedCostUsd?: number;
	/**
	 * Set on the standard resend of a flex request the busy flex pool refused, within the same
	 * transport call. It is the same logical request: budget hooks give it the refused dispatch's
	 * request slot (that dispatch consumed nothing), and receipt writers mark that dispatch refused.
	 */
	flexResend?: true;
}

/** Completes one reserved dispatch with its result. */
export type ServerProviderRequestCompletion = (result: ServerGenerationResult) => Promise<void>;

export interface ServerProviderRequestHooks {
	signal?: AbortSignal;
	/** The scoped run's deadline (epoch ms): a flex request's longer timeout never runs past it. */
	deadlineAt?: () => number;
	/**
	 * Reserves one dispatch and returns its completion. On a flex resend (`request.flexResend`),
	 * `replaces` is the completion of the refused flex dispatch whose slot the resend takes over.
	 */
	beforeRequest: (options: ServerGenerationOptions, request: ServerGenerationRequest, replaces?: ServerProviderRequestCompletion) => Promise<ServerProviderRequestCompletion>;
}
const providerRequestScope = requestScope<ServerProviderRequestHooks>();
/** Carries one run's durable budget through existing specialist/provider transports. */
export function withServerProviderHooks<T>(hooks: ServerProviderRequestHooks, work: () => Promise<T>): Promise<T> {
	return providerRequestScope.run(hooks, work);
}
export function currentServerProviderHooks(): ServerProviderRequestHooks | undefined { return providerRequestScope.getStore(); }
/**
 * Runs work that belongs to no turn outside any turn's hooks. A timer armed during a run inherits that run's
 * hooks, and its budget and checkpoint callbacks then refuse the request because the run has ended.
 */
export function withoutServerProviderHooks<T>(work: () => T): T { return providerRequestScope.exit(work); }

export interface ServerGenerationOptions {
	profile: ProviderProfile;
	/** Explicit bounded operations can pin one OpenRouter endpoint and prices. */
	nanoGptProvider?: { only: string[]; order: string[]; quantizations?: string[]; allow_fallbacks: false; require_parameters: true; max_price: { prompt: number; completion: number } };
	openRouterProvider?: { only: string[]; order: string[]; allow_fallbacks: false; require_parameters: true;
		max_price: { prompt: number; completion: number; request: number } };
	model?: string;
	temperature?: number;
	maxTokens?: number;
	/** Per-dispatch serialized input only. Output and model limits are separate. */
	maxInputTokens?: number;
	/** Narration may use the provider's output allowance instead of an app cap. */
	providerOutputLimit?: boolean;
	reasoningEffort?: string | null;
	/**
	 * OpenRouter service tier, sent only to OpenRouter; omitted runs at standard. A flex request gets
	 * twice the timeout (never past deadlineAt) and, when the flex pool is busy, is resent once at standard.
	 */
	serviceTier?: ModelServiceTier;
	timeoutMs?: number;
	/** Epoch ms by which every attempt must end (a caller's run deadline); a longer flex timeout never passes it. */
	deadlineAt?: number;
	maxRetries?: number;
	system: string;
	systemDynamic?: string;
	/** Place changing turn context after dialogue on cache-ordered narration requests. */
	contextAfterDialogue?: boolean;
	/** Character offset where a second, shorter-lived system cache segment begins. */
	systemCacheBoundary?: number;
	/** Ordered stable-prefix boundaries; at most three system blocks are cached. */
	systemCacheBoundaries?: number[];
	/**
	 * The part of `system` that grows or changes as the story goes on (the canon timeline and campaign facts), as
	 * offsets into it, with the offsets inside it where a new piece begins. Where `historyAsMessages` applies (an
	 * experiment, off by default) the pieces are sent as the first messages of the conversation instead, so a new
	 * chapter or fact costs the cache only what follows it. Otherwise the history stays in the system prompt.
	 */
	systemHistory?: { start: number; end: number; splits: number[] };
	messages?: ServerGenerationMessage[];
	prompt: string;
	/** Native agent history already includes the current user message. */
	appendPrompt?: boolean;
	responseFormat?: 'json_object';
	responseSchema?: ResponseSchemaOptions;
	tools?: NativeToolDefinition[];
	/**
	 * 'none' sends the tool list without allowing a call, so a tool-free pass renders the same cached
	 * prefix as the tool pass before it. Providers that cannot honour it receive no tools.
	 */
	toolChoice?: 'none';
	/** Allow independent native tool calls in one provider response. */
	parallelToolCalls?: boolean;
	cache?: PromptCacheOptions;
	/** Lifetime of this request's cache markers on Anthropic models; other providers keep their default. */
	cacheTtl?: '5m' | '1h';
	onTextDelta?: (chunk: string) => void | Promise<void>;
	/** Stream tokens even when native tools are attached (tool calls and provider continuations are assembled from SSE). */
	streamWithTools?: boolean;
	signal?: AbortSignal;
	/** Awaited before HTTP dispatch; durable runtimes reserve budgets here. No credentials. */
	onBeforeRequest?: (request: ServerGenerationRequest) => void | Promise<void>;
	/** Awaited before reading the response body; lets bounded callers retain billing correlation durably. */
	onResponseHeaders?: (headers: ServerGenerationResponseHeaders) => void | Promise<void>;
	/** One receipt for each actual HTTP dispatch, including failed attempts. Never contains credentials or request text. */
	onAttempt?: (attempt: ServerGenerationAttempt) => void | Promise<void>;
	/** The Pi bridge already reserves this request in its durable budget. */
	agentBudgetManaged?: boolean;
}

export interface ServerGenerationUsage {
	requestTokens: number | null;
	responseTokens: number | null;
	totalTokens: number | null;
	inputTokens: number | null;
	cachedInputTokens: number | null;
	cacheWriteTokens: number | null;
	outputTokens: number | null;
	reasoningTokens: number | null;
	estimatedCostUsd: number | null;
	providerCostUsd: number | null;
}

export interface ServerGenerationAttempt {
	attemptId: string;
	/** Header correlation when available, otherwise the legacy completion-ID fallback. */
	providerRequestId: string | null;
	/** Only the response X-Request-ID header is valid for NanoGPT Request Billing. */
	billingRequestId?: string | null;
	completionId?: string | null;
	requestHash: string;
	attempt: number;
	startedAt: string;
	model: string;
	endpoint: string;
	status: 'success' | 'error';
	statusCode: number | null;
	durationMs: number;
	promptChars: number;
	responseChars: number | null;
	finishReason: string | null;
	usage: ServerGenerationUsage;
	error: string | null;
	/** The OpenRouter tier this attempt asked for; absent when it asked for standard. */
	requestedServiceTier?: ModelServiceTier;
	/** The tier the response reports serving (its top-level service_tier), when it reports one. */
	servedServiceTier?: string;
}

export interface ServerGenerationResponseHeaders {
	attemptId: string;
	requestHash: string;
	billingRequestId: string | null;
	statusCode: number;
}

export interface ServerGenerationResult {
	secretNoteHash?: string;
	text: string;
	message?: Extract<ServerGenerationMessage, { role: 'assistant' }>;
	toolCalls?: NativeToolCall[];
	model: string;
	endpoint: string;
	finishReason?: string | null;
	durationMs: number;
	timeToFirstTokenMs?: number | null;
	retryCount?: number;
	promptChars: number;
	responseChars: number;
	usage: ServerGenerationUsage;
	/** Provider usage is per attempt, never silently summed over retries. */
	attempts?: ServerGenerationAttempt[];
	/** The tier the provider reports serving the returned text, when it reports one. */
	servedServiceTier?: string;
	/** This text was already accounted for by the named operation. */
	accounting?: { kind: 'reuse'; sourceOperation: string; sourceRunId?: string; attemptIds: string[] };
}

export class ServerGenerationError extends Error {
	result: Omit<ServerGenerationResult, 'text' | 'responseChars' | 'usage'> & {
		responseChars?: number;
		usage?: ServerGenerationUsage;
		statusCode?: number;
		retryCount?: number;
		retryAfterMs?: number;
	};

	constructor(
		message: string,
		result: Omit<ServerGenerationResult, 'text' | 'responseChars' | 'usage'> & {
			responseChars?: number;
			usage?: ServerGenerationUsage;
			statusCode?: number;
			retryCount?: number;
			retryAfterMs?: number;
		},
	) {
		super(message);
		this.name = 'ServerGenerationError';
		this.result = result;
	}
}

function isAnthropicProvider(profile: ProviderProfile): boolean {
	return profile.providerType === 'anthropic' || profile.providerType === 'anthropic-proxy';
}

function isDeepSeekRuntimeModel(providerType: ProviderType, model: string | undefined): boolean {
	if (providerType === 'deepseek') return true;
	return Boolean(model && /deepseek/i.test(model));
}

const DEFAULT_SERVER_GENERATION_TIMEOUT_MS = 120_000;
const DEFAULT_SERVER_GENERATION_RETRIES = 1;
const providerCooldowns = new Map<string, number>();

export function getProviderCooldownRemainingMs(): number {
	const now = Date.now();
	for (const [key, until] of providerCooldowns) if (until <= now) providerCooldowns.delete(key);
	return Math.max(0, ...[...providerCooldowns.values()].map(until => until - now));
}

function providerCooldownKey(profile: ProviderProfile, endpoint: string): string {
	return createHash('sha256').update(`${endpoint}\0${profile.apiKey ?? ''}`).digest('hex');
}

function retryAfterMs(header: string | null, status: number): number {
	const seconds = header && /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header.trim()) * 1000 : NaN;
	const date = header && !Number.isFinite(seconds) ? Date.parse(header) - Date.now() : NaN;
	const requested = Number.isFinite(seconds) ? seconds : date;
	return Math.min(300_000, Math.max(1000, Number.isFinite(requested) ? requested : status === 429 ? 30_000 : 1000));
}

export interface ProviderRuntimeCapabilities {
	cacheMode: 'openai_implicit' | 'anthropic_breakpoint' | 'gemini_explicit' | 'openrouter' | 'none';
	structuredOutputs: boolean;
	nativeTokenCounting: boolean;
	maxContextTokens: number;
	contextWindowSource: 'explicit-override' | 'model-window-registry-or-default';
}

export function getProviderCapabilities(profile: ProviderProfile, model?: string): ProviderRuntimeCapabilities {
	const providerType = profile.providerType as ProviderType;
	const provider = PROVIDERS[providerType];
	const isAnthropic = isAnthropicProvider(profile);
	const isDeepSeekModel = isDeepSeekRuntimeModel(providerType, model);
	// Gemini accepts only a subset of JSON Schema: every strict state-patch schema sent to it
	// failed with "Request contains an invalid argument", while JSON mode succeeds.
	const isGeminiModel = /(?:^|\/)gemini-/i.test(fallbackModelFor(profile, model) ?? '');
	const cacheMode: ProviderRuntimeCapabilities['cacheMode'] = isAnthropic
		? 'anthropic_breakpoint'
		: providerType === 'openai'
			? 'openai_implicit'
			: providerType === 'openrouter'
				? 'openrouter'
				: providerType === 'google' || providerType === 'google-ai-studio' || providerType === 'google-vertex' || providerType === 'google-agent-platform'
					? 'gemini_explicit'
					: 'none';
	const contextWindow = getModelContextWindowInfo(fallbackModelFor(profile, model), profile.contextWindowTokens);
	return {
		cacheMode,
		structuredOutputs: !isAnthropic && !isDeepSeekModel && !isGeminiModel && Boolean(provider?.capabilities.structuredOutput),
		nativeTokenCounting: ['openai', 'openrouter', 'anthropic', 'anthropic-proxy', 'google', 'google-ai-studio', 'google-vertex', 'google-agent-platform', 'z-ai'].includes(providerType),
		maxContextTokens: contextWindow.tokens,
		contextWindowSource: contextWindow.source,
	};
}

function isGoogleAgentPlatformProvider(profile: ProviderProfile): boolean {
	return profile.providerType === 'google-agent-platform';
}

function supportsOpenRouterStyleCaching(profile: ProviderProfile): boolean {
	return getProviderCapabilities(profile).cacheMode === 'openrouter';
}

function supportsOpenAiPromptCacheFields(profile: ProviderProfile): boolean {
	return getProviderCapabilities(profile).cacheMode === 'openai_implicit';
}

/** Claude requests, native or through OpenRouter, accept a per-marker cache TTL. */
function targetsAnthropicModel(profile: ProviderProfile, model: string): boolean {
	return isAnthropicProvider(profile) || (profile.providerType === 'openrouter' && /^~?anthropic\//i.test(model));
}

/**
 * Where a tool list sent with tool_choice "none" earns a cached prefix: Claude, whose tools and system
 * cache survives a tool_choice change. Elsewhere a tool-free pass keeps sending no tools; on
 * gemini-4-argon through OpenRouter the shared prefix read nothing (live, 2026-10-23), since a
 * different tool setting does not share Gemini's implicit cache.
 */
function honoursToolChoiceNone(profile: ProviderProfile, model: string): boolean {
	return targetsAnthropicModel(profile, model);
}

/**
 * The tool definitions this request actually sends. Context and budget accounting count these,
 * not the requested list: a tool_choice "none" pass drops its tools where the provider may ignore it.
 */
export function renderedTools(options: Pick<ServerGenerationOptions, 'profile' | 'model' | 'tools' | 'toolChoice'>): NativeToolDefinition[] {
	if (!options.tools?.length) return [];
	return options.toolChoice !== 'none' || honoursToolChoiceNone(options.profile, fallbackModelFor(options.profile, options.model)) ? options.tools : [];
}

type CacheControl = { type: 'ephemeral'; ttl?: '1h' };
const EPHEMERAL: CacheControl = { type: 'ephemeral' };

function requiresApiKey(profile: ProviderProfile): boolean {
	const provider = PROVIDERS[profile.providerType as ProviderType];
	return provider?.requiresApiKey ?? true;
}

function baseUrlFor(profile: ProviderProfile): string {
	const provider = PROVIDERS[profile.providerType as ProviderType];
	// The Anthropic provider has no listed base URL (the SDK default); never fall back to OpenAI's.
	return profile.baseUrl || provider?.baseUrl || (isAnthropicProvider(profile) ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
}

type JsonSchema = Record<string, unknown>;
const isObjectSchema = (value: unknown): value is JsonSchema => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
	&& (value as JsonSchema).type === 'object';

/** "{command, args?}" or "{kind: "source", sourceRef, …}": one argument form, for a merged schema's description. */
function describeArgumentForm(branch: JsonSchema): string {
	const required = new Set(Array.isArray(branch.required) ? branch.required as string[] : []);
	const properties = Object.entries((branch.properties ?? {}) as Record<string, JsonSchema>);
	const fields = properties.map(([key, value]) => 'const' in value ? `${key}: ${JSON.stringify(value.const)}` : required.has(key) ? key : `${key}?`);
	return `{${fields.join(', ')}}`;
}

/**
 * Anthropic requires a tool's input_schema to be an object schema and rejects anyOf/oneOf/allOf at
 * its top level. A union of object shapes (one tool, several argument forms) becomes one object
 * with every form's properties, required only where every form requires them, and the forms named
 * in its description. The server still validates each call against the exact union.
 */
export function anthropicInputSchema(schema: JsonSchema): JsonSchema {
	const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
	if (!branches) return schema.type === 'object' ? schema : { ...schema, type: 'object' };
	if (!branches.every(isObjectSchema)) return { type: 'object', properties: {}, ...(schema.description ? { description: schema.description } : {}) };
	const variants = new Map<string, JsonSchema[]>();
	for (const branch of branches) {
		for (const [key, value] of Object.entries((branch.properties ?? {}) as Record<string, JsonSchema>)) {
			const seen = variants.get(key) ?? [];
			if (!seen.some(item => JSON.stringify(item) === JSON.stringify(value))) seen.push(value);
			variants.set(key, seen);
		}
	}
	const requiredIn = (branch: JsonSchema) => new Set(Array.isArray(branch.required) ? branch.required as string[] : []);
	const required = [...variants.keys()].filter(key => branches.every(branch => requiredIn(branch).has(key)));
	const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = schema;
	return {
		...rest,
		type: 'object',
		description: [schema.description, `Use exactly one argument form: ${branches.map(describeArgumentForm).join(' or ')}.`].filter(Boolean).join(' '),
		properties: Object.fromEntries([...variants].map(([key, items]) => [key, items.length === 1 ? items[0] : { anyOf: items }])),
		...(required.length ? { required } : {}),
		...(branches.every(branch => branch.additionalProperties === false) ? { additionalProperties: false } : {}),
	};
}

function anthropicEffort(requested: string, rules: { xhigh: boolean }): string {
	if (['minimal', 'low'].includes(requested)) return 'low';
	if (requested === 'medium') return 'medium';
	if (requested === 'max') return 'max';
	return requested === 'xhigh' && rules.xhigh ? 'xhigh' : 'high';
}

function fallbackModelFor(profile: ProviderProfile, override?: string): string {
	if (override) return override;
	const provider = PROVIDERS[profile.providerType as ProviderType];
	return provider?.services?.narrative?.model ?? provider?.fallbackModels?.[0] ?? 'gpt-4o-mini';
}

function anthropicHeaders(profile: ProviderProfile): Record<string, string> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'anthropic-version': '2023-06-01',
	};
	if (profile.apiKey.startsWith('sk-ant-oat-')) {
		headers.Authorization = `Bearer ${profile.apiKey}`;
		headers['anthropic-beta'] = 'oauth-2025-04-20';
	} else {
		headers['x-api-key'] = profile.apiKey;
	}
	return headers;
}

function openAiHeaders(profile: ProviderProfile): Record<string, string> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
	};
	if (profile.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`;
	return headers;
}

function promptChars(options: ServerGenerationOptions): number {
	return options.system.length
		+ (options.systemDynamic?.length ?? 0)
		+ options.prompt.length
		+ (options.messages ?? []).reduce((total, message) => total + JSON.stringify(message).length, 0);
}

function combinedSystem(system: string, systemDynamic?: string): string {
	return systemDynamic ? `${system}\n\n${systemDynamic}` : system;
}

function wellFormedMessages(messages: ServerGenerationMessage[]): ServerGenerationMessage[] {
	return messages.map((message) => ({
		...message,
		content: toWellFormedText(message.content),
	}));
}

/**
 * With `blocks`, user and assistant text is always a content-part array, so a message renders the
 * same bytes whether or not it carries this request's cache marker. Without it (no prefix cache;
 * some local servers reject arrays) only the marked message is an array.
 */
function openAiNativeMessages(messages: ServerGenerationMessage[], cacheIndex = -1, cacheControl = EPHEMERAL, blocks = false): Array<Record<string, unknown>> {
	return messages.map((message, index) => {
		const content = message.content && (index === cacheIndex || (blocks && message.role !== 'tool'))
			? [{ type: 'text', text: message.content, ...(index === cacheIndex ? { cache_control: cacheControl } : {}) }] : message.content;
		if (message.role === 'tool') {
			if (!message.toolCallId) throw new Error('Native tool result requires a tool call ID.');
			return { role: 'tool', content, tool_call_id: message.toolCallId };
		}
		if (message.role === 'user') return { role: message.role, content };
		const continuation = message.providerContinuation ?? {};
		return {
			role: 'assistant', content: content || null,
			...Object.fromEntries(['reasoning_content', 'reasoning', 'reasoning_details'].filter(key => continuation[key] != null).map(key => [key, continuation[key]])),
			...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}),
		};
	});
}

/** With `blocks` (cache-ordered requests) every message uses content blocks, as tool history already does. */
function anthropicNativeMessages(messages: ServerGenerationMessage[], cacheIndex = -1, cacheControl = EPHEMERAL, blocks = false): Array<Record<string, unknown>> {
	if (!blocks && !messages.some(message => message.role === 'tool' || (message.role === 'assistant' && (message.toolCalls?.length || message.providerContinuation)))) {
		return messages.map((message, index) => ({ role: message.role, content: index === cacheIndex
			? [{ type: 'text', text: message.content, cache_control: cacheControl }] : message.content }));
	}
	const output: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
	for (const [index, message] of messages.entries()) {
		const role = message.role === 'assistant' ? 'assistant' : 'user';
		const content: Array<Record<string, unknown>> = message.role === 'tool'
			? [{ type: 'tool_result', tool_use_id: message.toolCallId, content: message.content, ...(message.isError ? { is_error: true } : {}) }]
			: message.role === 'assistant' && Array.isArray(message.providerContinuation?.anthropicContent)
				? (message.providerContinuation.anthropicContent as Array<Record<string, unknown>>).map(block => ({ ...block }))
				: [
					...(message.content ? [{ type: 'text', text: message.content }] : []),
					...(message.role === 'assistant' ? (message.toolCalls ?? []).map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments })) : []),
				];
		if (message.role === 'tool' && !message.toolCallId) throw new Error('Native tool result requires a tool call ID.');
		if (index === cacheIndex && content.length) {
			const last = content.findLastIndex(block => block.type !== 'thinking' && block.type !== 'redacted_thinking');
			if (last >= 0) content[last] = { ...content[last], cache_control: cacheControl };
		}
		const previous = output.at(-1);
		if (previous?.role === role) previous.content.push(...content);
		else output.push({ role, content });
	}
	return output;
}

/** Sent after each history piece, so the pieces are separate turns: the points a cache can resume from. */
export const SYSTEM_HISTORY_ACK = 'Noted.';

/**
 * An experiment, off unless MTHERIOS_HISTORY_AS_MESSAGES=1. Gemini models through OpenRouter read their cache only
 * when the whole system prompt is the one sent before: on The Black Walls every one of 33 turns whose system prompt
 * had changed (a chapter landed, a campaign fact changed) read nothing (258 turns, 2026-11-20). Sending the history
 * as leading messages fixed that in a staged test on gemini-4-argon (a changed campaign fact read 11,756 cached
 * tokens where it had read 0), but turns with nothing changed then read only the system prompt and the history,
 * no longer the dialogue after them (11.8k cached against 14.0-14.7k before), although the requests were identical
 * through the dialogue. On a long story that loses more than it gains, so it stays off until the cause is found.
 */
export function historyAsMessages(profile: ProviderProfile, model: string): boolean {
	return process.env.MTHERIOS_HISTORY_AS_MESSAGES === '1' && profile.providerType === 'openrouter' && /(?:^|\/)gemini-/i.test(model);
}

/**
 * Cuts the history range out of a system prompt and returns it as leading messages, one per piece, each followed
 * by a short assistant reply. Cache boundaries are moved to match. Null when the range does not fit the prompt.
 */
export function splitSystemHistory(system: string, history: { start: number; end: number; splits: number[] }, boundaries?: number[], boundary?: number):
	{ system: string; messages: ServerGenerationMessage[]; boundaries?: number[]; boundary?: number } | null {
	const { start, end } = history;
	if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end > system.length || start >= end) return null;
	const cuts = [...new Set(history.splits.filter(offset => Number.isInteger(offset) && offset > start && offset < end))].sort((a, b) => a - b);
	const pieces = [start, ...cuts].map((from, index) => system.slice(from, cuts[index] ?? end).trim()).filter(Boolean);
	if (!pieces.length) return null;
	const moved = (offset: number) => offset <= start ? offset : offset >= end ? offset - (end - start) : start;
	return {
		system: system.slice(0, start) + system.slice(end),
		messages: pieces.flatMap(piece => [{ role: 'user' as const, content: piece }, { role: 'assistant' as const, content: SYSTEM_HISTORY_ACK }]),
		...(boundaries ? { boundaries: [...new Set(boundaries.map(moved))] } : {}),
		...(boundary !== undefined ? { boundary: moved(boundary) } : {}),
	};
}

function cachedSystemBlocks(system: string, systemDynamic: string, boundary?: number, boundaries?: number[], cacheControl = EPHEMERAL): Array<Record<string, unknown>> {
	const ends = [...new Set((boundaries ?? [boundary ?? 0]).filter(offset => Number.isInteger(offset) && offset > 0 && offset < system.length))]
		.sort((a, b) => a - b).slice(0, 2).concat(system.length);
	let start = 0;
	return [
		...ends.map(end => { const text = system.slice(start, end); start = end;
			return { type: 'text', text, cache_control: cacheControl }; }),
		...(systemDynamic ? [{ type: 'text', text: systemDynamic }] : []),
	];
}

function buildAnthropicSystem(system: string, systemDynamic?: string, boundary?: number, boundaries?: number[], cacheStableSystem = false, cacheControl = EPHEMERAL): string | Array<Record<string, unknown>> {
	if (system.length > 0 && (systemDynamic || cacheStableSystem)) {
		return cachedSystemBlocks(system, systemDynamic ?? '', boundary, boundaries, cacheControl);
	}
	return combinedSystem(system, systemDynamic);
}

function buildOpenAiSystemMessage(profile: ProviderProfile, system: string, systemDynamic?: string, boundary?: number, cacheStableSystem = false, boundaries?: number[], cacheControl = EPHEMERAL): { role: 'system'; content: unknown } {
	if (system.length > 0 && (systemDynamic || cacheStableSystem) && supportsOpenRouterStyleCaching(profile)) {
		return {
			role: 'system',
			content: cachedSystemBlocks(system, systemDynamic ?? '', boundary, boundaries, cacheControl),
		};
	}
	return { role: 'system', content: combinedSystem(system, systemDynamic) };
}

function normalizePromptCacheRetention(retention: PromptCacheRetention): 'in-memory' | '24h' {
	return retention === '24h' ? '24h' : 'in-memory';
}

function buildOpenAiPromptCacheFields(profile: ProviderProfile, cache: PromptCacheOptions | undefined): Record<string, string> {
	if (!cache?.key || !supportsOpenAiPromptCacheFields(profile)) return {};
	return {
		prompt_cache_key: cache.key,
		...(cache.retention ? { prompt_cache_retention: normalizePromptCacheRetention(cache.retention) } : {}),
	};
}

/**
 * Strict structured-output endpoints accept only a subset of JSON Schema, and the subset differs by upstream
 * provider. The propertyNames keyword (which Zod emits for every record, as { type: 'string' }) is refused outright by
 * some of them with a 400, which fails the whole request. JSON object keys are always strings, so the keyword
 * constrains nothing a provider could enforce; the server validates the reply against the exact schema anyway.
 */
export function portableResponseSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(portableResponseSchema);
	if (!schema || typeof schema !== 'object') return schema;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === 'propertyNames') continue;
		// Names under "properties" are data, not keywords: a field that happens to be called propertyNames stays.
		out[key] = key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, portableResponseSchema(child)]))
			: portableResponseSchema(value);
	}
	return out;
}

function buildOpenAiResponseFormat(options: ServerGenerationOptions): Record<string, unknown> {
	if (options.responseSchema) {
		if (!getProviderCapabilities(options.profile, options.model).structuredOutputs) {
			return { response_format: { type: 'json_object' } };
		}
		return {
			response_format: {
				type: 'json_schema',
				json_schema: {
					name: options.responseSchema.name,
					strict: options.responseSchema.strict ?? true,
					schema: portableResponseSchema(options.responseSchema.schema),
				},
			},
		};
	}
	return options.responseFormat === 'json_object'
		? { response_format: { type: 'json_object' } }
		: {};
}

function optionalNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstNumber(...values: unknown[]): number | null {
	for (const value of values) {
		const parsed = optionalNumber(value);
		if (parsed != null) return parsed;
	}
	return null;
}

function firstNonNegativeNumber(...values: unknown[]): number | null {
	for (const value of values) {
		const parsed = optionalNumber(value);
		if (parsed != null && parsed >= 0) return parsed;
	}
	return null;
}

function optionalString(value: unknown): string | null {
	return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function usageFromResponse(data: unknown, useAnthropic: boolean): ServerGenerationUsage {
	const record = asRecord(data);
	const usage = asRecord(record.usage);
	const nanoPricing = asRecord(record.x_nanogpt_pricing);
	const promptDetails = asRecord(usage.prompt_tokens_details);
	const inputDetails = asRecord(usage.input_tokens_details);
	const completionDetails = asRecord(usage.completion_tokens_details);
	const outputDetails = asRecord(usage.output_tokens_details);
	const uncachedInputTokens = useAnthropic
		? optionalNumber(usage.input_tokens)
		: firstNumber(usage.prompt_tokens, usage.input_tokens);
	const outputTokens = useAnthropic
		? optionalNumber(usage.output_tokens)
		: firstNumber(usage.completion_tokens, usage.output_tokens);
	const cachedInputTokens = useAnthropic
		? optionalNumber(usage.cache_read_input_tokens)
		: firstNumber(promptDetails.cached_tokens, inputDetails.cached_tokens, usage.prompt_cache_hit_tokens);
	const cacheWriteTokens = firstNumber(
		usage.cache_creation_input_tokens,
		usage.cache_write_input_tokens,
		promptDetails.cache_write_tokens,
		inputDetails.cache_creation_tokens,
		inputDetails.cache_write_tokens,
	);
	const inputTokens = useAnthropic && uncachedInputTokens != null
		? uncachedInputTokens + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)
		: uncachedInputTokens;
	const reasoningTokens = firstNumber(
		completionDetails.reasoning_tokens,
		outputDetails.reasoning_tokens,
		usage.reasoning_tokens,
	);
	const totalTokens = optionalNumber(usage.total_tokens)
		?? (inputTokens != null && outputTokens != null
			? inputTokens + outputTokens
			: null
		);
	const providerCostUsd = firstNonNegativeNumber(
		nanoPricing.currency === 'USD' ? nanoPricing.cost : null,
		usage.cost,
		usage.cost_usd,
		usage.total_cost,
		record.cost,
		record.cost_usd,
	);
	return {
		requestTokens: inputTokens,
		responseTokens: outputTokens,
		totalTokens,
		inputTokens,
		cachedInputTokens,
		cacheWriteTokens,
		outputTokens,
		reasoningTokens,
		estimatedCostUsd: null,
		providerCostUsd,
	};
}

function finishReasonFromResponse(data: unknown, useAnthropic: boolean): string | null {
	const record = asRecord(data);
	if (useAnthropic) return optionalString(record.stop_reason);
	const choices = Array.isArray(record.choices) ? record.choices : [];
	const firstChoice = asRecord(choices[0]);
	return optionalString(firstChoice.finish_reason);
}

export function emptyServerGenerationUsage(): ServerGenerationUsage {
	return {
		requestTokens: null,
		responseTokens: null,
		totalTokens: null,
		inputTokens: null,
		cachedInputTokens: null,
		cacheWriteTokens: null,
		outputTokens: null,
		reasoningTokens: null,
		estimatedCostUsd: null,
		providerCostUsd: null,
	};
}

async function readStreamingText(
	response: Response,
	useAnthropic: boolean,
	onTextDelta: (chunk: string) => void | Promise<void>,
	startTime: number,
	onProgress?: (state: { text: string; usage: ServerGenerationUsage; finishReason: string | null; providerRequestId: string | null; serviceTier: string | null }) => void,
): Promise<{
	text: string;
	toolCalls: NativeToolCall[];
	providerContinuation: Record<string, unknown>;
	usage: ServerGenerationUsage;
	finishReason: string | null;
	timeToFirstTokenMs: number | null;
	providerRequestId: string | null;
	serviceTier: string | null;
	error?: Record<string, unknown> | null;
	nativeFinishReason?: string | null;
}> {
	if (!response.body) throw new Error('Provider streaming response had no body.');
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let text = '';
	let usage = emptyServerGenerationUsage();
	let anthropicUsage: Record<string, unknown> = {};
	let finishReason: string | null = null;
	let nativeFinishReason: string | null = null;
	let streamError: Record<string, unknown> | null = null;
	let timeToFirstTokenMs: number | null = null;
	let providerRequestId: string | null = null;
	let serviceTier: string | null = null;
	const openAiToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
	let openAiToolIndexOffset = 0;
	let reasoningContent = '';
	let reasoningText = '';
	const geminiParts: unknown[] = [];
	const otherReasoningDetails: unknown[] = [];
	const anthropicBlocks = new Map<number, { type: string; id?: string; name?: string; text?: string; thinking?: string; signature?: string; inputJson?: string }>();

	const consumeData = async (dataText: string) => {
		if (!dataText || dataText === '[DONE]') return;
		let data: unknown;
		try {
			data = JSON.parse(dataText);
		} catch {
			return;
		}
		const record = data && typeof data === 'object' ? data as Record<string, unknown> : {};
		providerRequestId = optionalString(record.id) ?? optionalString(asRecord(record.message).id) ?? providerRequestId;
		let chunk = '';
		if (useAnthropic) {
			const blockIndex = typeof record.index === 'number' && Number.isInteger(record.index) ? record.index : null;
			if (record.type === 'content_block_start' && blockIndex !== null) {
				const cb = asRecord(record.content_block);
				const cbType = optionalString(cb.type) ?? 'text';
				if (cbType === 'tool_use') {
					anthropicBlocks.set(blockIndex, { type: 'tool_use', id: optionalString(cb.id) ?? '', name: optionalString(cb.name) ?? '', inputJson: '' });
				} else if (cbType === 'thinking') {
					anthropicBlocks.set(blockIndex, { type: 'thinking', thinking: typeof cb.thinking === 'string' ? cb.thinking : '', signature: typeof cb.signature === 'string' ? cb.signature : '' });
				} else {
					anthropicBlocks.set(blockIndex, { type: 'text', text: typeof cb.text === 'string' ? cb.text : '' });
				}
			}
			const delta = record.delta && typeof record.delta === 'object' ? record.delta as Record<string, unknown> : {};
			if (typeof delta.text === 'string') {
				chunk = delta.text;
				if (blockIndex !== null) {
					const existing = anthropicBlocks.get(blockIndex) ?? { type: 'text', text: '' };
					existing.text = `${existing.text ?? ''}${delta.text}`;
					anthropicBlocks.set(blockIndex, existing);
				}
			} else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && blockIndex !== null) {
				const existing = anthropicBlocks.get(blockIndex) ?? { type: 'thinking', thinking: '', signature: '' };
				existing.thinking = `${existing.thinking ?? ''}${delta.thinking}`;
				anthropicBlocks.set(blockIndex, existing);
			} else if (delta.type === 'signature_delta' && typeof delta.signature === 'string' && blockIndex !== null) {
				const existing = anthropicBlocks.get(blockIndex) ?? { type: 'thinking', thinking: '', signature: '' };
				existing.signature = `${existing.signature ?? ''}${delta.signature}`;
				anthropicBlocks.set(blockIndex, existing);
			} else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && blockIndex !== null) {
				const existing = anthropicBlocks.get(blockIndex);
				if (existing) existing.inputJson = `${existing.inputJson ?? ''}${delta.partial_json}`;
			}
			finishReason = optionalString(delta.stop_reason) ?? optionalString(record.stop_reason) ?? finishReason;
			if (record.type === 'message_start' || record.type === 'message_delta') {
				const nextUsage = asRecord(record.type === 'message_start' ? asRecord(record.message).usage : record.usage);
				anthropicUsage = { ...anthropicUsage, ...Object.fromEntries(Object.entries(nextUsage).filter(([, value]) => value != null)) };
				usage = usageFromResponse({ usage: anthropicUsage }, true);
			}
		} else {
			const choices = Array.isArray(record.choices) ? record.choices : [];
			const firstChoice = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
			const delta = firstChoice.delta && typeof firstChoice.delta === 'object' ? firstChoice.delta as Record<string, unknown> : {};
			if (typeof delta.content === 'string') chunk = delta.content;
			if (Array.isArray(delta.tool_calls)) {
				let batchMaxIndex = -1;
				for (let i = 0; i < delta.tool_calls.length; i += 1) {
					const tc = asRecord(delta.tool_calls[i]);
					const rawIdx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : i;
					const existingAtRaw = openAiToolCalls.get(rawIdx);
					const isDistinctNewCall = Boolean(tc.id && existingAtRaw?.id && existingAtRaw.id !== tc.id);
					const idx = isDistinctNewCall ? openAiToolIndexOffset + rawIdx : rawIdx;
					batchMaxIndex = Math.max(batchMaxIndex, idx);
					const entry = openAiToolCalls.get(idx) ?? { id: '', name: '', arguments: '' };
					if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
					const fn = asRecord(tc.function);
					if (typeof fn.name === 'string' && fn.name) entry.name += fn.name;
					if (typeof fn.arguments === 'string') entry.arguments += fn.arguments;
					openAiToolCalls.set(idx, entry);
				}
				if (batchMaxIndex >= openAiToolIndexOffset) openAiToolIndexOffset = batchMaxIndex + 1;
			}
			if (typeof delta.reasoning_content === 'string') reasoningContent += delta.reasoning_content;
			if (typeof delta.reasoning === 'string') reasoningText += delta.reasoning;
			if (Array.isArray(delta.reasoning_details)) {
				for (const detail of delta.reasoning_details) {
					const item = asRecord(detail);
					if (item.type === 'gemini.parts' && Array.isArray(item.parts)) geminiParts.push(...item.parts);
					else otherReasoningDetails.push(detail);
				}
			}
			finishReason = optionalString(firstChoice.finish_reason) ?? finishReason;
			if (firstChoice.native_finish_reason) nativeFinishReason = optionalString(firstChoice.native_finish_reason);
			if (record.error || firstChoice.error) streamError = asRecord(firstChoice.error ?? record.error);
			serviceTier = optionalString(record.service_tier) ?? serviceTier;
			if (record.usage) usage = usageFromResponse(record, false);
		}
		if (chunk) {
			timeToFirstTokenMs ??= Math.max(0, Date.now() - startTime);
			text += chunk;
			onProgress?.({ text, usage, finishReason, providerRequestId, serviceTier });
			await onTextDelta(chunk);
		}
		onProgress?.({ text, usage, finishReason, providerRequestId, serviceTier });
	};

	const consumeEvent = async (eventText: string) => {
		const dataLines = eventText
			.split(/\r?\n/)
			.filter((line) => line.startsWith('data:'))
			.map((line) => line.slice(5).trimStart());
		for (const dataLine of dataLines) {
			await consumeData(dataLine);
		}
	};

	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let boundaryMatch = /\r?\n\r?\n/.exec(buffer);
		while (boundaryMatch) {
			const boundary = boundaryMatch.index;
			const eventText = buffer.slice(0, boundary);
			buffer = buffer.slice(boundary + boundaryMatch[0].length);
			await consumeEvent(eventText);
			boundaryMatch = /\r?\n\r?\n/.exec(buffer);
		}
	}
	buffer += decoder.decode();
	if (buffer.trim()) await consumeEvent(buffer);
	const toolCalls: NativeToolCall[] = [];
	const providerContinuation: Record<string, unknown> = {};
	if (useAnthropic) {
		const ordered = [...anthropicBlocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
		const anthropicContent: Array<Record<string, unknown>> = [];
		for (const block of ordered) {
			if (block.type === 'tool_use') {
				const parsed = block.inputJson?.trim() ? JSON.parse(block.inputJson) : {};
				toolCalls.push({ id: block.id ?? '', name: block.name ?? '', arguments: parsed });
				anthropicContent.push({ type: 'tool_use', id: block.id ?? '', name: block.name ?? '', input: parsed });
			} else if (block.type === 'thinking') {
				anthropicContent.push({ type: 'thinking', thinking: block.thinking ?? '', ...(block.signature ? { signature: block.signature } : {}) });
			} else if (block.text) {
				anthropicContent.push({ type: 'text', text: block.text });
			}
		}
		if (anthropicContent.length) providerContinuation.anthropicContent = anthropicContent;
	} else {
		for (const [, entry] of [...openAiToolCalls.entries()].sort((a, b) => a[0] - b[0])) {
			const parsed = entry.arguments.trim() ? JSON.parse(entry.arguments) : {};
			toolCalls.push({ id: entry.id, name: entry.name, arguments: parsed });
		}
		if (reasoningContent) providerContinuation.reasoning_content = reasoningContent;
		if (reasoningText) providerContinuation.reasoning = reasoningText;
		const details = [...(geminiParts.length ? [{ type: 'gemini.parts', parts: geminiParts }] : []), ...otherReasoningDetails];
		if (details.length) providerContinuation.reasoning_details = details;
	}
	return { text, toolCalls, providerContinuation, usage, finishReason, timeToFirstTokenMs, providerRequestId, serviceTier, error: streamError, nativeFinishReason };
}

function generationTimeoutMs(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SERVER_GENERATION_TIMEOUT_MS;
	return Math.max(1, Math.trunc(value));
}

function generationRetryLimit(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SERVER_GENERATION_RETRIES;
	return Math.max(0, Math.min(3, Math.trunc(value)));
}

function isTransientStatus(status: number | undefined): boolean {
	return status === 408 || status === 409 || status === 425 || status === 429 || (typeof status === 'number' && status >= 500);
}

// Node fetch can expire before the configured run deadline. The provider may
// already have accepted and billed the request when no response arrives.
function isProviderReadTimeout(error: unknown): boolean {
	const cause = error instanceof Error ? error.cause : undefined;
	return !!cause && typeof cause === 'object' && 'code' in cause
		&& (cause.code === 'UND_ERR_HEADERS_TIMEOUT' || cause.code === 'UND_ERR_BODY_TIMEOUT');
}

function isTimeoutError(error: unknown): boolean {
	if (isProviderReadTimeout(error)) return true;
	if (error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError') return true;
	return error instanceof Error && /timed out/i.test(error.message);
}

/**
 * A flex request refused because the flex pool is busy: OpenRouter surfaces the flex provider's
 * capacity error as if that provider were called directly. Such a request is resent at standard.
 * A rate limit on the key or account is not a busy pool: a response with Retry-After, or a
 * rate-limit message OpenRouter raised itself (not one it relays from "upstream"), keeps the
 * normal cooldown, since an immediate resend would only meet the same limit.
 */
export function isFlexCapacityFailure(status: number, body: string, retryAfter: string | null = null): boolean {
	if (retryAfter?.trim() || (/rate[ _-]?limit/i.test(body) && !/upstream/i.test(body))) return false;
	return status === 429 || status === 503 || status === 529 || /capacity|resource[ _]?exhausted|overloaded/i.test(body);
}

/** OpenRouter's service_tier field; other providers never receive one. */
function serviceTierFor(options: Pick<ServerGenerationOptions, 'profile' | 'serviceTier'>): ModelServiceTier | undefined {
	return options.profile.providerType === 'openrouter' && isModelServiceTier(options.serviceTier) ? options.serviceTier : undefined;
}

/**
 * Flex can queue, so it waits twice as long. The caller's deadline (options.deadlineAt) bounds
 * every attempt; a scoped run's deadline bounds only the flex extension, so a standard request
 * keeps the timeout it always had.
 */
function attemptTimeoutMs(timeoutMs: number, serviceTier: ModelServiceTier | undefined, deadlineAt: number | undefined, scopedDeadlineAt?: number): number {
	const remaining = (deadline: number | undefined) => typeof deadline === 'number' && Number.isFinite(deadline) ? Math.max(1, Math.trunc(deadline - Date.now())) : Infinity;
	const wanted = serviceTier === 'flex' ? Math.max(timeoutMs, Math.min(timeoutMs * 2, remaining(scopedDeadlineAt))) : timeoutMs;
	return Math.min(wanted, remaining(deadlineAt));
}

function makeGenerationAbortSignal(timeoutMs: number, externalSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const abortFromExternal = () => controller.abort(externalSignal?.reason);
	if (externalSignal?.aborted) abortFromExternal();
	else externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
	const timer = setTimeout(() => {
		controller.abort(new Error(`Server LLM request timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			externalSignal?.removeEventListener('abort', abortFromExternal);
		},
	};
}

function generationErrorMessage(error: unknown, timeoutMs: number): string {
	if (isProviderReadTimeout(error)) return 'The model took too long to respond. Check the original request before retrying. A shorter context or a faster model may help.';
	if (error instanceof Error && error.message) return error.message;
	if (error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError') {
		return `Server LLM request timed out after ${timeoutMs}ms`;
	}
	return String(error);
}

async function dispatchServerText(options: ServerGenerationOptions): Promise<ServerGenerationResult> {
	if (options.profile.providerType === 'ollama' && !getMtheriosAppConfig().localEmbeddingsEnabled) throw new Error('Ollama is off for this session. Enable Ollama/local embeddings at startup to use it.');
 if (process.env.MYTHENGINE_TEST_LOCAL_ONLY === 'true') {
  const url = new URL(options.profile.baseUrl || 'http://127.0.0.1:11434');
  if (!['ollama', 'openai-compatible'].includes(options.profile.providerType) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Isolated test copy permits local inference only.');
 }
	if (isJevModel(options.model)) throw new Error('Decision models use the Decisions API and are unavailable for text generation.');
	if (requiresApiKey(options.profile) && !options.profile.apiKey?.trim()) {
		throw new Error('Server turn generation requires an API profile with an API key.');
	}

	const startTime = Date.now();
	const model = fallbackModelFor(options.profile, options.model);
	const temperature = options.temperature ?? 1;
	const maxTokens = options.maxTokens ?? 4096;
	let requestedReasoningEffort = options.reasoningEffort?.trim().toLowerCase();
	// GLM-5.3 requires thinking. Older persisted "off" settings must remain usable.
	// https://docs.z.ai/guides/llm/glm-5.3 (migration guidance)
	const requiresGlmThinking = /(?:^|\/)glm-5\.3(?:$|[-:])/i.test(model);
	if (requiresGlmThinking && ['off', 'none', 'minimal'].includes(requestedReasoningEffort ?? '')) requestedReasoningEffort = 'low';
	const providerType = options.profile.providerType as ProviderType;
	const reasoningControl = requestedReasoningEffort && providerType === 'nanogpt'
		? { reasoning_effort: requestedReasoningEffort === 'off' ? 'none' : requestedReasoningEffort === 'max' ? 'xhigh' : requestedReasoningEffort }
		// OpenRouter translates its own reasoning object; native thinking flags can be ignored.
		: requestedReasoningEffort && providerType === 'openrouter'
			? { reasoning: { effort: requestedReasoningEffort === 'off' ? 'none' : requestedReasoningEffort } }
		// Google AI Studio / Gemini OpenAI-compatible endpoint honors reasoning_effort ("none" | "low" | "medium" | "high").
		: requestedReasoningEffort && ['google', 'google-ai-studio', 'google-vertex'].includes(providerType)
			? { reasoning_effort: ['off', 'none'].includes(requestedReasoningEffort) ? 'none' : ['minimal', 'low'].includes(requestedReasoningEffort) ? 'low' : requestedReasoningEffort === 'medium' ? 'medium' : 'high' }
		: requiresGlmThinking && requestedReasoningEffort
			? { thinking: { type: 'enabled' }, reasoning_effort: ['max', 'xhigh'].includes(requestedReasoningEffort) ? 'max' : requestedReasoningEffort === 'low' ? 'low' : 'high' }
		: isDeepSeekRuntimeModel(providerType, model) && requestedReasoningEffort
			? requestedReasoningEffort === 'off'
				? { thinking: { type: 'disabled' } }
				: { thinking: { type: 'enabled' }, reasoning_effort: requestedReasoningEffort === 'max' ? 'max' : 'high' }
			: {};
	const useAnthropic = isAnthropicProvider(options.profile);
	const claudeRules = anthropicModelRules(model);
	const anthropicThinking = useAnthropic && requestedReasoningEffort && !['off', 'none'].includes(requestedReasoningEffort);
	const anthropicAdaptive = anthropicThinking && claudeRules.adaptive;
	if (anthropicThinking && !anthropicAdaptive && maxTokens <= 1024) throw new Error('Anthropic thinking requires an output allowance above 1024 tokens.');
	const useGoogleAgentPlatform = isGoogleAgentPlatformProvider(options.profile);
	// A Vertex connection with an API key: the request below is built as usual and translated at the fetch (ai/geminiNative.ts).
	const useGeminiNative = !useAnthropic && usesGeminiNative(options.profile.providerType, options.profile.baseUrl);
	const baseUrl = useGoogleAgentPlatform
		? await getGoogleAgentPlatformBaseUrl()
		: baseUrlFor(options.profile);
	const messages = wellFormedMessages(options.messages ?? []);
	const system = toWellFormedText(options.system);
	const contextAfterDialogue = options.contextAfterDialogue === true;
	const turnContext = options.systemDynamic == null ? undefined : toWellFormedText(options.systemDynamic);
	const systemDynamic = contextAfterDialogue ? undefined : turnContext;
	const contextPrefix = contextAfterDialogue && turnContext
		? `Current turn context (newer than the dialogue above; apply source priority when details conflict):\n${turnContext}\n\n` : '';
	const prompt = toWellFormedText(options.appendPrompt === false ? options.prompt : contextPrefix + options.prompt);
	// Pi already includes the action in native history. Insert the fresh snapshot
	// in its latest user message, retaining tool call/result order and raw history.
	const dynamicMessageIndex = options.appendPrompt === false ? messages.findLastIndex(message => message.role === 'user') : messages.length;
	if (options.appendPrompt === false && contextPrefix) {
		if (dynamicMessageIndex < 0) throw new Error('Cache-ordered native history requires a user message for current turn context.');
		messages[dynamicMessageIndex].content = contextPrefix + messages[dynamicMessageIndex].content;
	}
	// A fourth (rolling) breakpoint covers unchanged dialogue before the action.
	// Never mark the fresh context or the player action as reusable history.
	const cacheOrdered = contextAfterDialogue && (useAnthropic || supportsOpenRouterStyleCaching(options.profile));
	let cacheDialogueIndex = -1;
	if (cacheOrdered) {
		for (let index = dynamicMessageIndex - 1; index >= 0; index--) {
			if (messages[index].content && messages[index].role !== 'tool') { cacheDialogueIndex = index; break; }
		}
	}
	// Every marker shares one TTL, so the longer-before-shorter ordering rule always holds.
	const cacheControl: CacheControl = options.cacheTtl === '1h' && targetsAnthropicModel(options.profile, model)
		? { type: 'ephemeral', ttl: '1h' } : EPHEMERAL;
	// Uniform content blocks only for Claude: there a string and a single text block cache alike, so it costs
	// nothing; gemini-4-argon through OpenRouter stopped reading its implicit cache with every message as blocks.
	const blockMessages = cacheOrdered && targetsAnthropicModel(options.profile, model);
	const toolsForbidden = options.toolChoice === 'none';
	const tools = renderedTools({ ...options, model });
	const timeoutMs = generationTimeoutMs(options.timeoutMs);
	const maxRetries = generationRetryLimit(options.maxRetries);
	let serviceTier = serviceTierFor(options);
	const scopedHooks = options.agentBudgetManaged ? undefined : currentServerProviderHooks();
	const scopedSignal = currentServerProviderHooks()?.signal;
	const requestSignal = scopedSignal && options.signal ? AbortSignal.any([scopedSignal, options.signal]) : scopedSignal ?? options.signal;

	const endpoint = useAnthropic
		? `${baseUrl || 'https://api.anthropic.com'}/v1/messages`
		: useGeminiNative ? geminiNativeEndpoint(options.profile.baseUrl, model)
		: `${baseUrl}/chat/completions`;
	const inputChars = promptChars({ ...options, systemDynamic, prompt, messages });
	const shouldStream = Boolean(options.onTextDelta) && options.responseFormat !== 'json_object' && !options.responseSchema && (!tools.length || toolsForbidden || options.streamWithTools === true);
	const dialogue = [...messages, ...(options.appendPrompt === false ? [] : [{ role: 'user' as const, content: prompt }])];
	// Where the cache needs the system prompt unchanged, the growing history leaves it and opens the conversation.
	const history = !useAnthropic && options.systemHistory && historyAsMessages(options.profile, model)
		? splitSystemHistory(system, options.systemHistory, options.systemCacheBoundaries, options.systemCacheBoundary) : null;

	const standardBody: Record<string, unknown> = useAnthropic
		? {
			model,
			max_tokens: maxTokens,
			...(anthropicAdaptive || !claudeRules.sampling ? {} : { temperature: anthropicThinking ? 1 : temperature }),
			...(anthropicAdaptive
				? { thinking: { type: 'adaptive' }, output_config: { effort: anthropicEffort(requestedReasoningEffort!, claudeRules) } }
				: anthropicThinking ? { thinking: { type: 'enabled', budget_tokens: Math.min(maxTokens - 1, Math.max(1024, maxTokens - 1024), requestedReasoningEffort === 'low' || requestedReasoningEffort === 'minimal' ? 1024 : requestedReasoningEffort === 'medium' ? 2048 : 4096) } }
				// Reasoning off: these models think anyway and some reject disabling it, so ask for the least.
				: claudeRules.thinksByDefault ? { output_config: { effort: 'low' } } : {}),
			...(shouldStream ? { stream: true } : {}),
			system: buildAnthropicSystem(system, systemDynamic, options.systemCacheBoundary, options.systemCacheBoundaries, contextAfterDialogue || Boolean(options.cache), cacheControl),
			messages: anthropicNativeMessages(dialogue, cacheDialogueIndex, cacheControl, blockMessages),
			...(tools.length ? { tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: anthropicInputSchema(tool.parameters) })),
				...(toolsForbidden ? { tool_choice: { type: 'none' } } : {}) } : {}),
		}
		: {
			model,
			temperature,
			...(options.providerOutputLimit ? {} : { max_tokens: maxTokens }),
			messages: [
				buildOpenAiSystemMessage(options.profile, history?.system ?? system, systemDynamic, history ? history.boundary : options.systemCacheBoundary,
					contextAfterDialogue || Boolean(options.cache), history ? history.boundaries : options.systemCacheBoundaries, cacheControl),
				...openAiNativeMessages(history ? [...history.messages, ...dialogue] : dialogue,
					history && cacheDialogueIndex >= 0 ? cacheDialogueIndex + history.messages.length : cacheDialogueIndex, cacheControl, blockMessages),
			],
			...buildOpenAiPromptCacheFields(options.profile, options.cache),
			...(options.profile.providerType === 'openrouter' && options.cache?.key
				? { session_id: options.cache.key.slice(0, 256) } : {}),
			...reasoningControl,
			...(options.profile.providerType === 'openrouter' && options.openRouterProvider ? { provider: options.openRouterProvider } : {}),
			...(options.profile.providerType === 'nanogpt' && options.nanoGptProvider ? { provider: options.nanoGptProvider } : {}),
			...(options.profile.providerType === 'nanogpt' && !shouldStream ? { include_usage: true } : {}),
			...(shouldStream ? { stream: true, stream_options: { include_usage: true } } : {}),
			...buildOpenAiResponseFormat(options),
			...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })), parallel_tool_calls: options.parallelToolCalls === true,
				...(toolsForbidden ? { tool_choice: 'none' } : {}) } : {}),
		};
	// The tier rides on the standard request, so a busy flex request is resent as exactly that request.
	let body = serviceTier ? { ...standardBody, service_tier: serviceTier } : standardBody;

	// Count the final serialized request, including schema, observations and framing.
	// Every generation passes here, including roll continuations and JSON repair.
	let serializedBody = JSON.stringify(body);
	let requestTokens = countTokens(serializedBody);
	const contextWindow = getProviderCapabilities(options.profile, model).maxContextTokens;
	// Anthropic requires max_tokens. Compatible APIs can choose their own output
	// allowance; an old saved maxTokens value must not cap or reject that request.
	const reservedOutput = options.providerOutputLimit && !useAnthropic ? 0 : maxTokens;
	if (requestTokens + reservedOutput + 512 > contextWindow) {
		throw new ServerGenerationError(`Request exceeds the model context allowance: approximately ${requestTokens} input tokens + ${reservedOutput} reserved output + 512 framing reserve > ${contextWindow}. Reduce Recent Dialogue or the scene and memory budget.`, {
			model, endpoint, durationMs: Date.now() - startTime, promptChars: inputChars, statusCode: 413, retryCount: 0, attempts: [],
		});
	}
	const headers = useAnthropic
		? anthropicHeaders(options.profile)
		: useGoogleAgentPlatform
			? { 'Content-Type': 'application/json', ...await getGoogleAgentPlatformHeaders() }
			: openAiHeaders(options.profile);
	const cooldownKey = providerCooldownKey(options.profile, endpoint);
	const attempts: ServerGenerationAttempt[] = [];
	// A busy flex pool buys one extra attempt, at standard, beyond maxRetries.
	let extraAttempts = 0;
	// Set by a busy flex refusal: the next dispatch is its standard resend, replacing that dispatch.
	let flexResend = false;
	let refusedDispatch: ServerProviderRequestCompletion | undefined;
	let truncationResent = false;
	for (let attempt = 0; attempt <= maxRetries + extraAttempts; attempt += 1) {
		const errorResult = () => ({ model, endpoint, durationMs: Date.now() - startTime, promptChars: inputChars, retryCount: attempt, attempts: [...attempts] });
		if (requestSignal?.aborted) throw new ServerGenerationError('Server LLM request cancelled.', errorResult());
		if (options.maxInputTokens && requestTokens > options.maxInputTokens) {
			throw new ServerGenerationError(`GM input limit exceeded: estimated ${requestTokens} tokens, limit ${options.maxInputTokens}. Reduce pinned text or recent dialogue.`, {
				...errorResult(), statusCode: 413,
			});
		}
		const coolingUntil = providerCooldowns.get(cooldownKey) ?? 0;
		if (coolingUntil > Date.now()) throw new ServerGenerationError('Provider cooling down after a rate limit; retry later.', {
			...errorResult(), statusCode: 429, retryAfterMs: coolingUntil - Date.now(),
		});
		const attemptTimeout = attemptTimeoutMs(timeoutMs, serviceTier, options.deadlineAt, scopedHooks?.deadlineAt?.());
		const abort = makeGenerationAbortSignal(attemptTimeout, requestSignal);
		let receipt: ServerGenerationAttempt | undefined;
		let responseReceived = false;
		let receiptCompleted = false;
		let flexBusy = false;
		let scopedComplete: ServerProviderRequestCompletion | undefined;
		// Both Pi and direct accounting persist attempt errors. A provider may echo the
		// whole request, even in a streaming/transport failure. Keep status, not its text.
		const privateRequest = serializedBody.includes('<secrets_surfacing>') || serializedBody.includes('<private_standing>');
		const safeFailure = (error: unknown) => privateRequest
			? `Private GM request failed${receipt?.statusCode ? ` (${receipt.statusCode})` : ''}.`
			: generationErrorMessage(error, attemptTimeout);
		const finishAttempt = async (status: 'success' | 'error', error?: unknown) => {
			if (!receipt || receiptCompleted) return;
			receiptCompleted = true;
			receipt.status = status;
			receipt.error = error == null ? null : safeFailure(error);
			receipt.durationMs = Math.max(0, Date.now() - Date.parse(receipt.startedAt));
			attempts.push(structuredClone(receipt));
			try { await options.onAttempt?.(structuredClone(receipt)); } catch (error) {
				throw new ServerGenerationError(`Provider attempt receipt could not be persisted: ${safeFailure(error)}`, { ...errorResult(), usage: receipt.usage, responseChars: receipt.responseChars ?? undefined, finishReason: receipt.finishReason });
			}
		};
		try {
			const request: ServerGenerationRequest = { body, serializedBody, inputTokens: requestTokens, reservedOutputTokens: reservedOutput, contextWindowTokens: contextWindow,
				...(flexResend ? { flexResend: true as const } : {}) };
			// Budget hooks see the tier this attempt actually sends.
			const dispatchOptions = serviceTier === options.serviceTier ? options : { ...options, serviceTier };
			const replaces = flexResend ? refusedDispatch : undefined;
			flexResend = false; refusedDispatch = undefined;
			scopedComplete = scopedHooks ? await scopedHooks.beforeRequest(dispatchOptions, request, replaces) : undefined;
			if (options.onBeforeRequest) await options.onBeforeRequest(request);
			if (abort.signal.aborted) throw abort.signal.reason ?? new Error('Server LLM request cancelled.');
			receipt = { attemptId: `provider_attempt_${randomUUID()}`, providerRequestId: null, billingRequestId: null, completionId: null,
				requestHash: createHash('sha256').update(serializedBody).digest('hex'), attempt, startedAt: new Date().toISOString(),
				model, endpoint: (() => { const clean = new URL(endpoint); clean.username = ''; clean.password = ''; clean.search = ''; clean.hash = ''; return clean.toString(); })(), status: 'error', statusCode: null, durationMs: 0, promptChars: inputChars,
				responseChars: null, finishReason: null, usage: emptyServerGenerationUsage(), error: null, ...(serviceTier ? { requestedServiceTier: serviceTier } : {}) };
			const response = useGeminiNative
				? await geminiNativeFetch({ baseUrl: options.profile.baseUrl, apiKey: options.profile.apiKey, body, signal: abort.signal })
				: await fetch(endpoint, { method: 'POST', headers, body: serializedBody, signal: abort.signal });
			responseReceived = true;
			receipt.statusCode = response.status;
			receipt.billingRequestId = response.headers.get('x-request-id');
			receipt.providerRequestId = receipt.billingRequestId ?? response.headers.get('request-id');
			try {
				await options.onResponseHeaders?.({attemptId:receipt.attemptId,requestHash:receipt.requestHash,billingRequestId:receipt.billingRequestId,statusCode:response.status});
			} catch (error) {
				throw new ServerGenerationError(`Provider response headers could not be persisted: ${safeFailure(error)}`, errorResult());
			}
			if (!response.ok) {
				const text = await response.text().catch(() => '');
				try {
					const data = JSON.parse(text);
					receipt.usage = usageFromResponse(data, useAnthropic);
					receipt.completionId = optionalString(asRecord(data).id);
					receipt.providerRequestId = receipt.billingRequestId ?? receipt.completionId ?? receipt.providerRequestId;
				} catch { /* The provider may return plain text and no usage. */ }
				flexBusy = serviceTier === 'flex' && isFlexCapacityFailure(response.status, text, response.headers.get('Retry-After'));
				// A busy flex pool is not a rate limit on this key: its standard resend goes out at once.
				const retryDelay = !flexBusy && (response.status === 429 || response.headers.has('Retry-After'))
					? retryAfterMs(response.headers.get('Retry-After'), response.status) : 0;
				if (retryDelay) providerCooldowns.set(cooldownKey, Date.now() + retryDelay);
				throw new ServerGenerationError(privateRequest ? `Private GM request failed (${response.status}).` : `Server LLM request failed (${response.status}): ${text || response.statusText}`, {
					...errorResult(), statusCode: response.status, ...(retryDelay ? { retryAfterMs: retryDelay } : {}),
				});
			}
			const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
			const isEventStream = !contentType.includes('application/json');
			const streamed = shouldStream && options.onTextDelta && isEventStream
				? await readStreamingText(response, useAnthropic, options.onTextDelta, startTime, state => {
					receipt!.usage = state.usage; receipt!.finishReason = state.finishReason;
					receipt!.responseChars = state.text.length;
					receipt!.completionId = state.providerRequestId ?? receipt!.completionId;
					receipt!.providerRequestId = receipt!.billingRequestId ?? receipt!.completionId ?? receipt!.providerRequestId;
					if (state.serviceTier) receipt!.servedServiceTier = state.serviceTier;
				}) : null;
			const data = streamed ? null : await response.json();
			// Preserve returned accounting before parsing/validating tool arguments.
			receipt.usage = streamed ? streamed.usage : usageFromResponse(data, useAnthropic);
			receipt.finishReason = streamed ? streamed.finishReason : finishReasonFromResponse(data, useAnthropic);
			receipt.completionId = (streamed ? streamed.providerRequestId : optionalString(asRecord(data).id)) ?? receipt.completionId;
			receipt.providerRequestId = receipt.billingRequestId ?? receipt.completionId ?? receipt.providerRequestId;
			const servedServiceTier = streamed ? streamed.serviceTier : useAnthropic ? null : optionalString(asRecord(data).service_tier);
			if (servedServiceTier) receipt.servedServiceTier = servedServiceTier;
			const text = streamed ? streamed.text.trim() : useAnthropic
				? (data.content ?? []).map((block: { text?: string }) => block.text ?? '').join('').trim()
				: String(data.choices?.[0]?.message?.content ?? '').trim();
			if (!streamed && shouldStream && options.onTextDelta && text) await options.onTextDelta(text);
			receipt.responseChars = text.length;
			const toolCalls: NativeToolCall[] = streamed ? streamed.toolCalls : useAnthropic
				? (data.content ?? []).filter((block: { type?: string }) => block.type === 'tool_use').map((block: { id: string; name: string; input: Record<string, unknown> }) => ({ id: block.id, name: block.name, arguments: block.input }))
				: (data.choices?.[0]?.message?.tool_calls ?? []).map((call: { id: string; function: { name: string; arguments: string } }) => ({ id: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments) }));
			if (toolCalls.some(call => !call.id || !call.name || !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments))) throw new Error('Provider returned an invalid tool call.');

			// OpenRouter reports an upstream failure inside a 200 as finish_reason "error" when no reply was returned
			// (2026-11-07: a flex gemini-4-argon call returned no tokens this way and failed the turn). If text or tools
			// were returned, it is a reply (e.g. stopped by a content or recitation filter midway); only an empty
			// reply with finish_reason "error" is a failed dispatch that resends or retries.
			if (!useAnthropic && receipt.finishReason === 'error') {
				if (!text.length && !toolCalls.length) {
					const failure = asRecord(streamed?.error ?? asRecord(data?.choices?.[0]).error ?? asRecord(data).error);
					const code = Number(failure.code);
					const status = Number.isInteger(code) && code >= 400 && code < 600 ? code : 502;
					flexBusy = serviceTier === 'flex';
					const message = optionalString(failure.message)
						?? (streamed?.nativeFinishReason ? `finish_reason error (${streamed.nativeFinishReason}) with no reply` : 'finish_reason error with no reply');
					throw new ServerGenerationError(`Server LLM request failed upstream (${status}): ${message}`, {
						...errorResult(), statusCode: status,
					});
				} else {
					receipt.finishReason = toolCalls.length ? 'tool_calls' : 'stop';
				}
			}
			const native = streamed || useAnthropic ? {} : asRecord(data.choices?.[0]?.message);
			const providerContinuation = streamed ? streamed.providerContinuation
				: useAnthropic ? { anthropicContent: data.content ?? [] }
				: Object.fromEntries(['reasoning_content', 'reasoning', 'reasoning_details'].filter(key => native[key] != null).map(key => [key, native[key]]));
			await finishAttempt('success');
			// NanoGPT has cut replies off with finish 'length' far below max_tokens and replayed the same cut-off
			// reply for an identical request (2026-11-02). One resend with a fresh seed gets a new reply; like the
			// flex resend it takes over this dispatch's budget slot.
			if (!truncationResent && options.profile.providerType === 'nanogpt' && receipt.finishReason === 'length' && !toolCalls.length
				&& (receipt.usage.outputTokens ?? maxTokens) < maxTokens / 2 && !requestSignal?.aborted && !abort.signal.aborted) {
				truncationResent = true;
				body = { ...body, seed: randomInt(1, 2 ** 31) };
				serializedBody = JSON.stringify(body);
				requestTokens = countTokens(serializedBody);
				extraAttempts += 1;
				flexResend = true;
				refusedDispatch = scopedComplete;
				continue;
			}
			const result: ServerGenerationResult = {
				text, message: { role: 'assistant', content: text, ...(toolCalls.length ? { toolCalls } : {}), ...(Object.keys(providerContinuation).length ? { providerContinuation } : {}) },
				...(toolCalls.length ? { toolCalls } : {}), ...errorResult(), finishReason: receipt.finishReason,
				timeToFirstTokenMs: streamed?.timeToFirstTokenMs ?? null, responseChars: text.length, usage: receipt.usage,
				...(receipt.servedServiceTier ? { servedServiceTier: receipt.servedServiceTier } : {}),
			};
			if (abort.signal.aborted) throw abort.signal.reason ?? new Error('Server LLM request cancelled.');
			const noteHash = secretNoteOnWire(serializedBody);
			if (noteHash) result.secretNoteHash = noteHash;
			await scopedComplete?.(result);
			return result;
		} catch (error) {
			await finishAttempt('error', error);
			if (flexBusy && !requestSignal?.aborted) {
				// Flex capacity is busy: resend the same request once at standard, so a busy pool never fails a turn.
				// The resend takes over the refused dispatch's budget slot instead of counting as another request.
				serviceTier = undefined;
				body = standardBody;
				serializedBody = JSON.stringify(body);
				requestTokens = countTokens(serializedBody);
				extraAttempts += 1;
				flexResend = true;
				refusedDispatch = scopedComplete;
				continue;
			}
			const wrapped = new ServerGenerationError(safeFailure(error), {
				...(error instanceof ServerGenerationError ? error.result : {}), ...errorResult(),
				...(receipt ? { usage: receipt.usage, responseChars: receipt.responseChars ?? undefined, finishReason: receipt.finishReason } : {}),
			});
			// Retry known transient HTTP failures or a failed network dispatch. A malformed
			// completed response / validation or receipt failure must not buy another call.
			const transient = error instanceof ServerGenerationError
				? isTransientStatus(error.result.statusCode) && !error.result.retryAfterMs
				: false;
			const networkFailure = Boolean(receipt && !responseReceived && !isTimeoutError(error));
			if (attempt < maxRetries + extraAttempts && !requestSignal?.aborted && !abort.signal.aborted && (transient || networkFailure)) continue;
			throw wrapped;
		} finally { abort.cleanup(); }
	}
	throw new ServerGenerationError('Server LLM request failed without a provider response.', {
		model, endpoint, durationMs: Date.now() - startTime, promptChars: inputChars, retryCount: maxRetries, attempts,
	});
}

/**
 * Models that refused a response schema in this process. Strict structured-output dialects differ by upstream
 * provider (one wants every property listed in `required`, another rejects a keyword), and a model routed to such
 * a provider fails every request that carries the schema. For those the request goes out as a plain JSON object:
 * the prompt already states the shape, and every caller validates the reply against the exact schema.
 */
const responseSchemaRefusals = new Set<string>();

/** A 400 that names the schema or the response format: the request itself was refused, before any generation. */
export function isResponseSchemaRefusal(error: unknown): boolean {
	return error instanceof ServerGenerationError && error.result.statusCode === 400
		&& /schema|structured.outputs?|response_format/i.test(error.message);
}

export function resetResponseSchemaRefusals(): void { responseSchemaRefusals.clear(); }

export async function generateServerTextWithMetrics(options: ServerGenerationOptions): Promise<ServerGenerationResult> {
	// Last line of defence behind the settings checks: an image-only provider is never sent text.
	if (isImageOnlyProviderType(options.profile.providerType)) {
		throw new Error(`${PROVIDERS[options.profile.providerType as ProviderType]?.name ?? options.profile.providerType} makes images only; no text request was sent.`);
	}
	if (!options.responseSchema) return dispatchServerText(options);
	const key = `${options.profile.providerType}|${options.profile.baseUrl ?? ''}|${options.model}`;
	const asJsonObject = (): ServerGenerationOptions => ({ ...options, responseSchema: undefined, responseFormat: 'json_object' });
	if (responseSchemaRefusals.has(key)) return dispatchServerText(asJsonObject());
	try {
		return await dispatchServerText(options);
	} catch (error) {
		if (!isResponseSchemaRefusal(error)) throw error;
		responseSchemaRefusals.add(key);
		return dispatchServerText(asJsonObject());
	}
}

export { usageFromResponse as normalizeServerProviderUsage };

export async function generateServerText(options: ServerGenerationOptions): Promise<string> {
	return (await generateServerTextWithMetrics(options)).text;
}

export function parseJsonFromGeneratedText(raw: string): unknown {
	const text = raw
		.replace(/<think>[\s\S]*?<\/think>/gi, '')
		.replace(/<think>[\s\S]*$/i, '')
		.trim();
	if (!text) return null;
	const tryParse = (value: string): unknown => {
		try {
			return JSON.parse(value);
		} catch {
			return undefined;
		}
	};
	const direct = tryParse(text);
	if (direct !== undefined) return direct;
	const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
	if (fence) {
		const parsed = tryParse(fence[1].trim());
		if (parsed !== undefined) return parsed;
	}
	const start = text.indexOf('{');
	if (start < 0) return null;
	let depth = 0;
	let inString = false;
	let escape = false;
	for (let i = start; i < text.length; i++) {
		const char = text[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (inString) {
			if (char === '\\') escape = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === '{') depth++;
		else if (char === '}') {
			depth--;
			if (depth === 0) {
				const parsed = tryParse(text.slice(start, i + 1));
				if (parsed !== undefined) return parsed;
				break;
			}
		}
	}
	return null;
}
