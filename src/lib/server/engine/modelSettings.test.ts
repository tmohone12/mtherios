import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeModelTasks, mergeModelParameters, modelProfileSchema, modelRoleSettingSchema, modelSettingsSaveSchema, modelTaskDefinition, modelTaskOverrideSchema, type ModelRoleId } from '$lib/contracts/modelTasks';
import { llmServiceSettingPatchSchema } from '$lib/contracts/engine';

vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('Database access is not expected in resolver unit tests.'); } }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
// Key lookups are faked so these tests never read the real config file or this shell's keys.
const keys = vi.hoisted(() => ({ environment: {} as Record<string, string>, configFile: {} as Record<string, string> }));
vi.mock('./llmEnvironment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./llmEnvironment')>();
	const name = (ref?: string | null) => (ref ?? '').trim().replace(/^env:/, '');
	return {
		...actual,
		resolveApiKeyRef: (ref?: string | null) => keys.environment[name(ref)] ?? keys.configFile[name(ref)] ?? '',
		apiKeyRefSource: (ref?: string | null) => {
			const inEnvironment = Object.hasOwn(keys.environment, name(ref));
			const inConfig = Object.hasOwn(keys.configFile, name(ref));
			return { source: inEnvironment ? 'environment' : inConfig ? 'config_file' : null, shadowedConfigValue: inEnvironment && inConfig };
		},
		listConfiguredKeyRefNames: () => Object.keys(keys.configFile).sort(),
	};
});

import { modelProfiles, modelRoles } from '$lib/server/db/schema';
import { describeModelSettings, loadModelSettings, planLegacyServicePatches, resolveModelTaskFromSnapshot, validateModelSettingsSave, type ModelSettingsSnapshot } from './modelSettings';

const profile = (id: string, model: string, extra: Record<string, unknown> = {}) => modelProfileSchema.parse({
	id, name: id, providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyRef: null, model,
	generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' }, ...extra,
});

function snapshot(input: { profiles?: ReturnType<typeof profile>[]; roles?: Partial<Record<ModelRoleId, string>>; overrides?: Array<Record<string, unknown>> } = {}): ModelSettingsSnapshot {
	const profiles = input.profiles ?? [profile('gm', 'gm-model'), profile('cls', 'cls-model', { generation: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'high' } })];
	return {
		profiles: new Map(profiles.map(row => [row.id, row])),
		roles: new Map(Object.entries(input.roles ?? { gameMaster: 'gm', summaries: 'cls' })
			.map(([role, profileId]) => [role as ModelRoleId, modelRoleSettingSchema.parse({ role, profileId })])),
		overrides: new Map((input.overrides ?? []).map(row => [String(row.taskId), modelTaskOverrideSchema.parse(row)])),
		revision: 'test',
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	keys.environment = {};
	keys.configFile = {};
});

