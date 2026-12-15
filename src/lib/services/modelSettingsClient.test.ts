import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_ROLES, activeModelTasks, modelRoleIds, type ModelSettingsView } from '$lib/contracts/modelTasks';
import {
	getModelSettings,
	helperGenerate,
	loadRecentCalls,
	lookupServiceTiers,
	probeConnection,
	recentCallsLine,
	saveIntent,
	saveServerKeys,
} from './modelSettingsClient';
import type { ModelSettingsIntent } from './modelRolePlanner';

const CONFLICT = 'Model settings changed since they were loaded. Reload and apply the change again.';

function view(revision: string, suggestionsEnabled: boolean | null = null): ModelSettingsView {
	return {
		revision,
		profiles: [],
		roles: modelRoleIds.map(role => ({ ...MODEL_ROLES[role], setting: null })),
		tasks: activeModelTasks().map(definition => ({
			definition,
			override: definition.id === 'suggestions' && suggestionsEnabled !== null
				? { taskId: 'suggestions', profileId: null, enabled: suggestionsEnabled, parameters: {}, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {}, revision: 1 }
				: null,
			provenance: {
				taskId: definition.id, role: definition.role, source: 'none', profileId: null, profileRevision: null, providerType: null, model: null,
				enabled: definition.defaultEnabled, enabledSource: 'task_default', overriddenParameters: [], fallbackProfileIds: [],
				limits: { maxTokens: null, contextWindowTokens: null, maxRequests: definition.budget.maxRequests }, settingsRevision: revision, status: 'disabled', reason: null,
			},
		})),
		environmentDefaults: { gameMaster: null, classifier: null, summaries: null },
		keys: [],
		retiredOverrides: [],
	};
}

type Reply = { status: 'succeeded'; result: unknown } | { status: 'failed'; error: string };

