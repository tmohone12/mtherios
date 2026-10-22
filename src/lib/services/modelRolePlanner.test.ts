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
	taskModelOptions,
	unusedProfiles,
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
		storySetupAssist: override('storySetupAssist', { profileId: FLASH, metadata: { ...MIGRATED } }),
		suggestions: override('suggestions', { profileId: FLASH, enabled: false, metadata: { ...MIGRATED } }),
		activeRecall: override('activeRecall', { profileId: FLASH, metadata: { ...MIGRATED } }),
		characterUpdate: override('characterUpdate', { profileId: FLASH, metadata: { ...MIGRATED } }),
		actorDecision: override('actorDecision', { enabled: true, parameters: { maxTokens: 8192 }, metadata: { ...MIGRATED, decisionMode: 'psychology_then_action' } }),
		batchAuthoring: override('batchAuthoring', { enabled: true, metadata: { ...MIGRATED } }),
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
		for (const taskId of ['storySetupAssist', 'suggestions', 'activeRecall', 'characterUpdate']) overrides[taskId] = { ...overrides[taskId], profileId: null };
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

	it('saves the batch budget all-or-nothing', () => {
		expect(() => planIntent(live, { kind: 'batchBudget', budget: { maxCostUsd: 5, inputUsdPerMillion: null, outputUsdPerMillion: 2 } })).toThrow('Fill all three values.');
		expect(() => planIntent(live, { kind: 'batchBudget', budget: { maxCostUsd: 0, inputUsdPerMillion: 1, outputUsdPerMillion: 2 } })).toThrow(/more than 0/);
		const saved = plan(live, { kind: 'batchBudget', budget: { maxCostUsd: 5, inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 } });
		expect(taskRow(saved, 'batchAuthoring')?.metadata).toEqual({ ...MIGRATED, batchBudget: { maxCostUsd: 5, inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 } });
		const overrides = liveOverrides();
		overrides.batchAuthoring = override('batchAuthoring', { enabled: true, metadata: { ...MIGRATED, batchBudget: { maxCostUsd: 5, inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 } } });
		const cleared = plan(buildView({ overrides }), { kind: 'batchBudget', budget: { maxCostUsd: null, inputUsdPerMillion: null, outputUsdPerMillion: null } });
		expect(taskRow(cleared, 'batchAuthoring')?.metadata).toEqual({ ...MIGRATED });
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
		expect(planIntent(live, { kind: 'roleEnabled', role: 'image', enabled: true })).toBeNull();
		expect(taskRow(plan(live, { kind: 'roleEnabled', role: 'image', enabled: false }), 'imageGeneration')).toMatchObject({ enabled: false });
		expect(taskRow(plan(live, { kind: 'taskOverride', taskId: 'suggestions', patch: { enabled: true } }), 'suggestions')).toMatchObject({ enabled: null, profileId: FLASH });
		expect(() => planIntent(live, { kind: 'taskOverride', taskId: 'narrative', patch: { enabled: false } })).toThrow(/required/);
	});

	it('removes a parameter equal to the inherited value', () => {
		// storySetupAssist runs f7e37 with its own built-in temperature 0.8 and max tokens 2048.
		const result = plan(live, { kind: 'taskOverride', taskId: 'storySetupAssist', patch: { parameters: { temperature: 0.8, maxTokens: 3000 } } });
		expect(taskRow(result, 'storySetupAssist')?.parameters).toEqual({ maxTokens: 3000 });
		const overrides = liveOverrides();
		overrides.smallBrain = override('smallBrain', { parameters: { temperature: 0.6 } });
		const back = plan(buildView({ overrides }), { kind: 'taskOverride', taskId: 'smallBrain', patch: { parameters: { temperature: 0.3 }, maxRequests: 2 } });
		// The override became empty, which the server deletes.
		expect(taskRow(back, 'smallBrain')).toEqual({ taskId: 'smallBrain', profileId: null, enabled: null, parameters: {}, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {} });
		expect(planIntent(live, { kind: 'taskOverride', taskId: 'smallBrain', patch: { parameters: { temperature: 0.3 } } })).toBeNull();
		expect(taskRow(plan(live, { kind: 'taskOverride', taskId: 'smallBrain', patch: { maxRequests: 5, metadata: { note: 'x' } } }), 'smallBrain'))
			.toMatchObject({ budget: { maxRequests: 5 }, metadata: { note: 'x' } });
	});

	it('resets a task but keeps its prompt, metadata and scene budget', () => {
		const overrides = liveOverrides();
		overrides.narrative = { ...overrides.narrative, profileId: FLASH, parameters: { temperature: 0.7, contextBudget: 12000 }, fallbackProfileIds: [GM], budget: { maxRequests: 5 } };
		overrides.dialogue = override('dialogue', { enabled: true, parameters: { maxTokens: 3000 }, systemPromptOverride: 'Speak in character.', metadata: { ...MIGRATED, dialogueMode: 'important' } });
		const view = buildView({ overrides });
		expect(taskRow(plan(view, { kind: 'resetTask', taskId: 'narrative' }), 'narrative')).toEqual({
			taskId: 'narrative', profileId: null, enabled: null, parameters: { contextBudget: 12000 }, systemPromptOverride: 'You are the GameMaster of a living world.',
			fallbackProfileIds: [], budget: {}, metadata: { ...MIGRATED, agentBudget: { maxTokens: 1_000_000, contextTokens: 64000 } },
		});
		expect(taskRow(plan(view, { kind: 'resetTask', taskId: 'dialogue' }), 'dialogue')).toEqual({
			taskId: 'dialogue', profileId: null, enabled: null, parameters: {}, systemPromptOverride: 'Speak in character.', fallbackProfileIds: [], budget: {},
			metadata: { ...MIGRATED, dialogueMode: 'important' },
		});
		const result = plan(view, { kind: 'resetTask', taskId: 'dialogue' });
		expect(result.clearTaskIds).toBeUndefined();
		expect(planIntent(live, { kind: 'resetTask', taskId: 'sceneHeader' })).toBeNull();
	});

	it('points a task at a configuration, back at its role, or at a new one', () => {
		expect(taskRow(plan(live, { kind: 'taskProfile', taskId: 'sceneHeader', profileId: GM }), 'sceneHeader')).toMatchObject({ profileId: GM });
		expect(taskRow(plan(live, { kind: 'taskProfile', taskId: 'activeRecall', profileId: null }), 'activeRecall')).toMatchObject({ profileId: null, metadata: { ...MIGRATED } });
		expect(() => planIntent(live, { kind: 'taskProfile', taskId: 'sceneHeader', profileId: 'profile_gone' })).toThrow(ModelPlanError);
		const chosen = plan(live, { kind: 'taskModel', taskId: 'smallBrain', connection: OPENROUTER, model: 'x-ai/grok-4.1-fast' });
		expect(chosen.profiles).toEqual([expect.objectContaining({ id: 'profile_new1', model: 'x-ai/grok-4.1-fast', generation: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
			metadata: { source: 'settings_ui', createdFor: 'task:smallBrain' } })]);
		expect(taskRow(chosen, 'smallBrain')).toMatchObject({ profileId: 'profile_new1' });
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

	it('clears the image model and turns Image generation off', () => {
		const result = plan(live, { kind: 'clearRoleModel', role: 'image' });
		expect(result.roles).toEqual([{ role: 'image', profileId: null, fallbackProfileIds: [], metadata: {} }]);
		expect(result.tasks).toEqual([expect.objectContaining({ taskId: 'imageGeneration', enabled: false })]);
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
		for (const taskId of ['storySetupAssist', 'suggestions', 'activeRecall', 'characterUpdate']) overrides[taskId] = { ...overrides[taskId], profileId: null };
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
			plan(live, { kind: 'taskModel', taskId: 'imageGeneration', connection: { providerType: 'openai', baseUrl: null, apiKeyRef: 'env:OPENAI_API_KEY' }, model: 'gpt-image-2' }),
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
		const intent: ModelSettingsIntent = { kind: 'roleEnabled', role: 'image', enabled: true, secrets: [{ ref: 'env:OPENAI_API_KEY', value: 'sk-test' }] };
		expect(planIntent(live, intent)).toEqual({ secrets: [{ ref: 'env:OPENAI_API_KEY', value: 'sk-test' }] });
		expect(intentCarriesSecret(intent)).toBe(true);
		expect(intentCarriesSecret({ kind: 'roleEnabled', role: 'image', enabled: true })).toBe(false);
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
		expect(isCustomized(override('dialogue', { metadata: { ...MIGRATED, dialogueMode: 'important' } }))).toBe(true);
		expect(isCustomized(override('sceneHeader', { enabled: false }))).toBe(true);
		expect(isCustomized(override('classifier', { parameters: { contextBudget: 12000 } }))).toBe(true);
	});

	it('counts every kind of user, matching the server delete guard', () => {
		expect(usersOf(live, FLASH).map(user => `${user.kind}:${user.id}`)).toEqual([
			'role:classifier', 'role:summaries', 'task:characterUpdate', 'task:activeRecall', 'task:storySetupAssist', 'task:suggestions', 'retiredTask:continuityReview',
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
		expect(connections[0].users.map(user => user.label)).toEqual(expect.arrayContaining(['GameMaster', 'Authoring', 'Classifier', 'Summaries', 'Decisions', 'Image generation']));
		expect(connections[1]).toMatchObject({ providerType: 'anthropic', baseUrl: null, keyRef: 'env:ANTHROPIC_API_KEY', profileIds: [LEGACY] });
		// A role running the server default puts its environment connection in use.
		const roles = liveRoles();
		delete roles.classifier;
		const onDefault = deriveConnections(buildView({ roles, profiles: liveProfiles().filter(item => item.id !== LEGACY) }));
		expect(onDefault[0].users).toContainEqual({ kind: 'role', id: 'classifier', label: 'Classifier', via: 'environment' });
	});

	it('reports readiness, warnings and effective values from the view', () => {
		expect(modelReadiness(live)).toMatchObject({ ready: true, failing: [], warnings: [{ taskId: 'batchAuthoring' }] });
		const roles = liveRoles();
		delete roles.summaries;
		const notReady = modelReadiness(buildView({ roles }));
		expect(notReady.ready).toBe(false);
		expect(notReady.failing.map(task => task.definition.id)).toEqual(['memory', 'arcCondensation']);
		expect(effectiveTaskParameters(live, 'actorDecision')).toEqual({ temperature: 0.5, maxTokens: 8192, reasoningEffort: 'off' });
		expect(inheritedTaskParameters(live, 'actorDecision')).toEqual({ temperature: 0.5, maxTokens: 700, reasoningEffort: 'off' });
		expect(inheritedTaskParameters(live, 'storySetupAssist')).toEqual({ temperature: 0.8, maxTokens: 2048, reasoningEffort: 'low' });
	});

	it('gives each task at most one warning, joining its messages', () => {
		// Batch helpers on, no Authoring model and no spend ceiling: two problems, one task.
		const roles = liveRoles();
		delete roles.authoring;
		const { warnings } = modelReadiness(buildView({ roles }));
		const ids = warnings.map(warning => warning.taskId);
		expect(new Set(ids).size).toBe(ids.length);
		expect(warnings.find(warning => warning.taskId === 'batchAuthoring')?.message)
			.toBe('Batch authoring is on but needs setup. Batch helpers need a spend ceiling (Authoring drawer), unless the server environment sets MYTHENGINE_BATCH_* values.');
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
		expect(taskModelOptions(live, 'imageGeneration').every(option => ['openai', 'nanogpt', 'openrouter'].includes(live.profiles.find(item => item.id === option.id)!.providerType))).toBe(true);
		// The task's current configuration stays selectable, with its note.
		const overrides = liveOverrides();
		overrides.dialogue = override('dialogue', { profileId: JEV });
		expect(taskModelOptions(buildView({ overrides }), 'dialogue').find(option => option.id === JEV)).toMatchObject({ disabled: false, note: 'decision model' });
	});

	it('finds the key name a provider uses', () => {
		expect(keyRefForProvider(live, 'nanogpt')).toBe('env:NANOGPT_API_KEY');
		expect(keyRefForProvider(live, 'xai')).toBe('env:XAI_API_KEY');
		expect(keyRefForProvider(live, 'ollama')).toBe('');
	});
});
