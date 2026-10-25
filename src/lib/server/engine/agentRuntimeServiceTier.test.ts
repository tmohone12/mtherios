import { afterEach, expect, it, vi } from 'vitest';
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
import { createAgentRuntimeBudget, runAgentRuntime, withAgentRuntimeBudget, type AgentRuntimeOptions, type AgentRuntimeState } from './agentRuntime';
import { generateServerTextWithMetrics, type ServerGenerationOptions, type ServerGenerationRequest } from '$lib/server/turn/provider';

/** A flex request inside the Pi runtime and its scoped budget: the standard resend, the budget slot, the deadline. Fetch is stubbed. */

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

let keyIndex = 0;
/** A fresh key per test keeps the provider's per-key rate-limit cooldown from leaking between tests. */
const openRouter = () => ({ id: 'or', name: 'OpenRouter', providerType: 'openrouter', apiKey: `sk-runtime-flex-${++keyIndex}` }) as any;

const options = (extra: Partial<AgentRuntimeOptions> = {}): AgentRuntimeOptions => ({
	system: 'Narrate the scene.',
	messages: [{ role: 'user', content: 'I open the door.' }], tools: [],
	generation: { profile: openRouter(), model: 'google/gemini-4-argon', maxTokens: 128, serviceTier: 'flex' },
	executeTool: async () => ({ content: '' }), onSave: async () => {}, ...extra,
});

/** The first request finds the flex pool busy (429); every later one succeeds at standard. */
function stubBusyFlex(text = 'The door creaks open.') {
	const bodies: Array<Record<string, unknown>> = [];
	vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
		bodies.push(JSON.parse(String(init.body)));
		if (bodies.length === 1) return new Response('{"error":{"message":"flex capacity busy"}}', { status: 429 });
		return new Response(JSON.stringify({ service_tier: 'default', choices: [{ finish_reason: 'stop', message: { content: text } }],
			usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20, cost: 0.001 } }), { status: 200 });
	}));
	return bodies;
}

it('counts a busy flex request and its standard resend as one request without leaking a reservation', async () => {
	const bodies = stubBusyFlex();
	const requests: Array<[number, boolean]> = [];
	const result = await runAgentRuntime(options({ onRequest: (_generation, index, request) => { requests.push([index, Boolean(request.flexResend)]); } }));
	expect(result.status).toBe('completed');
	expect(result.text).toBe('The door creaks open.');
	expect(bodies.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard']);
	// The resend takes the refused dispatch's slot and says so, so its receipt can replace the refused one.
	expect(requests).toEqual([[1, false], [1, true]]);
	expect(result.budget).toMatchObject({ modelRequests: 1, reservedTokens: 0, reservedCostUsd: 0, consumedTokens: 20 });
});

it('falls back to standard on the run\'s last allowed request', async () => {
	const bodies = stubBusyFlex();
	const result = await runAgentRuntime(options({ limits: { maxRequests: 1 } }));
	expect(result.status).toBe('completed');
	expect(result.reason).toBeNull();
	expect(result.text).toBe('The door creaks open.');
	expect(bodies.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard']);
	expect(result.budget).toMatchObject({ modelRequests: 1, reservedTokens: 0 });
});

it('still refuses a request past the limit that is not a resend', async () => {
	stubBusyFlex();
	const budget = { ...createAgentRuntimeBudget({ maxRequests: 1 }), modelRequests: 1 };
	const result = await runAgentRuntime(options({ limits: { maxRequests: 1 }, budget }));
	expect(result).toMatchObject({ status: 'stopped', reason: 'request_budget_exhausted' });
	expect(fetch).not.toHaveBeenCalled();
});

it('gives a specialist\'s flex resend the refused dispatch\'s slot in a scoped budget, even on its last allowed request', async () => {
	const bodies = stubBusyFlex('Specialist answer.');
	const limits = { maxRequests: 3 };
	const state: AgentRuntimeState = { messages: [], budget: { ...createAgentRuntimeBudget(limits), modelRequests: 2 } };
	const requests: Array<[number, boolean]> = [];
	const generations: number[] = [];
	const result = await withAgentRuntimeBudget({ state, limits, onSave: async () => {},
		onRequest: (_options, index, request: ServerGenerationRequest) => { requests.push([index, Boolean(request.flexResend)]); },
		onGeneration: (_result, index) => { generations.push(index); } },
	() => generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'P.', serviceTier: 'flex', maxRetries: 0 }));
	expect(result.text).toBe('Specialist answer.');
	expect(bodies.map(body => body.service_tier ?? 'standard')).toEqual(['flex', 'standard']);
	expect(requests).toEqual([[3, false], [3, true]]);
	expect(generations).toEqual([3]);
	// The refused dispatch's reservation is released, not left to shrink the rest of the run's token budget.
	expect(state.budget).toMatchObject({ modelRequests: 3, reservedTokens: 0, reservedCostUsd: 0, consumedTokens: 20 });
	expect(state.budget.stopReason).toBeUndefined();
});

it('bounds a specialist\'s longer flex timeout by the scoped run deadline', async () => {
	vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
		init.signal?.addEventListener('abort', () => reject((init.signal as AbortSignal).reason), { once: true });
	})));
	const state: AgentRuntimeState = { messages: [], budget: { ...createAgentRuntimeBudget(), deadlineAt: Date.now() + 60 } };
	const flex = (generation: Partial<ServerGenerationOptions>) => withAgentRuntimeBudget({ state: structuredClone(state), onSave: async () => {} },
		() => generateServerTextWithMetrics({ profile: openRouter(), model: 'google/gemini-3.8-flash', system: 'S.', prompt: 'Wait.', maxRetries: 0, timeoutMs: 40, ...generation }));
	const error = await flex({ serviceTier: 'flex' }).catch((caught: Error) => caught);
	const waited = Number(/timed out after (\d+)ms/.exec(String((error as Error).message))?.[1]);
	// Twice 40ms would be 80ms; the run ends at 60ms, and the base 40ms is never cut.
	expect(waited).toBeGreaterThanOrEqual(40);
	expect(waited).toBeLessThanOrEqual(60);
});

it('passes the run deadline to the transport so a flex timeout ends with the run budget', async () => {
	const seen: ServerGenerationOptions[] = [];
	const result = await runAgentRuntime(options({ limits: { timeoutMs: 5_000 },
		transport: async generation => {
			seen.push(generation);
			await generation.onBeforeRequest?.({ body: {}, serializedBody: '{}', inputTokens: 10, reservedOutputTokens: 10, contextWindowTokens: 100_000 });
			return { text: 'Done.', model: 'google/gemini-4-argon', endpoint: 'https://openrouter.ai/api/v1/chat/completions', finishReason: 'stop', durationMs: 1,
				promptChars: 1, responseChars: 5, usage: { requestTokens: 10, responseTokens: 2, totalTokens: 12, inputTokens: 10, cachedInputTokens: null,
					cacheWriteTokens: null, outputTokens: 2, reasoningTokens: null, estimatedCostUsd: null, providerCostUsd: 0 } };
		} }));
	expect(result.status).toBe('completed');
	expect(seen[0].serviceTier).toBe('flex');
	expect(seen[0].deadlineAt).toBe(result.budget.deadlineAt);
	expect(seen[0].timeoutMs).toBeLessThanOrEqual(5_000);
});
