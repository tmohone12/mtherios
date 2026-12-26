import { describe, expect, it } from 'vitest';
import {
	MODEL_ROLES,
	activeModelTasks,
	modelRoleIds,
	modelTaskDefinition,
	type ModelRoleId,
	type ModelRoleSetting,
	type ModelSettingsProfileView,
	type ModelSettingsView,
	type ModelTaskOverride,
	type ModelTaskProvenance,
} from '$lib/contracts/modelTasks';
import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
import {
	ModelPlanError,
	cleanupPreview,
	contentKey,
	deriveConnections,
	effectiveTaskFallbacks,
	effectiveTaskParameters,
	inheritedTaskParameters,
	intentCarriesSecret,
	intentReplannable,
	isCustomized,
	keyRefForProvider,
	labelFor,
	modelReadiness,
	nameFor,
	otherUsers,
	planIntent,
	profileLabels,
	recommendedModels,
	renameCandidates,
	resolveProfileForContents,
	serviceTierChoices,
	taskModelOptions,
	providerHasFixedImageModels,
	providerServesPicker,
	unusedProfiles,
	usdPerMillion,
	usersOf,
	type ModelSettingsIntent,
	type ModelSettingsPlan,
	type PlanOptions,
} from './modelRolePlanner';

// ── Live-like fixture (shape of the 2026-10-21 database) ──

const GM = 'profile_09ed842e2cefc914';
const FLASH = 'profile_f7e37a673ae8809e';
const JEV = 'profile_b48d5e1c90a2f377';
const MUSE = 'profile_7d44c0ffee123456';
const NANO = 'profile_5a1b2c3d4e5f6071';
const LEGACY = 'profile_3c4d5e6f70819203';
const UI_ORPHAN = 'profile_ab12cd34ef567890';
const OPENROUTER = { providerType: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' };
const MIGRATED = { migratedFrom: 'llm_service_settings', legacyUpdatedAt: '2026-10-10T12:00:00.000Z' };

function profile(id: string, fields: Partial<ModelSettingsProfileView>): ModelSettingsProfileView {
	return {
		id, name: id, ...OPENROUTER, model: 'model', contextWindowTokens: null, capabilities: {}, generation: {}, metadata: {},
		revision: 3, updatedAt: '2026-10-20T10:00:00.000Z', apiKeyConfigured: true, ...fields,
	};
}

function override(taskId: string, fields: Partial<ModelTaskOverride> = {}): ModelTaskOverride {
	return { taskId, profileId: null, enabled: null, parameters: {}, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {}, revision: 2,
		updatedAt: '2026-10-20T10:00:00.000Z', ...fields };
}

function liveProfiles(): ModelSettingsProfileView[] {
	return [
		profile(GM, { name: 'z-ai/glm-5.3 · openrouter · reasoning low', model: 'z-ai/glm-5.3', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
			metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'narrative' } }),
		// Misnamed: the stored name says Gemini with high reasoning, the contents say GLM flash with low.
		profile(FLASH, { name: 'google/gemini-3.8-flash · openrouter · reasoning high', model: 'z-ai/glm-5.3-flash', generation: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'low' },
			metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'classifier' }, revision: 4 }),
		profile(JEV, { name: '~typesafe/jev-latest · openrouter', model: '~typesafe/jev-latest', contextWindowTokens: 32000,
			generation: { temperature: 0.5, maxTokens: 8192, reasoningEffort: 'off' }, metadata: { source: 'legacy_service_patch', firstTaskId: 'actorDecision' } }),
		profile(MUSE, { name: 'meta/muse-image · openrouter', model: 'meta/muse-image', metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'imageGeneration' } }),
		profile(NANO, { name: 'deepseek/deepseek-v4 · nanogpt · reasoning high', providerType: 'nanogpt', baseUrl: 'https://nano-gpt.com/api/v1', apiKeyRef: 'env:NANOGPT_API_KEY',
			model: 'deepseek/deepseek-v4', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'high' }, metadata: { migratedFrom: 'llm_service_settings' }, apiKeyConfigured: false }),
		profile(LEGACY, { name: 'google/gemini-3.8-flash · anthropic', providerType: 'anthropic', baseUrl: null, apiKeyRef: 'env:ANTHROPIC_API_KEY', model: 'google/gemini-3.8-flash',
			generation: { temperature: 1, maxTokens: 4096 }, metadata: { source: 'legacy_service_patch', firstTaskId: 'narrative' } }),
		profile(UI_ORPHAN, { name: 'z-ai/glm-5.2 · OpenRouter · reasoning low', model: 'z-ai/glm-5.2', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
			metadata: { source: 'settings_ui', createdFor: 'role:gameMaster' } }),
	];
}

type RoleInput = Partial<Pick<ModelRoleSetting, 'profileId' | 'fallbackProfileIds' | 'metadata'>>;

function liveRoles(): Partial<Record<ModelRoleId, RoleInput>> {
	return {
		gameMaster: { profileId: GM, metadata: { migratedFrom: 'llm_service_settings', seedTaskId: 'narrative' } },
		classifier: { profileId: FLASH },
		summaries: { profileId: FLASH },
		decisions: { profileId: JEV },
		authoring: { profileId: GM },
		image: { profileId: MUSE },
	};
}

function liveOverrides(): Record<string, ModelTaskOverride> {
	return {
		narrative: override('narrative', { parameters: { contextBudget: 12000 }, systemPromptOverride: 'You are the GameMaster of a living world.',
			metadata: { ...MIGRATED, agentBudget: { maxTokens: 1_000_000, contextTokens: 64000 } }, revision: 43 }),
		classifier: override('classifier', { parameters: { contextBudget: 12000 }, metadata: { ...MIGRATED } }),
		characterUpdate: override('characterUpdate', { profileId: FLASH, metadata: { ...MIGRATED } }),
		actorDecision: override('actorDecision', { enabled: true, parameters: { maxTokens: 8192 }, metadata: { ...MIGRATED, decisionMode: 'psychology_then_action' } }),
	};
}

function liveRetired(): ModelTaskOverride[] {
	return [override('continuityReview', { profileId: FLASH, enabled: true, metadata: { ...MIGRATED } })];
}

interface FixtureInput {
	profiles?: ModelSettingsProfileView[];
	roles?: Partial<Record<ModelRoleId, RoleInput>>;
	overrides?: Record<string, ModelTaskOverride>;
	retired?: ModelTaskOverride[];
	environment?: boolean;
}

/** A settings.models.get result with provenance computed the way the server resolves it (simplified). */
function buildView(input: FixtureInput = {}): ModelSettingsView {
	const profiles = input.profiles ?? liveProfiles();
	const roles = input.roles ?? liveRoles();
	const overrides = input.overrides ?? liveOverrides();
	const byId = new Map(profiles.map(item => [item.id, item]));
	const environment = input.environment ?? true;
	const environmentDefaults: ModelSettingsView['environmentDefaults'] = environment ? {
		gameMaster: { providerType: 'openrouter', baseUrl: null, apiKeyRef: 'env:OPENROUTER_API_KEY', model: 'z-ai/glm-5.3' },
		classifier: { providerType: 'openrouter', baseUrl: null, apiKeyRef: 'env:OPENROUTER_API_KEY', model: 'z-ai/glm-5.3-flash' },
		summaries: null,
	} : { gameMaster: null, classifier: null, summaries: null };
	return {
		revision: 'rev-live',
		profiles,
		roles: modelRoleIds.map(role => {
			const setting = roles[role];
			return { ...MODEL_ROLES[role], setting: setting ? { role, profileId: null, fallbackProfileIds: [], metadata: {}, revision: 10, ...setting } : null };
		}),
		tasks: activeModelTasks().map(definition => {
			const own = overrides[definition.id] ?? null;
			const roleProfileId = roles[definition.role]?.profileId ?? null;
			const resolved = byId.get(own?.profileId ?? roleProfileId ?? '');
			const fromEnvironment = !resolved && !MODEL_ROLES[definition.role].requiresExplicitProfile
				? environmentDefaults[definition.role as 'gameMaster' | 'classifier' | 'summaries'] : null;
			const enabled = own?.enabled ?? definition.defaultEnabled;
			const status: ModelTaskProvenance['status'] = !enabled ? 'disabled' : resolved || fromEnvironment ? 'ready' : 'needs_configuration';
			const provenance: ModelTaskProvenance = {
				taskId: definition.id,
				role: definition.role,
				source: own?.profileId && resolved ? 'task_override' : resolved ? 'role' : fromEnvironment ? 'environment' : 'none',
				profileId: resolved?.id ?? null,
				profileRevision: resolved?.revision ?? null,
				providerType: resolved?.providerType ?? fromEnvironment?.providerType ?? null,
				model: resolved?.model ?? fromEnvironment?.model ?? null,
				enabled,
				enabledSource: own?.enabled === null || own?.enabled === undefined ? 'task_default' : 'task_override',
				overriddenParameters: Object.keys(own?.parameters ?? {}).sort(),
				fallbackProfileIds: [],
				limits: { maxTokens: null, contextWindowTokens: resolved?.contextWindowTokens ?? null, maxRequests: definition.budget.maxRequests },
				settingsRevision: 'rev-live',
				status,
				reason: status === 'disabled' ? `${definition.label} is disabled.` : status === 'ready' ? null
					: `Model configuration needed: ${MODEL_ROLES[definition.role].label} has no model profile. Choose one in Settings → Models.`,
			};
			return { definition, override: own, provenance };
		}),
		environmentDefaults,
		keys: [
			{ ref: 'env:ANTHROPIC_API_KEY', providerTypes: ['anthropic'], configured: true, source: 'config_file', shadowedConfigValue: false },
			{ ref: 'env:BRIDGE_TOKEN', providerTypes: ['anthropic-proxy'], configured: false, source: null, shadowedConfigValue: false },
			{ ref: 'env:GEMINI_API_KEY', providerTypes: ['google-ai-studio'], configured: false, source: null, shadowedConfigValue: false },
			{ ref: 'env:NANOGPT_API_KEY', providerTypes: ['nanogpt'], configured: false, source: null, shadowedConfigValue: false },
			{ ref: 'env:OPENROUTER_API_KEY', providerTypes: ['openrouter'], configured: true, source: 'config_file', shadowedConfigValue: false },
		],
		retiredOverrides: (input.retired ?? liveRetired()).map(row => ({ ...row, label: modelTaskDefinition(row.taskId)?.label ?? row.taskId })),
	};
}

