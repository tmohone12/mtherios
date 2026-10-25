import { describe, expect, it, vi } from 'vitest';
import type { ModelTaskProvenance } from '$lib/contracts/modelTasks';
import type { ServerGenerationAttempt, ServerGenerationOptions, ServerGenerationResult } from '$lib/server/turn/provider';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('Helper generation tests use injected dependencies only.'); } }));

import { runHelperGeneration, sentHelperParameters, type HelperGenerationDeps } from './helperGeneration';

const SERVER_KEY = 'sk-helper-server-key';
type Resolved = Awaited<ReturnType<HelperGenerationDeps['resolve']>>;

function resolved(overrides: Partial<Resolved> & { enabled?: boolean } = {}): Resolved {
	const { enabled = true, ...rest } = overrides;
	return {
		setting: null,
		profile: { id: 'profile_f7e37', name: 'f7e37', providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: SERVER_KEY,
			customModels: ['z-ai/glm-5.3-flash'], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] },
		generation: { model: 'z-ai/glm-5.3-flash', temperature: 0.8, maxTokens: 2048, reasoningEffort: 'low' },
		systemPromptOverride: null,
		missingReason: null,
		provenance: { enabled } as ModelTaskProvenance,
		// Present but never used: the helper task budget is one request.
		fallbacks: [{ profileId: 'fallback', generation: { model: 'fallback-model' }, profile: { id: 'fallback', name: 'fallback', providerType: 'openai', apiKey: 'x',
			customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] } }],
		...rest,
	};
}

const attempt = { attemptId: 'attempt_1', providerRequestId: null, requestHash: 'h', attempt: 0, startedAt: '2026-10-21T00:00:00Z', model: 'z-ai/glm-5.3-flash',
	endpoint: 'https://openrouter.ai/api/v1/chat/completions', status: 'success', statusCode: 200, durationMs: 40, promptChars: 20, responseChars: 10, finishReason: 'stop',
	usage: { requestTokens: 5, responseTokens: 3, totalTokens: 8, inputTokens: 5, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 3, reasoningTokens: null,
		estimatedCostUsd: null, providerCostUsd: null }, error: null } satisfies ServerGenerationAttempt;

function deps(resolution: Resolved = resolved()) {
	const generate = vi.fn(async (options: ServerGenerationOptions): Promise<ServerGenerationResult> => {
		await options.onAttempt?.(attempt);
		return { text: '["Look around"]', model: 'z-ai/glm-5.3-flash', endpoint: attempt.endpoint, durationMs: 42, promptChars: 20, responseChars: 15, usage: attempt.usage, attempts: [attempt] };
	});
	return {
		resolve: vi.fn(async () => resolution),
		generate,
		record: vi.fn(async (_options: Parameters<HelperGenerationDeps['record']>[0]) => undefined),
	} satisfies HelperGenerationDeps;
}

const args = { taskId: 'suggestions', system: 'Browser system prompt.', prompt: 'Suggest three actions.' };