/** Stub /api/engine/command with one reply per call, recording each request body. */
function stubCommands(replies: Reply[]) {
	const requests: Array<{ storyId: string; command: string; args: Record<string, unknown> }> = [];
	const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
		requests.push(JSON.parse(String(init?.body)));
		const reply = replies.shift();
		if (!reply) throw new Error('Unexpected request.');
		return new Response(JSON.stringify({ ...reply, commandId: 'cmd', storyId: '__app__' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	});
	vi.stubGlobal('fetch', fetchMock);
	return requests;
}

const turnSuggestionsOff: ModelSettingsIntent = { kind: 'taskOverride', taskId: 'suggestions', patch: { enabled: false } };

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('model settings client', () => {
	it('loads settings and stores keys through app commands', async () => {
		const requests = stubCommands([{ status: 'succeeded', result: view('r1') }, { status: 'succeeded', result: view('r1') }]);
		expect((await getModelSettings()).revision).toBe('r1');
		await saveServerKeys([{ ref: 'env:OPENROUTER_API_KEY', value: 'sk-or-test' }]);
		expect(requests).toEqual([
			{ storyId: '__app__', command: 'settings.models.get', args: {} },
			// A key save carries no revision and no other field.
			{ storyId: '__app__', command: 'settings.models.save', args: { secrets: [{ ref: 'env:OPENROUTER_API_KEY', value: 'sk-or-test' }] } },
		]);
	});

	it('saves a planned intent with the view revision and refreshes the mirror', async () => {
		const requests = stubCommands([{ status: 'succeeded', result: view('r2', false) }]);
		let current = view('r1');
		const refreshMirror = vi.fn(async () => { throw new Error('mirror down'); });
		const outcome = await saveIntent(() => current, next => { current = next; }, turnSuggestionsOff, 'Suggestions off', { refreshMirror });
		expect(outcome).toMatchObject({ status: 'saved', replanned: false });
		expect(current.revision).toBe('r2');
		expect(refreshMirror).toHaveBeenCalledOnce();
		expect(requests[0]).toMatchObject({ command: 'settings.models.save', args: { expectedRevision: 'r1', tasks: [expect.objectContaining({ taskId: 'suggestions', enabled: false })] } });
	});

	it('re-plans the same intent once from fresh settings after a conflict', async () => {
		const requests = stubCommands([
			{ status: 'failed', error: CONFLICT },
			{ status: 'succeeded', result: view('r5') },
			{ status: 'succeeded', result: view('r6', false) },
		]);
		let current = view('r1');
		const outcome = await saveIntent(() => current, next => { current = next; }, turnSuggestionsOff, 'Suggestions off', { refreshMirror: async () => {} });
		expect(outcome).toMatchObject({ status: 'saved', replanned: true });
		expect(requests.map(request => request.command)).toEqual(['settings.models.save', 'settings.models.get', 'settings.models.save']);
		expect(requests[2].args.expectedRevision).toBe('r5');
		expect(current.revision).toBe('r6');
	});

	it('reports a second conflict for the banner with the current settings shown', async () => {
		stubCommands([
			{ status: 'failed', error: CONFLICT },
			{ status: 'succeeded', result: view('r5') },
			{ status: 'failed', error: CONFLICT },
			{ status: 'succeeded', result: view('r7') },
		]);
		let current = view('r1');
		const outcome = await saveIntent(() => current, next => { current = next; }, turnSuggestionsOff, 'Suggestions off', { refreshMirror: async () => {} });
		expect(outcome).toEqual({ status: 'conflict', summary: 'Suggestions off', intent: turnSuggestionsOff });
		expect(current.revision).toBe('r7');
	});

	it('never re-sends an intent that carries a key', async () => {
		const requests = stubCommands([{ status: 'failed', error: CONFLICT }, { status: 'succeeded', result: view('r5') }]);
		let current = view('r1');
		const intent: ModelSettingsIntent = { ...turnSuggestionsOff, secrets: [{ ref: 'env:OPENAI_API_KEY', value: 'sk-test' }] };
		const outcome = await saveIntent(() => current, next => { current = next; }, intent, 'Provider key', { refreshMirror: async () => {} });
		expect(outcome.status).toBe('conflict');
		expect(requests.filter(request => request.command === 'settings.models.save')).toHaveLength(1);
		expect(current.revision).toBe('r5');
	});

	it('never re-plans a whole list captured from the stale settings', async () => {
		const requests = stubCommands([{ status: 'failed', error: CONFLICT }, { status: 'succeeded', result: view('r5') }]);
		let current = view('r1');
		current.profiles = [{ id: 'p', name: 'p', providerType: 'openrouter', baseUrl: null, apiKeyRef: null, model: 'm', contextWindowTokens: null, capabilities: {},
			generation: {}, metadata: {}, revision: 1, apiKeyConfigured: false }];
		const intent: ModelSettingsIntent = { kind: 'fallbacks', target: { kind: 'role', id: 'summaries' }, profileIds: ['p'] };
		const outcome = await saveIntent(() => current, next => { current = next; }, intent, 'Backups', { refreshMirror: async () => {} });
		expect(outcome).toEqual({ status: 'conflict', summary: 'Backups', intent });
		expect(requests.filter(request => request.command === 'settings.models.save')).toHaveLength(1);
	});

	it('does nothing for a no-op and throws other errors', async () => {
		const requests = stubCommands([{ status: 'failed', error: 'Decisions needs a supported decision model.' }]);
		let current = view('r1', false);
		const outcome = await saveIntent(() => current, next => { current = next; }, turnSuggestionsOff, 'noop', { refreshMirror: async () => {} });
		expect(outcome).toEqual({ status: 'unchanged' });
		expect(requests).toHaveLength(0);
		current = view('r1');
		await expect(saveIntent(() => current, next => { current = next; }, turnSuggestionsOff, 'x', { refreshMirror: async () => {} }))
			.rejects.toThrow('Decisions needs a supported decision model.');
		expect(current.revision).toBe('r1');
	});

	it('probes a connection and runs a helper on the server', async () => {
		const probe = { ok: true, reachable: true, authVerified: null, models: ['a', 'b'], message: 'Reached OpenRouter (2 models); the key was not checked.', latencyMs: 12, keySource: 'config_file' };
		const helper = { text: 'Go north.', model: 'z-ai/glm-5.3-flash', providerType: 'openrouter', system: 'S', temperature: 0.8, maxTokens: 2048, durationMs: 900 };
		const requests = stubCommands([{ status: 'succeeded', result: { probe } }, { status: 'succeeded', result: helper }]);
		expect(await probeConnection({ providerType: 'openrouter', apiKeyRef: 'env:OPENROUTER_API_KEY' })).toEqual(probe);
		expect(await helperGenerate({ taskId: 'suggestions', system: 'S', prompt: 'P' })).toEqual(helper);
		expect(requests.map(request => request.command)).toEqual(['settings.models.probe', 'ai.helper.generate']);
	});

	it('looks up the OpenRouter service tiers of a model on the server', async () => {
		const tiers = [{ tier: 'default', inputPerMillion: 0.75, outputPerMillion: 3.75, endpoints: ['google-ai-studio'] },
			{ tier: 'flex', inputPerMillion: 0.38, outputPerMillion: 1.88, endpoints: ['google-ai-studio/flex'] }];
		const requests = stubCommands([{ status: 'succeeded', result: { tiers, status: 'listed' } }, { status: 'succeeded', result: { tiers: [], status: 'unlisted' } },
			{ status: 'succeeded', result: { tiers: [{ tier: 'turbo' }], status: 'listed' } }, { status: 'succeeded', result: { tiers: [] } }]);
		expect(await lookupServiceTiers('google/gemini-3.8-flash')).toEqual({ tiers, status: 'listed' });
		expect(requests[0]).toMatchObject({ storyId: '__app__', command: 'settings.models.serviceTiers', args: { model: 'google/gemini-3.8-flash' } });
		// No tiers says why: a model id with no price list, as opposed to a failed lookup.
		expect(await lookupServiceTiers('deepseek/deepseek-r1:free')).toEqual({ tiers: [], status: 'unlisted' });
		await expect(lookupServiceTiers('google/gemini-3.8-flash')).rejects.toThrow();
		await expect(lookupServiceTiers('google/gemini-3.8-flash')).rejects.toThrow();
	});

	it('summarizes recent calls per task and tolerates a failed list', async () => {
		const requests = stubCommands([
			{ status: 'succeeded', result: { logs: [
				{ status: 'success', model: 'z-ai/glm-5.3', createdAt: '2026-10-21T12:57:00.000Z' },
				{ status: 'error', model: 'z-ai/glm-5.2', createdAt: '2026-10-21T12:50:00.000Z' },
			] } },
			{ status: 'failed', error: 'Database unavailable.' },
			{ status: 'succeeded', result: { logs: [] } },
			{ status: 'succeeded', result: { logs: [{ status: 'success', model: 'old-model', createdAt: '2026-10-19T12:00:00.000Z' }] } },
		]);
		const calls = await loadRecentCalls();
		expect(requests.map(request => request.args)).toEqual([
			{ serviceId: 'narrative', limit: 20 }, { serviceId: 'classifier', limit: 20 }, { serviceId: 'memory', limit: 20 }, { serviceId: 'actorDecision', limit: 20 },
		]);
		expect(calls.narrative).toEqual({ count: 2, failed: 1, latestAt: '2026-10-21T12:57:00.000Z', latestModel: 'z-ai/glm-5.3' });
		expect(calls.classifier).toBeNull();
		const now = Date.parse('2026-10-21T13:00:00.000Z');
		expect(recentCallsLine(calls.narrative, 'z-ai/glm-5.3', now)).toBe('Last 2 calls: 1 failed · latest 3 min ago');
		expect(recentCallsLine(calls.memory, 'z-ai/glm-5.3-flash', now)).toBe('No calls recorded yet');
		expect(recentCallsLine(calls.actorDecision, '~typesafe/jev-latest', now)).toBe('Last call: none failed · latest 2 d ago · earlier calls used old-model');
		expect(recentCallsLine(calls.classifier, null, now)).toBeNull();
	});
});
