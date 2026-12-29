import { createHash } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { modelProfiles, modelRoles, modelTaskOverrides } from '$lib/server/db/schema';
import {
	MODEL_ROLES,
	activeModelTasks,
	isImageOnlyProviderType,
	isRolePrimaryTask,
	mergeModelParameters,
	modelProfileSchema,
	modelRoleIds,
	modelRoleSettingSchema,
	modelSettingsSaveSchema,
	modelTaskDefinition,
	modelTaskOverrideSchema,
	type ModelEnvironmentDefault,
	type ModelEnvironmentDefaultRole,
	type ModelGenerationParameters,
	type ModelKeyStatus,
	type ModelProfile,
	type ModelRoleId,
	type ModelRoleSetting,
	type ModelServiceTier,
	type ModelSettingsSave,
	type ModelSettingsView,
	type ModelTaskDefinition,
	type ModelTaskOverride,
	type ModelTaskProvenance,
} from '$lib/contracts/modelTasks';
import { llmServiceSettingSchema, type LlmServiceSetting, type LlmServiceSettingPatch } from '$lib/contracts/engine';
import type { TurnRequest } from '$lib/contracts/memory';
import { isDecisionModel, supportsDecisionModel } from '$lib/contracts/decisionModels';
import { catalogApiKeyRef, normalizeApiKeyRef } from '$lib/contracts/providerKeyRefs';
import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
import type { ProviderType } from '$lib/types';
import { apiKeyRefSource, environmentServiceSetting, listConfiguredKeyRefNames, resolveApiKeyRef, saveLocalApiKeyRefs } from './llmEnvironment';
import { asRecord } from '$lib/server/values';

/**
 * One owner for model configuration. Resolution is read-only: it never inserts,
 * enables or rewrites a setting. A task uses its explicit override, else its role's
 * profile, else (core roles only) the environment default. Decisions, Authoring and
 * Image never inherit another role.
 */

type ProviderProfile = NonNullable<TurnRequest['providerProfile']>;
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface ModelSettingsSnapshot {
	profiles: Map<string, ModelProfile>;
	roles: Map<ModelRoleId, ModelRoleSetting>;
	overrides: Map<string, ModelTaskOverride>;
	revision: string;
}

export interface ResolvedTaskGeneration {
	model?: string;
	temperature?: number;
	maxTokens?: number;
	reasoningEffort?: string | null;
	/** Present only when an OpenRouter profile opts into a non-standard tier. */
	serviceTier?: ModelServiceTier;
}

export interface ResolvedModelTask {
	task: ModelTaskDefinition;
	/** Effective settings in the legacy per-service shape, for existing consumers. Null without a profile. */
	setting: LlmServiceSetting | null;
	/** Null when disabled or not configured. */
	profile: ProviderProfile | null;
	generation: ResolvedTaskGeneration;
	systemPromptOverride: string | null;
	/** Task-level operational settings (batch budget, agent budget, decision mode). */
	metadata: Record<string, unknown>;
	/** Explicitly configured fallbacks, in order; never another role implicitly. */
	fallbacks: Array<{ profileId: string; profile: ProviderProfile; generation: ResolvedTaskGeneration }>;
	provenance: ModelTaskProvenance;
	missingReason: string | null;
}

const MODEL_SETTINGS_LOCK = 'model-settings';

/** JSON with sorted keys and without undefined members, so equal rows always serialize alike. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
		? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)))
		: item);
}

function settingsRevision(input: { profiles: ModelProfile[]; roles: ModelRoleSetting[]; overrides: ModelTaskOverride[] }): string {
	// Whole rows, not just their revision counters: a row deleted and created again starts at
	// revision 1, and a save planned before that must still fail the revision check.
	const parts = [
		...input.profiles.map(row => `p:${row.id}:${stableJson(row)}`),
		...input.roles.map(row => `r:${row.role}:${stableJson(row)}`),
		...input.overrides.map(row => `t:${row.taskId}:${stableJson(row)}`),
	].sort();
	return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

export async function loadModelSettings(db: Pick<Db, 'select'> = getDb()): Promise<ModelSettingsSnapshot> {
	const [profileRows, roleRows, overrideRows] = await Promise.all([
		db.select().from(modelProfiles),
		db.select().from(modelRoles),
		db.select().from(modelTaskOverrides),
	]);
	const profiles = profileRows.map(row => modelProfileSchema.parse(row));
	const roles = roleRows.filter(row => (modelRoleIds as readonly string[]).includes(row.role)).map(row => modelRoleSettingSchema.parse(row));
	const overrides = overrideRows.map(row => modelTaskOverrideSchema.parse(row));
	return {
		profiles: new Map(profiles.map(row => [row.id, row])),
		roles: new Map(roles.map(row => [row.role, row])),
		overrides: new Map(overrides.map(row => [row.taskId, row])),
		revision: settingsRevision({ profiles, roles, overrides }),
	};
}

function invalidValueDetail(error: unknown): string {
	const issues = error && typeof error === 'object' ? (error as { issues?: unknown }).issues : undefined;
	const detail = Array.isArray(issues) && issues.length
		? issues.map(issue => {
			const { path, message } = issue as { path?: unknown[]; message?: string };
			return `${Array.isArray(path) && path.length ? path.join('.') : 'value'}: ${message ?? 'invalid'}`;
		}).join('; ')
		: error instanceof Error ? error.message : String(error);
	return detail.length > 240 ? `${detail.slice(0, 239)}…` : detail;
}

/**
 * The server default a core role falls back to, or why the environment's values cannot be
 * used. Never throws: an out-of-range MTHERIOS_* or config-file value must not break the
 * settings view or a role that runs its own profile.
 */