function ids(): PlanOptions {
	let next = 0;
	return { newProfileId: () => `profile_new${++next}` };
}

function plan(view: ModelSettingsView, intent: ModelSettingsIntent): ModelSettingsPlan {
	const result = planIntent(view, intent, ids());
	if (!result) throw new Error('Expected a plan.');
	return result;
}

function taskRow(result: ModelSettingsPlan, taskId: string) {
	return result.tasks?.find(row => row.taskId === taskId);
}

function roleRow(result: ModelSettingsPlan, role: ModelRoleId) {
	return result.roles?.find(row => row.role === role);
}

const live = buildView();

describe('model role planner: picking a model', () => {
	it('copies a shared configuration for GameMaster and leaves Authoring on 09ed', () => {
		const result = plan(live, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: 'z-ai/glm-5.3-pro' });
		expect(result.profiles).toEqual([{
			id: 'profile_new1',
			name: 'z-ai/glm-5.3-pro · OpenRouter · reasoning low',
			...OPENROUTER,
			model: 'z-ai/glm-5.3-pro',
			contextWindowTokens: null,
			generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
			capabilities: {},
			metadata: { source: 'settings_ui', createdFor: 'role:gameMaster' },
		}]);
		// Fallbacks and metadata are kept; only the profile changes.
		expect(result.roles).toEqual([{ role: 'gameMaster', profileId: 'profile_new1', fallbackProfileIds: [], metadata: { migratedFrom: 'llm_service_settings', seedTaskId: 'narrative' } }]);
		expect(roleRow(result, 'authoring')).toBeUndefined();
		expect(result.deleteProfileIds).toBeUndefined();
		expect(result.tasks).toBeUndefined();
	});

	it('reuses a configuration with equal contents instead of creating one', () => {
		const result = plan(live, { kind: 'roleModel', role: 'gameMaster', connection: { ...OPENROUTER, baseUrl: null }, model: 'z-ai/glm-5.2' });
		expect(result.profiles).toBeUndefined();
		expect(roleRow(result, 'gameMaster')?.profileId).toBe(UI_ORPHAN);
		// A blank, the catalog URL and a trailing slash are the same endpoint.
		const base = { providerType: 'openrouter', apiKeyRef: 'env:OPENROUTER_API_KEY', model: 'm', contextWindowTokens: null, generation: { temperature: 1, maxTokens: 512 } };
		expect(contentKey({ ...base, baseUrl: null })).toBe(contentKey({ ...base, baseUrl: 'https://openrouter.ai/api/v1/' }));
		expect(contentKey({ ...base, baseUrl: null, apiKeyRef: 'OPENROUTER_API_KEY' })).toBe(contentKey({ ...base, baseUrl: null }));
	});

	it('edits a configuration in place when only this job uses it', () => {
		const result = plan(live, { kind: 'roleModel', role: 'image', connection: OPENROUTER, model: 'google/gemini-2.5-flash-image' });
		expect(result.roles).toBeUndefined();
		expect(result.profiles).toEqual([expect.objectContaining({
			id: MUSE, model: 'google/gemini-2.5-flash-image', name: 'google/gemini-2.5-flash-image · OpenRouter',
			generation: { temperature: 0.7, maxTokens: 1024 }, metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'imageGeneration' },
		})]);
	});

	it('returns the row\'s primary task to the row and keeps its other fields', () => {
		const overrides = liveOverrides();
		overrides.narrative = { ...overrides.narrative, profileId: FLASH };
		const view = buildView({ overrides });
		const result = plan(view, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: 'z-ai/glm-5.3-pro' });
		expect(taskRow(result, 'narrative')).toEqual({
			taskId: 'narrative', profileId: null, enabled: null, parameters: { contextBudget: 12000 }, systemPromptOverride: 'You are the GameMaster of a living world.',
			fallbackProfileIds: [], budget: {}, metadata: { ...MIGRATED, agentBudget: { maxTokens: 1_000_000, contextTokens: 64000 } },
		});
	});

	it('gives Decisions the catalog context window and reasoning off', () => {
		const roles = liveRoles();
		delete roles.decisions;
		const view = buildView({ roles, profiles: liveProfiles().filter(item => item.id !== JEV) });
		const clef = plan(view, { kind: 'roleModel', role: 'decisions', connection: { providerType: 'nanogpt', baseUrl: null, apiKeyRef: 'env:NANOGPT_API_KEY' }, model: 'cloudflare/clef' });
		expect(clef.profiles?.[0]).toMatchObject({ providerType: 'nanogpt', baseUrl: 'https://nano-gpt.com/api/v1', model: 'cloudflare/clef', contextWindowTokens: 1800,
			generation: { temperature: 0.5, maxTokens: 8192, reasoningEffort: 'off' } });
		const kev = plan(view, { kind: 'roleModel', role: 'decisions', connection: { providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:8008/v1', apiKeyRef: null }, model: 'kev-latest' });
		expect(kev.profiles?.[0]).toMatchObject({ providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:8008/v1', apiKeyRef: null, model: 'kev-latest', contextWindowTokens: 32000 });
		expect(roleRow(kev, 'decisions')?.profileId).toBe('profile_new1');
	});

	it('writes the role without a profile for Server default and refuses it for explicit roles', () => {
		const result = plan(live, { kind: 'roleServerDefault', role: 'classifier' });
		expect(result.roles).toEqual([{ role: 'classifier', profileId: null, fallbackProfileIds: [], metadata: {} }]);
		expect(() => planIntent(live, { kind: 'roleServerDefault', role: 'decisions' as never })).toThrow(ModelPlanError);
	});

	it('refuses a connection the server cannot call and an empty model', () => {
		expect(() => planIntent(live, { kind: 'roleModel', role: 'gameMaster', connection: { providerType: 'kimi', baseUrl: null, apiKeyRef: 'env:KIMI_API_KEY' }, model: 'kimi-latest' }))
			.toThrow(/relative URL/);
		expect(() => planIntent(live, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: '  ' })).toThrow('Choose a model.');
	});

	it('changes nothing when the same model is picked again', () => {
		expect(planIntent(live, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: 'z-ai/glm-5.3' })).toBeNull();
	});
});

describe('model role planner: drawer edits', () => {
	it('edits 09ed in place for "Everything using it"', () => {
		const result = plan(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 0.9 }, applyTo: 'all' });
		expect(result.roles).toBeUndefined();
		expect(result.profiles).toEqual([{
			id: GM, name: 'z-ai/glm-5.3 · OpenRouter · reasoning low', ...OPENROUTER, model: 'z-ai/glm-5.3', contextWindowTokens: null,
			capabilities: {}, generation: { temperature: 0.9, maxTokens: 8192, reasoningEffort: 'low' }, metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'narrative' },
		}]);
	});

	it('copies 09ed for "Only this job" and re-points only GameMaster', () => {
		const result = plan(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { reasoningEffort: 'high' } });
		expect(result.profiles).toEqual([expect.objectContaining({ id: 'profile_new1', name: 'z-ai/glm-5.3 · OpenRouter · reasoning high', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'high' } })]);
		expect(result.roles?.map(row => [row.role, row.profileId])).toEqual([['gameMaster', 'profile_new1']]);
		expect(otherUsers(live, GM, { kind: 'role', id: 'gameMaster' }).map(user => user.label)).toEqual(['Authoring']);
	});

	it('never edits f7e37 in place for one job while a retired override still uses it', () => {
		const roles = liveRoles();
		roles.classifier = { profileId: GM };
		const overrides = liveOverrides();
		for (const taskId of ['characterUpdate']) overrides[taskId] = { ...overrides[taskId], profileId: null };
		const withLeftover = buildView({ roles, overrides });
		expect(usersOf(withLeftover, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(['role:summaries', 'retiredTask:continuityReview']);
		const copied = plan(withLeftover, { kind: 'roleGeneration', role: 'summaries', patch: { temperature: 0.4 } });
		expect(roleRow(copied, 'summaries')?.profileId).toBe('profile_new1');
		expect(copied.profiles?.map(row => row.id)).toEqual(['profile_new1']);
		// Without the leftover, Summaries is the only user and the edit is in place.
		const inPlace = plan(buildView({ roles, overrides, retired: [] }), { kind: 'roleGeneration', role: 'summaries', patch: { temperature: 0.4 } });
		expect(inPlace.roles).toBeUndefined();
		expect(inPlace.profiles?.map(row => row.id)).toEqual([FLASH]);
	});

	it('patches the context window column and validates values before sending', () => {
		const result = plan(live, { kind: 'roleGeneration', role: 'image', patch: { contextWindowTokens: 200000 } });
		expect(result.profiles?.[0]).toMatchObject({ id: MUSE, contextWindowTokens: 200000 });
		expect(() => planIntent(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 3 } })).toThrow('Temperature must be between 0 and 2.');
		expect(() => planIntent(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { maxTokens: 64 } })).toThrow(/128 to 65,536/);
		expect(planIntent(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 0.8 } })).toBeNull();
	});

	it('refuses a drawer edit while the role has no configuration', () => {
		const roles = liveRoles();
		delete roles.gameMaster;
		expect(() => planIntent(buildView({ roles }), { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 0.5 } })).toThrow(/Pick a model/);
	});

	it('"Follow row" removes one key or the own model, never contextBudget', () => {
		const overrides = liveOverrides();
		overrides.narrative = { ...overrides.narrative, profileId: FLASH, parameters: { temperature: 0.7, contextBudget: 12000 } };
		const view = buildView({ overrides });
		expect(taskRow(plan(view, { kind: 'followRow', taskId: 'narrative', key: 'temperature' }), 'narrative')).toMatchObject({ profileId: FLASH, parameters: { contextBudget: 12000 } });
		expect(taskRow(plan(view, { kind: 'followRow', taskId: 'narrative', key: 'model' }), 'narrative')).toMatchObject({ profileId: null, parameters: { temperature: 0.7, contextBudget: 12000 } });
		expect(planIntent(view, { kind: 'followRow', taskId: 'narrative', key: 'contextBudget' as never })).toBeNull();
	});

	it('merges decisionMode and floorMode, keeping migration metadata and the 8192 parameter', () => {
		const result = plan(live, { kind: 'decisionsMetadata', floorMode: 'shadow' });
		expect(result.tasks).toEqual([{
			taskId: 'actorDecision', profileId: null, enabled: true, parameters: { maxTokens: 8192 }, systemPromptOverride: null, fallbackProfileIds: [], budget: {},
			metadata: { ...MIGRATED, decisionMode: 'psychology_then_action', floorMode: 'shadow' },
		}]);
		expect(taskRow(plan(live, { kind: 'decisionsMetadata', decisionMode: 'action' }), 'actorDecision')?.metadata).toEqual({ ...MIGRATED, decisionMode: 'action' });
		expect(() => planIntent(live, { kind: 'decisionsMetadata', floorMode: 'sometimes' as never })).toThrow(ModelPlanError);
	});

	it('keeps the batch pricing intent and readiness warning out of the retired task', () => {
		// Batch authoring and its spend-ceiling controls are retired; global planning still works.
		expect(() => plan(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 0.9 }, applyTo: 'all' })).not.toThrow(/retired/);
		expect(live.tasks.some(task => task.definition.id === 'batchAuthoring')).toBe(false);
	});

	it('edits agent run limits, keeping unknown keys and refusing non-positive values', () => {
		const result = plan(live, { kind: 'agentBudget', taskId: 'narrative', values: { maxToolCalls: 24, maxCostUsd: 0.5, maxTokens: null } });
		expect(taskRow(result, 'narrative')?.metadata).toEqual({ ...MIGRATED, agentBudget: { contextTokens: 64000, maxToolCalls: 24, maxCostUsd: 0.5 } });
		expect(taskRow(result, 'narrative')?.systemPromptOverride).toBe('You are the GameMaster of a living world.');
		expect(() => planIntent(live, { kind: 'agentBudget', taskId: 'narrative', values: { maxRequests: 0 } })).toThrow(/more than 0/);
		expect(() => planIntent(live, { kind: 'agentBudget', taskId: 'narrative', values: { timeoutMs: -5 } })).toThrow(ModelPlanError);
		expect(() => planIntent(live, { kind: 'agentBudget', taskId: 'narrative', values: { maxToolCalls: 1.5 } })).toThrow(/whole number/);
		const overrides = liveOverrides();
		overrides.assistant = override('assistant', { metadata: { agentBudget: { maxRequests: 4 } } });
		expect(taskRow(plan(buildView({ overrides }), { kind: 'agentBudget', taskId: 'assistant', values: { maxRequests: null } }), 'assistant')?.metadata).toEqual({});
	});
});

