import {
	MODEL_ROLES,
	isImageOnlyProviderType,
	isImageProviderType,
	isModelServiceTier,
	mergeModelParameters,
	modelRoleIds,
	modelTaskDefinition,
	type ModelEnvironmentDefaultRole,
	type ModelGenerationParameters,
	type ModelKeyStatus,
	type ModelProfile,
	type ModelRoleId,
	type ModelRoleSetting,
	type ModelServiceTier,
	type ModelSettingsProfileView,
	type ModelSettingsSave,
	type ModelSettingsTaskView,
	type ModelSettingsView,
	type ModelTaskOverride,
} from '$lib/contracts/modelTasks';
import { decisionModel, isDecisionModel, supportsDecisionModel } from '$lib/contracts/decisionModels';
import { normalizeApiKeyRef } from '$lib/contracts/providerKeyRefs';
import {
	catalogKeyRefFor,
	connectionProblem,
	customEndpointLabel,
	keyRefProblem,
	normalizeBaseUrl,
	providerConfig,
	providerName,
} from '$lib/services/ai/sdk/providers/connections';

/**
 * Pure planning for the Models tab. Every model change becomes one revision-checked
 * settings.models.save, and this module decides what that save contains. Profiles are
 * bookkeeping the player never manages: a configuration is found by its contents or
 * created, edited in place only when exactly one job uses it, and named from its contents
 * (the stored name shows only as a nickname the player chose). "Uses" counts roles,
 * active overrides, fallbacks and overrides left on retired tasks, as the server's
 * delete guard does. No Svelte, store or fetch imports.
 */

// ── Types ──

/** Save rows: the persisted documents without revision, updatedAt or apiKeyConfigured. */
export type ProfileRow = ModelSettingsSave['profiles'][number];
export type RoleRow = ModelSettingsSave['roles'][number];
export type TaskRow = ModelSettingsSave['tasks'][number];
export type SecretRef = ModelSettingsSave['secrets'][number];

/** The body of a settings.models.save without expectedRevision; empty lists are left out. */
export type ModelSettingsPlan = Partial<Omit<ModelSettingsSave, 'expectedRevision'>>;

export const GENERATION_KEYS = ['temperature', 'maxTokens', 'topP', 'frequencyPenalty', 'presencePenalty', 'reasoningEffort', 'serviceTier'] as const;
export type GenerationKey = typeof GENERATION_KEYS[number];
/** A saved generation value; null removes it (for a service tier, back to standard). */
export type GenerationValue<K extends GenerationKey | 'contextBudget'> = K extends 'reasoningEffort' ? string | null
	: K extends 'serviceTier' ? ModelServiceTier | null : number | null;

/** What makes two configurations the same: everything but id, name, capabilities and metadata. */
export type ProfileContents = Pick<ProfileRow, 'providerType' | 'baseUrl' | 'apiKeyRef' | 'model' | 'contextWindowTokens' | 'generation'>;

/** One provider + endpoint + key name. Profiles on the same connection share a key. */
export interface ModelConnection {
	providerType: string;
	baseUrl: string | null;
	apiKeyRef: string | null;
}

export type ProfileOwner = { kind: 'role'; id: ModelRoleId } | { kind: 'task'; id: string };
/** 'owner' copies a shared configuration for this job; 'all' edits it for everything using it. */
export type ApplyTo = 'owner' | 'all';

export interface ProfileUser {
	kind: 'role' | 'task' | 'retiredTask';
	id: string;
	label: string;
	/** 'environment': a core role running the server default on this connection (connections only). */
	via: 'profile' | 'fallback' | 'environment';
}

export type DecisionMode = 'psychology_then_action' | 'action';
export type FloorMode = 'on' | 'shadow' | 'off';

export type RoleGenerationPatch = {
	[K in GenerationKey]?: GenerationValue<K>;
} & { contextWindowTokens?: number | null };

export interface TaskOverridePatch {
	/** Null returns the task to its default. A value equal to the default is stored as null. */
	enabled?: boolean | null;
	/** Null removes the key. A value equal to the inherited one is removed (stored as inheritance). */
	parameters?: { [K in GenerationKey | 'contextBudget']?: GenerationValue<K> };
	/** Requests per run; null or the built-in value removes it. */
	maxRequests?: number | null;
	/** Merged into the existing metadata; null removes a key. */
	metadata?: Record<string, unknown>;
}

export interface BatchBudgetDraft {
	maxCostUsd: number | null;
	inputUsdPerMillion: number | null;
	outputUsdPerMillion: number | null;
}

export const AGENT_BUDGET_KEYS = ['maxRequests', 'maxToolCalls', 'maxTokens', 'timeoutMs', 'maxCostUsd'] as const;
export type AgentBudgetKey = typeof AGENT_BUDGET_KEYS[number];
export type AgentBudgetDraft = Partial<Record<AgentBudgetKey, number | null>>;

export type FallbackTarget = { kind: 'role'; id: ModelRoleId } | { kind: 'task'; id: string };

/** A change the Models tab asks for. planIntent turns it into a save against the current view. */
export type ModelSettingsChange =
	| { kind: 'roleModel'; role: ModelRoleId; connection: ModelConnection; model: string }
	| { kind: 'roleServerDefault'; role: ModelEnvironmentDefaultRole }
	| { kind: 'roleGeneration'; role: ModelRoleId; patch: RoleGenerationPatch; applyTo?: ApplyTo }
	| { kind: 'followRow'; taskId: string; key: GenerationKey | 'model' }
	| { kind: 'roleEnabled'; role: ModelRoleId; enabled: boolean | null }
	| { kind: 'clearRoleModel'; role: ModelRoleId }
	| { kind: 'decisionsMetadata'; decisionMode?: DecisionMode; floorMode?: FloorMode }
	| { kind: 'batchBudget'; budget: BatchBudgetDraft | null }
	/** Only the keys the player edited: a re-plan must not reset a limit another device just set. */
	| { kind: 'agentBudget'; taskId: string; values: AgentBudgetDraft }
	| { kind: 'taskOverride'; taskId: string; patch: TaskOverridePatch }
	| { kind: 'taskProfile'; taskId: string; profileId: string | null }
	| { kind: 'taskModel'; taskId: string; connection: ModelConnection; model: string }
	| { kind: 'resetTask'; taskId: string }
	/** Replaces the whole list; a save carrying it is never re-planned automatically. */
	| { kind: 'fallbacks'; target: FallbackTarget; profileIds: string[] }
	/** Relative to the list at save time, so a re-plan after a conflict keeps another device's change. */
	| { kind: 'moveFallback'; target: FallbackTarget; profileId: string; offset: number }
	| { kind: 'removeFallback'; target: FallbackTarget; profileId: string }
	| { kind: 'addFallback'; target: FallbackTarget; connection: ModelConnection; model: string }
	| { kind: 'connectionEdit'; connection: ModelConnection; baseUrl: string | null; apiKeyRef: string | null }
	| { kind: 'clearLeftover'; taskId: string }
	| { kind: 'cleanup'; profileIds: string[] }
	| { kind: 'rename'; profileIds?: string[] }
	| { kind: 'nickname'; profileId: string; nickname: string }
	| { kind: 'recommendedRoles'; connection: ModelConnection; models: Partial<Record<ModelEnvironmentDefaultRole, string>> };

/** A change plus any keys to store with it. A save carrying a key is never re-planned automatically. */
export type ModelSettingsIntent = ModelSettingsChange & { secrets?: SecretRef[] };

/**
 * May a revision conflict re-plan this intent against the fresh settings without asking?
 * Not when it carries a key, nor when it replaces a whole list captured from the stale view
 * (that would silently drop another device's change).
 */
export function intentReplannable(intent: ModelSettingsIntent): boolean {
	return !intentCarriesSecret(intent) && intent.kind !== 'fallbacks';
}

export interface PlanOptions {
	/** Id for a new profile; defaults to profile_<16 random hex>. */
	newProfileId?: () => string;
}

/** A change the planner refuses before anything is sent; the message is meant for the player. */
export class ModelPlanError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ModelPlanError';
	}
}

// ── Defaults and validation ──

/**
 * Generation for a configuration created without a previous one. Temperature and max tokens
 * are always stored, so the legacy facade's 1 / 4096 placeholders never become overrides
 * when a raw settings writer round-trips a row.
 */
export const ROLE_DEFAULT_GENERATION: Record<ModelRoleId, { temperature: number; maxTokens: number; reasoningEffort?: string }> = {
	gameMaster: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
	classifier: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'low' },
	summaries: { temperature: 0.3, maxTokens: 4096, reasoningEffort: 'low' },
	decisions: { temperature: 0.5, maxTokens: 8192, reasoningEffort: 'off' },
	authoring: { temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' },
	image: { temperature: 0.7, maxTokens: 1024 },
};