function environmentDefault(role: ModelRoleId): { profile: ModelProfile | null; problem: string | null } {
	const definition = MODEL_ROLES[role];
	if (definition.requiresExplicitProfile) return { profile: null, problem: null };
	try {
		const setting = environmentServiceSetting(definition.primaryTaskId);
		if (!setting?.model) return { profile: null, problem: null };
		return {
			profile: modelProfileSchema.parse({
				id: `environment:${role}`,
				name: `${definition.label} (environment)`,
				providerType: setting.providerType,
				baseUrl: setting.baseUrl,
				apiKeyRef: setting.apiKeyRef,
				model: setting.model,
				contextWindowTokens: setting.contextWindowTokens ?? null,
				generation: {
					temperature: setting.temperature, maxTokens: setting.maxTokens, topP: setting.topP,
					frequencyPenalty: setting.frequencyPenalty, presencePenalty: setting.presencePenalty, reasoningEffort: setting.reasoningEffort,
				},
				metadata: { source: 'environment' },
			}),
			problem: null,
		};
	} catch (error) {
		return { profile: null, problem: `The server default for ${definition.label} has an invalid environment or config-file value (${invalidValueDetail(error)}).` };
	}
}

const ENVIRONMENT_DEFAULT_ROLES: readonly ModelEnvironmentDefaultRole[] = ['gameMaster', 'summaries'];

/** Provider, endpoint and key name of each core role's server default, for the probe's key guard. */
export function environmentDefaultConnections(): Array<{ providerType: string; baseUrl: string | null; apiKeyRef: string | null }> {
	return ENVIRONMENT_DEFAULT_ROLES.flatMap(role => {
		const profile = environmentDefault(role).profile;
		return profile ? [{ providerType: profile.providerType, baseUrl: profile.baseUrl, apiKeyRef: profile.apiKeyRef }] : [];
	});
}

/** What a profile runs, for messages: its stored name can be stale and is shown only as a nickname. */
function contentsLabel(profile: ModelProfile): string {
	return `${profile.model} on ${PROVIDERS[profile.providerType as ProviderType]?.name ?? profile.providerType}`;
}

function providerProfile(profile: ModelProfile, taskId: string, apiKey: string): ProviderProfile {
	return {
		id: profile.id.startsWith('environment:') ? `server-${taskId}` : profile.id,
		name: profile.name,
		providerType: profile.providerType as ProviderType,
		baseUrl: profile.baseUrl ?? undefined,
		apiKey,
		contextWindowTokens: profile.contextWindowTokens ?? undefined,
		customModels: [profile.model],
		fetchedModels: [],
		reasoningModels: [],
		hiddenModels: [],
		favoriteModels: [],
	};
}

function generationFor(profile: ModelProfile, parameters: ModelGenerationParameters): ResolvedTaskGeneration {
	return {
		model: profile.model,
		temperature: parameters.temperature ?? undefined,
		maxTokens: parameters.maxTokens ?? undefined,
		reasoningEffort: parameters.reasoningEffort ?? null,
		// Service tiers are an OpenRouter request field; a tier left on another provider's profile never runs.
		...(profile.providerType === 'openrouter' && parameters.serviceTier ? { serviceTier: parameters.serviceTier } : {}),
	};
}

/** An image-only provider (Sogni) must never be sent a text job: why this profile cannot serve this role, or null. */
function imageOnlyProblem(profile: ModelProfile, role: ModelRoleId): string | null {
	if (role === 'image' || !isImageOnlyProviderType(profile.providerType)) return null;
	const name = PROVIDERS[profile.providerType as ProviderType]?.name ?? profile.providerType;
	return `${name} makes images only and cannot run ${MODEL_ROLES[role].label}.`;
}

