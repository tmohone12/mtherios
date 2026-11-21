import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceTierOption } from '$lib/contracts/modelTasks';
import { generateServerTextWithMetrics, isFlexCapacityFailure, withServerProviderHooks, type ServerGenerationAttempt } from './provider';

/** OpenRouter service tiers in the transport. Every request is a stubbed fetch; nothing reaches a provider. */

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
const sent: Array<Record<string, any>> = [];
let keyIndex = 0;

function stubReplies(replies: Reply[]) {
	vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
		sent.push(JSON.parse(String(init.body ?? '{}')));
		const reply = replies[sent.length - 1];
		if (!reply) throw new Error('Unexpected provider request.');
		return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: { 'Content-Type': 'application/json', ...reply.headers } });
	}));
}

const completion = (text: string, extra: Record<string, unknown> = {}) => ({
	id: 'gen-1', choices: [{ finish_reason: 'stop', message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, ...extra,
});

/** A fresh key per call keeps the provider's per-key rate-limit cooldown from leaking between tests. */
function openRouter() {
	return { id: 'or', name: 'OpenRouter', providerType: 'openrouter', apiKey: `sk-test-${++keyIndex}` } as any;
}

beforeEach(() => { sent.length = 0; vi.useRealTimers(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('service tier request field', () => {
	it('sends service_tier to OpenRouter only when a tier is set', async () => {
		stubReplies([{ body: completion('a') }, { body: completion('b') }, { body: completion('c') }, { body: completion('d') }]);
		await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex' });
		await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.' });
		await generateServerTextWithMetrics({ profile: openRouter(), model: 'z-ai/glm-5.3', system: 'S.', prompt: 'P.', serviceTier: 'priority' });
		await generateServerTextWithMetrics({ profile: { providerType: 'openai', apiKey: 'sk-openai' } as any, model: 'gpt-5', system: 'S.', prompt: 'P.', serviceTier: 'flex' });
		expect(sent.map(body => body.service_tier)).toEqual(['flex', undefined, 'priority', undefined]);
		expect(Object.hasOwn(sent[1], 'service_tier')).toBe(false);
		expect(Object.hasOwn(sent[3], 'service_tier')).toBe(false);
	});

	it('never sends a tier to Anthropic', async () => {
		stubReplies([{ body: { id: 'msg', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } } }]);
		await generateServerTextWithMetrics({ profile: { providerType: 'anthropic', apiKey: 'sk-ant-test' } as any, model: 'claude-opus-5.5', system: 'S.', prompt: 'P.', serviceTier: 'priority' });
		expect(Object.hasOwn(sent[0], 'service_tier')).toBe(false);
	});

	it('spreads a resolved tier only when one is set', () => {
		expect(serviceTierOption({ serviceTier: 'flex' })).toEqual({ serviceTier: 'flex' });
		expect(serviceTierOption({})).toEqual({});
		expect(Object.keys(serviceTierOption({ serviceTier: null }))).toEqual([]);
	});
});

describe('served tier', () => {
	it('records the requested and served tier on the attempt and the result', async () => {
		stubReplies([{ body: completion('Flex reply.', { service_tier: 'flex' }) }]);
		const receipts: ServerGenerationAttempt[] = [];
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.',
			serviceTier: 'flex', onAttempt: attempt => { receipts.push(attempt); } });
		expect(result.servedServiceTier).toBe('flex');
		expect(result.attempts).toEqual([expect.objectContaining({ status: 'success', requestedServiceTier: 'flex', servedServiceTier: 'flex' })]);
		expect(receipts).toEqual([expect.objectContaining({ requestedServiceTier: 'flex', servedServiceTier: 'flex' })]);
	});

	it('leaves a standard attempt without a requested tier, and reads the served tier from a stream', async () => {
		const encoder = new TextEncoder();
		vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
			sent.push(JSON.parse(String(init.body)));
			return new Response(new ReadableStream({ start(controller) {
				controller.enqueue(encoder.encode('data: {"id":"gen-s","service_tier":"default","choices":[{"delta":{"content":"Hello"}}]}\n\n'));
				controller.enqueue(encoder.encode('data: {"id":"gen-s","service_tier":"default","choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
				controller.close();
			} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}));
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', onTextDelta: () => {} });
		expect(sent[0].stream).toBe(true);
		expect(result.text).toBe('Hello');
		expect(result.servedServiceTier).toBe('default');
		expect(result.attempts?.[0].servedServiceTier).toBe('default');
		expect(result.attempts?.[0]).not.toHaveProperty('requestedServiceTier');
	});
});

describe('busy flex pool', () => {
	it.each([429, 503, 529])('resends a flex request refused with %i once at standard, recording both attempts', async status => {
		stubReplies([{ status, text: '{"error":{"message":"flex capacity busy"}}' }, { body: completion('Standard reply.', { service_tier: 'default' }) }]);
		const receipts: ServerGenerationAttempt[] = [];
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.',
			serviceTier: 'flex', maxRetries: 0, onAttempt: attempt => { receipts.push(attempt); } });
		expect(result.text).toBe('Standard reply.');
		expect(sent).toHaveLength(2);
		expect(sent[0].service_tier).toBe('flex');
		expect(Object.hasOwn(sent[1], 'service_tier')).toBe(false);
		const { service_tier: _tier, ...flexWithoutTier } = sent[0];
		expect(sent[1]).toEqual(flexWithoutTier);
		expect(receipts.map(attempt => [attempt.attempt, attempt.status, attempt.statusCode, attempt.requestedServiceTier ?? null])).toEqual([
			[0, 'error', status, 'flex'], [1, 'success', 200, null]]);
		expect(result.attempts).toHaveLength(2);
		expect(result.servedServiceTier).toBe('default');
	});

	it('treats an error body about capacity as busy', async () => {
		stubReplies([{ status: 400, text: '{"error":{"message":"Resource exhausted: flex pool overloaded"}}' }, { body: completion('One.') }]);
		const first = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 });
		expect(first.text).toBe('One.');
		expect(sent.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard']);
	});

	it('sets no rate-limit cooldown for the key when the flex pool answers 429 busy', async () => {
		const profile = openRouter();
		stubReplies([{ status: 429, text: '{"error":{"message":"google/gemini-3.8-flash is temporarily rate-limited upstream"}}' }, { body: completion('One.') }, { body: completion('Two.') }]);
		const first = await generateServerTextWithMetrics({ profile, model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 });
		expect(first.text).toBe('One.');
		// A busy flex pool is not a rate limit on this key: an independent call on the same key goes out at once.
		const second = await generateServerTextWithMetrics({ profile, model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', maxRetries: 0 });
		expect(second.text).toBe('Two.');
		expect(sent).toHaveLength(3);
	});

	it.each([
		['a Retry-After header', { status: 429, text: '{"error":{"message":"flex capacity busy"}}', headers: { 'Retry-After': '30' } }],
		['OpenRouter\'s own rate-limit message', { status: 429, text: '{"error":{"message":"Rate limit exceeded: requests per minute","code":429}}' }],
	])('keeps the key cooldown for a flex 429 with %s, instead of resending at once', async (_label, reply) => {
		const profile = openRouter();
		stubReplies([reply]);
		await expect(generateServerTextWithMetrics({ profile, model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 }))
			.rejects.toThrow('Server LLM request failed (429)');
		expect(sent).toHaveLength(1);
		// The rate limit holds for the key: the next call waits instead of sending into it.
		await expect(generateServerTextWithMetrics({ profile, model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', maxRetries: 0 }))
			.rejects.toThrow('cooling down after a rate limit');
		expect(sent).toHaveLength(1);
	});

	it('marks the resend for budget hooks and hands them the refused dispatch to replace', async () => {
		stubReplies([{ status: 503, text: 'busy' }, { body: completion('Standard reply.') }]);
		const seen: Array<{ flexResend: boolean; tier: string | undefined; replaces: unknown }> = [];
		const completions: Array<() => Promise<void>> = [];
		await withServerProviderHooks({ beforeRequest: async (options, request, replaces) => {
			seen.push({ flexResend: Boolean(request.flexResend), tier: options.serviceTier, replaces });
			const complete = async () => {};
			completions.push(complete);
			return complete;
		} }, () => generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 }));
		expect(seen).toEqual([{ flexResend: false, tier: 'flex', replaces: undefined }, { flexResend: true, tier: undefined, replaces: completions[0] }]);
	});

	// 2026-11-07: a flex gemini-4-argon call came back 200 with finish_reason "error" and no tokens, and failed the turn.
	const upstreamError = { id: 'gen-e', choices: [{ finish_reason: 'error', message: { content: '' }, error: { code: 502, message: 'Upstream error from Google' } }],
		usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, service_tier: 'flex' };

	it('resends a flex request that came back 200 with finish_reason error at standard', async () => {
		stubReplies([{ body: upstreamError }, { body: completion('Standard reply.', { service_tier: 'default' }) }]);
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 });
		expect(result.text).toBe('Standard reply.');
		expect(sent.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard']);
		expect(result.attempts?.map(attempt => [attempt.status, attempt.finishReason])).toEqual([['error', 'error'], ['success', 'stop']]);
		expect(result.attempts?.[0].error).toContain('Upstream error from Google');
	});

	it('accepts text from a flex request when finish_reason is error but tokens were generated (e.g. recitation stop)', async () => {
		const recitationReply = { id: 'gen-r', choices: [{ finish_reason: 'error', native_finish_reason: 'RECITATION', message: { content: 'Daenerys whispers softly.' } }],
			usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }, service_tier: 'flex' };
		stubReplies([{ body: recitationReply }]);
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 });
		expect(result.text).toBe('Daenerys whispers softly.');
		expect(sent).toHaveLength(1);
		expect(sent[0].service_tier).toBe('flex');
		expect(result.servedServiceTier).toBe('flex');
		expect(result.finishReason).toBe('stop');
		expect(result.attempts?.[0].status).toBe('success');
	});

	it('accepts text from a streaming flex request that finishes on error (e.g. recitation stop)', async () => {
		const encoder = new TextEncoder();
		vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
			sent.push(JSON.parse(String(init.body)));
			return new Response(new ReadableStream({ start(controller) {
				controller.enqueue(encoder.encode('data: {"id":"gen-stream-r","service_tier":"flex","choices":[{"delta":{"content":"When the sun rises in the west..."}}]}\n\n'));
				controller.enqueue(encoder.encode('data: {"id":"gen-stream-r","service_tier":"flex","choices":[{"delta":{},"finish_reason":"error","native_finish_reason":"RECITATION"}]}\n\ndata: [DONE]\n\n'));
				controller.close();
			} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}));
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', onTextDelta: () => {}, maxRetries: 0 });
		expect(result.text).toBe('When the sun rises in the west...');
		expect(sent).toHaveLength(1);
		expect(sent[0].service_tier).toBe('flex');
		expect(result.servedServiceTier).toBe('flex');
		expect(result.finishReason).toBe('stop');
		expect(result.attempts?.[0].status).toBe('success');
	});

	it('retries a standard request that came back 200 with finish_reason error, like an upstream 502', async () => {
		stubReplies([{ body: upstreamError }, { body: completion('Retried.') }]);
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', maxRetries: 1 });
		expect(result.text).toBe('Retried.');
		expect(sent).toHaveLength(2);
		stubReplies([{ body: upstreamError }]);
		sent.length = 0;
		await expect(generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', maxRetries: 0 }))
			.rejects.toThrow('failed upstream (502): Upstream error from Google');
	});

	it('does not resend a flex request that failed for another reason', async () => {
		stubReplies([{ status: 400, text: '{"error":{"message":"Invalid request: unknown parameter"}}' }]);
		await expect(generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 }))
			.rejects.toThrow('Server LLM request failed (400)');
		expect(sent).toHaveLength(1);
	});

	it('leaves priority to OpenRouter: a 429 is not resent without the tier', async () => {
		stubReplies([{ status: 429, text: '{"error":{"message":"rate limited"}}' }]);
		await expect(generateServerTextWithMetrics({ profile: openRouter(), model: 'z-ai/glm-5.3', system: 'S.', prompt: 'P.', serviceTier: 'priority', maxRetries: 0 }))
			.rejects.toThrow('Server LLM request failed (429)');
		expect(sent).toHaveLength(1);
	});

	it('keeps the normal retry allowance after the standard resend', async () => {
		stubReplies([{ status: 503, text: 'busy' }, { status: 502, text: 'bad gateway' }, { body: completion('Third time.') }]);
		const result = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 1 });
		expect(result.text).toBe('Third time.');
		expect(sent.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard', 'standard']);
	});

	it('classifies capacity failures by status or message', () => {
		expect(isFlexCapacityFailure(429, '')).toBe(true);
		expect(isFlexCapacityFailure(503, '')).toBe(true);
		expect(isFlexCapacityFailure(529, '')).toBe(true);
		expect(isFlexCapacityFailure(500, 'The model is overloaded')).toBe(true);
		expect(isFlexCapacityFailure(400, 'RESOURCE_EXHAUSTED')).toBe(true);
		expect(isFlexCapacityFailure(400, 'Insufficient capacity for flex')).toBe(true);
		expect(isFlexCapacityFailure(400, 'Invalid request')).toBe(false);
		expect(isFlexCapacityFailure(401, 'No auth credentials found')).toBe(false);
		// A rate limit on the key or account keeps its cooldown; one relayed from the upstream flex provider is busy capacity.
		expect(isFlexCapacityFailure(429, '', '30')).toBe(false);
		expect(isFlexCapacityFailure(429, 'Rate limit exceeded: free-models-per-day')).toBe(false);
		expect(isFlexCapacityFailure(429, 'model is temporarily rate-limited upstream')).toBe(true);
	});
});