const ENVIRONMENT_ROLES: readonly ModelEnvironmentDefaultRole[] = ['gameMaster', 'classifier', 'summaries'];
/** Migration bookkeeping, not a player choice. */
const BOOKKEEPING_METADATA = new Set(['migratedFrom', 'legacyUpdatedAt']);
const CATALOG_SERVICE_FOR_ROLE: Record<ModelEnvironmentDefaultRole, 'narrative' | 'classification' | 'memory'> = {
	gameMaster: 'narrative', classifier: 'classification', summaries: 'memory',
};
const NAME_LIMIT = 160;

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/** Why a generation value (or context window) cannot be saved, or null. Null values are always allowed. */
export function generationProblem(key: GenerationKey | 'contextBudget' | 'contextWindowTokens', value: unknown): string | null {
	if (value === null || value === undefined) return null;
	switch (key) {
		case 'temperature': return isFiniteNumber(value) && value >= 0 && value <= 2 ? null : 'Temperature must be between 0 and 2.';
		case 'maxTokens': return Number.isInteger(value) && (value as number) >= 128 && (value as number) <= 65536 ? null : 'Max tokens must be a whole number from 128 to 65,536.';
		case 'topP': return isFiniteNumber(value) && value >= 0 && value <= 1 ? null : 'Top P must be between 0 and 1.';
		case 'frequencyPenalty':
		case 'presencePenalty': return isFiniteNumber(value) && value >= -2 && value <= 2 ? null : 'Penalties must be between -2 and 2.';
		case 'reasoningEffort': return typeof value === 'string' && value.trim() ? null : 'Choose a reasoning level.';
		case 'serviceTier': return isModelServiceTier(value) ? null : 'Choose Standard, Flex or Priority.';
		case 'contextBudget': return Number.isInteger(value) && (value as number) > 0 ? null : 'Scene budget must be a positive whole number.';
		case 'contextWindowTokens': return Number.isInteger(value) && (value as number) >= 1024 && (value as number) <= 10_000_000 ? null : 'Context window must be a whole number from 1,024 to 10,000,000.';
	}
}

/** Batch helpers need all three numbers (assistantBatchBudget.ts pricingSchema), or none. */
export function batchBudgetProblem(budget: BatchBudgetDraft): string | null {
	const values = [budget.maxCostUsd, budget.inputUsdPerMillion, budget.outputUsdPerMillion];
	if (values.every(value => value === null || value === undefined)) return null;
	if (values.some(value => value === null || value === undefined)) return 'Fill all three values.';
	if (!isFiniteNumber(budget.maxCostUsd) || budget.maxCostUsd <= 0 || budget.maxCostUsd > 1000) return 'Max batch spend must be more than 0 and at most 1000 USD.';
	for (const price of [budget.inputUsdPerMillion, budget.outputUsdPerMillion]) {
		if (!isFiniteNumber(price) || price < 0 || price > 1000) return 'Prices must be from 0 to 1000 USD per million tokens.';
	}
	return null;
}

const AGENT_BUDGET_LABELS: Record<AgentBudgetKey, string> = {
	maxRequests: 'Max model requests', maxToolCalls: 'Max tool calls', maxTokens: 'Max tokens', timeoutMs: 'Timeout', maxCostUsd: 'Max cost',
};

/** The rules of configuredAgentRuntimeLimits: positive, and whole numbers except cost. */
export function agentBudgetProblem(values: AgentBudgetDraft): string | null {
	for (const key of AGENT_BUDGET_KEYS) {
		const value = values[key];
		if (value === null || value === undefined) continue;
		if (!isFiniteNumber(value) || value <= 0) return `${AGENT_BUDGET_LABELS[key]} must be more than 0.`;
		if (key !== 'maxCostUsd' && !Number.isInteger(value)) return `${AGENT_BUDGET_LABELS[key]} must be a whole number.`;
	}
	return null;
}

// ── Identity and labels ──

function compactGeneration(generation: ModelGenerationParameters | undefined): ModelGenerationParameters {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(generation ?? {})) {
		// contextBudget belongs to a task (the Memory budget), never to a configuration.
		if (value !== undefined && key !== 'contextBudget') result[key] = value;
	}
	return result as ModelGenerationParameters;
}

export function connectionOf(value: ModelConnection): ModelConnection {
	return { providerType: value.providerType, baseUrl: value.baseUrl ?? null, apiKeyRef: value.apiKeyRef ?? null };
}

export function connectionKey(value: ModelConnection): string {
	return JSON.stringify([value.providerType, normalizeBaseUrl(value.providerType, value.baseUrl), normalizeApiKeyRef(value.apiKeyRef)]);
}

/** Equal keys mean equal configurations; a blank and the catalog endpoint compare equal. */
export function contentKey(contents: ProfileContents): string {
	const generation = contents.generation ?? {};
	return JSON.stringify([
		contents.providerType,
		normalizeBaseUrl(contents.providerType, contents.baseUrl),
		normalizeApiKeyRef(contents.apiKeyRef),
		contents.model,
		contents.contextWindowTokens ?? null,
		...GENERATION_KEYS.map(key => generation[key] ?? null),
	]);
}

/** A name built from what the configuration runs, so it cannot drift from its contents. */
export function nameFor(contents: Pick<ProfileContents, 'providerType' | 'baseUrl' | 'model' | 'generation'>): string {
	const reasoning = contents.generation?.reasoningEffort;
	const tier = contents.generation?.serviceTier;
	const parts = [
		contents.model,
		providerName(contents.providerType),
		customEndpointLabel(contents.providerType, contents.baseUrl),
		reasoning && reasoning !== 'off' ? `reasoning ${reasoning}` : null,
		tier ? `${tier} tier` : null,
	].filter((part): part is string => Boolean(part));
	const name = parts.join(' · ');
	return name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT - 1)}…` : name;
}

export function hasCustomName(profile: Pick<ModelProfile, 'metadata'>): boolean {
	return profile.metadata?.customName === true;
}

function shortId(id: string, length: number): string {
	return id.replace(/^profile_/, '').slice(0, length);
}

/** Display labels for every profile: contents, a nickname prefix, a no-key suffix and an id suffix on collisions. */
export function profileLabels(view: Pick<ModelSettingsView, 'profiles'>): Map<string, string> {
	const base = new Map<string, string>();
	for (const profile of view.profiles) {
		const contents = nameFor(profile);
		const nickname = hasCustomName(profile) ? profile.name.trim() : '';
		const needsKey = (providerConfig(profile.providerType)?.requiresApiKey ?? true) && !profile.apiKeyConfigured;
		base.set(profile.id, `${nickname ? `${nickname} — ` : ''}${contents}${needsKey ? ' · no key' : ''}`);
	}
	const labels = new Map(base);
	const groups = new Map<string, string[]>();
	for (const [id, label] of base) groups.set(label, [...(groups.get(label) ?? []), id]);
	for (const ids of groups.values()) {
		if (ids.length < 2) continue;
		// Four characters of the id, more only if those collide too.
		let length = 4;
		while (length < 16 && new Set(ids.map(id => shortId(id, length))).size < ids.length) length += 4;
		for (const id of ids) labels.set(id, `${base.get(id)} · #${shortId(id, length)}`);
	}
	return labels;
}

export function labelFor(view: Pick<ModelSettingsView, 'profiles'>, profileId: string): string {
	return profileLabels(view).get(profileId) ?? profileId;
}

/** Any non-default field on an override; migration bookkeeping metadata does not count. */
export function isCustomized(override: ModelTaskOverride | TaskRow | null | undefined): boolean {
	if (!override) return false;
	return Boolean(override.profileId)
		|| (override.enabled !== null && override.enabled !== undefined)
		|| Object.keys(override.parameters ?? {}).length > 0
		|| Boolean(override.systemPromptOverride)
		|| (override.fallbackProfileIds?.length ?? 0) > 0
		|| Object.keys(override.budget ?? {}).length > 0
		|| Object.keys(override.metadata ?? {}).some(key => !BOOKKEEPING_METADATA.has(key));
}

// ── Working copy of the settings ──

function profileRow(profile: ModelProfile | ModelSettingsProfileView | ProfileRow): ProfileRow {
	return {
		id: profile.id,
		name: profile.name,
		providerType: profile.providerType,
		baseUrl: profile.baseUrl ?? null,
		apiKeyRef: profile.apiKeyRef ?? null,
		model: profile.model,
		contextWindowTokens: profile.contextWindowTokens ?? null,
		capabilities: { ...(profile.capabilities ?? {}) },
		generation: { ...(profile.generation ?? {}) },
		metadata: { ...(profile.metadata ?? {}) },
	};
}

function emptyRole(role: ModelRoleId): RoleRow {
	return { role, profileId: null, fallbackProfileIds: [], metadata: {} };
}

function roleRow(setting: ModelRoleSetting): RoleRow {
	return { role: setting.role, profileId: setting.profileId ?? null, fallbackProfileIds: [...(setting.fallbackProfileIds ?? [])], metadata: { ...(setting.metadata ?? {}) } };
}

function emptyOverride(taskId: string): TaskRow {
	return { taskId, profileId: null, enabled: null, parameters: {}, systemPromptOverride: null, fallbackProfileIds: [], budget: {}, metadata: {} };
}

function overrideRow(override: ModelTaskOverride): TaskRow {
	return {
		taskId: override.taskId,
		profileId: override.profileId ?? null,
		enabled: override.enabled ?? null,
		parameters: { ...(override.parameters ?? {}) },
		systemPromptOverride: override.systemPromptOverride ?? null,
		fallbackProfileIds: [...(override.fallbackProfileIds ?? [])],
		budget: { ...(override.budget ?? {}) },
		metadata: { ...(override.metadata ?? {}) },
	};
}