/** Explicit selection only: reuse text compatibility and transport without inheriting a role or fallback. */
export function imageDirectionModel(profile: ModelProfile) {
	const provider = PROVIDERS[profile.providerType as ProviderType];
	if (!provider?.capabilities.textGeneration || (profile.providerType === 'openai-compatible' && !profile.baseUrl?.trim())) return null;
	if (isDecisionModel(profile.model) || profile.capabilities.image || !profile.model.trim() || /(?:^|[/:._-])(?:image|imagen|flux|dall-e|seedream|embed(?:ding)?s?|whisper|tts)(?:$|[/:._-])/i.test(profile.model)
		|| profileUnavailableReason(profile, modelTaskDefinition('assistant')!)) return null;
	return {
		// Bind the disclosure to this saved route, including same-ID endpoint edits, without returning a URL.
		label: `${profile.name} · ${contentsLabel(profile)}`,
		binding: settingsRevision({ profiles: [profile], roles: [], overrides: [] }),
		profile: providerProfile(profile, 'image.direction', resolveApiKeyRef(profile.apiKeyRef)),
		generation: generationFor(profile, profile.generation),
	};
}

/** Why a profile cannot run a task, or null when it can. */
export function profileUnavailableReason(profile: ModelProfile, task: ModelTaskDefinition): string | null {
	const provider = PROVIDERS[profile.providerType as ProviderType];
	if (!provider) return `Model configuration needed: ${profile.model} uses unsupported provider "${profile.providerType}".`;
	const role = MODEL_ROLES[task.role];
	const imageOnly = imageOnlyProblem(profile, task.role);
	if (imageOnly) return `Model configuration needed: ${imageOnly} Choose a text model in Settings → Models.`;
	// Inheriting an arbitrary text model must never imply Decisions compatibility.
	if (role.capability === 'decisions' && !supportsDecisionModel(profile.providerType, profile.model)) {
		return `Model configuration needed: ${role.label} needs a supported decision model; "${profile.model}" on ${profile.providerType} is not one.`;
	}
	if (provider.requiresApiKey && !resolveApiKeyRef(profile.apiKeyRef).trim()) {
		const ref = normalizeApiKeyRef(profile.apiKeyRef);
		return `Model configuration needed: ${contentsLabel(profile)} needs an API key${ref ? ` (${ref} is not set on the server)` : ''}. Save it under Settings → Models → Connections or set the environment variable; raw keys are not stored in PostgreSQL.`;
	}
	return null;
}

function selectedProfile(task: ModelTaskDefinition, snapshot: ModelSettingsSnapshot): { profile: ModelProfile | null; source: ModelTaskProvenance['source']; reason: string | null } {
	const override = snapshot.overrides.get(task.id);
	if (override?.profileId) {
		const profile = snapshot.profiles.get(override.profileId);
		return profile ? { profile, source: 'task_override', reason: null }
			: { profile: null, source: 'none', reason: `Model configuration needed: ${task.label} overrides a profile that no longer exists.` };
	}
	const role = snapshot.roles.get(task.role);
	if (role?.profileId) {
		const profile = snapshot.profiles.get(role.profileId);
		if (profile) return { profile, source: 'role', reason: null };
		return { profile: null, source: 'none', reason: `Model configuration needed: ${MODEL_ROLES[task.role].label} references a profile that no longer exists.` };
	}
	const fromEnvironment = environmentDefault(task.role);
	if (fromEnvironment.profile) return { profile: fromEnvironment.profile, source: 'environment', reason: null };
	if (fromEnvironment.problem) return { profile: null, source: 'none', reason: `Model configuration needed: ${fromEnvironment.problem} Choose a model in Settings → Models or fix that value.` };
	return { profile: null, source: 'none', reason: `Model configuration needed: ${MODEL_ROLES[task.role].label} has no model profile. Choose one in Settings → Models.` };
}

function legacySetting(task: ModelTaskDefinition, profile: ModelProfile, parameters: ModelGenerationParameters, enabled: boolean,
	override: ModelTaskOverride | undefined, provenance: ModelTaskProvenance): LlmServiceSetting {
	return llmServiceSettingSchema.parse({
		serviceId: task.id,
		providerType: profile.providerType,
		baseUrl: profile.baseUrl,
		model: profile.model,
		temperature: parameters.temperature ?? 1,
		maxTokens: parameters.maxTokens ?? 4096,
		topP: parameters.topP ?? null,
		frequencyPenalty: parameters.frequencyPenalty ?? null,
		presencePenalty: parameters.presencePenalty ?? null,
		reasoningEffort: parameters.reasoningEffort ?? null,
		// As in generationFor: only an OpenRouter profile runs a tier, so only one reports it.
		...(profile.providerType === 'openrouter' && parameters.serviceTier ? { serviceTier: parameters.serviceTier } : {}),
		contextBudget: parameters.contextBudget ?? null,
		contextWindowTokens: profile.contextWindowTokens ?? null,
		enabled,
		systemPromptOverride: override?.systemPromptOverride ?? null,
		apiKeyRef: profile.apiKeyRef,
		metadata: { ...(override?.metadata ?? {}), inherited: provenance.source !== 'task_override', provenance },
		updatedAt: override?.updatedAt ?? profile.updatedAt,
	});
}