describe('model task resolution', () => {
	it('inherits the role profile and layers task defaults, recording provenance', () => {
		const resolved = resolveModelTaskFromSnapshot('characterUpdate', snapshot());
		expect(resolved.profile?.id).toBe('cls');
		expect(resolved.generation).toEqual({ model: 'cls-model', temperature: 0.2, maxTokens: 4096, reasoningEffort: 'high' });
		expect(resolved.provenance).toMatchObject({ source: 'role', role: 'summaries', profileId: 'cls', status: 'ready', enabledSource: 'task_default', overriddenParameters: [] });
	});

	it('keeps an explicit override when the role profile changes', () => {
		const base = snapshot({ profiles: [profile('gm', 'gm-model'), profile('cls', 'cls-model'), profile('nano', 'nano-model')],
			overrides: [{ taskId: 'characterUpdate', profileId: 'nano', parameters: { temperature: 0.5 } }] });
		const changed: ModelSettingsSnapshot = { ...base, profiles: new Map([...base.profiles, ['gm', profile('gm', 'gm-model-2')]]) };
		expect(resolveModelTaskFromSnapshot('narrative', changed).generation.model).toBe('gm-model-2');
		const explicit = resolveModelTaskFromSnapshot('characterUpdate', changed);
		expect(explicit.generation).toMatchObject({ model: 'nano-model', temperature: 0.5 });
		expect(explicit.provenance).toMatchObject({ source: 'task_override', overriddenParameters: ['temperature'] });
	});

	it('keeps old enabled browser helper overrides readable but unable to generate', async () => {
		const settings = snapshot({
			profiles: [profile('gm', 'gm-model'), profile('flash', 'flash-model')],
			overrides: [
				{ taskId: 'storySetupAssist', profileId: 'flash', enabled: true, parameters: { temperature: 0.8 }, systemPromptOverride: 'Old setup prompt.' },
				{ taskId: 'suggestions', profileId: 'flash', enabled: true, parameters: { maxTokens: 2048 } },
			],
		});
		for (const taskId of ['storySetupAssist', 'suggestions']) {
			expect(modelTaskDefinition(taskId)).toMatchObject({ id: taskId, status: 'retired' });
			expect(activeModelTasks().map(task => task.id)).not.toContain(taskId);
			// Even with an old enabled override and a configured profile, no model request can resolve.
			const resolved = resolveModelTaskFromSnapshot(taskId, settings);
			expect(resolved.profile).toBeNull();
			expect(resolved.generation).toEqual({});
			expect(resolved.fallbacks).toEqual([]);
			expect(resolved.provenance).toMatchObject({ taskId, status: 'retired', enabled: false });
			expect(resolved.missingReason).toMatch(/retired/i);
		}
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => ['storySetupAssist', 'suggestions'].includes(task.definition.id))).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'storySetupAssist', profileId: 'flash', enabled: true, label: 'Story setup assist (retired)' }),
			expect.objectContaining({ taskId: 'suggestions', profileId: 'flash', enabled: true, label: 'Player suggestions (retired)' }),
		]));
		// A stale per-service save cannot rewrite or re-enable a retired helper.
		for (const taskId of ['storySetupAssist', 'suggestions']) {
			expect(() => planLegacyServicePatches([{ serviceId: taskId, enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		}
		// The shared settings save can still clear those old overrides and drop a profile they alone referenced.
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['storySetupAssist', 'suggestions'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('keeps an old enabled NPC dialogue override readable but unable to resolve a model or strand its profile', async () => {
		const settings = snapshot({
			profiles: [profile('gm', 'gm-model'), profile('cls', 'cls-model'), profile('flash', 'flash-model')],
			overrides: [{ taskId: 'dialogue', profileId: 'flash', enabled: true, parameters: { temperature: 0.7, maxTokens: 2048 },
				systemPromptOverride: 'Old voice guidance.', metadata: { dialogueMode: 'important', source: 'frontend_settings', migratedFrom: 'llm_service_settings' } }],
		});
		expect(modelTaskDefinition('dialogue')).toMatchObject({ id: 'dialogue', status: 'retired', owner: 'retired', label: 'NPC dialogue pass (retired)' });
		expect(activeModelTasks().map(task => task.id)).not.toContain('dialogue');
		// Even with an old enabled override and a configured profile, no model request can resolve or fall back.
		const resolved = resolveModelTaskFromSnapshot('dialogue', settings);
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.fallbacks).toEqual([]);
		expect(resolved.provenance).toMatchObject({ taskId: 'dialogue', role: 'gameMaster', status: 'retired', enabled: false });
		expect(resolved.missingReason).toMatch(/retired/i);
		// Legacy metadata and prompt remain readable on the resolved setting.
		expect(resolved.setting?.metadata).toMatchObject({ dialogueMode: 'important', source: 'frontend_settings' });
		expect(resolved.systemPromptOverride).toBe('Old voice guidance.');
		// Active tasks and the shared GameMaster/auxiliary path still resolve normally.
		expect(resolveModelTaskFromSnapshot('narrative', settings).profile?.id).toBe('gm');
		expect(resolveModelTaskFromSnapshot('memory', settings).profile?.id).toBe('cls');
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => task.definition.id === 'dialogue')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'dialogue', profileId: 'flash', enabled: true, label: 'NPC dialogue pass (retired)' }),
		]));
		// A stale per-service save cannot rewrite or re-enable the retired task.
		expect(() => planLegacyServicePatches([{ serviceId: 'dialogue', enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		// The shared settings save can still clear the old override and drop a profile it alone referenced.
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['dialogue'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('keeps an old enabled Lore Master override readable but unable to resolve a model or strand its profile', async () => {
		const settings = snapshot({
			profiles: [profile('gm', 'gm-model'), profile('flash', 'flash-model')],
			overrides: [{ taskId: 'smallBrain', profileId: 'flash', enabled: true, parameters: { temperature: 0.3 }, systemPromptOverride: 'Old lore prompt.' }],
		});
		expect(modelTaskDefinition('smallBrain')).toMatchObject({ id: 'smallBrain', status: 'retired' });
		expect(activeModelTasks().map(task => task.id)).not.toContain('smallBrain');
		// Even with an old enabled override and a configured profile, no model request can resolve or fall back.
		const resolved = resolveModelTaskFromSnapshot('smallBrain', settings);
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.fallbacks).toEqual([]);
		expect(resolved.provenance).toMatchObject({ taskId: 'smallBrain', role: 'gameMaster', status: 'retired', enabled: false });
		expect(resolved.missingReason).toMatch(/retired/i);
		// The active control still resolves the shared GameMaster role normally.
		const active = resolveModelTaskFromSnapshot('narrative', settings);
		expect(active.profile?.id).toBe('gm');
		expect(active.generation.model).toBe('gm-model');
		expect(active.provenance).toMatchObject({ taskId: 'narrative', status: 'ready', enabled: true });
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => task.definition.id === 'smallBrain')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'smallBrain', profileId: 'flash', enabled: true, label: 'Lore Master research (retired)' }),
		]));
		// A stale per-service save cannot rewrite or re-enable the retired task.
		expect(() => planLegacyServicePatches([{ serviceId: 'smallBrain', enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		// The shared settings save can still clear the old override and drop a profile it alone referenced.
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['smallBrain'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('keeps an old enabled Name candidates override readable but unable to resolve a model or strand its profile', async () => {
		const settings = snapshot({
			profiles: [profile('gm', 'gm-model'), profile('cls', 'cls-model'), profile('flash', 'flash-model')],
			overrides: [{ taskId: 'nameGeneration', profileId: 'flash', enabled: true, parameters: { temperature: 0.9 }, systemPromptOverride: 'Old naming prompt.' }],
		});
		expect(modelTaskDefinition('nameGeneration')).toMatchObject({ id: 'nameGeneration', status: 'retired' });
		expect(activeModelTasks().map(task => task.id)).not.toContain('nameGeneration');
		// Even with an old enabled override and a configured profile, no model request can resolve or fall back.
		const resolved = resolveModelTaskFromSnapshot('nameGeneration', settings);
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.fallbacks).toEqual([]);
		expect(resolved.provenance).toMatchObject({ taskId: 'nameGeneration', role: 'gameMaster', status: 'retired', enabled: false });
		expect(resolved.missingReason).toMatch(/retired/i);
		// Active tasks and the shared GameMaster/auxiliary path still resolve normally.
		expect(resolveModelTaskFromSnapshot('narrative', settings).profile?.id).toBe('gm');
		expect(resolveModelTaskFromSnapshot('memory', settings).profile?.id).toBe('cls');
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => task.definition.id === 'nameGeneration')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'nameGeneration', profileId: 'flash', enabled: true, label: 'Name candidates (retired)' }),
		]));
		// A stale per-service save cannot rewrite or re-enable the retired helper.
		expect(() => planLegacyServicePatches([{ serviceId: 'nameGeneration', enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		// The shared settings save can still clear the old override and drop a profile it alone referenced.
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['nameGeneration'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('keeps an old Batch authoring override readable but retired, unable to resolve a model or strand its profile', async () => {
		const settings = snapshot({
			profiles: [profile('gm', 'gm-model'), profile('flash', 'flash-model')],
			roles: { gameMaster: 'gm', authoring: 'flash' },
			overrides: [{ taskId: 'batchAuthoring', profileId: 'flash', enabled: true, metadata: { batchBudget: { maxCostUsd: 5 } } }],
		});
		expect(modelTaskDefinition('batchAuthoring')).toMatchObject({ id: 'batchAuthoring', label: 'Batch authoring (retired)', status: 'retired', owner: 'retired' });
		expect(activeModelTasks().map(task => task.id)).not.toContain('batchAuthoring');
		const resolved = resolveModelTaskFromSnapshot('batchAuthoring', settings);
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.provenance).toMatchObject({ taskId: 'batchAuthoring', role: 'authoring', status: 'retired', enabled: false });
		expect(resolved.missingReason).toMatch(/retired/i);
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => task.definition.id === 'batchAuthoring')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'batchAuthoring', profileId: 'flash', enabled: true, label: 'Batch authoring (retired)' }),
		]));
		expect(() => planLegacyServicePatches([{ serviceId: 'batchAuthoring', enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['batchAuthoring'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('rejects an unknown model task instead of resolving or accepting it', () => {
		expect(() => resolveModelTaskFromSnapshot('loreMasterRemoved', snapshot())).toThrow('Unknown model task "loreMasterRemoved".');
		expect(() => planLegacyServicePatches([{ serviceId: 'loreMasterRemoved', model: 'gm-model' }], snapshot())).toThrow(/Unknown or retired/);
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ tasks: [{ taskId: 'loreMasterRemoved', profileId: null }] }),
			new Map(),
		)).toThrow('Unknown model task "loreMasterRemoved".');
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['loreMasterRemoved'] }),
			new Map(),
		)).toThrow('Unknown model task "loreMasterRemoved".');
	});

	it('never lets Decisions inherit a text model, even when enabled', () => {
		const inherited = resolveModelTaskFromSnapshot('actorDecision', snapshot({ overrides: [{ taskId: 'actorDecision', enabled: true }] }));
		expect(inherited.profile).toBeNull();
		expect(inherited.provenance).toMatchObject({ status: 'needs_configuration', enabled: true, source: 'none' });
		const textModel = resolveModelTaskFromSnapshot('actorDecision', snapshot({ roles: { gameMaster: 'gm', decisions: 'gm' }, overrides: [{ taskId: 'actorDecision', enabled: true }] }));
		expect(textModel.provenance.status).toBe('needs_configuration');
		expect(textModel.missingReason).toMatch(/^Model configuration needed: Decisions needs a supported decision model/);
		const local = resolveModelTaskFromSnapshot('actorDecision', snapshot({ profiles: [profile('gm', 'gm-model'), profile('kev', 'kev-latest')],
			roles: { gameMaster: 'gm', decisions: 'kev' }, overrides: [{ taskId: 'actorDecision', enabled: true }] }));
		expect(local.provenance.status).toBe('ready');
	});

	it('reports optional tasks as disabled by default without changing anything', () => {
		const settings = snapshot();
		for (const taskId of ['batchAuthoring', 'continuityReview', 'actorDecision', 'assistant']) {
			const resolved = resolveModelTaskFromSnapshot(taskId, settings);
			expect(resolved.profile).toBeNull();
			expect(resolved.provenance.enabled).toBe(false);
		}
		expect(settings.overrides.size).toBe(0);
	});

	it('uses an environment default only for core roles without a saved profile', () => {
		vi.stubEnv('MTHERIOS_LLM_PROVIDER', 'openai-compatible');
		vi.stubEnv('MTHERIOS_LLM_MODEL', 'env-model');
		vi.stubEnv('MTHERIOS_LLM_BASE_URL', 'http://127.0.0.1:9/v1');
		const empty = snapshot({ profiles: [], roles: {} });
		expect(resolveModelTaskFromSnapshot('memory', empty).provenance).toMatchObject({ source: 'environment', model: 'env-model', status: 'ready', profileId: null });
		expect(resolveModelTaskFromSnapshot('assistant', { ...empty, overrides: new Map([['assistant', modelTaskOverrideSchema.parse({ taskId: 'assistant', enabled: true })]]) }).provenance)
			.toMatchObject({ source: 'none', status: 'needs_configuration' });
	});

	it('reports an invalid environment default as needing configuration instead of throwing', () => {
		vi.stubEnv('MTHERIOS_LLM_PROVIDER', 'openai-compatible');
		vi.stubEnv('MTHERIOS_LLM_MODEL', 'env-model');
		vi.stubEnv('MTHERIOS_LLM_BASE_URL', 'http://127.0.0.1:9/v1');
		vi.stubEnv('MTHERIOS_LLM_MAX_TOKENS', '100000');
		const provenance = resolveModelTaskFromSnapshot('memory', snapshot({ profiles: [], roles: {} })).provenance;
		expect(provenance).toMatchObject({ source: 'none', status: 'needs_configuration' });
		expect(provenance.reason).toMatch(/server default for Summaries has an invalid environment or config-file value \(maxTokens: /);
	});

	it('names a profile that needs a key by what it runs, never by its stored name', () => {
		const stale = profile('stale', 'z-ai/glm-5.3-flash', { name: 'google/gemini-3.8-flash · openrouter · reasoning high', providerType: 'openrouter',
			baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' });
		const reason = resolveModelTaskFromSnapshot('memory', snapshot({ profiles: [profile('gm', 'gm-model'), stale], roles: { gameMaster: 'gm', summaries: 'stale' } })).provenance.reason;
		expect(reason).toMatch(/^Model configuration needed: z-ai\/glm-5\.3-flash on OpenRouter needs an API key \(env:OPENROUTER_API_KEY is not set on the server\)\./);
		expect(reason).not.toContain('gemini');
	});
});

describe('settings revision', () => {
	function fakeDb(rows: { profiles?: unknown[]; roles?: unknown[]; overrides?: unknown[] }) {
		return {
			select: () => ({
				from: async (table: unknown) => table === modelProfiles ? rows.profiles ?? [] : table === modelRoles ? rows.roles ?? [] : rows.overrides ?? [],
			}),
		} as unknown as Parameters<typeof loadModelSettings>[0];
	}

	it('ignores old classifier roles and keeps retired overrides clearable but inert', async () => {
		const settings = await loadModelSettings(fakeDb({
			profiles: [profile('old', 'old-model')], roles: [{ role: 'classifier', profileId: 'old' }],
			overrides: [{ taskId: 'classifier', profileId: 'old', enabled: true }],
		}));
		expect(settings.roles.size).toBe(0);
		expect(activeModelTasks().map(task => task.id)).not.toContain('classifier');
		expect(modelTaskDefinition('sceneHeader')?.status).toBe('retired');
		expect(modelTaskDefinition('gmToolPlanner')?.status).toBe('retired');
		expect(resolveModelTaskFromSnapshot('classifier', settings)).toMatchObject({ profile: null, provenance: { status: 'retired', enabled: false } });
		expect(() => planLegacyServicePatches([{ serviceId: 'classifier', enabled: true }], settings)).toThrow(/retired/);
		expect(() => validateModelSettingsSave(modelSettingsSaveSchema.parse({ tasks: [{ taskId: 'classifier' }] }), settings.profiles)).toThrow(/retired/);
		validateModelSettingsSave(modelSettingsSaveSchema.parse({ clearTaskIds: ['classifier'] }), settings.profiles);
	});

	it('changes when a deleted row comes back at revision 1 with other contents', async () => {
		const budget = (contextBudget: number, updatedAt: string) => ({ taskId: 'classifier', parameters: { contextBudget }, revision: 1, updatedAt });
		const before = await loadModelSettings(fakeDb({ overrides: [budget(4000, '2026-10-21T10:00:00.000Z')] }));
		const again = await loadModelSettings(fakeDb({ overrides: [budget(4000, '2026-10-21T10:00:00.000Z')] }));
		const recreated = await loadModelSettings(fakeDb({ overrides: [budget(6000, '2026-10-21T10:05:00.000Z')] }));
		expect(again.revision).toBe(before.revision);
		expect(recreated.revision).not.toBe(before.revision);
		expect(recreated.overrides.get('classifier')?.revision).toBe(1);
	});
});

describe('legacy per-service saves', () => {
	it('stores a value equal to the inherited one as inheritance, not an explicit copy', () => {
		const plan = planLegacyServicePatches([{ serviceId: 'strategicWorldBrain', providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyRef: null, model: 'gm-model', temperature: 0.45, maxTokens: 8192 }], snapshot());
		expect(plan.profiles).toEqual([]);
		expect(plan.tasks).toEqual([expect.objectContaining({ taskId: 'strategicWorldBrain', profileId: null, parameters: {} })]);
	});

	it('reassigns a role rather than editing a profile another role shares', () => {
		const plan = planLegacyServicePatches([{ serviceId: 'memory', model: 'cls-model-2' }], snapshot());
		expect(plan.profiles).toHaveLength(1);
		expect(plan.profiles[0]).toMatchObject({ model: 'cls-model-2', generation: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'high' } });
		expect(plan.roles).toEqual([expect.objectContaining({ role: 'summaries', profileId: plan.profiles[0].id })]);
		expect(plan.profiles.some(row => row.id === 'cls')).toBe(false);
	});

	it('never overwrites a legacy profile that was edited since it was created', () => {
		// A legacy writer creates a content-addressed profile for a secondary task.
		const patch = { serviceId: 'strategicWorldBrain', providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY', model: 'google/gemini-4-argon' };
		const created = planLegacyServicePatches([patch], snapshot()).profiles[0];
		expect(created.metadata).toMatchObject({ source: 'legacy_service_patch' });
		// GameMaster then uses it alone, and the Models tab edits it in place to another model.
		const edited = modelProfileSchema.parse({ ...created, model: 'z-ai/glm-5.3-pro', name: 'Narrator' });
		const later = snapshot({ profiles: [edited, profile('cls', 'cls-model')], roles: { gameMaster: created.id, summaries: 'cls' } });
		// The same legacy patch again must create a new profile, not rewrite the one GameMaster points at.
		const plan = planLegacyServicePatches([patch], later);
		expect(plan.profiles).toHaveLength(1);
		expect(plan.profiles[0]).toMatchObject({ model: 'google/gemini-4-argon' });
		expect(plan.profiles[0].id).not.toBe(created.id);
		expect(plan.tasks).toEqual([expect.objectContaining({ taskId: 'strategicWorldBrain', profileId: plan.profiles[0].id })]);
		expect(plan.roles).toEqual([]);
	});

	it('clears an override on an explicit inherit request', () => {
		const plan = planLegacyServicePatches([{ serviceId: 'strategicWorldBrain', metadata: { inherit: true } }],
			snapshot({ overrides: [{ taskId: 'strategicWorldBrain', parameters: { temperature: 0.1 } }] }));
		expect(plan.clearTaskIds).toEqual(['strategicWorldBrain']);
		expect(plan.tasks).toEqual([]);
	});
});

describe('settings view', () => {
	const viewSnapshot = () => snapshot({
		profiles: [
			profile('gm', 'z-ai/glm-5.3', { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' }),
			profile('cls', 'cls-model'),
		],
		overrides: [{ taskId: 'continuityReview', profileId: 'gm', enabled: true }, { taskId: 'characterUpdate', parameters: { temperature: 0.2 } },
			{ taskId: 'dialogue', profileId: 'gm', enabled: true, metadata: { dialogueMode: 'important' } }],
	});

	it('reports what Server default resolves to for core roles, even while they have a profile', async () => {
		vi.stubEnv('MTHERIOS_LLM_PROVIDER', 'openai-compatible');
		vi.stubEnv('MTHERIOS_LLM_MODEL', 'env-model');
		vi.stubEnv('MTHERIOS_LLM_BASE_URL', 'http://127.0.0.1:9/v1');
		const view = await describeModelSettings(viewSnapshot());
		expect(Object.keys(view.environmentDefaults).sort()).toEqual(['gameMaster', 'summaries']);
		expect(view.environmentDefaults.gameMaster).toEqual({ providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyRef: null, model: 'env-model' });
		expect(view.environmentDefaults.summaries).toMatchObject({ model: 'env-model' });
		// The role still runs its own profile.
		expect(view.tasks.find(task => task.definition.id === 'narrative')?.provenance).toMatchObject({ source: 'role', profileId: 'gm' });
	});

	it('still describes the settings when a server default value is out of range', async () => {
		vi.stubEnv('MTHERIOS_LLM_PROVIDER', 'openai-compatible');
		vi.stubEnv('MTHERIOS_LLM_MODEL', 'env-model');
		vi.stubEnv('MTHERIOS_LLM_BASE_URL', 'http://127.0.0.1:9/v1');
		vi.stubEnv('MTHERIOS_LLM_MAX_TOKENS', '100000');
		const view = await describeModelSettings(viewSnapshot());
		expect(view.environmentDefaults).toEqual({ gameMaster: null, summaries: null });
		expect(view.environmentDefaultProblems?.gameMaster).toMatch(/server default for GameMaster has an invalid environment or config-file value \(maxTokens: /);
		// Roles with their own profile are unaffected.
		expect(view.tasks.find(task => task.definition.id === 'narrative')?.provenance).toMatchObject({ source: 'role', profileId: 'gm' });
	});

	it('lists profile, catalog and config-file key references with their source, never their values', async () => {
		keys.environment = { OPENROUTER_API_KEY: 'sk-or-env' };
		keys.configFile = { OPENROUTER_API_KEY: 'sk-or-file', ANTHROPIC_API_KEY: 'sk-ant-file', CUSTOM_SAVED_KEY: 'sk-custom' };
		const view = await describeModelSettings(viewSnapshot());
		const byRef = new Map(view.keys.map(key => [key.ref, key]));
		expect(byRef.get('env:OPENROUTER_API_KEY')).toEqual({ ref: 'env:OPENROUTER_API_KEY', providerTypes: ['openrouter'], configured: true, source: 'environment', shadowedConfigValue: true });
		expect(byRef.get('env:ANTHROPIC_API_KEY')).toEqual({ ref: 'env:ANTHROPIC_API_KEY', providerTypes: ['anthropic'], configured: true, source: 'config_file', shadowedConfigValue: false });
		expect(byRef.get('env:CUSTOM_SAVED_KEY')).toEqual({ ref: 'env:CUSTOM_SAVED_KEY', providerTypes: [], configured: true, source: 'config_file', shadowedConfigValue: false });
		expect(byRef.get('env:GROQ_API_KEY')).toEqual({ ref: 'env:GROQ_API_KEY', providerTypes: ['groq'], configured: false, source: null, shadowedConfigValue: false });
		expect([...byRef.keys()].every(ref => /^env:[A-Z0-9_]+$/.test(ref))).toBe(true);
		expect(view.profiles.find(row => row.id === 'gm')?.apiKeyConfigured).toBe(true);
		const serialized = JSON.stringify(view);
		for (const value of ['sk-or-env', 'sk-or-file', 'sk-ant-file', 'sk-custom']) expect(serialized).not.toContain(value);
	});

	it('shows overrides left on retired tasks with their profile, apart from the active tasks', async () => {
		const view = await describeModelSettings(viewSnapshot());
		expect(view.retiredOverrides).toEqual([
			expect.objectContaining({ taskId: 'continuityReview', profileId: 'gm', enabled: true, label: 'Continuity audit (retired)' }),
			expect.objectContaining({ taskId: 'dialogue', profileId: 'gm', enabled: true, label: 'NPC dialogue pass (retired)' }),
		]);
		expect(view.tasks.some(task => ['continuityReview', 'dialogue'].includes(task.definition.id))).toBe(false);
		expect(view.tasks.find(task => task.definition.id === 'characterUpdate')?.override).toMatchObject({ parameters: { temperature: 0.2 } });
	});
});

describe('OpenRouter service tiers', () => {
	const OPENROUTER = { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' };
	const tiered = (tier: 'flex' | 'priority' | null) => snapshot({
		profiles: [profile('gm', 'google/gemini-4-argon', { ...OPENROUTER, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: tier } }),
			profile('cls', 'cls-model', { generation: { temperature: 0.3, maxTokens: 4096, serviceTier: 'flex' } })],
	});

	it('parses a tier as a generation setting and refuses anything else', () => {
		const base = { id: 'p', name: 'p', providerType: 'openrouter', model: 'google/gemini-4-argon' };
		expect(modelProfileSchema.parse({ ...base, generation: { serviceTier: 'flex' } }).generation.serviceTier).toBe('flex');
		expect(modelProfileSchema.parse({ ...base, generation: { serviceTier: 'priority' } }).generation.serviceTier).toBe('priority');
		expect(modelProfileSchema.parse({ ...base, generation: { serviceTier: null } }).generation.serviceTier).toBeNull();
		expect(modelProfileSchema.parse({ ...base, generation: {} }).generation).not.toHaveProperty('serviceTier');
		for (const serviceTier of ['default', 'fast', 'ultrafast', 'FLEX']) expect(modelProfileSchema.safeParse({ ...base, generation: { serviceTier } }).success).toBe(false);
		expect(modelTaskOverrideSchema.parse({ taskId: 'memory', parameters: { serviceTier: 'flex' } }).parameters).toEqual({ serviceTier: 'flex' });
		expect(modelSettingsSaveSchema.safeParse({ tasks: [{ taskId: 'memory', parameters: { serviceTier: 'slow' } }] }).success).toBe(false);
		expect(llmServiceSettingPatchSchema.parse({ serviceId: 'memory', serviceTier: 'priority' }).serviceTier).toBe('priority');
		// A task's null returns it to standard even when its profile runs flex.
		expect(mergeModelParameters({ serviceTier: 'flex' }, {}, { serviceTier: null }).serviceTier).toBeNull();
	});

	it('resolves a tier only for OpenRouter profiles, and only when one is set', () => {
		keys.environment = { OPENROUTER_API_KEY: 'sk-or-test' };
		const flex = resolveModelTaskFromSnapshot('narrative', tiered('flex'));
		expect(flex.generation).toEqual({ model: 'google/gemini-4-argon', temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: 'flex' });
		expect(flex.setting?.serviceTier).toBe('flex');
		expect(resolveModelTaskFromSnapshot('narrative', tiered('priority')).generation.serviceTier).toBe('priority');
		const standard = resolveModelTaskFromSnapshot('narrative', tiered(null));
		expect(standard.generation).not.toHaveProperty('serviceTier');
		expect(standard.setting).not.toHaveProperty('serviceTier');
		// A tier saved on another provider's profile never reaches its requests.
		expect(resolveModelTaskFromSnapshot('memory', tiered('flex')).generation).not.toHaveProperty('serviceTier');
	});

	it('lets a task override its role tier, including back to standard', () => {
		keys.environment = { OPENROUTER_API_KEY: 'sk-or-test' };
		const settings = snapshot({ profiles: [...tiered('flex').profiles.values()],
			overrides: [{ taskId: 'narrative', parameters: { serviceTier: 'priority' } }, { taskId: 'strategicWorldBrain', enabled: true }] });
		expect(resolveModelTaskFromSnapshot('narrative', settings).generation.serviceTier).toBe('priority');
		expect(resolveModelTaskFromSnapshot('strategicWorldBrain', settings).generation.serviceTier).toBe('flex');
		const standard = snapshot({ profiles: [...tiered('flex').profiles.values()],
			overrides: [{ taskId: 'strategicWorldBrain', parameters: { serviceTier: null } }] });
		expect(resolveModelTaskFromSnapshot('strategicWorldBrain', standard).generation).not.toHaveProperty('serviceTier');
		expect(resolveModelTaskFromSnapshot('strategicWorldBrain', standard).provenance.overriddenParameters).toEqual(['serviceTier']);
	});

	it('maps a legacy patch tier onto the task override and keeps standard profile identities', () => {
		const plan = planLegacyServicePatches([{ serviceId: 'strategicWorldBrain', serviceTier: 'flex' }], tiered(null));
		expect(plan.tasks).toEqual([expect.objectContaining({ taskId: 'strategicWorldBrain', parameters: { serviceTier: 'flex' } })]);
		// The same connection with and without a tier are different legacy profiles.
		const patch = { serviceId: 'strategicWorldBrain', providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY', model: 'z-ai/glm-5.3' };
		const standardId = planLegacyServicePatches([patch], tiered(null)).profiles[0].id;
		const flexPlan = planLegacyServicePatches([patch], tiered('flex'));
		expect(flexPlan.profiles[0].generation.serviceTier).toBe('flex');
		expect(flexPlan.profiles[0].id).not.toBe(standardId);
	});

	it('copies a role tier only onto another OpenRouter connection, and never reports one that cannot run', () => {
		const anthropic = planLegacyServicePatches([{ serviceId: 'narrative', providerType: 'anthropic', model: 'claude-opus-5.5' }], tiered('flex'));
		expect(anthropic.profiles).toEqual([expect.objectContaining({ providerType: 'anthropic', model: 'claude-opus-5.5' })]);
		expect(anthropic.profiles[0].generation).not.toHaveProperty('serviceTier');
		expect(anthropic.roles).toEqual([expect.objectContaining({ role: 'gameMaster', profileId: anthropic.profiles[0].id })]);
		// The summary profile is not on OpenRouter: its saved tier never runs, so the legacy list does not report it.
		expect(resolveModelTaskFromSnapshot('memory', tiered('flex')).setting).not.toHaveProperty('serviceTier');
	});

	it('refuses a tier for a task that does not run on OpenRouter, and drops one when the task moves off it', () => {
		expect(() => planLegacyServicePatches([{ serviceId: 'memory', serviceTier: 'flex' }], tiered(null))).toThrow(/OpenRouter models only/);
		expect(planLegacyServicePatches([{ serviceId: 'memory', serviceTier: null }], tiered(null)).tasks).toEqual([expect.objectContaining({ taskId: 'memory', parameters: {} })]);
		const own = snapshot({ profiles: [...tiered(null).profiles.values()], overrides: [{ taskId: 'characterUpdate', parameters: { serviceTier: 'flex', temperature: 0.2 } }] });
		const moved = planLegacyServicePatches([{ serviceId: 'characterUpdate', providerType: 'anthropic', model: 'claude-opus-5.5' }], own);
		expect(moved.tasks).toEqual([expect.objectContaining({ taskId: 'characterUpdate', profileId: moved.profiles[0].id, parameters: { temperature: 0.2 } })]);
	});

	it('never turns one task\'s own tier into the role profile\'s tier', () => {
		keys.environment = { OPENROUTER_API_KEY: 'sk-or-test' };
		const settings = snapshot({ profiles: [...tiered(null).profiles.values()], overrides: [{ taskId: 'narrative', parameters: { serviceTier: 'flex' } }] });
		const plan = planLegacyServicePatches([{ serviceId: 'narrative', ...OPENROUTER, model: 'z-ai/glm-5.3' }], settings);
		expect(plan.profiles).toEqual([expect.objectContaining({ model: 'z-ai/glm-5.3' })]);
		expect(plan.profiles[0].generation).not.toHaveProperty('serviceTier');
		expect(plan.roles).toEqual([expect.objectContaining({ role: 'gameMaster', profileId: plan.profiles[0].id })]);
		// The tier stays where it was chosen: on Narration's own override.
		expect(plan.tasks).toEqual([expect.objectContaining({ taskId: 'narrative', parameters: { serviceTier: 'flex' } })]);
		const after = snapshot({ profiles: [...settings.profiles.values(), ...plan.profiles.map(row => modelProfileSchema.parse(row))],
			roles: { gameMaster: plan.profiles[0].id, summaries: 'cls' }, overrides: plan.tasks });
		expect(resolveModelTaskFromSnapshot('narrative', after).generation.serviceTier).toBe('flex');
		expect(resolveModelTaskFromSnapshot('strategicWorldBrain', after).generation).not.toHaveProperty('serviceTier');
	});
});