interface SettingsState {
	profiles: Map<string, ProfileRow>;
	roles: Map<ModelRoleId, RoleRow>;
	/** Active and retired overrides alike: both reference profiles. */
	overrides: Map<string, TaskRow>;
	retiredLabels: Map<string, string>;
}

function stateOf(view: ModelSettingsView): SettingsState {
	const roles = new Map<ModelRoleId, RoleRow>(modelRoleIds.map(role => [role, emptyRole(role)]));
	for (const role of view.roles) if (role.setting) roles.set(role.id, roleRow(role.setting));
	const overrides = new Map<string, TaskRow>();
	for (const task of view.tasks) if (task.override) overrides.set(task.definition.id, overrideRow(task.override));
	for (const override of view.retiredOverrides ?? []) overrides.set(override.taskId, overrideRow(override));
	return {
		profiles: new Map(view.profiles.map(profile => [profile.id, profileRow(profile)])),
		roles,
		overrides,
		retiredLabels: new Map((view.retiredOverrides ?? []).map(override => [override.taskId, override.label])),
	};
}

interface Draft extends SettingsState {
	view: ModelSettingsView;
	clearTaskIds: Set<string>;
	deleteProfileIds: Set<string>;
	/** Profiles a change stopped referencing somewhere; checked for orphans at the end. */
	touched: Set<string>;
	newId: () => string;
}

function randomHex(length: number): string {
	const cryptoApi = globalThis.crypto;
	if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID().replace(/-/g, '').slice(0, length);
	// randomUUID needs a secure context; a plain-http LAN address still has getRandomValues.
	const bytes = new Uint8Array(Math.ceil(length / 2));
	if (typeof cryptoApi?.getRandomValues === 'function') cryptoApi.getRandomValues(bytes);
	else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
	return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, length);
}

function createDraft(view: ModelSettingsView, options: PlanOptions = {}): Draft {
	return {
		...stateOf(view),
		view,
		clearTaskIds: new Set(),
		deleteProfileIds: new Set(),
		touched: new Set(),
		newId: options.newProfileId ?? (() => `profile_${randomHex(16)}`),
	};
}

/** JSON with sorted keys and without undefined members, for "did this row change" checks. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
		? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)))
		: item);
}

function referencesOf(row: { profileId: string | null; fallbackProfileIds: string[] } | undefined): string[] {
	return row ? [row.profileId, ...row.fallbackProfileIds].filter((id): id is string => Boolean(id)) : [];
}

function usersIn(state: SettingsState, profileId: string): ProfileUser[] {
	const users: ProfileUser[] = [];
	const via = (row: { profileId: string | null; fallbackProfileIds: string[] }) =>
		row.profileId === profileId ? 'profile' as const : row.fallbackProfileIds.includes(profileId) ? 'fallback' as const : null;
	for (const row of state.roles.values()) {
		const kind = via(row);
		if (kind) users.push({ kind: 'role', id: row.role, label: MODEL_ROLES[row.role].label, via: kind });
	}
	for (const row of state.overrides.values()) {
		const kind = via(row);
		if (!kind) continue;
		const definition = modelTaskDefinition(row.taskId);
		const active = definition?.status === 'active';
		users.push({
			kind: active ? 'task' : 'retiredTask',
			id: row.taskId,
			label: (active ? definition?.label : state.retiredLabels.get(row.taskId) ?? definition?.label) ?? row.taskId,
			via: kind,
		});
	}
	return users;
}

/** Everything that references a profile: roles, role fallbacks, active and retired overrides and their fallbacks. */
export function usersOf(view: ModelSettingsView, profileId: string): ProfileUser[] {
	return usersIn(stateOf(view), profileId);
}

/** The job itself: its role, plus (for a role) its own primary task pointing at the same configuration. */
function isOwnerUser(owner: ProfileOwner, user: ProfileUser): boolean {
	if (owner.kind === 'task') return user.kind === 'task' && user.id === owner.id;
	return (user.kind === 'role' && user.id === owner.id) || (user.kind === 'task' && user.id === MODEL_ROLES[owner.id].primaryTaskId);
}

/** Users besides the job itself; the drawer's impact line names these. */
export function otherUsers(view: ModelSettingsView, profileId: string, owner: ProfileOwner): ProfileUser[] {
	return usersOf(view, profileId).filter(user => !isOwnerUser(owner, user));
}

function isExclusive(state: SettingsState, profileId: string, owner: ProfileOwner): boolean {
	return usersIn(state, profileId).every(user => isOwnerUser(owner, user));
}

function liveProfile(draft: Draft, id: string | null | undefined): ProfileRow | undefined {
	return id && !draft.deleteProfileIds.has(id) ? draft.profiles.get(id) : undefined;
}

function roleOf(draft: Draft, role: ModelRoleId): RoleRow {
	return draft.roles.get(role) ?? emptyRole(role);
}

function overrideOf(draft: Draft, taskId: string): TaskRow {
	return draft.overrides.get(taskId) ?? emptyOverride(taskId);
}

function setRole(draft: Draft, row: RoleRow): void {
	for (const id of referencesOf(draft.roles.get(row.role))) draft.touched.add(id);
	draft.roles.set(row.role, row);
}

function setOverride(draft: Draft, row: TaskRow): void {
	for (const id of referencesOf(draft.overrides.get(row.taskId))) draft.touched.add(id);
	draft.overrides.set(row.taskId, row);
}

function clearOverride(draft: Draft, taskId: string): void {
	for (const id of referencesOf(draft.overrides.get(taskId))) draft.touched.add(id);
	draft.overrides.delete(taskId);
	draft.clearTaskIds.add(taskId);
}

function activeDefinition(taskId: string) {
	const definition = modelTaskDefinition(taskId);
	if (!definition || definition.status !== 'active') throw new ModelPlanError(`Unknown or retired model task "${taskId}".`);
	return definition;
}

/**
 * The save that turns the original view into the draft: changed rows only, plus any
 * settings_ui profile the change left unreferenced (never a migration, legacy or
 * nicknamed one). Null when nothing changes.
 */
function finish(draft: Draft): ModelSettingsPlan | null {
	for (const id of draft.touched) {
		const profile = liveProfile(draft, id);
		if (!profile || profile.metadata.source !== 'settings_ui' || hasCustomName(profile)) continue;
		if (usersIn(draft, id).length === 0) draft.deleteProfileIds.add(id);
	}
	const original = stateOf(draft.view);
	const plan: ModelSettingsPlan = {};
	const profiles = [...draft.profiles.values()].filter(row => !draft.deleteProfileIds.has(row.id) && stableJson(row) !== stableJson(original.profiles.get(row.id)));
	const roles = [...draft.roles.values()].filter(row => stableJson(row) !== stableJson(original.roles.get(row.role) ?? emptyRole(row.role)));
	const tasks = [...draft.overrides.values()].filter(row => !draft.clearTaskIds.has(row.taskId)
		&& stableJson(row) !== stableJson(original.overrides.get(row.taskId) ?? emptyOverride(row.taskId)));
	const clearTaskIds = [...draft.clearTaskIds].filter(id => original.overrides.has(id));
	const deleteProfileIds = [...draft.deleteProfileIds].filter(id => original.profiles.has(id));
	if (profiles.length) plan.profiles = profiles;
	if (roles.length) plan.roles = roles;
	if (tasks.length) plan.tasks = tasks;
	if (clearTaskIds.length) plan.clearTaskIds = clearTaskIds;
	if (deleteProfileIds.length) plan.deleteProfileIds = deleteProfileIds;
	return Object.keys(plan).length ? plan : null;
}

// ── Contents ──

/** Generation with temperature and max tokens always present: from the source, else the role default. */
function requiredGeneration(source: ModelGenerationParameters | undefined, role: ModelRoleId): ModelGenerationParameters {
	const defaults = ROLE_DEFAULT_GENERATION[role];
	const generation = compactGeneration(source ?? defaults);
	return compactGeneration({
		...generation,
		temperature: generation.temperature ?? defaults.temperature,
		maxTokens: generation.maxTokens ?? defaults.maxTokens,
	});
}

/** The stored endpoint spelling already used on this connection, else the given one, else the catalog URL. */
function storedBaseUrl(draft: Draft, connection: ModelConnection): string | null {
	const key = connectionKey(connection);
	const existing = [...draft.profiles.values()].find(profile => connectionKey(profile) === key);
	if (existing) return existing.baseUrl;
	return connection.baseUrl?.trim() || providerConfig(connection.providerType)?.baseUrl || null;
}

/** Service tiers are an OpenRouter request field; a configuration on another provider never carries one. */
export function supportsServiceTier(providerType: string): boolean {
	return providerType === 'openrouter';
}

/**
 * A configuration's generation as a source for another one. A tier comes along only from an
 * OpenRouter configuration, where it runs; one left on another provider's configuration (by the
 * legacy settings commands) never runs and is not copied anywhere.
 */
function sourceGeneration(profile: Pick<ProfileContents, 'providerType' | 'generation'> | null | undefined): ModelGenerationParameters | undefined {
	if (!profile) return undefined;
	if (!profile.generation.serviceTier || supportsServiceTier(profile.providerType)) return profile.generation;
	const { serviceTier: _tier, ...rest } = profile.generation;
	return rest;
}