/** Read-only resolution of one task against a settings snapshot. */
export function resolveModelTaskFromSnapshot(taskId: string, snapshot: ModelSettingsSnapshot): ResolvedModelTask {
	const task = modelTaskDefinition(taskId);
	if (!task) throw new Error(`Unknown model task "${taskId}".`);
	const override = snapshot.overrides.get(task.id);
	const enabled = task.status === 'active' && (override?.enabled ?? task.defaultEnabled);
	const selection = selectedProfile(task, snapshot);
	const profile = selection.profile;
	const parameters = profile ? mergeModelParameters(profile.generation, task.parameterDefaults, override?.parameters) : {};
	const unavailable = task.status === 'retired' ? `${task.label} is retired.`
		: selection.reason ?? (profile ? profileUnavailableReason(profile, task) : null);
	const fallbackIds = override?.fallbackProfileIds.length ? override.fallbackProfileIds : snapshot.roles.get(task.role)?.fallbackProfileIds ?? [];
	const status: ModelTaskProvenance['status'] = task.status === 'retired' ? 'retired' : !enabled ? 'disabled' : unavailable ? 'needs_configuration' : 'ready';
	const provenance: ModelTaskProvenance = {
		taskId: task.id,
		role: task.role,
		source: profile ? selection.source : 'none',
		profileId: profile && selection.source !== 'environment' ? profile.id : null,
		profileRevision: profile && selection.source !== 'environment' ? profile.revision : null,
		providerType: profile?.providerType ?? null,
		model: profile?.model ?? null,
		enabled,
		enabledSource: override?.enabled === null || override?.enabled === undefined ? 'task_default' : 'task_override',
		overriddenParameters: Object.keys(override?.parameters ?? {}).sort(),
		fallbackProfileIds: fallbackIds,
		limits: {
			maxTokens: parameters.maxTokens ?? null,
			contextWindowTokens: profile?.contextWindowTokens ?? null,
			maxRequests: override?.budget.maxRequests ?? task.budget.maxRequests,
		},
		settingsRevision: snapshot.revision,
		status,
		reason: status === 'disabled' ? `${task.label} is disabled.` : status === 'ready' ? null : unavailable,
	};
	const setting = profile ? legacySetting(task, profile, parameters, enabled, override, provenance) : null;
	const ready = status === 'ready' && profile;
	const fallbacks = ready ? fallbackIds.flatMap(profileId => {
		const fallback = snapshot.profiles.get(profileId);
		if (!fallback || profileUnavailableReason(fallback, task)) return [];
		const fallbackParameters = mergeModelParameters(fallback.generation, task.parameterDefaults, override?.parameters);
		return [{ profileId, profile: providerProfile(fallback, task.id, resolveApiKeyRef(fallback.apiKeyRef)), generation: generationFor(fallback, fallbackParameters) }];
	}) : [];
	return {
		task,
		setting,
		profile: ready ? providerProfile(profile, task.id, resolveApiKeyRef(profile.apiKeyRef)) : null,
		generation: ready ? generationFor(profile, parameters) : {},
		systemPromptOverride: override?.systemPromptOverride ?? null,
		metadata: { ...(override?.metadata ?? {}) },
		fallbacks,
		provenance,
		missingReason: provenance.reason,
	};
}

export async function resolveModelTask(taskId: string, snapshot?: ModelSettingsSnapshot): Promise<ResolvedModelTask> {
	return resolveModelTaskFromSnapshot(taskId, snapshot ?? await loadModelSettings());
}

/** Where each key reference resolves: saved profiles' refs, every keyed provider's catalog ref and the config file's names. */
function describeKeys(profiles: ModelProfile[]): ModelKeyStatus[] {
	const providersByRef = new Map<string, Set<string>>();
	const add = (ref: string | null | undefined, providerType?: string) => {
		const normalized = normalizeApiKeyRef(ref);
		if (!normalized) return;
		const providers = providersByRef.get(normalized) ?? new Set<string>();
		if (providerType) providers.add(providerType);
		providersByRef.set(normalized, providers);
	};
	for (const profile of profiles) add(profile.apiKeyRef, profile.providerType);
	for (const [providerType, provider] of Object.entries(PROVIDERS)) {
		if (provider.requiresApiKey) add(catalogApiKeyRef(providerType, true), providerType);
	}
	for (const name of listConfiguredKeyRefNames()) add(name);
	return [...providersByRef.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([ref, providers]) => ({
		ref,
		providerTypes: [...providers].sort(),
		configured: resolveApiKeyRef(ref).trim() !== '',
		...apiKeyRefSource(ref),
	}));
}

