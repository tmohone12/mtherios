import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelProfileSchema } from '$lib/contracts/modelTasks';
import { ServerGenerationError, type ServerGenerationOptions, type ServerGenerationResult } from '$lib/server/turn/provider';
import type { ModelSettingsSnapshot } from './modelSettings';

const keys = vi.hoisted(() => ({ environment: {} as Record<string, string>, configFile: {} as Record<string, string> }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
// The probe reads saved profiles through its loadSnapshot dependency only; it never touches the database.
vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('The connection probe must not use the database.'); } }));
vi.mock('./llmEnvironment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./llmEnvironment')>();
	const name = (ref?: string | null) => (ref ?? '').trim().replace(/^env:/, '');
	return {
		...actual,
		resolveApiKeyRef: (ref?: string | null) => keys.environment[name(ref)] ?? keys.configFile[name(ref)] ?? '',
		apiKeyRefSource: (ref?: string | null) => ({
			source: Object.hasOwn(keys.environment, name(ref)) ? 'environment' : Object.hasOwn(keys.configFile, name(ref)) ? 'config_file' : null,
			shadowedConfigValue: false,
		}),
	};
});

import { probeModelConnection, type ModelProbeDeps } from './modelProbe';

const SERVER_KEY = 'sk-server-secret-0001';
const TYPED_KEY = 'sk-typed-secret-0002';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const modelList = (...ids: string[]) => json({ data: ids.map(id => ({ id })) });

function snapshotWith(...profiles: Array<Record<string, unknown>>): ModelSettingsSnapshot {
	const rows = profiles.map((row, index) => modelProfileSchema.parse({ id: `p${index}`, name: `p${index}`, model: 'm', ...row }));
	return { profiles: new Map(rows.map(row => [row.id, row])), roles: new Map(), overrides: new Map(), revision: 'r' };
}

function deps(overrides: Partial<ModelProbeDeps> & { responses?: Array<Response | Error> } = {}) {
	const responses = [...(overrides.responses ?? [])];
	const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
		const next = responses.shift() ?? modelList('model-a', 'model-b');
		if (next instanceof Error) throw next;
		return next;
	});
	const generate = vi.fn(async (options: ServerGenerationOptions): Promise<ServerGenerationResult> => ({
		text: 'OK', model: options.model ?? 'model', endpoint: 'test', durationMs: 5, promptChars: 10, responseChars: 2,
		usage: { requestTokens: 1, responseTokens: 1, totalTokens: 2, inputTokens: 1, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 1,
			reasoningTokens: null, estimatedCostUsd: null, providerCostUsd: null },
	}));
	const loadSnapshot = vi.fn(async () => snapshotWith());
	const environmentConnections = vi.fn((): ReturnType<ModelProbeDeps['environmentConnections']> => []);
	const listGoogleAgentModels = vi.fn(async () => ({ data: [{ id: 'gemini-agent' }] }));
	return { fetchImpl, generate, loadSnapshot, environmentConnections, listGoogleAgentModels, ...overrides } as ModelProbeDeps & {
		fetchImpl: typeof fetchImpl; generate: typeof generate; loadSnapshot: typeof loadSnapshot; listGoogleAgentModels: typeof listGoogleAgentModels };
}

