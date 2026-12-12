import { z } from 'zod';

/**
 * Model roles and task definitions shared by the server resolver and the settings UI.
 * A role names the profile most tasks inherit; a task is one operation that may run a
 * model. Task IDs are the persisted service IDs, so saved settings, receipts and API
 * call logs written before roles existed stay readable.
 */
export const modelRoleIds = ['gameMaster', 'classifier', 'summaries', 'decisions', 'authoring', 'image'] as const;
export type ModelRoleId = typeof modelRoleIds[number];

export interface ModelRoleDefinition {
	id: ModelRoleId;
	label: string;
	description: string;
	/** One of the four primary model controls. */
	primary: boolean;
	/** Task whose legacy settings row seeded this role during migration. */
	primaryTaskId: string;
	/** Never falls back to an environment default or another role. */
	requiresExplicitProfile: boolean;
	/** A profile must declare or imply this capability before tasks can run. */
	capability?: 'decisions' | 'image';
}

export const MODEL_ROLES: Record<ModelRoleId, ModelRoleDefinition> = {
	gameMaster: { id: 'gameMaster', label: 'GameMaster', description: 'Narrates turns, runs NPCs and the world, and answers on-demand research.', primary: true, primaryTaskId: 'narrative', requiresExplicitProfile: false },
	classifier: { id: 'classifier', label: 'Classifier', description: 'Extracts established changes from accepted narration and maintains continuity records.', primary: true, primaryTaskId: 'classifier', requiresExplicitProfile: false },
	summaries: { id: 'summaries', label: 'Summaries', description: 'Writes chapter and arc histories from source transcript; never establishes new events. In GM-led stories the GameMaster model writes them and this model is the backup.', primary: true, primaryTaskId: 'memory', requiresExplicitProfile: false },
	decisions: { id: 'decisions', label: 'Decisions', description: 'Optional bounded NPC and faction choices and the per-turn scene floor, through a supported decision model.', primary: true, primaryTaskId: 'actorDecision', requiresExplicitProfile: true, capability: 'decisions' },
	authoring: { id: 'authoring', label: 'Authoring', description: 'Optional authoring Assistant and bounded batch helpers.', primary: false, primaryTaskId: 'assistant', requiresExplicitProfile: true },
	image: { id: 'image', label: 'Image generation', description: 'Optional scene, portrait and cover images outside the turn workflow.', primary: false, primaryTaskId: 'imageGeneration', requiresExplicitProfile: true, capability: 'image' },
};

export type ModelTaskTrigger = 'every_turn' | 'turn_when_warranted' | 'background_job' | 'on_demand' | 'explicit_tool';

export interface ModelTaskDefinition {
	id: string;
	label: string;
	description: string;
	role: ModelRoleId;
	/** Server (or browser compatibility) owner of the handler. */
	owner: string;
	trigger: ModelTaskTrigger;
	contract: { input: string; output: string };
	defaultEnabled: boolean;
	/** Narration and classification continue when this task is disabled or unavailable. */
	optional: boolean;
	/** Task-specific generation bounds layered over the profile; omitted values come from the profile. */
	parameterDefaults: { temperature?: number; maxTokens?: number };
	/** Upper bound on provider requests for one invocation, including repairs and fallbacks. */
	budget: { maxRequests: number };
	status: 'active' | 'retired';
}

const task = (definition: ModelTaskDefinition) => definition;