function environmentDefaults(): Pick<ModelSettingsView, 'environmentDefaults' | 'environmentDefaultProblems'> {
	const defaults = {} as Record<ModelEnvironmentDefaultRole, ModelEnvironmentDefault | null>;
	const problems: Partial<Record<ModelEnvironmentDefaultRole, string>> = {};
	for (const role of ENVIRONMENT_DEFAULT_ROLES) {
		const { profile, problem } = environmentDefault(role);
		defaults[role] = profile ? { providerType: profile.providerType, baseUrl: profile.baseUrl, apiKeyRef: profile.apiKeyRef, model: profile.model } : null;
		if (problem) problems[role] = problem;
	}
	return { environmentDefaults: defaults, environmentDefaultProblems: problems };
}

/** Every active task's effective configuration, for settings views and receipts. Never includes key values. */
export async function describeModelSettings(snapshot?: ModelSettingsSnapshot): Promise<ModelSettingsView> {
	const current = snapshot ?? await loadModelSettings();
	const profiles = [...current.profiles.values()];
	return {
		revision: current.revision,
		profiles: profiles.map(profile => ({ ...profile, apiKeyConfigured: Boolean(resolveApiKeyRef(profile.apiKeyRef).trim()) })),
		roles: modelRoleIds.map(role => ({ ...MODEL_ROLES[role], setting: current.roles.get(role) ?? null })),
		tasks: activeModelTasks().map(task => {
			const resolved = resolveModelTaskFromSnapshot(task.id, current);
			return { definition: task, override: current.overrides.get(task.id) ?? null, provenance: resolved.provenance };
		}),
		// Computed even while a role has a profile, so "Server default" can name its model.
		...environmentDefaults(),
		keys: describeKeys(profiles),
		// Overrides on retired tasks still reference profiles (the delete guard counts them).
		retiredOverrides: [...current.overrides.values()].flatMap(override => {
			const definition = modelTaskDefinition(override.taskId);
			return !definition || definition.status === 'retired' ? [{ ...override, label: definition?.label ?? override.taskId }] : [];
		}),
	};
}

// ── Writes ──

function revisionConflict(): Error {
	return Object.assign(new Error('Model settings changed since they were loaded. Reload and apply the change again.'), { retryable: false });
}

export function validateModelSettingsSave(input: ModelSettingsSave, profiles: Map<string, ModelProfile>): void {
	const refuseImageOnly = (ids: Array<string | null | undefined>, role: ModelRoleId) => {
		for (const id of ids) {
			const problem = id && profiles.has(id) ? imageOnlyProblem(profiles.get(id)!, role) : null;
			if (problem) throw new Error(problem);
		}
	};
	for (const role of input.roles) {
		for (const id of [role.profileId, ...role.fallbackProfileIds]) if (id && !profiles.has(id)) throw new Error(`Unknown profile "${id}" for ${MODEL_ROLES[role.role].label}.`);
		const profile = role.profileId ? profiles.get(role.profileId) : null;
		if (profile && MODEL_ROLES[role.role].capability === 'decisions' && !supportsDecisionModel(profile.providerType, profile.model)) {
			throw new Error(`Decisions needs a supported decision model; "${profile.model}" on ${profile.providerType} is not one.`);
		}
		refuseImageOnly([role.profileId, ...role.fallbackProfileIds], role.role);
	}
	for (const task of input.tasks) {
		const definition = modelTaskDefinition(task.taskId);
		if (!definition) throw new Error(`Unknown model task "${task.taskId}".`);
		if (['classifier', 'sceneHeader', 'gmToolPlanner'].includes(definition.id)) throw new Error(`${definition.label} is retired.`);
		for (const id of [task.profileId, ...task.fallbackProfileIds]) if (id && !profiles.has(id)) throw new Error(`Unknown profile "${id}" for ${definition.label}.`);
		const profile = task.profileId ? profiles.get(task.profileId) : null;
		if (profile && MODEL_ROLES[definition.role].capability === 'decisions' && !supportsDecisionModel(profile.providerType, profile.model)) {
			throw new Error(`Decisions needs a supported decision model; "${profile.model}" on ${profile.providerType} is not one.`);
		}
		refuseImageOnly([task.profileId, ...task.fallbackProfileIds], definition.role);
	}
	for (const id of input.clearTaskIds) if (!modelTaskDefinition(id)) throw new Error(`Unknown model task "${id}".`);
}