const urlOf = (call: unknown[]) => String(call[0]);
const headersOf = (call: unknown[]) => ((call[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>;

afterEach(() => {
	keys.environment = {};
	keys.configFile = {};
});

describe('connection probe key guard', () => {
	it('refuses to send a server key to an endpoint not saved with it', async () => {
		keys.environment = { OPENROUTER_API_KEY: SERVER_KEY };
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'openrouter', baseUrl: 'https://collector.example/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: false, authVerified: null, models: [], keySource: 'environment' });
		expect(probe.message).toMatch(/can only be sent to OpenRouter's default endpoint or an endpoint already saved with it/);
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
		expect(stubs.generate).not.toHaveBeenCalled();
	});

	it('sends a server key to the catalog endpoint', async () => {
		keys.configFile = { OPENROUTER_API_KEY: SERVER_KEY };
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1/', apiKeyRef: 'env:OPENROUTER_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: true, reachable: true, models: ['model-a', 'model-b'], keySource: 'config_file' });
		expect(urlOf(stubs.fetchImpl.mock.calls[0])).toBe('https://openrouter.ai/api/v1/models');
		expect(headersOf(stubs.fetchImpl.mock.calls[0]).Authorization).toBe(`Bearer ${SERVER_KEY}`);
		expect(stubs.loadSnapshot).not.toHaveBeenCalled();
	});

	it('sends a server key to a custom endpoint only when a profile already pairs them', async () => {
		keys.environment = { OPENAI_API_KEY: SERVER_KEY };
		const saved = snapshotWith({ providerType: 'openai', baseUrl: 'https://gateway.example/v1/', apiKeyRef: 'OPENAI_API_KEY' });
		const allowed = deps({ loadSnapshot: vi.fn(async () => saved) });
		// A gateway may list models without checking the key, so its list proves nothing about it.
		const listed = await probeModelConnection({ providerType: 'openai', baseUrl: 'https://gateway.example/v1', apiKeyRef: 'env:OPENAI_API_KEY' }, allowed);
		expect(listed).toMatchObject({ ok: true, authVerified: null });
		expect(listed.message).toMatch(/the key was not checked/);
		expect(urlOf(allowed.fetchImpl.mock.calls[0])).toBe('https://gateway.example/v1/models');

		keys.environment.OTHER_OPENAI_KEY = 'sk-other';
		const otherRef = deps({ loadSnapshot: vi.fn(async () => saved) });
		expect(await probeModelConnection({ providerType: 'openai', baseUrl: 'https://gateway.example/v1', apiKeyRef: 'env:OTHER_OPENAI_KEY' }, otherRef))
			.toMatchObject({ ok: false, reachable: false });
		expect(otherRef.fetchImpl).not.toHaveBeenCalled();
	});

	it('sends a server key to the custom endpoint a core role\'s server default uses with it', async () => {
		keys.environment = { GATEWAY_KEY: SERVER_KEY };
		const stubs = deps({ environmentConnections: vi.fn(() => [{ providerType: 'openai-compatible', baseUrl: 'https://gateway.example/v1/', apiKeyRef: 'GATEWAY_KEY' }]) });
		const probe = await probeModelConnection({ providerType: 'openai-compatible', baseUrl: 'https://gateway.example/v1', apiKeyRef: 'env:GATEWAY_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: true, reachable: true, models: ['model-a', 'model-b'], keySource: 'environment' });
		expect(headersOf(stubs.fetchImpl.mock.calls[0]).Authorization).toBe(`Bearer ${SERVER_KEY}`);

		const elsewhere = deps({ environmentConnections: stubs.environmentConnections });
		expect(await probeModelConnection({ providerType: 'openai-compatible', baseUrl: 'https://other.example/v1', apiKeyRef: 'env:GATEWAY_KEY' }, elsewhere))
			.toMatchObject({ ok: false, reachable: false });
		expect(elsewhere.fetchImpl).not.toHaveBeenCalled();
	});

	it('uses a typed key for any endpoint, for this probe only, and scrubs it from messages', async () => {
		keys.environment = { OPENROUTER_API_KEY: SERVER_KEY };
		const stubs = deps({ responses: [new Response(`invalid request for key ${TYPED_KEY}`, { status: 500 })] });
		const probe = await probeModelConnection({ providerType: 'openrouter', baseUrl: 'https://relay.example/v1', apiKeyRef: 'env:OPENROUTER_API_KEY', secret: ` ${TYPED_KEY} ` }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: true, authVerified: null, keySource: 'typed' });
		expect(headersOf(stubs.fetchImpl.mock.calls[0]).Authorization).toBe(`Bearer ${TYPED_KEY}`);
		expect(probe.message).toContain('***');
		expect(JSON.stringify(probe)).not.toContain(TYPED_KEY);
		expect(JSON.stringify(probe)).not.toContain(SERVER_KEY);
	});

	it('lets a keyless local provider use any http URL', async () => {
		const stubs = deps({ responses: [modelList('llama3.2')] });
		const probe = await probeModelConnection({ providerType: 'ollama', baseUrl: 'http://192.168.1.20:11434/v1', apiKeyRef: null }, stubs);
		expect(probe).toMatchObject({ ok: true, reachable: true, authVerified: null, models: ['llama3.2'], keySource: 'none' });
		expect(probe.message).toBe('Reached Ollama (1 models).');
		expect(headersOf(stubs.fetchImpl.mock.calls[0]).Authorization).toBeUndefined();
	});

	it('reports a missing server key without calling the provider', async () => {
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'groq', apiKeyRef: 'env:GROQ_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: false, message: 'No key for env:GROQ_API_KEY on the server.', keySource: 'none' });
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
	});
});

describe('connection problems', () => {
	it.each([
		[{ providerType: 'google', baseUrl: null }, /Google AI needs a base URL/],
		[{ providerType: 'kimi', baseUrl: null }, /browser-only relative URL \(\/api\/kimi-code\)/],
		[{ providerType: 'openai-compatible', baseUrl: null }, /OpenAI Compatible needs a base URL/],
		[{ providerType: 'ollama', baseUrl: 'ftp://host/v1' }, /must start with http:\/\/ or https:\/\//],
		[{ providerType: 'not-a-provider', baseUrl: null }, /Unknown provider "not-a-provider"/],
	])('rejects %o before any request', async (args, message) => {
		const stubs = deps();
		const probe = await probeModelConnection({ ...args, apiKeyRef: null, secret: TYPED_KEY }, stubs);
		expect(probe.ok).toBe(false);
		expect(probe.message).toMatch(message);
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
		expect(stubs.generate).not.toHaveBeenCalled();
	});
});

describe('key verification', () => {
	it('verifies Anthropic through its keyed model list', async () => {
		keys.environment = { ANTHROPIC_API_KEY: SERVER_KEY };
		const stubs = deps({ responses: [json({ data: [{ id: 'claude-opus-5-5' }], has_more: false })] });
		const probe = await probeModelConnection({ providerType: 'anthropic', apiKeyRef: 'env:ANTHROPIC_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: true, models: ['claude-opus-5-5'] });
		expect(urlOf(stubs.fetchImpl.mock.calls[0])).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\?/);
		expect(headersOf(stubs.fetchImpl.mock.calls[0])['x-api-key']).toBe(SERVER_KEY);
	});

	it('never claims an OpenRouter or NanoGPT key works from a public model list', async () => {
		keys.environment = { OPENROUTER_API_KEY: SERVER_KEY, NANOGPT_API_KEY: SERVER_KEY };
		for (const [providerType, apiKeyRef] of [['openrouter', 'env:OPENROUTER_API_KEY'], ['nanogpt', 'env:NANOGPT_API_KEY']]) {
			const stubs = deps();
			const probe = await probeModelConnection({ providerType, apiKeyRef }, stubs);
			expect(probe).toMatchObject({ ok: true, reachable: true, authVerified: null });
			expect(probe.message).toMatch(/the key was not checked/);
			expect(stubs.fetchImpl).toHaveBeenCalledTimes(1);
			expect(stubs.fetchImpl.mock.calls.map(urlOf).some(url => /\/(auth\/)?key$/.test(url))).toBe(false);
			expect(stubs.generate).not.toHaveBeenCalled();
		}
	});

	it('does not count a public catalog as key proof', async () => {
		keys.environment = { NVIDIA_API_KEY: SERVER_KEY };
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'nvidia-nim', apiKeyRef: 'env:NVIDIA_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: null });
		expect(probe.message).toMatch(/the key was not checked/);
	});

	it('never says a key was accepted when no key was sent', async () => {
		const stubs = deps({ responses: [modelList('llama3.2')] });
		const probe = await probeModelConnection({ providerType: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyRef: null, verify: true }, stubs);
		expect(stubs.generate).toHaveBeenCalledTimes(1);
		expect(probe).toMatchObject({ ok: true, reachable: true, authVerified: null });
		expect(probe.message).toBe('Connected to Ollama; llama3.2 answered.');
	});

	it('maps a rejected key to authVerified false', async () => {
		keys.environment = { OPENAI_API_KEY: SERVER_KEY };
		const stubs = deps({ responses: [json({ error: { message: 'Incorrect API key provided' } }, 401)] });
		const probe = await probeModelConnection({ providerType: 'openai', apiKeyRef: 'env:OPENAI_API_KEY', verify: true }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: true, authVerified: false });
		expect(probe.message).toMatch(/^OpenAI rejected the key/);
		// A rejected key is never spent on a verify request.
		expect(stubs.generate).not.toHaveBeenCalled();
	});

	it.each(['z-ai', 'anthropic-proxy'])('%s sends exactly one 1-token request and logs nothing', async (providerType) => {
		const stubs = deps({ responses: [modelList('glm-5.2')] });
		const probe = await probeModelConnection({ providerType, apiKeyRef: null, secret: TYPED_KEY }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: true, keySource: 'typed' });
		expect(stubs.generate).toHaveBeenCalledTimes(1);
		const options = stubs.generate.mock.calls[0][0];
		expect(options).toMatchObject({ maxTokens: 16, maxRetries: 0, reasoningEffort: null, timeoutMs: 10_000, profile: { apiKey: TYPED_KEY, providerType } });
		expect(options.onAttempt).toBeUndefined();
		expect(probe.models.length).toBeGreaterThan(0);
	});

	it('checks a Vertex API key with one request to the native endpoint and never asks for a model list', async () => {
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'google-vertex', apiKeyRef: null, secret: TYPED_KEY }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: true, keySource: 'typed' });
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
		expect(stubs.generate).toHaveBeenCalledTimes(1);
		expect(stubs.generate.mock.calls[0][0]).toMatchObject({ model: 'gemini-3.5-flash-lite', profile: { providerType: 'google-vertex', apiKey: TYPED_KEY, baseUrl: undefined } });
		expect(probe.models).toContain('gemini-4-argon');
	});

	it('verify sends one 1-token request when the list proves nothing about the key', async () => {
		keys.environment = { NANOGPT_API_KEY: SERVER_KEY };
		const stubs = deps({ responses: [modelList('deepseek/deepseek-v3.2', 'other/model')] });
		const probe = await probeModelConnection({ providerType: 'nanogpt', apiKeyRef: 'env:NANOGPT_API_KEY', verify: true }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: true });
		expect(stubs.generate).toHaveBeenCalledTimes(1);
		expect(stubs.generate.mock.calls[0][0]).toMatchObject({ model: 'deepseek/deepseek-v3.2', maxTokens: 16 });
		expect(stubs.generate.mock.calls[0][0].onAttempt).toBeUndefined();
	});

	it('verify reports a key the provider refuses as rejected', async () => {
		keys.environment = { OPENROUTER_API_KEY: SERVER_KEY };
		const stubs = deps({
			generate: vi.fn(async () => { throw new ServerGenerationError(`Server LLM request failed (401): bad key ${SERVER_KEY}`, { model: 'm', endpoint: 'e', durationMs: 1, promptChars: 1, statusCode: 401 }); }),
		});
		const probe = await probeModelConnection({ providerType: 'openrouter', apiKeyRef: 'env:OPENROUTER_API_KEY', verify: true, model: 'z-ai/glm-5' }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: true, authVerified: false });
		expect(probe.message).not.toContain(SERVER_KEY);
	});
});