function contentsFor(draft: Draft, connection: ModelConnection, model: string, generation: ModelGenerationParameters, contextWindowTokens: number | null): ProfileContents {
	const trimmed = model.trim();
	if (!trimmed) throw new ModelPlanError('Choose a model.');
	const problem = connectionProblem(connection.providerType, connection.baseUrl ?? null);
	if (problem) throw new ModelPlanError(problem);
	const { serviceTier, ...rest } = generation;
	return {
		providerType: connection.providerType,
		baseUrl: storedBaseUrl(draft, connection),
		apiKeyRef: connection.apiKeyRef?.trim() || null,
		model: trimmed,
		contextWindowTokens,
		// A tier copied from the previous model follows only onto another OpenRouter model.
		generation: serviceTier && supportsServiceTier(connection.providerType) ? { ...rest, serviceTier } : rest,
	};
}

function ownerRole(owner: ProfileOwner): ModelRoleId {
	return owner.kind === 'role' ? owner.id : activeDefinition(owner.id).role;
}

function ownerProfileId(draft: Draft, owner: ProfileOwner): string | null {
	return owner.kind === 'role' ? roleOf(draft, owner.id).profileId : draft.overrides.get(owner.id)?.profileId ?? null;
}

/** Only the content fields, so a spread never carries an id, name or metadata along. */
function pickContents(value: ProfileContents): ProfileContents {
	return {
		providerType: value.providerType,
		baseUrl: value.baseUrl ?? null,
		apiKeyRef: value.apiKeyRef ?? null,
		model: value.model,
		contextWindowTokens: value.contextWindowTokens ?? null,
		generation: compactGeneration(value.generation),
	};
}

function editInPlace(draft: Draft, current: ProfileRow, contents: ProfileContents): void {
	const next: ProfileRow = { ...current, ...pickContents(contents) };
	next.name = hasCustomName(current) ? current.name : nameFor(next);
	draft.profiles.set(current.id, next);
}

function createProfile(draft: Draft, owner: ProfileOwner, contents: ProfileContents): string {
	let id = draft.newId();
	while (draft.profiles.has(id)) id = draft.newId();
	const row: ProfileRow = {
		id,
		name: nameFor(contents),
		...pickContents(contents),
		capabilities: {},
		metadata: { source: 'settings_ui', createdFor: `${owner.kind}:${owner.id}` },
	};
	draft.profiles.set(id, row);
	return id;
}

/** An existing profile with these contents, preferring one already in use. */
function findByContents(draft: Draft, key: string): ProfileRow | undefined {
	const matches = [...draft.profiles.values()].filter(profile => !draft.deleteProfileIds.has(profile.id) && contentKey(profile) === key);
	return matches.find(profile => usersIn(draft, profile.id).length > 0) ?? matches[0];
}

function findOrCreate(draft: Draft, owner: ProfileOwner, contents: ProfileContents): string {
	return findByContents(draft, contentKey(contents))?.id ?? createProfile(draft, owner, contents);
}

function resolveInDraft(draft: Draft, owner: ProfileOwner, contents: ProfileContents, applyTo: ApplyTo): { id: string; action: 'reuse' | 'edit' | 'create' } {
	const current = liveProfile(draft, ownerProfileId(draft, owner));
	if (applyTo === 'all' && current) {
		editInPlace(draft, current, contents);
		return { id: current.id, action: 'edit' };
	}
	const key = contentKey(contents);
	if (current && contentKey(current) === key) return { id: current.id, action: 'reuse' };
	const reuse = findByContents(draft, key);
	if (reuse) return { id: reuse.id, action: 'reuse' };
	if (current && isExclusive(draft, current.id, owner)) {
		editInPlace(draft, current, contents);
		return { id: current.id, action: 'edit' };
	}
	return { id: createProfile(draft, owner, contents), action: 'create' };
}

/**
 * Which profile a job should use for these contents. 'all' edits the current profile in
 * place; otherwise an identical profile is reused, the current one is edited in place when
 * only this job uses it, or a new settings_ui profile is created. `profile` is the row to
 * save when one was edited or created.
 */
export function resolveProfileForContents(view: ModelSettingsView, owner: ProfileOwner, contents: ProfileContents, applyTo: ApplyTo = 'owner',
	options: PlanOptions = {}): { profileId: string; action: 'reuse' | 'edit' | 'create'; profile: ProfileRow | null } {
	const draft = createDraft(view, options);
	const resolved = resolveInDraft(draft, owner, contents, applyTo);
	return { profileId: resolved.id, action: resolved.action, profile: resolved.action === 'reuse' ? null : draft.profiles.get(resolved.id) ?? null };
}

function pointRole(draft: Draft, role: ModelRoleId, profileId: string | null): void {
	const row = roleOf(draft, role);
	if (row.profileId !== profileId) setRole(draft, { ...row, profileId });
}

/** The row's own primary task follows the row again (it would otherwise keep running its own model). */
function releasePrimaryOverride(draft: Draft, role: ModelRoleId, onlyProfileId?: string | null): void {
	const taskId = MODEL_ROLES[role].primaryTaskId;
	const override = draft.overrides.get(taskId);
	if (!override?.profileId) return;
	if (onlyProfileId !== undefined && override.profileId !== onlyProfileId) return;
	setOverride(draft, { ...override, profileId: null });
}

function setTaskEnabled(draft: Draft, taskId: string, enabled: boolean | null): void {
	const definition = activeDefinition(taskId);
	if (enabled === false && !definition.optional) throw new ModelPlanError(`${definition.label} is required and cannot be turned off.`);
	const stored = enabled === null || enabled === definition.defaultEnabled ? null : enabled;
	const row = overrideOf(draft, taskId);
	if (row.enabled !== stored) setOverride(draft, { ...row, enabled: stored });
}

function mergeTaskMetadata(draft: Draft, taskId: string, patch: Record<string, unknown>): void {
	activeDefinition(taskId);
	const row = overrideOf(draft, taskId);
	const metadata: Record<string, unknown> = { ...row.metadata };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		if (value === null) delete metadata[key];
		else metadata[key] = value;
	}
	setOverride(draft, { ...row, metadata });
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ── Derived views ──

export function rolePrimaryTask(view: ModelSettingsView, role: ModelRoleId): ModelSettingsTaskView | null {
	return view.tasks.find(task => task.definition.id === MODEL_ROLES[role].primaryTaskId) ?? null;
}

function viewProfile(view: ModelSettingsView, id: string | null | undefined): ModelSettingsProfileView | undefined {
	return id ? view.profiles.find(profile => profile.id === id) : undefined;
}

/** What a task inherits before its own parameters: its profile (own or role) then the task's built-in values. */
export function inheritedTaskParameters(view: ModelSettingsView, taskId: string): ModelGenerationParameters {
	const task = view.tasks.find(item => item.definition.id === taskId);
	const definition = task?.definition ?? modelTaskDefinition(taskId);
	if (!definition) return {};
	const role = view.roles.find(item => item.id === definition.role);
	const profile = viewProfile(view, task?.override?.profileId) ?? viewProfile(view, role?.setting?.profileId);
	return mergeModelParameters(profile?.generation, definition.parameterDefaults);
}

/** The values the server runs the task with (its own merge, mergeModelParameters). */
export function effectiveTaskParameters(view: ModelSettingsView, taskId: string): ModelGenerationParameters {
	const task = view.tasks.find(item => item.definition.id === taskId);
	if (!task) return {};
	const profile = viewProfile(view, task.provenance.profileId);
	return mergeModelParameters(profile?.generation, task.definition.parameterDefaults, task.override?.parameters);
}

export interface TaskModelOption {
	id: string;
	label: string;
	disabled: boolean;
	/** Why it cannot run this task, shown with the option. */
	note: string | null;
}

function jobRole(user: ProfileUser): ModelRoleId | null {
	if (user.kind === 'role') return user.id as ModelRoleId;
	return modelTaskDefinition(user.id)?.role ?? null;
}

/**
 * The Advanced task Model select: configurations in use, plus the task's own. Image
 * generation lists image providers only; Decisions offers decision models only; any other
 * (text) task never offers a decision model, nor a configuration only the Image job uses.
 * The task's current configuration stays selectable so the select can show it.
 */
export function taskModelOptions(view: ModelSettingsView, taskId: string): TaskModelOption[] {
	const definition = modelTaskDefinition(taskId);
	if (!definition || definition.status !== 'active') return [];
	const state = stateOf(view);
	const labels = profileLabels(view);
	const current = view.tasks.find(task => task.definition.id === taskId)?.override?.profileId ?? null;
	return view.profiles.flatMap(profile => {
		const users = usersIn(state, profile.id).filter(user => user.kind !== 'retiredTask');
		if (profile.id !== current && users.length === 0) return [];
		if (definition.role === 'image' && !isImageProviderType(profile.providerType)) return [];
		const note = definition.role === 'decisions'
			? supportsDecisionModel(profile.providerType, profile.model) ? null : 'not a decision model'
			: definition.role === 'image' ? null
			: isImageOnlyProviderType(profile.providerType) ? 'image only'
			: isDecisionModel(profile.model) ? 'decision model'
			: users.length > 0 && users.every(user => jobRole(user) === 'image') ? 'image model' : null;
		const label = labels.get(profile.id) ?? profile.id;
		return [{ id: profile.id, label: note ? `${label} (${note})` : label, disabled: Boolean(note) && profile.id !== current, note }];
	});
}