describe('browser-requested helper generation', () => {
	it('accepts only the two helper tasks and no model, key or parameters from the browser', async () => {
		const stubs = deps();
		await expect(runHelperGeneration({ ...args, taskId: 'narrative' }, stubs)).rejects.toThrow();
		for (const extra of [{ model: 'gpt-5' }, { apiKey: 'sk-x' }, { temperature: 2 }, { maxTokens: 64000 }, { profileId: 'p' }]) {
			await expect(runHelperGeneration({ ...args, ...extra }, stubs)).rejects.toThrow();
		}
		await expect(runHelperGeneration({ ...args, messages: Array.from({ length: 41 }, () => ({ role: 'user', content: 'x' })) }, stubs)).rejects.toThrow();
		expect(stubs.resolve).not.toHaveBeenCalled();
		expect(stubs.generate).not.toHaveBeenCalled();
	});

	it('refuses a disabled task with a pointer to Settings → Models', async () => {
		const stubs = deps(resolved({ enabled: false }));
		await expect(runHelperGeneration(args, stubs)).rejects.toThrow('Player suggestions is off in Settings → Models.');
		expect(stubs.generate).not.toHaveBeenCalled();
	});

	it('surfaces the resolver reason when the task needs configuration', async () => {
		const stubs = deps(resolved({ profile: null, missingReason: 'Model configuration needed: profile "f7e37" needs an API key.' }));
		await expect(runHelperGeneration({ ...args, taskId: 'storySetupAssist' }, stubs)).rejects.toThrow('Model configuration needed: profile "f7e37" needs an API key.');
		expect(stubs.generate).not.toHaveBeenCalled();
	});

	it('sends one request with the resolved model, parameters and key, and no fallbacks', async () => {
		const stubs = deps();
		const result = await runHelperGeneration({ ...args, messages: [{ role: 'user', content: 'Earlier turn' }], responseFormat: 'json_object' }, stubs);
		expect(stubs.resolve).toHaveBeenCalledExactlyOnceWith('suggestions');
		expect(stubs.generate).toHaveBeenCalledTimes(1);
		const options = stubs.generate.mock.calls[0][0];
		expect(options).toMatchObject({
			model: 'z-ai/glm-5.3-flash', temperature: 0.8, maxTokens: 2048, reasoningEffort: 'low', maxRetries: 0, timeoutMs: 120_000,
			profile: { id: 'profile_f7e37', apiKey: SERVER_KEY }, system: 'Browser system prompt.', prompt: 'Suggest three actions.',
			messages: [{ role: 'user', content: 'Earlier turn' }], responseFormat: 'json_object',
		});
		expect(result).toEqual({ text: '["Look around"]', model: 'z-ai/glm-5.3-flash', providerType: 'openrouter', system: 'Browser system prompt.', temperature: 0.8, maxTokens: 2048, durationMs: 42 });
		expect(JSON.stringify(result)).not.toContain(SERVER_KEY);
	});

	it('uses the saved prompt override in place of the browser system prompt, still appending instructions', async () => {
		const stubs = deps(resolved({ systemPromptOverride: '  Saved suggestions prompt.  ' }));
		await runHelperGeneration({ ...args, instructions: 'Return JSON only.' }, stubs);
		expect(stubs.generate.mock.calls[0][0].system).toBe('Saved suggestions prompt.\n\nReturn JSON only.');
		const plain = deps();
		await runHelperGeneration({ ...args, instructions: 'Return JSON only.' }, plain);
		expect(plain.generate.mock.calls[0][0].system).toBe('Browser system prompt.\n\nReturn JSON only.');
	});

	it('records every provider attempt as an app-level call for the task', async () => {
		const stubs = deps();
		await runHelperGeneration({ ...args, taskId: 'storySetupAssist' }, stubs);
		expect(stubs.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			storyId: null, serviceId: 'storySetupAssist', operation: 'helper.storySetupAssist', status: 'success',
			profile: expect.objectContaining({ id: 'profile_f7e37' }), result: expect.objectContaining({ model: 'z-ai/glm-5.3-flash', attempts: [attempt] }),
		}));
	});

	it('scrubs the server key from provider errors, in the thrown error and in the recorded call', async () => {
		const stubs = deps();
		const failed = { ...attempt, status: 'error' as const, statusCode: 401, error: `Server LLM request failed (401): key ${SERVER_KEY} is invalid` };
		stubs.generate.mockImplementationOnce(async (options: ServerGenerationOptions) => {
			await options.onAttempt?.(failed);
			throw new Error(failed.error);
		});
		await expect(runHelperGeneration(args, stubs)).rejects.toThrow('Server LLM request failed (401): key *** is invalid');
		expect(stubs.record).toHaveBeenCalledTimes(1);
		// The profile carries the key to the recorder, which stores only its id and provider; the error text is stored.
		const { result, error } = stubs.record.mock.calls[0][0];
		expect(JSON.stringify({ result, error })).not.toContain(SERVER_KEY);
		expect(stubs.record.mock.calls[0][0]).toMatchObject({ status: 'error', error: 'Server LLM request failed (401): key *** is invalid' });
	});

	it('reports the parameters the transport sends, not the resolved ones', async () => {
		// Unset values go out as the transport defaults.
		const unset = deps(resolved({ generation: { model: 'z-ai/glm-5.3-flash', reasoningEffort: 'low' } }));
		expect(await runHelperGeneration(args, unset)).toMatchObject({ temperature: 1, maxTokens: 4096 });
		// Claude models from 4.7 reject sampling, so no temperature is sent at all.
		expect(sentHelperParameters({ providerType: 'anthropic' }, 'claude-opus-5-5', { temperature: 0.8, maxTokens: 2048, reasoningEffort: 'low' }))
			.toEqual({ temperature: null, maxTokens: 2048 });
		// Fixed-budget thinking sends temperature 1.
		expect(sentHelperParameters({ providerType: 'anthropic' }, 'claude-haiku-4-5-20251001', { temperature: 0.8, maxTokens: 4096, reasoningEffort: 'high' }))
			.toEqual({ temperature: 1, maxTokens: 4096 });
		expect(sentHelperParameters({ providerType: 'anthropic' }, 'claude-haiku-4-5-20251001', { temperature: 0.8, reasoningEffort: 'off' }))
			.toEqual({ temperature: 0.8, maxTokens: 4096 });
	});
});