describe('model role planner: switches and task edits', () => {
	it('stores enabled as null when it equals the default', () => {
		expect(taskRow(plan(live, { kind: 'roleEnabled', role: 'decisions', enabled: false }), 'actorDecision')).toMatchObject({ enabled: null, parameters: { maxTokens: 8192 } });
		expect(() => planIntent(live, { kind: 'roleEnabled', role: 'image', enabled: true })).toThrow(/retired/);
		expect(live.tasks.some(task => ['imageGeneration', 'sceneImagePrompt'].includes(task.definition.id))).toBe(false);
		const overrides = liveOverrides();
		overrides.characterUpdate = override('characterUpdate', { profileId: FLASH, enabled: false, metadata: { ...MIGRATED } });
		expect(taskRow(plan(buildView({ overrides }), { kind: 'taskOverride', taskId: 'characterUpdate', patch: { enabled: true } }), 'characterUpdate')).toMatchObject({ enabled: null, profileId: FLASH });
		expect(() => planIntent(live, { kind: 'taskOverride', taskId: 'narrative', patch: { enabled: false } })).toThrow(/required/);
	});

	it('removes a parameter equal to the inherited value', () => {
		// characterUpdate runs f7e37 with its own built-in temperature 0.2 and max tokens 4096.
		const result = plan(live, { kind: 'taskOverride', taskId: 'characterUpdate', patch: { parameters: { temperature: 0.2, maxTokens: 3000 } } });
		expect(taskRow(result, 'characterUpdate')?.parameters).toEqual({ maxTokens: 3000 });
		const overrides = liveOverrides();
		overrides.classifier = override('classifier', { parameters: { temperature: 0.6 } });
		const back = plan(buildView({ overrides }), { kind: 'taskOverride', taskId: 'classifier', patch: { parameters: { temperature: 0.3 }, maxRequests: 2 } });
		// The override became empty, which the server deletes.
		expect(taskRow(back, 'classifier')).toEqual({ taskId: 'classifier', profileId: null, enabled: null, parameters: {}, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {} });
		expect(planIntent(live, { kind: 'taskOverride', taskId: 'classifier', patch: { parameters: { temperature: 0.3 } } })).toBeNull();
		expect(taskRow(plan(live, { kind: 'taskOverride', taskId: 'classifier', patch: { maxRequests: 5, metadata: { note: 'x' } } }), 'classifier'))
			.toMatchObject({ budget: { maxRequests: 5 }, metadata: { note: 'x' } });
	});

	it('resets a task but keeps its prompt, metadata and scene budget', () => {
		const overrides = liveOverrides();
		overrides.narrative = { ...overrides.narrative, profileId: FLASH, parameters: { temperature: 0.7, contextBudget: 12000 }, fallbackProfileIds: [GM], budget: { maxRequests: 5 } };
		overrides.assistant = override('assistant', { enabled: true, parameters: { maxTokens: 3000 }, systemPromptOverride: 'Fix the prose.', metadata: { ...MIGRATED, note: 'keep' } });
		const view = buildView({ overrides });
		expect(taskRow(plan(view, { kind: 'resetTask', taskId: 'narrative' }), 'narrative')).toEqual({
			taskId: 'narrative', profileId: null, enabled: null, parameters: { contextBudget: 12000 }, systemPromptOverride: 'You are the GameMaster of a living world.',
			fallbackProfileIds: [], budget: {}, metadata: { ...MIGRATED, agentBudget: { maxTokens: 1_000_000, contextTokens: 64000 } },
		});
		expect(taskRow(plan(view, { kind: 'resetTask', taskId: 'assistant' }), 'assistant')).toEqual({
			taskId: 'assistant', profileId: null, enabled: null, parameters: {}, systemPromptOverride: 'Fix the prose.', fallbackProfileIds: [], budget: {},
			metadata: { ...MIGRATED, note: 'keep' },
		});
		const result = plan(view, { kind: 'resetTask', taskId: 'assistant' });
		expect(result.clearTaskIds).toBeUndefined();
		expect(planIntent(live, { kind: 'resetTask', taskId: 'sceneHeader' })).toBeNull();
	});

	it('points a task at a configuration, back at its role, or at a new one', () => {
		expect(taskRow(plan(live, { kind: 'taskProfile', taskId: 'sceneHeader', profileId: GM }), 'sceneHeader')).toMatchObject({ profileId: GM });
		expect(taskRow(plan(live, { kind: 'taskProfile', taskId: 'characterUpdate', profileId: null }), 'characterUpdate')).toMatchObject({ profileId: null, metadata: { ...MIGRATED } });
		expect(() => planIntent(live, { kind: 'taskProfile', taskId: 'sceneHeader', profileId: 'profile_gone' })).toThrow(ModelPlanError);
		const chosen = plan(live, { kind: 'taskModel', taskId: 'assistant', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' });
		expect(chosen.profiles).toEqual([expect.objectContaining({ id: 'profile_new1', model: 'x-ai/grok-4.1-fast', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
			metadata: { source: 'settings_ui', createdFor: 'task:assistant' } })]);
		expect(taskRow(chosen, 'assistant')).toMatchObject({ profileId: 'profile_new1' });
	});

	it('auto-deletes a settings_ui configuration a change leaves unused, never a migration or legacy one', () => {
		const roles = liveRoles();
		roles.gameMaster = { profileId: UI_ORPHAN };
		const fromUi = plan(buildView({ roles }), { kind: 'roleServerDefault', role: 'gameMaster' });
		expect(fromUi.deleteProfileIds).toEqual([UI_ORPHAN]);
		// 09ed (migration) left unused by GameMaster and Authoring stays.
		const migrationRoles = liveRoles();
		migrationRoles.authoring = { profileId: FLASH };
		expect(plan(buildView({ roles: migrationRoles }), { kind: 'roleServerDefault', role: 'gameMaster' }).deleteProfileIds).toBeUndefined();
		// b48d (legacy_service_patch) left unused by Decisions stays.
		expect(plan(live, { kind: 'clearRoleModel', role: 'decisions' }).deleteProfileIds).toBeUndefined();
		// A nicknamed settings_ui configuration stays too.
		const nicknamed = liveProfiles().map(item => item.id === UI_ORPHAN ? { ...item, name: 'Fast GM', metadata: { ...item.metadata, customName: true } } : item);
		expect(plan(buildView({ roles, profiles: nicknamed }), { kind: 'roleServerDefault', role: 'gameMaster' }).deleteProfileIds).toBeUndefined();
	});

	it('can clear an old image profile without recreating its retired job', () => {
		const result = plan(live, { kind: 'clearRoleModel', role: 'image' });
		expect(result.roles).toEqual([{ role: 'image', profileId: null, fallbackProfileIds: [], metadata: {} }]);
		expect(result.tasks ?? []).toEqual([]);
		const decisions = plan(live, { kind: 'clearRoleModel', role: 'decisions' });
		expect(taskRow(decisions, 'actorDecision')).toMatchObject({ enabled: null, metadata: { decisionMode: 'psychology_then_action' } });
	});
});

describe('model role planner: fallbacks, connections and saved configurations', () => {
	it('saves ordered backups for roles and tasks and adds one from the picker', () => {
		expect(roleRow(plan(live, { kind: 'fallbacks', target: { kind: 'role', id: 'summaries' }, profileIds: [GM, GM, UI_ORPHAN] }), 'summaries'))
			.toEqual({ role: 'summaries', profileId: FLASH, fallbackProfileIds: [GM, UI_ORPHAN], metadata: {} });
		expect(taskRow(plan(live, { kind: 'fallbacks', target: { kind: 'task', id: 'memory' }, profileIds: [GM] }), 'memory')).toMatchObject({ fallbackProfileIds: [GM] });
		expect(() => planIntent(live, { kind: 'fallbacks', target: { kind: 'role', id: 'summaries' }, profileIds: ['profile_gone'] })).toThrow(ModelPlanError);
		const added = plan(live, { kind: 'addFallback', target: { kind: 'role', id: 'gameMaster' }, connection: OPENROUTER, model: 'z-ai/glm-5.2' });
		expect(added.profiles).toBeUndefined();
		expect(roleRow(added, 'gameMaster')?.fallbackProfileIds).toEqual([UI_ORPHAN]);
	});

	it('moves and removes one backup relative to the list as it is at save time', () => {
		const target = { kind: 'role', id: 'summaries' } as const;
		const roles = liveRoles();
		// Another device added NANO after this one loaded [GM, UI_ORPHAN].
		roles.summaries = { profileId: FLASH, fallbackProfileIds: [GM, UI_ORPHAN, NANO] };
		const fresh = buildView({ roles });
		expect(roleRow(plan(fresh, { kind: 'removeFallback', target, profileId: UI_ORPHAN }), 'summaries')?.fallbackProfileIds).toEqual([GM, NANO]);
		expect(roleRow(plan(fresh, { kind: 'moveFallback', target, profileId: NANO, offset: -1 }), 'summaries')?.fallbackProfileIds).toEqual([GM, NANO, UI_ORPHAN]);
		expect(planIntent(fresh, { kind: 'moveFallback', target, profileId: GM, offset: -1 })).toBeNull();
		expect(planIntent(fresh, { kind: 'removeFallback', target, profileId: 'profile_gone' })).toBeNull();
		// Relative intents may be re-planned after a conflict; a whole list may not.
		expect(intentReplannable({ kind: 'removeFallback', target, profileId: UI_ORPHAN })).toBe(true);
		expect(intentReplannable({ kind: 'fallbacks', target, profileIds: [GM] })).toBe(false);
	});

	it('shows a task its role backups and starts its own list from them', () => {
		const roles = liveRoles();
		roles.summaries = { profileId: FLASH, fallbackProfileIds: [GM] };
		const view = buildView({ roles });
		expect(effectiveTaskFallbacks(view, 'memory')).toEqual({ profileIds: [GM], inheritedFrom: 'summaries' });
		const added = plan(view, { kind: 'addFallback', target: { kind: 'task', id: 'memory' }, connection: OPENROUTER, model: 'z-ai/glm-5.2' });
		expect(taskRow(added, 'memory')?.fallbackProfileIds).toEqual([GM, 'profile_new1']);
		// Adding a backup the task already inherits changes nothing.
		roles.summaries = { profileId: FLASH, fallbackProfileIds: [FLASH] };
		expect(planIntent(buildView({ roles }), { kind: 'addFallback', target: { kind: 'task', id: 'memory' }, connection: OPENROUTER, model: 'z-ai/glm-5.3-flash' })).toBeNull();
		roles.summaries = { profileId: FLASH, fallbackProfileIds: [GM] };
		const overrides = liveOverrides();
		overrides.memory = override('memory', { fallbackProfileIds: [UI_ORPHAN] });
		expect(effectiveTaskFallbacks(buildView({ roles, overrides }), 'memory')).toEqual({ profileIds: [UI_ORPHAN], inheritedFrom: null });
	});

	it('moves a whole connection in place, regenerating names', () => {
		const result = plan(live, { kind: 'connectionEdit', connection: OPENROUTER, baseUrl: 'https://router.example.com/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY' });
		expect(result.profiles?.map(row => row.id).sort()).toEqual([GM, FLASH, JEV, MUSE, UI_ORPHAN].sort());
		expect(result.profiles?.find(row => row.id === FLASH)).toMatchObject({ baseUrl: 'https://router.example.com/api/v1', name: 'z-ai/glm-5.3-flash · OpenRouter · router.example.com · reasoning low' });
		expect(result.roles).toBeUndefined();
		expect(() => planIntent(live, { kind: 'connectionEdit', connection: OPENROUTER, baseUrl: 'ftp://router.example.com', apiKeyRef: null })).toThrow(/http/);
		expect(() => planIntent(live, { kind: 'connectionEdit', connection: OPENROUTER, baseUrl: null, apiKeyRef: 'env:sk-or-v1-abc' })).toThrow(/looks like a key/);
	});

	it('removes unused configurations and clears retired leftovers that reference only them', () => {
		const result = plan(live, { kind: 'cleanup', profileIds: [NANO, LEGACY, UI_ORPHAN, FLASH, GM] });
		expect(result.deleteProfileIds).toEqual([NANO, LEGACY, UI_ORPHAN]);
		expect(result.clearTaskIds).toBeUndefined();
		const roles = liveRoles();
		roles.classifier = { profileId: GM };
		roles.summaries = { profileId: GM };
		const overrides = liveOverrides();
		for (const taskId of ['characterUpdate']) overrides[taskId] = { ...overrides[taskId], profileId: null };
		const onlyRetired = buildView({ roles, overrides });
		expect(unusedProfiles(onlyRetired).find(item => item.profile.id === FLASH)).toMatchObject({ retiredUsers: ['Continuity audit (retired)'],
			storedName: 'google/gemini-3.8-flash · openrouter · reasoning high', source: 'migration' });
		const cleared = plan(onlyRetired, { kind: 'cleanup', profileIds: [FLASH] });
		expect(cleared).toEqual({ clearTaskIds: ['continuityReview'], deleteProfileIds: [FLASH] });
		// A leftover that also references a kept configuration keeps its profiles.
		const mixed = buildView({ roles, overrides, retired: [override('continuityReview', { profileId: FLASH, fallbackProfileIds: [NANO] })] });
		expect(planIntent(mixed, { kind: 'cleanup', profileIds: [FLASH] })).toBeNull();
		expect(plan(mixed, { kind: 'cleanup', profileIds: [FLASH, NANO] })).toEqual({ clearTaskIds: ['continuityReview'], deleteProfileIds: [FLASH, NANO] });
	});

	it('marks a configuration a retired leftover holds and previews what removal keeps', () => {
		// The leftover also references FLASH, which jobs use, so it is never cleared and keeps NANO.
		const held = buildView({ retired: [override('continuityReview', { profileId: FLASH, fallbackProfileIds: [NANO] })] });
		expect(unusedProfiles(held).find(item => item.profile.id === NANO)?.heldBy).toEqual(['Continuity audit (retired)']);
		expect(unusedProfiles(held).find(item => item.profile.id === UI_ORPHAN)?.heldBy).toEqual([]);
		const preview = cleanupPreview(held, [NANO, UI_ORPHAN]);
		expect(preview.removed).toEqual([UI_ORPHAN]);
		expect(preview.kept).toEqual([{ profileId: NANO, reason: expect.stringContaining('retired Continuity audit (retired) leftover') }]);
		expect(plan(held, { kind: 'cleanup', profileIds: [NANO, UI_ORPHAN] })).toEqual({ deleteProfileIds: [UI_ORPHAN] });
	});

	it('clears a retired leftover on request', () => {
		expect(plan(live, { kind: 'clearLeftover', taskId: 'continuityReview' })).toEqual({ clearTaskIds: ['continuityReview'] });
		expect(() => planIntent(live, { kind: 'clearLeftover', taskId: 'narrative' })).toThrow(/Reset task/);
	});

	it('renames from contents and sets or clears a nickname', () => {
		expect(renameCandidates(live).map(item => item.id)).toEqual(expect.arrayContaining([GM, FLASH, LEGACY]));
		const renamed = plan(live, { kind: 'rename', profileIds: [FLASH] });
		expect(renamed.profiles).toEqual([{
			id: FLASH, name: 'z-ai/glm-5.3-flash · OpenRouter · reasoning low', ...OPENROUTER, model: 'z-ai/glm-5.3-flash', contextWindowTokens: null, capabilities: {},
			generation: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'low' }, metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'classifier' },
		}]);
		const nicknamed = plan(live, { kind: 'nickname', profileId: GM, nickname: '  House GM  ' });
		expect(nicknamed.profiles?.[0]).toMatchObject({ id: GM, name: 'House GM', metadata: { customName: true } });
		const withNickname = buildView({ profiles: liveProfiles().map(item => item.id === GM ? { ...item, name: 'House GM', metadata: { ...item.metadata, customName: true } } : item) });
		expect(labelFor(withNickname, GM)).toBe('House GM — z-ai/glm-5.3 · OpenRouter · reasoning low');
		const cleared = plan(withNickname, { kind: 'nickname', profileId: GM, nickname: '' });
		expect(cleared.profiles?.[0]).toMatchObject({ name: 'z-ai/glm-5.3 · OpenRouter · reasoning low', metadata: { migratedFrom: 'llm_service_settings', firstTaskId: 'narrative' } });
		expect(cleared.profiles?.[0].metadata).not.toHaveProperty('customName');
	});

	it('assigns recommended models only to roles that are not ready, sharing equal configurations', () => {
		const empty = buildView({ profiles: [], roles: {}, overrides: {}, retired: [], environment: false });
		const result = plan(empty, { kind: 'recommendedRoles', connection: { providerType: 'openrouter', baseUrl: null, apiKeyRef: 'env:OPENROUTER_API_KEY' },
			models: recommendedModels('openrouter') as Record<'gameMaster' | 'classifier' | 'summaries', string> });
		expect(result.profiles?.map(row => [row.model, row.generation])).toEqual([
			['z-ai/glm-5', { temperature: 1, maxTokens: 8192, reasoningEffort: 'high' }],
			['x-ai/grok-4.1-fast', { temperature: 0.5, maxTokens: 8192, reasoningEffort: 'high' }],
		]);
		expect(result.roles?.map(row => [row.role, row.profileId])).toEqual([['gameMaster', 'profile_new1'], ['classifier', 'profile_new2'], ['summaries', 'profile_new2']]);
		expect(planIntent(live, { kind: 'recommendedRoles', connection: OPENROUTER, models: { gameMaster: 'z-ai/glm-5', classifier: 'x', summaries: 'y' } })).toBeNull();
		const first = PROVIDERS.anthropic.fallbackModels[0];
		expect(recommendedModels('anthropic')).toEqual({ gameMaster: first, classifier: first, summaries: first });
	});

	it('gives every created or edited configuration a temperature and max tokens, and strips view-only fields', () => {
		const plans = [
			plan(live, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: 'a/new-model' }),
			plan(live, { kind: 'roleModel', role: 'image', connection: OPENROUTER, model: 'b/image-model' }),
			plan(live, { kind: 'taskModel', taskId: 'sceneHeader', connection: { providerType: 'openai', baseUrl: null, apiKeyRef: 'env:OPENAI_API_KEY' }, model: 'example-text-model' }),
			plan(live, { kind: 'addFallback', target: { kind: 'task', id: 'memory' }, connection: OPENROUTER, model: 'c/backup' }),
			plan(live, { kind: 'roleGeneration', role: 'image', patch: { contextWindowTokens: 4096 } }),
		];
		const rows = plans.flatMap(result => result.profiles ?? []);
		expect(rows.length).toBe(5);
		for (const row of rows) {
			expect(typeof row.generation.temperature).toBe('number');
			expect(typeof row.generation.maxTokens).toBe('number');
			expect(row).not.toHaveProperty('revision');
			expect(row).not.toHaveProperty('updatedAt');
			expect(row).not.toHaveProperty('apiKeyConfigured');
			expect(row.generation).not.toHaveProperty('contextBudget');
		}
		for (const row of plans.flatMap(result => result.tasks ?? [])) {
			expect(row).not.toHaveProperty('revision');
			expect(row).not.toHaveProperty('label');
		}
	});

	it('attaches keys to a plan and marks the intent as carrying a secret', () => {
		const intent: ModelSettingsIntent = { kind: 'roleEnabled', role: 'decisions', enabled: true, secrets: [{ ref: 'env:OPENAI_API_KEY', value: 'sk-test' }] };
		expect(planIntent(live, intent)).toEqual({ secrets: [{ ref: 'env:OPENAI_API_KEY', value: 'sk-test' }] });
		expect(intentCarriesSecret(intent)).toBe(true);
		expect(intentCarriesSecret({ kind: 'roleEnabled', role: 'decisions', enabled: true })).toBe(false);
	});

	it('resolves contents to reuse, edit or create', () => {
		const contents = { ...OPENROUTER, model: 'z-ai/glm-5.2', contextWindowTokens: null, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' } };
		expect(resolveProfileForContents(live, { kind: 'role', id: 'authoring' }, contents)).toEqual({ profileId: UI_ORPHAN, action: 'reuse', profile: null });
		expect(resolveProfileForContents(live, { kind: 'role', id: 'image' }, { ...contents, model: 'm/x' })).toMatchObject({ profileId: MUSE, action: 'edit' });
		expect(resolveProfileForContents(live, { kind: 'role', id: 'authoring' }, { ...contents, model: 'm/x' }, 'owner', ids()))
			.toMatchObject({ profileId: 'profile_new1', action: 'create', profile: { metadata: { source: 'settings_ui', createdFor: 'role:authoring' } } });
	});
});