/** May a connection to this provider appear in a model picker of this kind? An image-only provider serves the image picker alone. */
export function providerServesPicker(providerType: string, flavor: 'decisions' | 'image' | 'text'): boolean {
	return flavor === 'image' ? isImageProviderType(providerType) : !isImageOnlyProviderType(providerType);
}

/** True when the image picker's list for this provider is complete: an id typed by hand is never accepted. */
export function providerHasFixedImageModels(providerType: string): boolean {
	return providerType === 'sogni';
}

export type ServiceTierChoiceId = 'standard' | ModelServiceTier;

/** One option of a job's Service tier control. */
export interface ServiceTierChoice {
	id: ServiceTierChoiceId;
	label: string;
	/** "$1 / $5" per million input / output tokens, "not offered", "…" while loading, or '' when unknown. */
	price: string;
	/** False when OpenRouter's list for the model has no endpoint at this tier; null when that is unknown. */
	offered: boolean | null;
	selected: boolean;
	disabled: boolean;
}

/** One tier of a model as OpenRouter lists it ('default' is standard); the shape of settings.models.serviceTiers. */
export interface ServiceTierPrice {
	tier: string;
	inputPerMillion: number | null;
	outputPerMillion: number | null;
}

const SERVICE_TIER_OPTIONS: ReadonlyArray<{ id: ServiceTierChoiceId; label: string; listed: string }> = [
	{ id: 'standard', label: 'Standard', listed: 'default' },
	{ id: 'flex', label: 'Flex', listed: 'flex' },
	{ id: 'priority', label: 'Priority', listed: 'priority' },
];

/**
 * A price per million tokens: whole dollars as is, cents from a dollar up, and three significant
 * figures below a dollar, so $0.075 is not shown as $0.07 and a small price never as $0.00.
 */
export function usdPerMillion(value: number): string {
	if (Number.isInteger(value)) return `$${value}`;
	const decimals = value >= 1 ? 2 : Math.min(8, Math.max(2, 2 - Math.floor(Math.log10(value))));
	// At least cents; trailing zeros past them are dropped ($0.0750 → $0.075, $0.300 → $0.30).
	return `$${value.toFixed(decimals).replace(/(\.\d{2}\d*?)0+$/, '$1')}`;
}

/**
 * The Service tier options for a job from its model's OpenRouter tiers: null while the lookup runs,
 * empty when it failed (every tier stays selectable, unpriced). A tier the model does not offer is
 * disabled unless it is the saved one, which `savedNotOffered` reports: such requests run at standard.
 */
export function serviceTierChoices(offers: ServiceTierPrice[] | null, saved: ModelServiceTier | null | undefined): { choices: ServiceTierChoice[]; savedNotOffered: boolean } {
	const known = Boolean(offers?.length);
	const selected: ServiceTierChoiceId = saved ?? 'standard';
	const choices = SERVICE_TIER_OPTIONS.map(option => {
		const offer = offers?.find(item => item.tier === option.listed) ?? null;
		const offered = !known ? null : option.id === 'standard' || Boolean(offer);
		const price = offered === false ? 'not offered'
			: offer && offer.inputPerMillion !== null && offer.outputPerMillion !== null ? `${usdPerMillion(offer.inputPerMillion)} / ${usdPerMillion(offer.outputPerMillion)}`
			: offers === null ? '…' : '';
		return { id: option.id, label: option.label, price, offered, selected: option.id === selected, disabled: offered === false && option.id !== selected };
	});
	return { choices, savedNotOffered: Boolean(saved) && choices.some(choice => choice.id === saved && choice.offered === false) };
}

export interface ModelReadiness {
	/** Every required task (narrative, classifier, memory, arcCondensation) is ready. */
	ready: boolean;
	failing: ModelSettingsTaskView[];
	warnings: Array<{ taskId: string; message: string }>;
}

/** Task ids are unique among the warnings (the status strip keys them by id); a task's messages are joined. */
export function modelReadiness(view: ModelSettingsView): ModelReadiness {
	const failing = view.tasks.filter(task => !task.definition.optional && task.provenance.status !== 'ready');
	const warnings: ModelReadiness['warnings'] = [];
	const warn = (taskId: string, message: string) => {
		const existing = warnings.find(warning => warning.taskId === taskId);
		if (existing) existing.message = `${existing.message} ${message}`;
		else warnings.push({ taskId, message });
	};
	for (const task of view.tasks) {
		if (!task.definition.optional || !task.provenance.enabled || task.provenance.status !== 'needs_configuration') continue;
		const needsKey = /needs an API key/i.test(task.provenance.reason ?? '');
		warn(task.definition.id, `${task.definition.label} is on but ${needsKey ? 'needs an API key' : 'needs setup'}.`);
	}
	const batch = view.tasks.find(task => task.definition.id === 'batchAuthoring');
	if (batch?.provenance.enabled && !asRecord(batch.override?.metadata).batchBudget) {
		warn('batchAuthoring', 'Batch helpers need a spend ceiling (Authoring drawer), unless the server environment sets MYTHENGINE_BATCH_* values.');
	}
	return { ready: failing.length === 0, failing, warnings };
}

export interface ModelConnectionSummary extends ModelConnection {
	key: string;
	providerName: string;
	/** The endpoint host when it is not the provider's default. */
	host: string | null;
	requiresApiKey: boolean;
	/** 'env:NAME', or '' without a key name. */
	keyRef: string;
	keyStatus: ModelKeyStatus | null;
	keyState: 'configured' | 'missing' | 'not_needed';
	/** A role, an active task or a fallback uses it (directly or as the server default). */
	inUse: boolean;
	profileIds: string[];
	users: ProfileUser[];
}

function keyStatusFor(view: ModelSettingsView, ref: string | null | undefined): ModelKeyStatus | null {
	const normalized = normalizeApiKeyRef(ref);
	return normalized ? view.keys.find(key => key.ref === normalized) ?? null : null;
}

/**
 * The Connections strip: every distinct provider + endpoint + key name among profiles in
 * use (roles, active overrides, fallbacks) or still usable (key configured or not needed),
 * the server defaults core roles run on, and the default endpoint of every provider whose
 * catalog key is configured. Orphan profiles without a configured key add nothing.
 */
export function deriveConnections(view: ModelSettingsView): ModelConnectionSummary[] {
	const state = stateOf(view);
	const byKey = new Map<string, ModelConnectionSummary>();
	const entry = (connection: ModelConnection): ModelConnectionSummary => {
		const key = connectionKey(connection);
		const existing = byKey.get(key);
		if (existing) return existing;
		const requiresApiKey = providerConfig(connection.providerType)?.requiresApiKey ?? true;
		const keyStatus = keyStatusFor(view, connection.apiKeyRef);
		const summary: ModelConnectionSummary = {
			...connectionOf(connection),
			key,
			providerName: providerName(connection.providerType),
			host: customEndpointLabel(connection.providerType, connection.baseUrl),
			requiresApiKey,
			keyRef: normalizeApiKeyRef(connection.apiKeyRef),
			keyStatus,
			keyState: !requiresApiKey ? 'not_needed' : keyStatus?.configured ? 'configured' : 'missing',
			inUse: false,
			profileIds: [],
			users: [],
		};
		byKey.set(key, summary);
		return summary;
	};
	const addUser = (summary: ModelConnectionSummary, user: ProfileUser) => {
		if (!summary.users.some(existing => existing.kind === user.kind && existing.id === user.id)) summary.users.push(user);
		if (user.kind !== 'retiredTask') summary.inUse = true;
	};
	for (const profile of view.profiles) {
		const users = usersIn(state, profile.id);
		const active = users.some(user => user.kind !== 'retiredTask');
		const requiresApiKey = providerConfig(profile.providerType)?.requiresApiKey ?? true;
		if (!active && requiresApiKey && !keyStatusFor(view, profile.apiKeyRef)?.configured) continue;
		const summary = entry(profile);
		summary.profileIds.push(profile.id);
		for (const user of users) addUser(summary, user);
	}
	for (const role of ENVIRONMENT_ROLES) {
		const environment = view.environmentDefaults?.[role];
		if (!environment || rolePrimaryTask(view, role)?.provenance.source !== 'environment') continue;
		addUser(entry(environment), { kind: 'role', id: role, label: MODEL_ROLES[role].label, via: 'environment' });
	}
	for (const key of view.keys) {
		if (!key.configured) continue;
		for (const providerType of key.providerTypes) {
			if (normalizeApiKeyRef(catalogKeyRefFor(providerType)) !== key.ref) continue;
			entry({ providerType, baseUrl: providerConfig(providerType)?.baseUrl || null, apiKeyRef: key.ref });
		}
	}
	return [...byKey.values()].sort((a, b) => Number(b.inUse) - Number(a.inUse)
		|| a.providerName.localeCompare(b.providerName) || (a.host ?? '').localeCompare(b.host ?? ''));
}

export function profilesOnConnection(view: ModelSettingsView, key: string): ModelSettingsProfileView[] {
	return view.profiles.filter(profile => connectionKey(profile) === key);
}