describe('flex timeout', () => {
	function stubPending() {
		vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
			sent.push(JSON.parse(String(init.body)));
			init.signal?.addEventListener('abort', () => reject((init.signal as AbortSignal).reason), { once: true });
		})));
	}

	it('gives a flex request twice the timeout', async () => {
		stubPending();
		await expect(generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'Wait.', timeoutMs: 20, maxRetries: 0, serviceTier: 'flex' }))
			.rejects.toThrow('timed out after 40ms');
		await expect(generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'Wait.', timeoutMs: 20, maxRetries: 0, serviceTier: 'priority' }))
			.rejects.toThrow('timed out after 20ms');
	});

	it('never runs a flex request past the caller deadline', async () => {
		stubPending();
		const error = await generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-4-argon', system: 'S.', prompt: 'Wait.',
			timeoutMs: 40, deadlineAt: Date.now() + 50, maxRetries: 0, serviceTier: 'flex' }).catch((caught: Error) => caught);
		const waited = Number(/timed out after (\d+)ms/.exec(String((error as Error).message))?.[1]);
		expect(waited).toBeGreaterThan(0);
		expect(waited).toBeLessThanOrEqual(50);
	});
});

describe('narrator requests', () => {
	const prepared = (serviceTier?: 'flex' | 'priority') => ({
		oocMode: false, narrativeProfile: openRouter(), narrativeSystem: 'You narrate.', narrativeSystemCacheBoundary: null, narrativeSystemCacheBoundaries: [],
		narrativePromptCacheKey: 'story:turn', prompt: { messages: [] },
		narrativeGeneration: { model: 'google/gemini-4-argon', temperature: 0.8, maxTokens: 4096, reasoningEffort: 'low', ...(serviceTier ? { serviceTier } : {}) },
	}) as any;

	it('carry the GameMaster tier into investigation and narration, and nothing at standard', async () => {
		const { narratorGenerationOptions, narrationGenerationOptions } = await import('./orchestrator');
		expect(narratorGenerationOptions(prepared('flex')).serviceTier).toBe('flex');
		expect(narratorGenerationOptions(prepared())).not.toHaveProperty('serviceTier');
		stubReplies([{ body: completion('The gate opens.', { service_tier: 'flex' }) }]);
		const result = await generateServerTextWithMetrics(narrationGenerationOptions(prepared('flex'), { systemDynamic: 'Scene.', prompt: 'I knock.' }));
		expect(sent[0].service_tier).toBe('flex');
		expect(result.servedServiceTier).toBe('flex');
	});
});