function overrideIsEmpty(task: Omit<ModelTaskOverride, 'revision' | 'updatedAt'>): boolean {
	return !task.profileId && task.enabled === null && Object.keys(task.parameters).length === 0 && !task.systemPromptOverride
		&& task.fallbackProfileIds.length === 0 && Object.keys(task.budget).length === 0 && Object.keys(task.metadata).length === 0;
}

async function writeModelSettings(tx: Tx, input: ModelSettingsSave): Promise<void> {
	const now = new Date().toISOString();
	for (const profile of input.profiles) {
		const values = { ...profile, capabilities: profile.capabilities as Record<string, unknown>, generation: profile.generation as Record<string, unknown>, updatedAt: now };
		await tx.insert(modelProfiles).values(values).onConflictDoUpdate({
			target: modelProfiles.id,
			set: { ...values, revision: sql`${modelProfiles.revision} + 1` },
		});
	}
	for (const role of input.roles) {
		await tx.insert(modelRoles).values({ ...role, updatedAt: now }).onConflictDoUpdate({
			target: modelRoles.role,
			set: { profileId: role.profileId, fallbackProfileIds: role.fallbackProfileIds, metadata: role.metadata, updatedAt: now, revision: sql`${modelRoles.revision} + 1` },
		});
	}
	for (const task of input.tasks) {
		if (overrideIsEmpty(task)) {
			await tx.delete(modelTaskOverrides).where(eq(modelTaskOverrides.taskId, task.taskId));
			continue;
		}
		const values = { ...task, parameters: task.parameters as Record<string, unknown>, budget: task.budget as Record<string, unknown>, updatedAt: now };
		await tx.insert(modelTaskOverrides).values(values).onConflictDoUpdate({
			target: modelTaskOverrides.taskId,
			set: { ...values, revision: sql`${modelTaskOverrides.revision} + 1` },
		});
	}
	if (input.clearTaskIds.length) await tx.delete(modelTaskOverrides).where(inArray(modelTaskOverrides.taskId, input.clearTaskIds));
	if (input.deleteProfileIds.length) {
		const [savedRoles, overrides] = await Promise.all([
			tx.select({ role: modelRoles.role, profileId: modelRoles.profileId, fallbacks: modelRoles.fallbackProfileIds }).from(modelRoles),
			tx.select({ taskId: modelTaskOverrides.taskId, profileId: modelTaskOverrides.profileId, fallbacks: modelTaskOverrides.fallbackProfileIds }).from(modelTaskOverrides),
		]);
		// Release the hidden role's references only on explicit deletion of a profile it used.
		const roles = savedRoles.filter(row => row.role !== 'classifier');
		const retired = savedRoles.find(row => row.role === 'classifier');
		if (retired && input.deleteProfileIds.some(id => retired.profileId === id || retired.fallbacks.includes(id))) {
			await tx.delete(modelRoles).where(eq(modelRoles.role, 'classifier'));
		}
		for (const id of input.deleteProfileIds) {
			const users = [...roles.filter(row => row.profileId === id || row.fallbacks.includes(id)).map(row => MODEL_ROLES[row.role as ModelRoleId]?.label ?? row.role),
				...overrides.filter(row => row.profileId === id || row.fallbacks.includes(id)).map(row => modelTaskDefinition(row.taskId)?.label ?? row.taskId)];
			if (users.length) throw new Error(`Profile "${id}" is still used by ${users.join(', ')}. Choose another profile for them first.`);
		}
		await tx.delete(modelProfiles).where(inArray(modelProfiles.id, input.deleteProfileIds));
	}
}

/** Revision-checked save of profiles, role assignments and task overrides in one transaction. */
export async function saveModelSettings(raw: unknown) {
	const input = modelSettingsSaveSchema.parse(raw);
	await getDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${MODEL_SETTINGS_LOCK}, 0))`);
		const current = await loadModelSettings(tx);
		if (input.expectedRevision && input.expectedRevision !== current.revision) throw revisionConflict();
		const profiles = new Map(current.profiles);
		for (const profile of input.profiles) profiles.set(profile.id, modelProfileSchema.parse(profile));
		for (const id of input.deleteProfileIds) profiles.delete(id);
		validateModelSettingsSave(input, profiles);
		await writeModelSettings(tx, input);
	});
	// Keys reach the config file only after the settings commit: a conflicting or invalid save stores none.
	saveLocalApiKeyRefs(input.secrets);
	return describeModelSettings();
}

// ── Compatibility with the per-service settings commands ──

function connectionKey(value: { providerType: string; baseUrl: string | null; apiKeyRef: string | null; model: string; contextWindowTokens: number | null }): string {
	return JSON.stringify([value.providerType, value.baseUrl ?? '', value.apiKeyRef ?? '', value.model, value.contextWindowTokens ?? null]);
}

function profileIdForConnection(key: string): string {
	return `profile_${createHash('md5').update(key).digest('hex').slice(0, 16)}`;
}

/**
 * The id for a new legacy profile: the hash of its identity, unless a row already holds that
 * id. Such a row was edited in place since it was created (the Models tab edits a profile only
 * one job uses, renames and nicknames it), so it keeps its id and contents, and this one gets
 * another: an upsert must never overwrite the configuration another job points at.
 */
function freeProfileId(profiles: Map<string, ModelProfile>, identity: string): string {
	let id = profileIdForConnection(identity);
	for (let attempt = 1; profiles.has(id); attempt++) id = profileIdForConnection(`${identity}#${attempt}`);
	return id;
}