/** The key name a provider's connection uses: one already saved on a profile (in use first), else the catalog name. */
export function keyRefForProvider(view: ModelSettingsView, providerType: string): string {
	const state = stateOf(view);
	const candidates = view.profiles.filter(profile => profile.providerType === providerType && normalizeApiKeyRef(profile.apiKeyRef));
	const chosen = candidates.find(profile => usersIn(state, profile.id).length > 0) ?? candidates[0];
	return chosen ? normalizeApiKeyRef(chosen.apiKeyRef) : catalogKeyRefFor(providerType);
}

/** Catalog suggestions for the onboarding "Use these models" preview. */
export function recommendedModels(providerType: string): Record<ModelEnvironmentDefaultRole, string | null> {
	const provider = providerConfig(providerType);
	const fallback = provider?.fallbackModels[0] ?? null;
	return {
		gameMaster: provider?.services?.narrative.model ?? fallback,
		classifier: provider?.services?.classification.model ?? fallback,
		summaries: provider?.services?.memory.model ?? fallback,
	};
}

export interface UnusedProfile {
	profile: ModelSettingsProfileView;
	label: string;
	/** The stored name, when it differs from the name built from the contents. */
	storedName: string | null;
	source: string | null;
	/** Retired tasks that still reference it; Remove unused clears them too. */
	retiredUsers: string[];
	/**
	 * Retired tasks that keep it even when everything unused is removed, because they also
	 * reference a configuration in use. Clearing those leftovers first makes it removable.
	 */
	heldBy: string[];
}

interface CleanupOutcome {
	/** Profiles the save deletes. */
	remove: Set<string>;
	/** Retired leftovers it clears: every profile they reference is deleted. */
	clearTaskIds: string[];
	/** Requested profiles it keeps: in use, or held by these retired leftovers. */
	kept: Map<string, { inUse: boolean; heldBy: string[] }>;
}

/**
 * What removing these profiles really does. A profile an active job uses is kept. Retired
 * leftovers referencing only removed profiles are cleared in the same save (the server clears
 * overrides before its delete guard runs); a leftover that also references a kept profile is
 * not cleared, so it keeps every profile it references (transitively).
 */
function cleanupOutcome(state: SettingsState, profileIds: string[]): CleanupOutcome {
	const requested = [...new Set(profileIds.filter(id => state.profiles.has(id)))];
	const inUse = new Set(requested.filter(id => usersIn(state, id).some(user => user.kind !== 'retiredTask')));
	const remove = new Set(requested.filter(id => !inUse.has(id)));
	const retired = [...state.overrides.values()].filter(row => modelTaskDefinition(row.taskId)?.status !== 'active');
	const heldBy = new Map<string, Set<string>>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const row of retired) {
			const references = referencesOf(row);
			if (!references.some(id => remove.has(id)) || references.every(id => remove.has(id))) continue;
			for (const id of references) {
				if (!remove.delete(id)) continue;
				changed = true;
				heldBy.set(id, (heldBy.get(id) ?? new Set()).add(state.retiredLabels.get(row.taskId) ?? modelTaskDefinition(row.taskId)?.label ?? row.taskId));
			}
		}
	}
	const clearTaskIds = retired.filter(row => {
		const references = referencesOf(row);
		return references.length > 0 && references.every(id => remove.has(id));
	}).map(row => row.taskId);
	const kept = new Map(requested.filter(id => !remove.has(id)).map(id => [id, { inUse: inUse.has(id), heldBy: [...(heldBy.get(id) ?? [])] }]));
	return { remove, clearTaskIds, kept };
}

/** Profiles no role, active task or fallback uses. */
export function unusedProfiles(view: ModelSettingsView): UnusedProfile[] {
	const state = stateOf(view);
	const labels = profileLabels(view);
	const unused = view.profiles.filter(profile => usersIn(state, profile.id).every(user => user.kind === 'retiredTask'));
	// Held even with every unused profile selected: only a clear of the leftover frees it.
	const { kept } = cleanupOutcome(state, unused.map(profile => profile.id));
	return unused.map(profile => {
		const generated = nameFor(profile);
		return {
			profile,
			label: labels.get(profile.id) ?? generated,
			storedName: profile.name !== generated ? profile.name : null,
			source: typeof profile.metadata.source === 'string' ? profile.metadata.source : typeof profile.metadata.migratedFrom === 'string' ? 'migration' : null,
			retiredUsers: usersIn(state, profile.id).map(user => user.label),
			heldBy: kept.get(profile.id)?.heldBy ?? [],
		};
	});
}

export interface CleanupPreview {
	/** Profiles Remove unused deletes. */
	removed: string[];
	/** Selected profiles it keeps, with the reason for the player. */
	kept: Array<{ profileId: string; reason: string }>;
}

/** What "Remove selected" will delete and keep, for its confirmation and status line. */
export function cleanupPreview(view: ModelSettingsView, profileIds: string[]): CleanupPreview {
	const outcome = cleanupOutcome(stateOf(view), profileIds);
	return {
		removed: [...outcome.remove],
		kept: [...outcome.kept].map(([profileId, why]) => ({
			profileId,
			reason: why.inUse ? 'now in use' : `still referenced by the retired ${why.heldBy.join(', ')} leftover, which also uses a configuration that stays`,
		})),
	};
}

/** Profiles whose stored name no longer describes them (nicknames excluded). */
export function renameCandidates(view: ModelSettingsView): ModelSettingsProfileView[] {
	return view.profiles.filter(profile => !hasCustomName(profile) && profile.name !== nameFor(profile));
}

// ── Plans ──