describe('model role planner: names, labels and derived views', () => {
	it('names and labels configurations from contents, never the stored name', () => {
		expect(labelFor(live, FLASH)).toBe('z-ai/glm-5.3-flash · OpenRouter · reasoning low');
		expect(labelFor(live, JEV)).toBe('~typesafe/jev-latest · OpenRouter');
		expect(labelFor(live, NANO)).toBe('deepseek/deepseek-v4 · NanoGPT · reasoning high · no key');
		expect(nameFor({ providerType: 'ollama', baseUrl: 'http://192.168.1.20:11434/v1', model: 'qwen3:8b', generation: { reasoningEffort: 'off' } }))
			.toBe('qwen3:8b · Ollama · 192.168.1.20:11434');
		expect(nameFor({ providerType: 'openrouter', baseUrl: null, model: 'x'.repeat(200), generation: {} })).toHaveLength(160);
	});

	it('adds an id suffix to labels that collide', () => {
		const twin = profile('profile_09ed000011112222', { model: 'z-ai/glm-5.3', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' } });
		const view = buildView({ profiles: [...liveProfiles(), twin] });
		const labels = profileLabels(view);
		expect(labels.get(GM)).toBe('z-ai/glm-5.3 · OpenRouter · reasoning low · #09ed842e');
		expect(labels.get(twin.id)).toBe('z-ai/glm-5.3 · OpenRouter · reasoning low · #09ed0000');
		expect(labels.get(FLASH)).toBe('z-ai/glm-5.3-flash · OpenRouter · reasoning low');
	});

	it('ignores migration bookkeeping when deciding whether a task is customized', () => {
		expect(isCustomized(override('memory', { metadata: { ...MIGRATED } }))).toBe(false);
		expect(isCustomized(null)).toBe(false);
		expect(isCustomized(override('assistant', { metadata: { ...MIGRATED, note: 'keep' } }))).toBe(true);
		expect(isCustomized(override('sceneHeader', { enabled: false }))).toBe(true);
		expect(isCustomized(override('classifier', { parameters: { contextBudget: 12000 } }))).toBe(true);
	});

	it('counts every kind of user, matching the server delete guard', () => {
		expect(usersOf(live, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual([
			'role:classifier', 'role:summaries', 'task:characterUpdate', 'retiredTask:continuityReview',
		]);
		const roles = liveRoles();
		roles.summaries = { profileId: FLASH, fallbackProfileIds: [NANO] };
		expect(usersOf(buildView({ roles }), NANO)).toEqual([{ kind: 'role', id: 'summaries', label: 'Summaries', via: 'fallback' }]);
		expect(usersOf(live, LEGACY)).toEqual([]);
	});

	it('derives OpenRouter (in use) and Anthropic (saved key, unused) from the live settings', () => {
		const connections = deriveConnections(live);
		expect(connections.map(item => [item.providerName, item.inUse, item.keyState, item.host])).toEqual([
			['OpenRouter', true, 'configured', null],
			['Anthropic', false, 'configured', null],
		]);
		expect(connections[0].profileIds).toEqual([GM, FLASH, JEV, MUSE, UI_ORPHAN]);
		expect(connections[0].users.map(user => user.label)).toEqual(expect.arrayContaining(['GameMaster', 'Authoring', 'Classifier', 'Summaries', 'Decisions', 'Legacy image settings']));
		expect(connections[1]).toMatchObject({ providerType: 'anthropic', baseUrl: null, keyRef: 'env:ANTHROPIC_API_KEY', profileIds: [LEGACY] });
		// A role running the server default puts its environment connection in use.
		const roles = liveRoles();
		delete roles.classifier;
		const onDefault = deriveConnections(buildView({ roles, profiles: liveProfiles().filter(item => item.id !== LEGACY) }));
		expect(onDefault[0].users).toContainEqual({ kind: 'role', id: 'classifier', label: 'Classifier', via: 'environment' });
	});

	it('reports readiness, warnings and effective values from the view', () => {
		expect(modelReadiness(live)).toMatchObject({ ready: true, failing: [], warnings: [] });
		const roles = liveRoles();
		delete roles.summaries;
		const notReady = modelReadiness(buildView({ roles }));
		expect(notReady.ready).toBe(false);
		expect(notReady.failing.map(task => task.definition.id)).toEqual(['memory', 'arcCondensation']);
		expect(effectiveTaskParameters(live, 'actorDecision')).toEqual({ temperature: 0.5, maxTokens: 8192, reasoningEffort: 'off' });
		expect(inheritedTaskParameters(live, 'actorDecision')).toEqual({ temperature: 0.5, maxTokens: 700, reasoningEffort: 'off' });
		expect(inheritedTaskParameters(live, 'characterUpdate')).toEqual({ temperature: 0.2, maxTokens: 4096, reasoningEffort: 'low' });
	});

	it('shows old browser helper overrides as retired leftovers that can be cleared but not edited', () => {
		const oldHelper = (taskId: string) => override(taskId, { profileId: FLASH, enabled: true, metadata: { ...MIGRATED } });
		const view = buildView({ retired: [...liveRetired(), oldHelper('storySetupAssist'), oldHelper('suggestions')] });
		expect(view.tasks.some(task => ['storySetupAssist', 'suggestions'].includes(task.definition.id))).toBe(false);
		expect(view.retiredOverrides.filter(row => ['storySetupAssist', 'suggestions'].includes(row.taskId)).map(row => [row.taskId, row.label])).toEqual([
			['storySetupAssist', 'Story setup assist (retired)'],
			['suggestions', 'Player suggestions (retired)'],
		]);
		expect(modelTaskDefinition('storySetupAssist')?.status).toBe('retired');
		expect(modelTaskDefinition('suggestions')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'suggestions' })).toEqual({ clearTaskIds: ['suggestions'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'suggestions', patch: { enabled: true } })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:storySetupAssist', 'retiredTask:suggestions']));
		// Old helper leftovers never strand the configuration only they reference.
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldHelper('storySetupAssist'), oldHelper('suggestions')] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['Story setup assist (retired)', 'Player suggestions (retired)']);
		expect(plan(stranded, { kind: 'cleanup', profileIds: [FLASH] })).toEqual({ clearTaskIds: ['storySetupAssist', 'suggestions'], deleteProfileIds: [FLASH] });
	});

	it('shows an old adaptive GM research override as a retired leftover that can be cleared but not edited or resolved', () => {
		const oldRecall = override('activeRecall', { profileId: FLASH, enabled: true, parameters: { temperature: 0.1, maxTokens: 900 },
			systemPromptOverride: 'Old recall prompt.', metadata: { ...MIGRATED } });
		const view = buildView({ retired: [...liveRetired(), oldRecall] });
		expect(view.tasks.some(task => task.definition.id === 'activeRecall')).toBe(false);
		expect(view.retiredOverrides.filter(row => row.taskId === 'activeRecall').map(row => [row.taskId, row.label])).toEqual([['activeRecall', 'Adaptive GM research (retired)']]);
		expect(modelTaskDefinition('activeRecall')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'activeRecall' })).toEqual({ clearTaskIds: ['activeRecall'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'activeRecall', patch: { enabled: true } })).toThrow(/retired/);
		expect(() => planIntent(view, { kind: 'taskModel', taskId: 'activeRecall', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:activeRecall']));
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldRecall] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['Adaptive GM research (retired)']);
	});

	it('shows an old Lore Master override as a retired leftover that can be cleared but not edited or resolved', () => {
		const oldLore = override('smallBrain', { profileId: FLASH, enabled: true, metadata: { ...MIGRATED } });
		const view = buildView({ retired: [...liveRetired(), oldLore] });
		expect(view.tasks.some(task => task.definition.id === 'smallBrain')).toBe(false);
		expect(view.retiredOverrides.filter(row => row.taskId === 'smallBrain').map(row => [row.taskId, row.label])).toEqual([['smallBrain', 'Lore Master research (retired)']]);
		expect(modelTaskDefinition('smallBrain')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'smallBrain' })).toEqual({ clearTaskIds: ['smallBrain'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'smallBrain', patch: { enabled: true } })).toThrow(/retired/);
		expect(() => planIntent(view, { kind: 'taskModel', taskId: 'smallBrain', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:smallBrain']));
		// An old Lore Master leftover never strands the configuration only it references.
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldLore] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['Lore Master research (retired)']);
		expect(plan(stranded, { kind: 'cleanup', profileIds: [FLASH] })).toEqual({ clearTaskIds: ['smallBrain'], deleteProfileIds: [FLASH] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'loreMasterRemoved', patch: { enabled: true } })).toThrow(/Unknown or retired/);
	});

	it('shows an old Name candidates override as a retired leftover that can be cleared but not edited or resolved', () => {
		const oldNames = override('nameGeneration', { profileId: FLASH, enabled: true, metadata: { ...MIGRATED } });
		const view = buildView({ retired: [...liveRetired(), oldNames] });
		expect(view.tasks.some(task => task.definition.id === 'nameGeneration')).toBe(false);
		expect(view.retiredOverrides.filter(row => row.taskId === 'nameGeneration').map(row => [row.taskId, row.label])).toEqual([['nameGeneration', 'Name candidates (retired)']]);
		expect(modelTaskDefinition('nameGeneration')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'nameGeneration' })).toEqual({ clearTaskIds: ['nameGeneration'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'nameGeneration', patch: { enabled: true } })).toThrow(/retired/);
		expect(() => planIntent(view, { kind: 'taskModel', taskId: 'nameGeneration', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:nameGeneration']));
		// An old Name candidates leftover never strands the configuration only it references.
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldNames] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['Name candidates (retired)']);
		expect(plan(stranded, { kind: 'cleanup', profileIds: [FLASH] })).toEqual({ clearTaskIds: ['nameGeneration'], deleteProfileIds: [FLASH] });
	});

	it('shows an old NPC dialogue pass override as a retired leftover that can be cleared but not edited or resolved', () => {
		const oldDialogue = override('dialogue', { profileId: FLASH, enabled: true, parameters: { temperature: 0.7, maxTokens: 2048 },
			systemPromptOverride: 'Old voice guidance.', metadata: { ...MIGRATED, dialogueMode: 'important' } });
		const view = buildView({ retired: [...liveRetired(), oldDialogue] });
		expect(view.tasks.some(task => task.definition.id === 'dialogue')).toBe(false);
		expect(view.retiredOverrides.filter(row => row.taskId === 'dialogue').map(row => [row.taskId, row.label])).toEqual([['dialogue', 'NPC dialogue pass (retired)']]);
		expect(modelTaskDefinition('dialogue')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'dialogue' })).toEqual({ clearTaskIds: ['dialogue'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'dialogue', patch: { enabled: true } })).toThrow(/retired/);
		expect(() => planIntent(view, { kind: 'taskModel', taskId: 'dialogue', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:dialogue']));
		// An old dialogue leftover never strands the configuration only it references.
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldDialogue] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['NPC dialogue pass (retired)']);
		expect(plan(stranded, { kind: 'cleanup', profileIds: [FLASH] })).toEqual({ clearTaskIds: ['dialogue'], deleteProfileIds: [FLASH] });
	});

	it('shows an old Batch authoring override as a retired leftover that can be cleared but not edited or resolved', () => {
		const oldBatch = override('batchAuthoring', { profileId: FLASH, enabled: true, metadata: { ...MIGRATED, batchBudget: { maxCostUsd: 5 } } });
		const view = buildView({ retired: [...liveRetired(), oldBatch] });
		expect(view.tasks.some(task => task.definition.id === 'batchAuthoring')).toBe(false);
		expect(view.retiredOverrides.filter(row => row.taskId === 'batchAuthoring').map(row => [row.taskId, row.label])).toEqual([['batchAuthoring', 'Batch authoring (retired)']]);
		expect(modelTaskDefinition('batchAuthoring')?.status).toBe('retired');
		expect(plan(view, { kind: 'clearLeftover', taskId: 'batchAuthoring' })).toEqual({ clearTaskIds: ['batchAuthoring'] });
		expect(() => planIntent(view, { kind: 'taskOverride', taskId: 'batchAuthoring', patch: { enabled: true } })).toThrow(/retired/);
		expect(() => planIntent(view, { kind: 'taskModel', taskId: 'batchAuthoring', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' })).toThrow(/retired/);
		expect(usersOf(view, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual(expect.arrayContaining(['retiredTask:batchAuthoring']));
		const stranded = buildView({ roles: {}, overrides: {}, profiles: [profile(FLASH, { model: 'flash-only' })], retired: [oldBatch] });
		expect(unusedProfiles(stranded).find(item => item.profile.id === FLASH)?.retiredUsers).toEqual(['Batch authoring (retired)']);
		expect(plan(stranded, { kind: 'cleanup', profileIds: [FLASH] })).toEqual({ clearTaskIds: ['batchAuthoring'], deleteProfileIds: [FLASH] });
		// Saving other settings in a view with this leftover never raises Unknown or retired model task.
		expect(() => plan(view, { kind: 'roleGeneration', role: 'gameMaster', patch: { temperature: 0.9 } })).not.toThrow();
	});

	it('gives each task at most one warning and never warns for retired batch authoring', () => {
		const roles = liveRoles();
		delete roles.authoring;
		const overrides = { ...liveOverrides(), assistant: override('assistant', { enabled: true, metadata: { ...MIGRATED } }) };
		const { warnings } = modelReadiness(buildView({ roles, overrides }));
		const ids = warnings.map(warning => warning.taskId);
		expect(new Set(ids).size).toBe(ids.length);
		expect(warnings.find(warning => warning.taskId === 'assistant')?.message).toBe('Authoring Assistant is on but needs setup.');
		expect(warnings.find(warning => warning.taskId === 'batchAuthoring')).toBeUndefined();
	});

	it('offers a task only configurations it can run', () => {
		const world = new Map(taskModelOptions(live, 'strategicWorldBrain').map(option => [option.id, option]));
		expect(world.get(GM)).toMatchObject({ disabled: false, note: null });
		expect(world.get(JEV)).toMatchObject({ disabled: true, note: 'decision model' });
		expect(world.get(MUSE)).toMatchObject({ disabled: true, note: 'image model', label: expect.stringMatching(/\(image model\)$/) });
		// Unused configurations are not offered.
		expect(world.has(UI_ORPHAN)).toBe(false);
		const decisions = new Map(taskModelOptions(live, 'actorDecision').map(option => [option.id, option]));
		expect(decisions.get(JEV)?.disabled).toBe(false);
		expect(decisions.get(GM)).toMatchObject({ disabled: true, note: 'not a decision model' });
		expect(taskModelOptions(live, 'imageGeneration')).toEqual([]);
		// The task's current configuration stays selectable, with its note.
		const overrides = liveOverrides();
		overrides.assistant = override('assistant', { profileId: JEV });
		expect(taskModelOptions(buildView({ overrides }), 'assistant').find(option => option.id === JEV)).toMatchObject({ disabled: false, note: 'decision model' });
	});

	it('finds the key name a provider uses', () => {
		expect(keyRefForProvider(live, 'nanogpt')).toBe('env:NANOGPT_API_KEY');
		expect(keyRefForProvider(live, 'xai')).toBe('env:XAI_API_KEY');
		expect(keyRefForProvider(live, 'ollama')).toBe('');
	});
});

describe('model role planner: service tiers', () => {
	const FLEX_GM = 'profile_flexgm0000000001';

	it('copies a shared configuration for a flex tier on "Only this job" and names the tier', () => {
		const result = plan(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: 'flex' } });
		expect(result.profiles).toEqual([expect.objectContaining({ id: 'profile_new1', name: 'z-ai/glm-5.3 · OpenRouter · reasoning low · flex tier',
			generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: 'flex' } })]);
		expect(result.roles?.map(row => [row.role, row.profileId])).toEqual([['gameMaster', 'profile_new1']]);
	});

	it('edits the shared configuration in place for "Everything using it"', () => {
		const result = plan(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: 'priority' }, applyTo: 'all' });
		expect(result.roles).toBeUndefined();
		expect(result.profiles).toEqual([expect.objectContaining({ id: GM, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: 'priority' } })]);
	});

	it('treats different tiers as different configurations and reuses one that matches', () => {
		const base = { ...OPENROUTER, model: 'z-ai/glm-5.3', contextWindowTokens: null };
		const standard = contentKey({ ...base, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' } });
		expect(contentKey({ ...base, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: 'flex' } })).not.toBe(standard);
		expect(contentKey({ ...base, generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: null } })).toBe(standard);
		const profiles = [...liveProfiles(), profile(FLEX_GM, { name: 'z-ai/glm-5.3 · OpenRouter · reasoning low · flex tier', model: 'z-ai/glm-5.3',
			generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low', serviceTier: 'flex' }, metadata: { source: 'settings_ui', createdFor: 'role:authoring' } })];
		const roles = { ...liveRoles(), authoring: { profileId: FLEX_GM } };
		const view = buildView({ profiles, roles });
		// GameMaster is now GM's only user, so a tier change would edit it in place, unless an identical flex configuration exists.
		const result = plan(view, { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: 'flex' } });
		expect(result.profiles ?? []).toEqual([]);
		expect(roleRow(result, 'gameMaster')?.profileId).toBe(FLEX_GM);
		expect(labelFor(view, FLEX_GM)).toContain('flex tier');
	});

	it('returns to standard by removing the tier', () => {
		const profiles = liveProfiles().map(row => row.id === GM ? { ...row, generation: { ...row.generation, serviceTier: 'flex' as const } } : row);
		const view = buildView({ profiles });
		const result = plan(view, { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: null }, applyTo: 'all' });
		expect(result.profiles?.[0].generation).toEqual({ temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' });
		expect(nameFor(result.profiles![0])).toBe('z-ai/glm-5.3 · OpenRouter · reasoning low');
		expect(planIntent(buildView(), { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: null } })).toBeNull();
	});

	it('refuses a tier off OpenRouter and an unknown tier', () => {
		const roles = { ...liveRoles(), summaries: { profileId: NANO } };
		expect(() => planIntent(buildView({ roles }), { kind: 'roleGeneration', role: 'summaries', patch: { serviceTier: 'flex' } })).toThrow(/OpenRouter models only/);
		expect(() => planIntent(live, { kind: 'roleGeneration', role: 'gameMaster', patch: { serviceTier: 'fast' as never } })).toThrow('Choose Standard, Flex or Priority.');
		expect(() => planIntent(buildView({ roles }), { kind: 'taskOverride', taskId: 'memory', patch: { parameters: { serviceTier: 'priority' } } })).toThrow(/OpenRouter models only/);
	});

	it('keeps the tier onto another OpenRouter model and drops it on another provider', () => {
		const profiles = liveProfiles().map(row => row.id === GM ? { ...row, generation: { ...row.generation, serviceTier: 'flex' as const } } : row);
		const roles = { ...liveRoles(), authoring: { profileId: FLASH } };
		const view = buildView({ profiles, roles });
		const openRouter = plan(view, { kind: 'roleModel', role: 'gameMaster', connection: OPENROUTER, model: 'google/gemini-4-argon' });
		expect(openRouter.profiles?.[0]).toMatchObject({ model: 'google/gemini-4-argon', generation: { serviceTier: 'flex' } });
		const nano = plan(view, { kind: 'roleModel', role: 'gameMaster', connection: { providerType: 'nanogpt', baseUrl: null, apiKeyRef: 'env:NANOGPT_API_KEY' }, model: 'deepseek/deepseek-v4' });
		expect(nano.profiles?.[0].generation).not.toHaveProperty('serviceTier');
	});

	it('prices each tier choice and disables a tier the model does not offer', () => {
		const argon = [{ tier: 'default', inputPerMillion: 2, outputPerMillion: 10 }, { tier: 'flex', inputPerMillion: 1, outputPerMillion: 5 },
			{ tier: 'priority', inputPerMillion: 3.6, outputPerMillion: 18 }];
		const standard = serviceTierChoices(argon, null);
		expect(standard.choices.map(choice => [choice.id, choice.price, choice.selected, choice.disabled])).toEqual([
			['standard', '$2 / $10', true, false], ['flex', '$1 / $5', false, false], ['priority', '$3.60 / $18', false, false]]);
		expect(standard.savedNotOffered).toBe(false);
		// z-ai/glm-5.3 lists priority endpoints but no flex.
		const glm = serviceTierChoices([{ tier: 'default', inputPerMillion: 0.6, outputPerMillion: 2.2 }, { tier: 'priority', inputPerMillion: 1.08, outputPerMillion: 3.96 }], null);
		expect(glm.choices.find(choice => choice.id === 'flex')).toMatchObject({ price: 'not offered', offered: false, disabled: true });
		expect(glm.choices.find(choice => choice.id === 'standard')?.price).toBe('$0.60 / $2.20');
		// A saved tier the model does not offer stays selected and enabled, with a warning that it runs at standard.
		const saved = serviceTierChoices([{ tier: 'default', inputPerMillion: 0.6, outputPerMillion: 2.2 }], 'flex');
		expect(saved.choices.find(choice => choice.id === 'flex')).toMatchObject({ price: 'not offered', selected: true, disabled: false });
		expect(saved.choices.find(choice => choice.id === 'priority')).toMatchObject({ disabled: true });
		expect(saved.savedNotOffered).toBe(true);
	});

	it('never carries a tier left on another provider\'s configuration onto an OpenRouter model', () => {
		// A legacy command once left flex on the Anthropic configuration Classifier runs; it never ran there.
		const profiles = liveProfiles().map(row => row.id === LEGACY ? { ...row, generation: { ...row.generation, serviceTier: 'flex' as const } } : row);
		const view = buildView({ profiles, roles: { ...liveRoles(), classifier: { profileId: LEGACY } } });
		const role = plan(view, { kind: 'roleModel', role: 'classifier', connection: OPENROUTER, model: 'z-ai/glm-5.3' });
		expect(role.profiles?.[0]).toMatchObject({ model: 'z-ai/glm-5.3', generation: { temperature: 1, maxTokens: 4096 } });
		expect(role.profiles?.[0].generation).not.toHaveProperty('serviceTier');
		const task = plan(view, { kind: 'taskModel', taskId: 'sceneHeader', connection: OPENROUTER, model: 'z-ai/glm-5.2' });
		expect(task.profiles?.[0].generation).not.toHaveProperty('serviceTier');
		const backup = plan(view, { kind: 'addFallback', target: { kind: 'role', id: 'classifier' }, connection: OPENROUTER, model: 'z-ai/glm-5.2' });
		expect(backup.profiles?.[0].generation).not.toHaveProperty('serviceTier');
		// Any edit of that row drops the inert tier, and "Standard" alone clears it.
		const edited = plan(view, { kind: 'roleGeneration', role: 'classifier', patch: { temperature: 0.7 }, applyTo: 'all' });
		expect(edited.profiles?.[0].generation).toEqual({ temperature: 0.7, maxTokens: 4096 });
		const cleared = plan(view, { kind: 'roleGeneration', role: 'classifier', patch: { serviceTier: null }, applyTo: 'all' });
		expect(cleared.profiles?.[0].generation).toEqual({ temperature: 1, maxTokens: 4096 });
	});

	it('prices cheap models with significant digits instead of rounding them to cents', () => {
		const cheap = serviceTierChoices([{ tier: 'default', inputPerMillion: 0.075, outputPerMillion: 0.3 }, { tier: 'flex', inputPerMillion: 0.0375, outputPerMillion: 0.004 }], null);
		expect(cheap.choices.map(choice => choice.price)).toEqual(['$0.075 / $0.30', '$0.0375 / $0.004', 'not offered']);
		expect(usdPerMillion(0.38)).toBe('$0.38');
		expect(usdPerMillion(1.875)).toBe('$1.88');
		expect(usdPerMillion(0.123456)).toBe('$0.123');
		expect(usdPerMillion(0)).toBe('$0');
		expect(usdPerMillion(12)).toBe('$12');
	});

	it('keeps every tier selectable while prices load or when the list is unavailable', () => {
		const loading = serviceTierChoices(null, 'priority');
		expect(loading.choices.map(choice => [choice.price, choice.offered, choice.disabled])).toEqual([['…', null, false], ['…', null, false], ['…', null, false]]);
		expect(loading.choices.find(choice => choice.selected)?.id).toBe('priority');
		const unavailable = serviceTierChoices([], 'flex');
		expect(unavailable.choices.map(choice => [choice.price, choice.disabled])).toEqual([['', false], ['', false], ['', false]]);
		expect(unavailable.savedNotOffered).toBe(false);
	});

	it('stores a task\'s own tier as a parameter and shows it as effective', () => {
		const result = plan(live, { kind: 'taskOverride', taskId: 'assistant', patch: { parameters: { serviceTier: 'flex' } } });
		expect(taskRow(result, 'assistant')?.parameters).toEqual({ serviceTier: 'flex' });
		const view = buildView({ overrides: { ...liveOverrides(), assistant: override('assistant', { parameters: { serviceTier: 'flex' } }) } });
		expect(effectiveTaskParameters(view, 'assistant').serviceTier).toBe('flex');
		expect(effectiveTaskParameters(view, 'narrative').serviceTier).toBeUndefined();
	});
});