export const MODEL_TASKS: Record<string, ModelTaskDefinition> = Object.fromEntries([
	task({ id: 'narrative', label: 'GameMaster narration', description: 'Main story generation and turn authority.', role: 'gameMaster', owner: 'server/turn/orchestrator', trigger: 'every_turn',
		contract: { input: 'server turn prompt packet', output: 'narration' }, defaultEnabled: true, optional: false, parameterDefaults: {}, budget: { maxRequests: 3 }, status: 'active' }),
	task({ id: 'classifier', label: 'Turn extraction', description: 'Extracts world-state changes established by accepted narration.', role: 'classifier', owner: 'server/jobs/processor extract_turn_state', trigger: 'every_turn',
		contract: { input: 'player action + accepted narration', output: 'WorldStateUpdate' }, defaultEnabled: true, optional: false, parameterDefaults: {}, budget: { maxRequests: 2 }, status: 'active' }),
	task({ id: 'sceneHeader', label: 'Scene header', description: 'Writes the time and place header a saved turn left out, so the world clock and scene location keep moving.', role: 'classifier', owner: 'server/turn/sceneHeader', trigger: 'turn_when_warranted',
		contract: { input: 'previous header + player action + narration', output: 'one header line' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.1, maxTokens: 1500 }, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'gmToolPlanner', label: 'GameMaster tool planner', description: 'Plans bounded GM tool reads before narration when the turn needs them.', role: 'classifier', owner: 'server/engine/agentRuns', trigger: 'turn_when_warranted',
		contract: { input: 'turn context + tool catalog', output: 'tool calls' }, defaultEnabled: true, optional: true, parameterDefaults: {}, budget: { maxRequests: 6 }, status: 'active' }),
	task({ id: 'nameGeneration', label: 'Name candidates', description: 'Validated name candidates for the GM tool; never creates canon.', role: 'classifier', owner: 'server/engine/agentRuns generateNames', trigger: 'on_demand',
		contract: { input: 'naming request', output: 'name candidates' }, defaultEnabled: true, optional: true, parameterDefaults: {}, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'sceneImagePrompt', label: 'Scene image prompt', description: 'Composes the cast and visual prompt for an explicit scene image request.', role: 'classifier', owner: 'server/engine/sceneImagePrompt', trigger: 'explicit_tool',
		contract: { input: 'scene snapshot', output: 'image prompt' }, defaultEnabled: true, optional: true, parameterDefaults: {}, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'memory', label: 'Chapter summaries', description: 'Chronological chapter history from a frozen source window. A GM-led story asks the GameMaster model first.', role: 'summaries', owner: 'server/jobs/summaryGeneration', trigger: 'background_job',
		contract: { input: 'source accounts window', output: 'chronological memory' }, defaultEnabled: true, optional: false, parameterDefaults: {}, budget: { maxRequests: 8 }, status: 'active' }),
	task({ id: 'arcCondensation', label: 'Arc summaries', description: 'Condenses ten validated chapters into an arc history, and arcs into sagas. A GM-led story asks the GameMaster model first.', role: 'summaries', owner: 'server/jobs/summaryGeneration', trigger: 'background_job',
		contract: { input: 'chapter accounts', output: 'chronological memory' }, defaultEnabled: true, optional: false, parameterDefaults: { temperature: 0.3, maxTokens: 4096 }, budget: { maxRequests: 8 }, status: 'active' }),
	task({ id: 'sagaCondensation', label: 'Saga summaries (retired)', description: 'Retired browser condensation; server saga rollups are deterministic.', role: 'summaries', owner: 'retired', trigger: 'background_job',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
	task({ id: 'characterUpdate', label: 'Character continuity', description: 'Each chapter, records how its characters changed: developments, goals, what they now know. A GM-led story asks the GameMaster model first.', role: 'classifier', owner: 'server/engine/characterDrafts', trigger: 'background_job',
		contract: { input: 'chapter evidence + current character', output: 'character continuity proposals' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.2, maxTokens: 4096 }, budget: { maxRequests: 2 }, status: 'active' }),
	task({ id: 'loreManagement', label: 'Lore management (retired)', description: 'Retired browser lorebook curation.', role: 'classifier', owner: 'retired', trigger: 'explicit_tool',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
	task({ id: 'entryRefinement', label: 'Entry refinement (retired)', description: 'Retired browser entry refinement.', role: 'classifier', owner: 'retired', trigger: 'explicit_tool',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
	task({ id: 'smallBrain', label: 'Lore Master research', description: 'On-demand read-only cited synthesis and canon review.', role: 'gameMaster', owner: 'server/engine/smallBrain', trigger: 'on_demand',
		contract: { input: 'question + scoped evidence', output: 'cited synthesis' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.3, maxTokens: 1200 }, budget: { maxRequests: 2 }, status: 'active' }),
	task({ id: 'activeRecall', label: 'Adaptive GM research', description: 'Optional research pass when deterministic reads leave an open question (legacy ID).', role: 'gameMaster', owner: 'server/turn/orchestrator', trigger: 'turn_when_warranted',
		contract: { input: 'open question + read observations', output: 'research plan' }, defaultEnabled: false, optional: true, parameterDefaults: { temperature: 0.1, maxTokens: 900 }, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'strategicWorldBrain', label: 'World planning', description: 'Optional Director and faction planning and the World Chronicle off-screen job, each with its own domain rules and cadence.', role: 'gameMaster', owner: 'server/factions/workflow, server/plotBrain/planner, server/jobs/worldChronicle', trigger: 'background_job',
		contract: { input: 'world snapshot', output: 'bounded plans/forecasts' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.45, maxTokens: 8192 }, budget: { maxRequests: 2 }, status: 'active' }),
	task({ id: 'dialogue', label: 'NPC dialogue pass', description: 'Optional second pass that revises quoted NPC speech; the GameMaster normally handles speech.', role: 'gameMaster', owner: 'server/turn/dialoguePass', trigger: 'turn_when_warranted',
		contract: { input: 'GM draft + speaker cards', output: 'replacement lines' }, defaultEnabled: false, optional: true, parameterDefaults: { temperature: 0.7, maxTokens: 2048 }, budget: { maxRequests: 4 }, status: 'active' }),
	task({ id: 'continuityReview', label: 'Continuity audit (retired)', description: 'Retired shadow review of saved narration; no turn read its warnings.', role: 'gameMaster', owner: 'retired', trigger: 'background_job',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
	task({ id: 'storySetupAssist', label: 'Story setup assist', description: 'Explicit new-story drafting help.', role: 'gameMaster', owner: 'server/engine/helperGeneration (browser-requested)', trigger: 'explicit_tool',
		contract: { input: 'setup fields', output: 'draft fields' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.8, maxTokens: 2048 }, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'suggestions', label: 'Player suggestions', description: 'Optional player-visible action suggestions; never submits a turn.', role: 'gameMaster', owner: 'server/engine/helperGeneration (browser-requested)', trigger: 'explicit_tool',
		contract: { input: 'recent visible transcript', output: 'suggestions' }, defaultEnabled: true, optional: true, parameterDefaults: { temperature: 0.8, maxTokens: 2048 }, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'actorDecision', label: 'Decisions', description: 'Bounded NPC intentions and faction choices; never an applied outcome.', role: 'decisions', owner: 'server/turn/jev', trigger: 'turn_when_warranted',
		contract: { input: 'actor-scoped evidence + options', output: 'abstention or proposed choice' }, defaultEnabled: false, optional: true, parameterDefaults: { maxTokens: 700 }, budget: { maxRequests: 4 }, status: 'active' }),
	task({ id: 'assistant', label: 'Authoring Assistant', description: 'Project and game authoring conversations.', role: 'authoring', owner: 'server/engine/assistantConversations', trigger: 'explicit_tool',
		contract: { input: 'conversation + scoped tools', output: 'reply + tool calls' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 12 }, status: 'active' }),
	task({ id: 'batchAuthoring', label: 'Batch authoring', description: 'Bounded batch helpers with a saved spend ceiling.', role: 'authoring', owner: 'server/engine/assistantBatchWorker', trigger: 'explicit_tool',
		contract: { input: 'assigned record snapshots', output: 'validated decisions' }, defaultEnabled: false, optional: true, parameterDefaults: { temperature: 0.3, maxTokens: 4096 }, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'imageGeneration', label: 'Image generation', description: 'Scene, portrait and cover images.', role: 'image', owner: 'server/engine/imageJobs', trigger: 'explicit_tool',
		contract: { input: 'image prompt', output: 'image asset' }, defaultEnabled: true, optional: true, parameterDefaults: {}, budget: { maxRequests: 1 }, status: 'active' }),
	task({ id: 'worldSimulation', label: 'World simulation (retired)', description: 'Retired browser world simulation.', role: 'gameMaster', owner: 'retired', trigger: 'background_job',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
	task({ id: 'styleReviewer', label: 'Style review (retired)', description: 'Retired style review service.', role: 'gameMaster', owner: 'retired', trigger: 'background_job',
		contract: { input: 'none', output: 'none' }, defaultEnabled: false, optional: true, parameterDefaults: {}, budget: { maxRequests: 0 }, status: 'retired' }),
].map(definition => [definition.id, definition]));

export function modelTaskDefinition(taskId: string): ModelTaskDefinition | null {
	return Object.hasOwn(MODEL_TASKS, taskId) ? MODEL_TASKS[taskId] : null;
}

export function activeModelTasks(role?: ModelRoleId): ModelTaskDefinition[] {
	return Object.values(MODEL_TASKS).filter(task => task.status === 'active' && (!role || task.role === role));
}

export function isRolePrimaryTask(taskId: string): boolean {
	return Object.values(MODEL_ROLES).some(role => role.primaryTaskId === taskId);
}

/** Providers the image task can call; the server image paths and the Image picker share this list. */
export const IMAGE_PROVIDER_TYPES = ['openai', 'nanogpt', 'openrouter', 'google-ai-studio', 'google-vertex', 'sogni'] as const;
export type ImageProviderType = typeof IMAGE_PROVIDER_TYPES[number];

export function isImageProviderType(providerType: string): providerType is ImageProviderType {
	return (IMAGE_PROVIDER_TYPES as readonly string[]).includes(providerType);
}

/** Providers that make images and nothing else: no text job (narration, memory, decisions) may use them. */
export const IMAGE_ONLY_PROVIDER_TYPES = ['sogni'] as const;

export function isImageOnlyProviderType(providerType: string): boolean {
	return (IMAGE_ONLY_PROVIDER_TYPES as readonly string[]).includes(providerType);
}

/**
 * OpenRouter request service tiers a job may opt into. Absent (or null) runs at the standard
 * tier, as every request did before tiers existed; the transport sends a tier to OpenRouter only.
 */
export const MODEL_SERVICE_TIERS = ['flex', 'priority'] as const;
export type ModelServiceTier = typeof MODEL_SERVICE_TIERS[number];

export function isModelServiceTier(value: unknown): value is ModelServiceTier {
	return (MODEL_SERVICE_TIERS as readonly unknown[]).includes(value);
}

/**
 * The tier option of a resolved task generation, for callers that pick generation fields one by
 * one. Empty at standard, so a request without a tier is built exactly as before.
 */
export function serviceTierOption(generation: { serviceTier?: ModelServiceTier | null }): { serviceTier?: ModelServiceTier } {
	return generation.serviceTier ? { serviceTier: generation.serviceTier } : {};
}

// ── Persisted documents ──

const generationSchema = z.object({
	temperature: z.number().min(0).max(2).nullable().optional(),
	maxTokens: z.number().int().min(128).max(65536).nullable().optional(),
	topP: z.number().min(0).max(1).nullable().optional(),
	frequencyPenalty: z.number().min(-2).max(2).nullable().optional(),
	presencePenalty: z.number().min(-2).max(2).nullable().optional(),
	reasoningEffort: z.string().min(1).nullable().optional(),
	serviceTier: z.enum(MODEL_SERVICE_TIERS).nullable().optional(),
	contextBudget: z.number().int().positive().nullable().optional(),
}).strict();
export type ModelGenerationParameters = z.infer<typeof generationSchema>;
export const modelGenerationParametersSchema = generationSchema;

/**
 * Layer generation parameters as the resolver does: profile.generation, then the task's
 * parameterDefaults, then the override's parameters. The browser uses the same merge to show
 * effective values, so the two cannot disagree.
 */
export function mergeModelParameters(...layers: Array<ModelGenerationParameters | Record<string, unknown> | undefined>): ModelGenerationParameters {
	const merged: Record<string, unknown> = {};
	for (const layer of layers) {
		for (const [key, value] of Object.entries(layer ?? {})) {
			// A present key, including null, is an explicit choice for that layer.
			if (value !== undefined) merged[key] = value;
		}
	}
	return merged as ModelGenerationParameters;
}

export const modelProfileSchema = z.object({
	id: z.string().min(1).max(120),
	name: z.string().trim().min(1).max(160),
	providerType: z.string().min(1),
	baseUrl: z.string().nullable().default(null),
	apiKeyRef: z.string().nullable().default(null),
	model: z.string().min(1),
	contextWindowTokens: z.number().int().min(1024).max(10_000_000).nullable().default(null),
	capabilities: z.object({ decisions: z.boolean().optional(), image: z.boolean().optional(), tools: z.boolean().optional() }).default({}),
	generation: generationSchema.default({}),
	metadata: z.record(z.string(), z.unknown()).default({}),
	revision: z.number().int().positive().default(1),
	updatedAt: z.string().optional(),
});
export type ModelProfile = z.infer<typeof modelProfileSchema>;

export const modelRoleSettingSchema = z.object({
	role: z.enum(modelRoleIds),
	profileId: z.string().nullable().default(null),
	fallbackProfileIds: z.array(z.string()).default([]),
	metadata: z.record(z.string(), z.unknown()).default({}),
	revision: z.number().int().positive().default(1),
	updatedAt: z.string().optional(),
});
export type ModelRoleSetting = z.infer<typeof modelRoleSettingSchema>;

export const modelTaskOverrideSchema = z.object({
	taskId: z.string().min(1),
	/** Null inherits the role profile. */
	profileId: z.string().nullable().default(null),
	/** Null uses the task definition default. */
	enabled: z.boolean().nullable().default(null),
	parameters: generationSchema.default({}),
	systemPromptOverride: z.string().nullable().default(null),
	fallbackProfileIds: z.array(z.string()).default([]),
	budget: z.object({ maxRequests: z.number().int().min(0).max(100).optional() }).strict().default({}),
	metadata: z.record(z.string(), z.unknown()).default({}),
	revision: z.number().int().positive().default(1),
	updatedAt: z.string().optional(),
});
export type ModelTaskOverride = z.infer<typeof modelTaskOverrideSchema>;

export type ModelResolutionSource = 'task_override' | 'role' | 'environment' | 'none';

/** What actually resolved for a task: the effective profile and where each part came from. */
export interface ModelTaskProvenance {
	taskId: string;
	role: ModelRoleId;
	source: ModelResolutionSource;
	profileId: string | null;
	profileRevision: number | null;
	providerType: string | null;
	model: string | null;
	enabled: boolean;
	enabledSource: 'task_override' | 'task_default';
	overriddenParameters: string[];
	fallbackProfileIds: string[];
	limits: { maxTokens: number | null; contextWindowTokens: number | null; maxRequests: number };
	settingsRevision: string;
	status: 'ready' | 'disabled' | 'needs_configuration' | 'retired';
	reason: string | null;
}

/** Receipt form of ModelTaskProvenance; old receipts without it remain valid. */
export const modelTaskProvenanceSchema = z.object({
	taskId: z.string(),
	role: z.enum(modelRoleIds),
	source: z.enum(['task_override', 'role', 'environment', 'none']),
	profileId: z.string().nullable(),
	profileRevision: z.number().int().nullable(),
	providerType: z.string().nullable(),
	model: z.string().nullable(),
	enabled: z.boolean(),
	enabledSource: z.enum(['task_override', 'task_default']),
	overriddenParameters: z.array(z.string()),
	fallbackProfileIds: z.array(z.string()),
	limits: z.object({ maxTokens: z.number().nullable(), contextWindowTokens: z.number().nullable(), maxRequests: z.number() }),
	settingsRevision: z.string(),
	status: z.enum(['ready', 'disabled', 'needs_configuration', 'retired']),
	reason: z.string().nullable(),
});

export const modelSettingsSaveSchema = z.object({
	expectedRevision: z.string().min(1).optional(),
	profiles: z.array(modelProfileSchema.omit({ revision: true, updatedAt: true })).default([]),
	deleteProfileIds: z.array(z.string()).default([]),
	roles: z.array(modelRoleSettingSchema.omit({ revision: true, updatedAt: true })).default([]),
	/** A task listed here replaces its override; clearTaskIds returns tasks to full inheritance. */
	tasks: z.array(modelTaskOverrideSchema.omit({ revision: true, updatedAt: true })).default([]),
	clearTaskIds: z.array(z.string()).default([]),
	secrets: z.array(z.object({ ref: z.string().min(1), value: z.string().min(1) })).default([]),
}).strict();
export type ModelSettingsSave = z.infer<typeof modelSettingsSaveSchema>;

// ── Settings view (settings.models.get / settings.models.save result) ──

export type ModelKeySource = 'environment' | 'config_file';

/** Whether a key reference resolves on the server, and from where. Never carries the value. */
export interface ModelKeyStatus {
	/** Always spelled 'env:NAME'. */
	ref: string;
	/** Providers whose saved profiles or catalog default use this reference. */
	providerTypes: string[];
	configured: boolean;
	source: ModelKeySource | null;
	/** An environment variable wins over a value saved in the config file under the same name. */
	shadowedConfigValue: boolean;
}

/** Roles that fall back to the server environment when they have no profile. */
export type ModelEnvironmentDefaultRole = 'gameMaster' | 'classifier' | 'summaries';

/** What "Server default" resolves to for a core role, computed even while the role has a profile. */
export interface ModelEnvironmentDefault {
	providerType: string;
	baseUrl: string | null;
	apiKeyRef: string | null;
	model: string;
}

export type ModelSettingsProfileView = ModelProfile & { apiKeyConfigured: boolean };
export type ModelSettingsRoleView = ModelRoleDefinition & { setting: ModelRoleSetting | null };
export interface ModelSettingsTaskView {
	definition: ModelTaskDefinition;
	override: ModelTaskOverride | null;
	provenance: ModelTaskProvenance;
}
/** A saved override on a retired or unknown task: still counts as a profile user and can be cleared. */
export type ModelRetiredOverrideView = ModelTaskOverride & { label: string };

export interface ModelSettingsView {
	revision: string;
	profiles: ModelSettingsProfileView[];
	roles: ModelSettingsRoleView[];
	/** Active tasks only. */
	tasks: ModelSettingsTaskView[];
	environmentDefaults: Record<ModelEnvironmentDefaultRole, ModelEnvironmentDefault | null>;
	/** Why a core role's server default cannot be used (an out-of-range environment or config-file value); absent when it can. */
	environmentDefaultProblems?: Partial<Record<ModelEnvironmentDefaultRole, string>>;
	keys: ModelKeyStatus[];
	retiredOverrides: ModelRetiredOverrideView[];
}

// ── Connection probe (settings.models.probe) ──

/** A read-only connection test or model list. A typed secret is used for this probe only and never stored. */
export const modelConnectionProbeArgsSchema = z.object({
	providerType: z.string().min(1),
	baseUrl: z.string().nullable().default(null),
	apiKeyRef: z.string().nullable().default(null),
	secret: z.string().min(1).max(4096).optional(),
	model: z.string().min(1).max(200).optional(),
	/** Send one 1-token request when listing models cannot prove the key works. */
	verify: z.boolean().default(false),
}).strict();
export type ModelConnectionProbeArgs = z.infer<typeof modelConnectionProbeArgsSchema>;

export const modelConnectionProbeResultSchema = z.object({
	ok: z.boolean(),
	/** A provider answered at all, even with an error status. */
	reachable: z.boolean(),
	/** True only when the provider accepted the key; false when it rejected it; null when not checked. */
	authVerified: z.boolean().nullable(),
	models: z.array(z.string()),
	message: z.string(),
	latencyMs: z.number().int().nonnegative(),
	keySource: z.enum(['typed', 'environment', 'config_file', 'none']),
}).strict();
export type ModelConnectionProbeResult = z.infer<typeof modelConnectionProbeResultSchema>;

// ── Browser-requested helpers (ai.helper.generate) ──

/** The only tasks the browser may ask the server to run as free-form text helpers. */
export const HELPER_TASK_IDS = ['suggestions', 'storySetupAssist'] as const;
export type HelperTaskId = typeof HELPER_TASK_IDS[number];

/** No model, key or parameters: the server uses the task's resolved settings. */
export const helperGenerateArgsSchema = z.object({
	taskId: z.enum(HELPER_TASK_IDS),
	system: z.string().max(40000),
	instructions: z.string().max(4000).default(''),
	prompt: z.string().min(1).max(120000),
	messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(40000) }).strict()).max(40).default([]),
	responseFormat: z.literal('json_object').optional(),
}).strict();
export type HelperGenerateArgs = z.infer<typeof helperGenerateArgsSchema>;