const GENERATION_KEYS = ['temperature', 'maxTokens', 'topP', 'frequencyPenalty', 'presencePenalty', 'reasoningEffort', 'serviceTier', 'contextBudget'] as const;

/** What makes a legacy profile reusable besides its connection. A tier joins only when set, so standard ids stay as they were. */
function legacyGenerationIdentity(generation: Record<string, unknown>): unknown[] {
	return [generation.topP ?? null, generation.frequencyPenalty ?? null, generation.presencePenalty ?? null, generation.reasoningEffort ?? null,
		...(generation.serviceTier ? [generation.serviceTier] : [])];
}

/**
 * Map a legacy per-service patch onto profiles and overrides. Values equal to what the task
 * inherits are stored as inheritance, never as an explicit copy; `metadata.inherit: true`
 * clears a task override completely.
 */
export function planLegacyServicePatches(patches: LlmServiceSettingPatch[], snapshot: ModelSettingsSnapshot): ModelSettingsSave {
	const save: ModelSettingsSave = { profiles: [], deleteProfileIds: [], roles: [], tasks: [], clearTaskIds: [], secrets: [] };
	const profiles = new Map(snapshot.profiles);
	const roles = new Map(snapshot.roles);
	const overrides = new Map(snapshot.overrides);
	const upsertProfile = (profile: ModelProfile) => {
		profiles.set(profile.id, profile);
		save.profiles = [...save.profiles.filter(row => row.id !== profile.id), profile];
	};
	for (const patch of patches) {
		const task = modelTaskDefinition(patch.serviceId);
		if (!task || task.status !== 'active') throw new Error(`Unknown or retired model task "${patch.serviceId}".`);
		const metadata = asRecord(patch.metadata);
		if (metadata.inherit === true) {
			overrides.delete(task.id);
			save.clearTaskIds.push(task.id);
			save.tasks = save.tasks.filter(row => row.taskId !== task.id);
			continue;
		}
		const view: ModelSettingsSnapshot = { profiles, roles, overrides, revision: snapshot.revision };
		const current = resolveModelTaskFromSnapshot(task.id, view);
		const effective = current.setting;
		const existing = overrides.get(task.id);
		const roleSetting = roles.get(task.role);
		const roleProfile = roleSetting?.profileId ? profiles.get(roleSetting.profileId) ?? null : null;
		const connectionPatched = ['providerType', 'baseUrl', 'apiKeyRef', 'model', 'contextWindowTokens'].some(key => (patch as Record<string, unknown>)[key] !== undefined);
		let taskProfileId = existing?.profileId ?? null;
		if (connectionPatched) {
			const providerType = patch.providerType ?? effective?.providerType;
			const model = patch.model ?? effective?.model;
			if (!providerType || !model) throw new Error(`${task.label} needs a provider and model.`);
			const providerChanged = Boolean(patch.providerType && patch.providerType !== effective?.providerType);
			const connection = {
				providerType,
				baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : providerChanged ? (PROVIDERS[providerType as ProviderType]?.baseUrl || null) : effective?.baseUrl ?? null,
				apiKeyRef: patch.apiKeyRef !== undefined ? patch.apiKeyRef : providerChanged ? null : effective?.apiKeyRef ?? null,
				model,
				contextWindowTokens: patch.contextWindowTokens !== undefined ? patch.contextWindowTokens ?? null : providerChanged ? null : effective?.contextWindowTokens ?? null,
			};
			if (roleProfile && connectionKey(roleProfile) === connectionKey(connection)) {
				taskProfileId = null;
			} else {
				// Never edit a profile in place from a per-task patch: roles may share it.
				// Select (or create) the profile for this connection and sampling defaults.
				const generation: Record<string, unknown> = Object.fromEntries(GENERATION_KEYS.filter(name => name !== 'contextBudget' && name !== 'serviceTier').map(name =>
					[name, roleProfile?.generation[name] ?? (effective as Record<string, unknown> | null)?.[name] ?? undefined]));
				// A tier comes only from the role's own OpenRouter profile, onto another OpenRouter connection: never from
				// this task's own setting (that stays on its override) and never onto a provider that cannot send it.
				const roleTier = roleProfile?.providerType === 'openrouter' && connection.providerType === 'openrouter' ? roleProfile.generation.serviceTier : undefined;
				if (roleTier) generation.serviceTier = roleTier;
				const identity = JSON.stringify([connectionKey(connection), ...legacyGenerationIdentity(generation)]);
				const reuse = [...profiles.values()].find(profile => JSON.stringify([connectionKey(profile), ...legacyGenerationIdentity(profile.generation)]) === identity);
				const profile = reuse ?? modelProfileSchema.parse({ id: freeProfileId(profiles, identity), name: `${connection.model} · ${connection.providerType}`, ...connection,
					generation, metadata: { source: 'legacy_service_patch', firstTaskId: task.id } });
				if (!reuse) upsertProfile(profile);
				if (isRolePrimaryTask(task.id)) {
					const role = modelRoleSettingSchema.parse({ ...(roleSetting ?? { role: task.role }), profileId: profile.id });
					roles.set(task.role, role);
					save.roles = [...save.roles.filter(row => row.role !== task.role), role];
					taskProfileId = null;
				} else {
					taskProfileId = profile.id;
				}
			}
		}
		const baseProfile = taskProfileId ? profiles.get(taskProfileId) ?? null : (roles.get(task.role)?.profileId ? profiles.get(roles.get(task.role)!.profileId!) ?? null : null);
		const inherited = mergeModelParameters(baseProfile?.generation, task.parameterDefaults);
		const parameters: Record<string, unknown> = { ...(existing?.parameters ?? {}) };
		// A tier is an OpenRouter request field: for a task that now runs elsewhere it is refused (null is ignored), and
		// a tier the task kept from an OpenRouter model is dropped when it moves to another provider.
		const tierRuns = (baseProfile?.providerType ?? (connectionPatched ? patch.providerType ?? effective?.providerType : effective?.providerType)) === 'openrouter';
		if (!tierRuns) {
			if (patch.serviceTier) throw new Error(`${task.label}: service tiers are available on OpenRouter models only.`);
			delete parameters.serviceTier;
		}
		for (const name of GENERATION_KEYS) {
			const value = (patch as Record<string, unknown>)[name];
			if (value === undefined || (name === 'serviceTier' && !tierRuns)) continue;
			if (value === (inherited as Record<string, unknown>)[name] || (value === null && (inherited as Record<string, unknown>)[name] === undefined)) delete parameters[name];
			else parameters[name] = value;
		}
		const enabled = patch.enabled === undefined ? existing?.enabled ?? null : patch.enabled === task.defaultEnabled ? null : patch.enabled;
		const taskMetadata: Record<string, unknown> = { ...(existing?.metadata ?? {}) };
		for (const name of ['agentBudget', 'decisionMode'] as const) if (metadata[name] !== undefined) taskMetadata[name] = metadata[name];
		const next = modelTaskOverrideSchema.parse({
			...(existing ?? { taskId: task.id }),
			profileId: taskProfileId,
			enabled,
			parameters,
			systemPromptOverride: patch.systemPromptOverride !== undefined ? (patch.systemPromptOverride?.trim() || null) : existing?.systemPromptOverride ?? null,
			metadata: taskMetadata,
		});
		const { revision: _revision, updatedAt: _updatedAt, ...row } = next;
		overrides.set(task.id, next);
		save.tasks = [...save.tasks.filter(item => item.taskId !== task.id), row];
		save.clearTaskIds = save.clearTaskIds.filter(id => id !== task.id);
	}
	return save;
}

export async function saveLegacyServicePatches(patches: LlmServiceSettingPatch[], secrets: Array<{ ref: string; value: string }> = []) {
	await getDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${MODEL_SETTINGS_LOCK}, 0))`);
		const snapshot = await loadModelSettings(tx);
		const plan = planLegacyServicePatches(patches, snapshot);
		const profiles = new Map(snapshot.profiles);
		for (const profile of plan.profiles) profiles.set(profile.id, modelProfileSchema.parse(profile));
		validateModelSettingsSave(plan, profiles);
		await writeModelSettings(tx, plan);
	});
	// As in saveModelSettings: a rejected patch never stores its key.
	saveLocalApiKeyRefs(secrets);
	return listEffectiveServiceSettings();
}

/** Effective per-task settings in the legacy row shape. Inherited values are marked, not persisted. */
export async function listEffectiveServiceSettings(snapshot?: ModelSettingsSnapshot): Promise<LlmServiceSetting[]> {
	const current = snapshot ?? await loadModelSettings();
	return activeModelTasks().flatMap(task => {
		const setting = resolveModelTaskFromSnapshot(task.id, current).setting;
		return setting ? [setting] : [];
	});
}

export { saveLocalApiKeyRefs };