describe('Sogni, an image-only provider', () => {
	const SOGNI = 'profile_50671a0000000001';
	const withSogni = () => buildView({
		profiles: [...liveProfiles(), profile(SOGNI, { name: 'Sogni', providerType: 'sogni', baseUrl: null, apiKeyRef: 'env:SOGNI_API_KEY', model: 'krea-2-turbo' })],
		roles: { ...liveRoles(), image: { profileId: SOGNI } },
	});

	it('appears in the image picker and in no text or decisions picker', () => {
		expect(providerServesPicker('sogni', 'image')).toBe(true);
		expect(providerServesPicker('sogni', 'text')).toBe(false);
		expect(providerServesPicker('sogni', 'decisions')).toBe(false);
		expect(providerServesPicker('openrouter', 'text')).toBe(true);
		expect(providerServesPicker('openrouter', 'image')).toBe(true);
		expect(providerServesPicker('anthropic', 'image')).toBe(false);
	});

	it('offers a fixed list of image models: a typed id is never accepted', () => {
		expect(providerHasFixedImageModels('sogni')).toBe(true);
		expect(providerHasFixedImageModels('openrouter')).toBe(false);
	});

	it('offers no new image task and stays disabled for every text task', () => {
		const view = withSogni();
		expect(taskModelOptions(view, 'imageGeneration')).toEqual([]);
		for (const taskId of ['narrative', 'classifier', 'memory']) {
			expect(taskModelOptions(view, taskId).find(option => option.id === SOGNI)).toMatchObject({ disabled: true, note: 'image only' });
		}
	});
});