/** Pick a model for a role. The role's primary task follows the row again. */
export function planRoleModel(view: ModelSettingsView, change: { role: ModelRoleId; connection: ModelConnection; model: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const { role, connection } = change;
	const current = liveProfile(draft, roleOf(draft, role).profileId);
	const model = change.model.trim();
	const sameModel = Boolean(current && current.providerType === connection.providerType && current.model === model);
	const contextWindowTokens = role === 'decisions' ? decisionModel(connection.providerType, model)?.contextWindowTokens ?? 32000
		: sameModel ? current?.contextWindowTokens ?? null : null;
	const contents = contentsFor(draft, connection, model, requiredGeneration(sourceGeneration(current), role), contextWindowTokens);
	const resolved = resolveInDraft(draft, { kind: 'role', id: role }, contents, 'owner');
	pointRole(draft, role, resolved.id);
	releasePrimaryOverride(draft, role);
	return finish(draft);
}

/** "Server default" for a core role: no profile, so the server's environment model runs. */
export function planRoleServerDefault(view: ModelSettingsView, change: { role: ModelEnvironmentDefaultRole }, options?: PlanOptions): ModelSettingsPlan | null {
	if (MODEL_ROLES[change.role].requiresExplicitProfile) throw new ModelPlanError(`${MODEL_ROLES[change.role].label} has no server default.`);
	const draft = createDraft(view, options);
	pointRole(draft, change.role, null);
	releasePrimaryOverride(draft, change.role);
	return finish(draft);
}

/** A drawer field: the role's configuration with one generation value (or the context window) changed. */
export function planRoleGeneration(view: ModelSettingsView, change: { role: ModelRoleId; patch: RoleGenerationPatch; applyTo?: ApplyTo }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const { role } = change;
	const currentId = roleOf(draft, role).profileId;
	const current = liveProfile(draft, currentId);
	if (!current) throw new ModelPlanError(`Pick a model for ${MODEL_ROLES[role].label} to customize it.`);
	const generation: Record<string, unknown> = { ...sourceGeneration(current) };
	let contextWindowTokens = current.contextWindowTokens;
	for (const [key, value] of Object.entries(change.patch)) {
		if (value === undefined) continue;
		const problem = generationProblem(key as GenerationKey | 'contextWindowTokens', value);
		if (problem) throw new ModelPlanError(problem);
		if (key === 'serviceTier' && value !== null && !supportsServiceTier(current.providerType)) throw new ModelPlanError('Service tiers are available on OpenRouter models only.');
		if (key === 'contextWindowTokens') contextWindowTokens = value as number | null;
		else if ((GENERATION_KEYS as readonly string[]).includes(key)) {
			if (value === null) delete generation[key];
			else generation[key] = value;
		}
	}
	const contents: ProfileContents = { ...pickContents(current), contextWindowTokens, generation: requiredGeneration(generation as ModelGenerationParameters, role) };
	if (contentKey(contents) === contentKey(current)) return null;
	const resolved = resolveInDraft(draft, { kind: 'role', id: role }, contents, change.applyTo ?? 'owner');
	if (resolved.id !== currentId) {
		pointRole(draft, role, resolved.id);
		// A primary override on the old configuration moves with the row.
		releasePrimaryOverride(draft, role, currentId);
	}
	return finish(draft);
}

/** "Follow row": drop the task's own value for one key, or its own model. Never touches contextBudget. */
export function planFollowRow(view: ModelSettingsView, change: { taskId: string; key: GenerationKey | 'model' }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	activeDefinition(change.taskId);
	const row = draft.overrides.get(change.taskId);
	if (!row) return null;
	if (change.key === 'model') {
		if (row.profileId) setOverride(draft, { ...row, profileId: null });
	} else if ((GENERATION_KEYS as readonly string[]).includes(change.key) && change.key in row.parameters) {
		const parameters: Record<string, unknown> = { ...row.parameters };
		delete parameters[change.key];
		setOverride(draft, { ...row, parameters });
	}
	return finish(draft);
}

export function planRoleEnabled(view: ModelSettingsView, change: { role: ModelRoleId; enabled: boolean | null }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	setTaskEnabled(draft, MODEL_ROLES[change.role].primaryTaskId, change.enabled);
	return finish(draft);
}

/**
 * Clear a role's model. Decisions and Authoring never inherit, so their job is turned
 * off too (Off, not Needs setup); a core role falls back to the server default.
 */
export function planClearRoleModel(view: ModelSettingsView, change: { role: ModelRoleId }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const definition = MODEL_ROLES[change.role];
	pointRole(draft, change.role, null);
	releasePrimaryOverride(draft, change.role);
	if (definition.requiresExplicitProfile && modelTaskDefinition(definition.primaryTaskId)?.status === 'active') setTaskEnabled(draft, definition.primaryTaskId, false);
	return finish(draft);
}

const DECISION_MODES: readonly DecisionMode[] = ['psychology_then_action', 'action'];
const FLOOR_MODES: readonly FloorMode[] = ['on', 'shadow', 'off'];

/** Decisions drawer switches. Merges into actorDecision metadata; parameters and other keys are kept. */
export function planDecisionsMetadata(view: ModelSettingsView, change: { decisionMode?: DecisionMode; floorMode?: FloorMode }, options?: PlanOptions): ModelSettingsPlan | null {
	if (change.decisionMode !== undefined && !DECISION_MODES.includes(change.decisionMode)) throw new ModelPlanError(`Unknown decision mode "${change.decisionMode}".`);
	if (change.floorMode !== undefined && !FLOOR_MODES.includes(change.floorMode)) throw new ModelPlanError(`Unknown scene floor mode "${change.floorMode}".`);
	const draft = createDraft(view, options);
	mergeTaskMetadata(draft, 'actorDecision', { decisionMode: change.decisionMode, floorMode: change.floorMode });
	return finish(draft);
}

/** Batch helpers' spend ceiling: all three numbers or none (removes it). A partial entry is refused. */
export function planBatchBudget(view: ModelSettingsView, change: { budget: BatchBudgetDraft | null }, options?: PlanOptions): ModelSettingsPlan | null {
	const budget = change.budget ?? { maxCostUsd: null, inputUsdPerMillion: null, outputUsdPerMillion: null };
	const problem = batchBudgetProblem(budget);
	if (problem) throw new ModelPlanError(problem);
	const empty = budget.maxCostUsd === null || budget.maxCostUsd === undefined;
	const draft = createDraft(view, options);
	mergeTaskMetadata(draft, 'batchAuthoring', {
		batchBudget: empty ? null : { maxCostUsd: budget.maxCostUsd, inputUsdPerMillion: budget.inputUsdPerMillion, outputUsdPerMillion: budget.outputUsdPerMillion },
	});
	return finish(draft);
}

/** Agent run limits (metadata.agentBudget). Blank removes a key; unknown saved keys are kept. */
export function planAgentBudget(view: ModelSettingsView, change: { taskId: string; values: AgentBudgetDraft }, options?: PlanOptions): ModelSettingsPlan | null {
	const problem = agentBudgetProblem(change.values);
	if (problem) throw new ModelPlanError(problem);
	const draft = createDraft(view, options);
	activeDefinition(change.taskId);
	const budget: Record<string, unknown> = { ...asRecord(overrideOf(draft, change.taskId).metadata.agentBudget) };
	for (const key of AGENT_BUDGET_KEYS) {
		const value = change.values[key];
		if (value === undefined) continue;
		if (value === null) delete budget[key];
		else budget[key] = value;
	}
	mergeTaskMetadata(draft, change.taskId, { agentBudget: Object.keys(budget).length ? budget : null });
	return finish(draft);
}

/**
 * An Advanced task edit. Only the given fields change; enabled equal to the default is stored
 * as null and a parameter equal to the inherited value is removed, so it stays inheritance.
 */
export function planTaskOverride(view: ModelSettingsView, change: { taskId: string; patch: TaskOverridePatch }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const definition = activeDefinition(change.taskId);
	const { patch } = change;
	if (patch.enabled !== undefined) setTaskEnabled(draft, definition.id, patch.enabled);
	let row = overrideOf(draft, definition.id);
	if (patch.parameters) {
		const base = liveProfile(draft, row.profileId) ?? liveProfile(draft, roleOf(draft, definition.role).profileId);
		const inherited = mergeModelParameters(base?.generation, definition.parameterDefaults) as Record<string, unknown>;
		const parameters: Record<string, unknown> = { ...row.parameters };
		for (const [key, value] of Object.entries(patch.parameters)) {
			if (value === undefined) continue;
			const problem = generationProblem(key as GenerationKey | 'contextBudget', value);
			if (problem) throw new ModelPlanError(problem);
			if (key === 'serviceTier' && value !== null && base && !supportsServiceTier(base.providerType)) throw new ModelPlanError('Service tiers are available on OpenRouter models only.');
			if (value === null || value === inherited[key]) delete parameters[key];
			else parameters[key] = value;
		}
		row = { ...row, parameters };
	}
	if (patch.maxRequests !== undefined) {
		const value = patch.maxRequests;
		if (value !== null && (!Number.isInteger(value) || value < 0 || value > 100)) throw new ModelPlanError('Requests per run must be a whole number from 0 to 100.');
		const budget = { ...row.budget };
		if (value === null || value === definition.budget.maxRequests) delete budget.maxRequests;
		else budget.maxRequests = value;
		row = { ...row, budget };
	}
	if (patch.metadata) {
		const metadata: Record<string, unknown> = { ...row.metadata };
		for (const [key, value] of Object.entries(patch.metadata)) {
			if (value === undefined) continue;
			if (value === null) delete metadata[key];
			else metadata[key] = value;
		}
		row = { ...row, metadata };
	}
	setOverride(draft, row);
	return finish(draft);
}

/** Advanced task Model select: an existing configuration, or null for "Same as <role>". */
export function planTaskProfile(view: ModelSettingsView, change: { taskId: string; profileId: string | null }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	activeDefinition(change.taskId);
	if (change.profileId && !liveProfile(draft, change.profileId)) throw new ModelPlanError('That configuration no longer exists. Reload and choose again.');
	const row = overrideOf(draft, change.taskId);
	if (row.profileId !== change.profileId) setOverride(draft, { ...row, profileId: change.profileId });
	return finish(draft);
}

/** "Choose another…" for one task: generation is copied from the role's configuration. */
export function planTaskModel(view: ModelSettingsView, change: { taskId: string; connection: ModelConnection; model: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const definition = activeDefinition(change.taskId);
	const roleProfile = liveProfile(draft, roleOf(draft, definition.role).profileId);
	const model = change.model.trim();
	const contextWindowTokens = definition.role === 'decisions' ? decisionModel(change.connection.providerType, model)?.contextWindowTokens ?? 32000 : null;
	const contents = contentsFor(draft, change.connection, model, requiredGeneration(sourceGeneration(roleProfile), definition.role), contextWindowTokens);
	const resolved = resolveInDraft(draft, { kind: 'task', id: definition.id }, contents, 'owner');
	const row = overrideOf(draft, definition.id);
	if (row.profileId !== resolved.id) setOverride(draft, { ...row, profileId: resolved.id });
	return finish(draft);
}

/**
 * Reset a task to its role and defaults. Keeps the prompt, metadata (agent budget, dialogue,
 * decision and floor modes, batch budget) and the Memory tab's contextBudget.
 */
export function planResetTask(view: ModelSettingsView, change: { taskId: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	activeDefinition(change.taskId);
	const row = draft.overrides.get(change.taskId);
	if (!row) return null;
	const contextBudget = row.parameters.contextBudget;
	setOverride(draft, {
		...row,
		profileId: null,
		enabled: null,
		parameters: contextBudget === undefined ? {} : { contextBudget },
		fallbackProfileIds: [],
		budget: {},
	});
	return finish(draft);
}

function checkedFallbacks(draft: Draft, profileIds: string[]): string[] {
	const unique = [...new Set(profileIds)];
	for (const id of unique) if (!liveProfile(draft, id)) throw new ModelPlanError('A backup configuration no longer exists. Reload and choose again.');
	return unique;
}

function setFallbacks(draft: Draft, target: FallbackTarget, profileIds: string[]): void {
	if (target.kind === 'role') {
		const row = roleOf(draft, target.id);
		setRole(draft, { ...row, fallbackProfileIds: profileIds });
	} else {
		activeDefinition(target.id);
		setOverride(draft, { ...overrideOf(draft, target.id), fallbackProfileIds: profileIds });
	}
}

/** The target's own saved list (a task's own list, empty while it uses its role's). */
function ownFallbacks(draft: Draft, target: FallbackTarget): string[] {
	return target.kind === 'role' ? roleOf(draft, target.id).fallbackProfileIds : overrideOf(draft, target.id).fallbackProfileIds;
}

/** The task's backups as the server runs them: its own list when it has one, else its role's (never merged). */
export function effectiveTaskFallbacks(view: ModelSettingsView, taskId: string): { profileIds: string[]; inheritedFrom: ModelRoleId | null } {
	const task = view.tasks.find(item => item.definition.id === taskId);
	const own = task?.override?.fallbackProfileIds ?? [];
	if (own.length || !task) return { profileIds: [...own], inheritedFrom: null };
	const role = view.roles.find(item => item.id === task.definition.role);
	const inherited = role?.setting?.fallbackProfileIds ?? [];
	return { profileIds: [...inherited], inheritedFrom: inherited.length ? task.definition.role : null };
}

/** Ordered backup models for a role or a task. */
export function planFallbacks(view: ModelSettingsView, change: { target: FallbackTarget; profileIds: string[] }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	setFallbacks(draft, change.target, checkedFallbacks(draft, change.profileIds));
	return finish(draft);
}

/** Move one backup up (negative offset) or down within the list as it is now; null when it is no longer there. */
export function planMoveFallback(view: ModelSettingsView, change: { target: FallbackTarget; profileId: string; offset: number }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const current = [...ownFallbacks(draft, change.target)];
	const index = current.indexOf(change.profileId);
	if (index < 0) return null;
	const next = Math.min(current.length - 1, Math.max(0, index + Math.trunc(change.offset)));
	if (next === index) return null;
	current.splice(index, 1);
	current.splice(next, 0, change.profileId);
	setFallbacks(draft, change.target, current);
	return finish(draft);
}

/** Remove one backup from the list as it is now; null when it is already gone. */
export function planRemoveFallback(view: ModelSettingsView, change: { target: FallbackTarget; profileId: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const current = ownFallbacks(draft, change.target);
	if (!current.includes(change.profileId)) return null;
	setFallbacks(draft, change.target, current.filter(id => id !== change.profileId));
	return finish(draft);
}

/**
 * "Add backup…": reuse a configuration with these contents or create one; never edits one in
 * place. A task's first own backup starts from its role's list: the server runs a task's own
 * list instead of the role's, so adding one must not silently drop the role's backups.
 */
export function planAddFallback(view: ModelSettingsView, change: { target: FallbackTarget; connection: ModelConnection; model: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const owner: ProfileOwner = change.target.kind === 'role' ? { kind: 'role', id: change.target.id } : { kind: 'task', id: change.target.id };
	const role = ownerRole(owner);
	const roleProfile = liveProfile(draft, roleOf(draft, role).profileId);
	const model = change.model.trim();
	const contextWindowTokens = role === 'decisions' ? decisionModel(change.connection.providerType, model)?.contextWindowTokens ?? 32000 : null;
	const contents = contentsFor(draft, change.connection, model, requiredGeneration(sourceGeneration(roleProfile), role), contextWindowTokens);
	const id = findOrCreate(draft, owner, contents);
	const own = ownFallbacks(draft, change.target);
	const current = change.target.kind === 'task' && own.length === 0
		? roleOf(draft, role).fallbackProfileIds.filter(profileId => liveProfile(draft, profileId)) : own;
	if (!current.includes(id)) setFallbacks(draft, change.target, [...current, id]);
	return finish(draft);
}

/** Move a whole connection: every profile on it gets the new endpoint and key name, in place. */
export function planConnectionEdit(view: ModelSettingsView, change: { connection: ModelConnection; baseUrl: string | null; apiKeyRef: string | null }, options?: PlanOptions): ModelSettingsPlan | null {
	const apiKeyRef = change.apiKeyRef?.trim() || null;
	const problem = connectionProblem(change.connection.providerType, change.baseUrl) ?? (apiKeyRef ? keyRefProblem(apiKeyRef) : null);
	if (problem) throw new ModelPlanError(problem);
	const draft = createDraft(view, options);
	const key = connectionKey(change.connection);
	const baseUrl = change.baseUrl?.trim() || null;
	for (const profile of [...draft.profiles.values()]) {
		if (connectionKey(profile) !== key) continue;
		const next: ProfileRow = { ...profile, baseUrl, apiKeyRef };
		next.name = hasCustomName(profile) ? profile.name : nameFor(next);
		draft.profiles.set(profile.id, next);
	}
	return finish(draft);
}

/** Clear an override left on a retired task (the only clearTaskIds use). */
export function planClearLeftover(view: ModelSettingsView, change: { taskId: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const definition = modelTaskDefinition(change.taskId);
	if (definition?.status === 'active') throw new ModelPlanError(`${definition.label} is an active task; use Reset task instead.`);
	if (!draft.overrides.has(change.taskId)) return null;
	clearOverride(draft, change.taskId);
	return finish(draft);
}

/**
 * Remove unused configurations, as cleanupOutcome decides: profiles an active job uses, or a
 * retired leftover holds, are kept (cleanupPreview names them); leftovers referencing only
 * removed profiles are cleared in the same save.
 */
export function planCleanup(view: ModelSettingsView, change: { profileIds: string[] }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const outcome = cleanupOutcome(draft, change.profileIds);
	for (const taskId of outcome.clearTaskIds) clearOverride(draft, taskId);
	for (const id of outcome.remove) draft.deleteProfileIds.add(id);
	return finish(draft);
}

/** Rename profiles from their contents (all rename candidates, or the given ones). */
export function planRename(view: ModelSettingsView, change: { profileIds?: string[] } = {}, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const only = change.profileIds ? new Set(change.profileIds) : null;
	for (const profile of renameCandidates(view)) {
		if (only && !only.has(profile.id)) continue;
		const row = draft.profiles.get(profile.id);
		if (row) draft.profiles.set(profile.id, { ...row, name: nameFor(row) });
	}
	return finish(draft);
}

/** Set a nickname (name + metadata.customName); an empty nickname returns to the generated name. */
export function planNickname(view: ModelSettingsView, change: { profileId: string; nickname: string }, options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const row = liveProfile(draft, change.profileId);
	if (!row) throw new ModelPlanError('That configuration no longer exists.');
	const nickname = change.nickname.trim().slice(0, NAME_LIMIT);
	const metadata: Record<string, unknown> = { ...row.metadata };
	if (nickname) metadata.customName = true;
	else delete metadata.customName;
	draft.profiles.set(row.id, { ...row, metadata, name: nickname || nameFor(row) });
	return finish(draft);
}

/**
 * Onboarding "Use these models": find or create a configuration per core role from the
 * catalog's service defaults, and assign it only where that role is not already ready.
 */
export function planRecommendedRoles(view: ModelSettingsView, change: { connection: ModelConnection; models: Partial<Record<ModelEnvironmentDefaultRole, string>> },
	options?: PlanOptions): ModelSettingsPlan | null {
	const draft = createDraft(view, options);
	const provider = providerConfig(change.connection.providerType);
	for (const role of ENVIRONMENT_ROLES) {
		const model = change.models[role]?.trim();
		if (!model || rolePrimaryTask(view, role)?.provenance.status === 'ready') continue;
		const service = provider?.services?.[CATALOG_SERVICE_FOR_ROLE[role]];
		const generation = requiredGeneration(service ? { temperature: service.temperature, maxTokens: service.maxTokens, reasoningEffort: service.reasoningEffort } : undefined, role);
		const contents = contentsFor(draft, change.connection, model, generation, null);
		pointRole(draft, role, findOrCreate(draft, { kind: 'role', id: role }, contents));
		releasePrimaryOverride(draft, role);
	}
	return finish(draft);
}

export function intentCarriesSecret(intent: ModelSettingsIntent): boolean {
	return Boolean(intent.secrets?.some(secret => secret.value.trim()));
}

/** Plan one intent against the current view. Null when it changes nothing. Throws ModelPlanError for a refused change. */
export function planIntent(view: ModelSettingsView, intent: ModelSettingsIntent, options?: PlanOptions): ModelSettingsPlan | null {
	const plan = planChange(view, intent, options);
	const secrets = (intent.secrets ?? []).filter(secret => secret.ref.trim() && secret.value.trim());
	if (!secrets.length) return plan;
	return { ...(plan ?? {}), secrets };
}

function planChange(view: ModelSettingsView, change: ModelSettingsChange, options?: PlanOptions): ModelSettingsPlan | null {
	switch (change.kind) {
		case 'roleModel': return planRoleModel(view, change, options);
		case 'roleServerDefault': return planRoleServerDefault(view, change, options);
		case 'roleGeneration': return planRoleGeneration(view, change, options);
		case 'followRow': return planFollowRow(view, change, options);
		case 'roleEnabled': return planRoleEnabled(view, change, options);
		case 'clearRoleModel': return planClearRoleModel(view, change, options);
		case 'decisionsMetadata': return planDecisionsMetadata(view, change, options);
		case 'batchBudget': return planBatchBudget(view, change, options);
		case 'agentBudget': return planAgentBudget(view, change, options);
		case 'taskOverride': return planTaskOverride(view, change, options);
		case 'taskProfile': return planTaskProfile(view, change, options);
		case 'taskModel': return planTaskModel(view, change, options);
		case 'resetTask': return planResetTask(view, change, options);
		case 'fallbacks': return planFallbacks(view, change, options);
		case 'moveFallback': return planMoveFallback(view, change, options);
		case 'removeFallback': return planRemoveFallback(view, change, options);
		case 'addFallback': return planAddFallback(view, change, options);
		case 'connectionEdit': return planConnectionEdit(view, change, options);
		case 'clearLeftover': return planClearLeftover(view, change, options);
		case 'cleanup': return planCleanup(view, change, options);
		case 'rename': return planRename(view, change, options);
		case 'nickname': return planNickname(view, change, options);
		case 'recommendedRoles': return planRecommendedRoles(view, change, options);
	}
}
