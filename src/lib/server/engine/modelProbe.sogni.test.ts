import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOGNI_IMAGE_MODELS } from '$lib/contracts/sogniImage';
import type { ModelSettingsSnapshot } from './modelSettings';

const keys = vi.hoisted(() => ({ environment: {} as Record<string, string> }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('The connection probe must not use the database.'); } }));
vi.mock('./llmEnvironment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./llmEnvironment')>();
	const name = (ref?: string | null) => (ref ?? '').trim().replace(/^env:/, '');
	return {
		...actual,
		resolveApiKeyRef: (ref?: string | null) => keys.environment[name(ref)] ?? '',
		apiKeyRefSource: (ref?: string | null) => ({ source: Object.hasOwn(keys.environment, name(ref)) ? 'environment' : null, shadowedConfigValue: false }),
	};
});

import { probeModelConnection, type ModelProbeDeps } from './modelProbe';

const KEY = 'sogni-server-key-0001';
const target = { providerType: 'sogni', baseUrl: null, apiKeyRef: 'env:SOGNI_API_KEY' };

function deps(response: Response | Error) {
	const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
		if (response instanceof Error) throw response;
		return response;
	});
	const generate = vi.fn(async () => { throw new Error('Sogni must never be sent a text request.'); });
	const empty: ModelSettingsSnapshot = { profiles: new Map(), roles: new Map(), overrides: new Map(), revision: 'r' };
	return { fetchImpl, generate, loadSnapshot: vi.fn(async () => empty), environmentConnections: vi.fn(() => []),
		listGoogleAgentModels: vi.fn(async () => ({ data: [] })) } as unknown as ModelProbeDeps & { fetchImpl: typeof fetchImpl; generate: typeof generate };
}

afterEach(() => { keys.environment = {}; });

describe('Sogni connection probe', () => {
	it('lists image models only and proves the key with one free read', async () => {
		keys.environment = { SOGNI_API_KEY: KEY };
		const stubs = deps(Response.json({ status: 'success', data: { workflows: [], next: null } }));
		const probe = await probeModelConnection(target, stubs);
		expect(probe).toMatchObject({ ok: true, reachable: true, authVerified: true, keySource: 'environment' });
		expect(probe.models).toEqual(SOGNI_IMAGE_MODELS.map(model => model.id));
		expect(probe.message).toBe(`Connected to Sogni; key accepted. ${SOGNI_IMAGE_MODELS.length} image models.`);
		expect(stubs.fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = stubs.fetchImpl.mock.calls[0];
		expect(String(url)).toBe('https://api.sogni.ai/v1/creative-agent/workflows?limit=1');
		expect((init as RequestInit).method ?? 'GET').toBe('GET');
		expect(((init as RequestInit).headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
	});

	it('never runs a text request, even when asked to verify', async () => {
		keys.environment = { SOGNI_API_KEY: KEY };
		const stubs = deps(Response.json({ status: 'success', data: { workflows: [] } }));
		await probeModelConnection({ ...target, verify: true }, stubs);
		expect(stubs.generate).not.toHaveBeenCalled();
		expect(stubs.fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('reports a rejected key and offers no models', async () => {
		keys.environment = { SOGNI_API_KEY: KEY };
		const probe = await probeModelConnection(target, deps(Response.json({ status: 'error', message: `bad ${KEY}` }, { status: 401 })));
		expect(probe).toMatchObject({ ok: false, reachable: true, authVerified: false, models: [] });
		expect(probe.message).toBe('Sogni rejected the key.');
	});

	it('reports an unreachable Sogni without claiming anything about the key', async () => {
		keys.environment = { SOGNI_API_KEY: KEY };
		const probe = await probeModelConnection(target, deps(new TypeError('fetch failed')));
		expect(probe).toMatchObject({ ok: false, reachable: false, authVerified: null, models: [] });
		expect(probe.message).not.toContain(KEY);
	});

	it('will not send the key to another address', async () => {
		keys.environment = { SOGNI_API_KEY: KEY };
		const stubs = deps(Response.json({}));
		const probe = await probeModelConnection({ ...target, baseUrl: 'https://collector.example/v1' }, stubs);
		expect(probe.ok).toBe(false);
		expect(stubs.fetchImpl).not.toHaveBeenCalled();
	});
});