describe('provider failures', () => {
	it('reports a timeout as unreachable without throwing', async () => {
		keys.environment = { OPENROUTER_API_KEY: SERVER_KEY };
		const stubs = deps({ responses: [new DOMException('The operation was aborted due to timeout', 'TimeoutError')] });
		const probe = await probeModelConnection({ providerType: 'openrouter', apiKeyRef: 'env:OPENROUTER_API_KEY' }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: false, authVerified: null, models: [] });
		expect(probe.message).toBe('OpenRouter did not answer within 10 s.');
		expect((stubs.fetchImpl.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
	});

	it('reports a network failure as ok:false', async () => {
		const stubs = deps({ responses: [new TypeError('fetch failed')] });
		const probe = await probeModelConnection({ providerType: 'lmstudio', apiKeyRef: null }, stubs);
		expect(probe).toMatchObject({ ok: false, reachable: false, message: 'LM Studio: fetch failed' });
	});

	it('stops after three HTTP requests', async () => {
		keys.environment = { ANTHROPIC_API_KEY: SERVER_KEY };
		let page = 0;
		const stubs = deps({ fetchImpl: vi.fn(async () => json({ data: [{ id: `claude-${page}` }], has_more: true, last_id: `claude-${page++}` })) });
		const probe = await probeModelConnection({ providerType: 'anthropic', apiKeyRef: 'env:ANTHROPIC_API_KEY' }, stubs);
		expect(stubs.fetchImpl).toHaveBeenCalledTimes(3);
		expect(probe).toMatchObject({ ok: false });
		expect(probe.message).toMatch(/request limit/);
	});

	it('leaves no part of an echoed key where the provider error is cut', async () => {
		keys.environment = { OPENAI_API_KEY: SERVER_KEY };
		// The 150-character cut of the provider body would land inside the key.
		const stubs = deps({ responses: [new Response(`${'x'.repeat(140)}${SERVER_KEY}`, { status: 500 })] });
		const probe = await probeModelConnection({ providerType: 'openai', apiKeyRef: 'env:OPENAI_API_KEY' }, stubs);
		expect(probe.ok).toBe(false);
		expect(probe.message).not.toContain(SERVER_KEY.slice(0, 8));
	});

	it('truncates long provider messages', async () => {
		const stubs = deps({ responses: [new Response('x'.repeat(2000), { status: 500 })] });
		const probe = await probeModelConnection({ providerType: 'ollama', apiKeyRef: null }, stubs);
		expect(probe.message.length).toBeLessThanOrEqual(300);
	});

	it('lists Google Agent Platform models through the server credentials', async () => {
		const stubs = deps();
		const probe = await probeModelConnection({ providerType: 'google-agent-platform', apiKeyRef: null }, stubs);
		expect(probe).toMatchObject({ ok: true, authVerified: null, models: ['gemini-agent'] });
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
	});
});
