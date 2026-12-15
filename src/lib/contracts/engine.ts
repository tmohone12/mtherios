import { z } from 'zod';
import { jsonObjectSchema, memoryVisibilitySchema, storyEventTypeSchema } from './memory';
import { worldChronicleCreativitySchema, worldChronicleEventfulnessSchema, worldChronicleReviewActionSchema, worldChronicleSpanSchema } from './worldChronicle';
import { secretLeakSchema } from './secretLeaks';
import { factionStandingTierSchema } from './factionStanding';
import { smallBrainModeSchema, smallBrainResultSchema } from '../services/ai/sdk/schemas/smallBrain';
import { MODEL_SERVICE_TIERS, modelConnectionProbeResultSchema, type ModelSettingsView } from './modelTasks';

export const llmServiceSettingSchema = z.object({
	serviceId: z.string().min(1),
	providerType: z.string().min(1),
	baseUrl: z.string().nullable().default(null),
	model: z.string().nullable().default(null),
	temperature: z.number().min(0).max(2).default(1),
	maxTokens: z.number().int().min(128).max(65536).default(4096),
	topP: z.number().min(0).max(1).nullable().default(null),
	frequencyPenalty: z.number().min(-2).max(2).nullable().default(null),
	presencePenalty: z.number().min(-2).max(2).nullable().default(null),
	reasoningEffort: z.string().nullable().default(null),
	/** OpenRouter service tier; absent or null runs at standard. */
	serviceTier: z.enum(MODEL_SERVICE_TIERS).nullable().optional(),
	contextBudget: z.number().int().positive().nullable().default(null),
	contextWindowTokens: z.number().int().min(1024).max(10_000_000).nullable().optional(),
	enabled: z.boolean().default(true),
	systemPromptOverride: z.string().nullable().default(null),
	apiKeyRef: z.string().nullable().default(null),
	metadata: jsonObjectSchema.default({}),
	createdAt: z.string().optional(),
	updatedAt: z.string().optional(),
});

export const llmServiceSettingPatchSchema = z.object({
	serviceId: z.string().min(1),
	providerType: z.string().min(1).optional(),
	baseUrl: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	temperature: z.number().min(0).max(2).optional(),
	maxTokens: z.number().int().min(128).max(65536).optional(),
	topP: z.number().min(0).max(1).nullable().optional(),
	frequencyPenalty: z.number().min(-2).max(2).nullable().optional(),
	presencePenalty: z.number().min(-2).max(2).nullable().optional(),
	reasoningEffort: z.string().nullable().optional(),
	serviceTier: z.enum(MODEL_SERVICE_TIERS).nullable().optional(),
	contextBudget: z.number().int().positive().nullable().optional(),
	contextWindowTokens: z.number().int().min(1024).max(10_000_000).nullable().optional(),
	enabled: z.boolean().optional(),
	systemPromptOverride: z.string().nullable().optional(),
	apiKeyRef: z.string().nullable().optional(),
	metadata: jsonObjectSchema.optional(),
});

export const llmSecretRefSchema = z.object({
	ref: z.string().min(1),
	value: z.string().min(1),
});

export const llmSettingsPatchSchema = z.object({
	settings: z.array(llmServiceSettingPatchSchema).default([]),
	secrets: z.array(llmSecretRefSchema).default([]),
});

/** settings.models.get / settings.models.save result. Argument schemas: modelTasks.ts. */
export type ModelSettingsCommandResult = ModelSettingsView;

/** settings.models.probe result; args are modelConnectionProbeArgsSchema. */
export const modelSettingsProbeCommandResultSchema = z.object({
	probe: modelConnectionProbeResultSchema,
}).strict();

/**
 * settings.models.serviceTiers: the OpenRouter service tiers one model offers, read on the server
 * from OpenRouter's public endpoints list (no key). Read-only; a model OpenRouter does not list and
 * a failed lookup are an empty list with their own status, never an error.
 */
export const modelServiceTiersArgsSchema = z.object({
	/** An OpenRouter model id, author/slug, optionally ~-prefixed or with a :variant suffix. */
	model: z.string().trim().min(3).max(200).regex(/^~?[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.:-]*$/, 'Expected an OpenRouter model id such as google/gemini-3.8-flash.'),
}).strict();
export type ModelServiceTiersArgs = z.infer<typeof modelServiceTiersArgsSchema>;

/** 'default' is the standard tier. */
export const openRouterServiceTierSchema = z.enum(['default', 'flex', 'priority', 'ultrafast']);
export type OpenRouterServiceTier = z.infer<typeof openRouterServiceTierSchema>;

export const modelServiceTierOfferSchema = z.object({
	tier: openRouterServiceTierSchema,
	/** USD per million tokens at this tier's cheapest endpoint; null when the endpoint lists no usable price. */
	inputPerMillion: z.number().nonnegative().nullable(),
	outputPerMillion: z.number().nonnegative().nullable(),
	/** Endpoint tags serving this tier, e.g. "google-ai-studio/flex". */
	endpoints: z.array(z.string()),
}).strict();
export type ModelServiceTierOffer = z.infer<typeof modelServiceTierOfferSchema>;

export const modelServiceTiersCommandResultSchema = z.object({
	tiers: z.array(modelServiceTierOfferSchema),
	/**
	 * listed: OpenRouter's list for this exact id was read. unlisted: there is no price list for this
	 * exact id (a :variant or ~alias id, or one OpenRouter does not list). unavailable: the lookup
	 * failed and may work later.
	 */
	status: z.enum(['listed', 'unlisted', 'unavailable']),
}).strict();
export type ModelServiceTiersCommandResult = z.infer<typeof modelServiceTiersCommandResultSchema>;

/**
 * ai.helper.generate result; args are helperGenerateArgsSchema. `system` is the system prompt
 * actually sent (a saved override replaces the browser's). Parameters are the values the
 * transport sent; a null temperature was not sent (the model rejects sampling).
 */
export const aiHelperGenerateCommandResultSchema = z.object({
	text: z.string(),
	model: z.string(),
	providerType: z.string(),
	system: z.string(),
	temperature: z.number().nullable(),
	maxTokens: z.number().int().nullable(),
	durationMs: z.number().nonnegative(),
}).strict();

export const recordPatchRequestSchema = z.object({
	updates: jsonObjectSchema,
	reason: z.string().default('Manual explorer edit.'),
	expectedVersion: z.number().int().nonnegative().optional(),
	expectedUpdatedAt: z.string().min(1).optional(),
	jsonMode: z.enum(['merge', 'replace']).optional(),
}).strict();

export const engineWorldRecordDetailArgsSchema = z.object({
	/** Only return labels and IDs for attachments. The record itself stays complete. */
	sourceView: z.enum(['links', 'full']).optional(),
	type: z.string().min(1),
	recordId: z.string().min(1),
});

export const engineWorldRecordPatchArgsSchema = engineWorldRecordDetailArgsSchema.merge(recordPatchRequestSchema).strict();

export const engineCharacterDraftUpdateArgsSchema = z.object({
	recordId: z.string().min(1),
	instructions: z.string().default('Update this NPC from recent story context.'),
	recentLimit: z.number().int().min(1).max(80).default(30),
});

export const worldRecordsQuerySchema = z.object({
	type: z.string().default('entities'),
	/** List rows are previews. Editors must still fetch the complete record and its sources. */
	view: z.enum(['list', 'full']).optional(),
	firstDetail: z.boolean().optional(),
	q: z.string().default(''),
	cursor: z.string().nullable().default(null),
	limit: z.number().int().min(1).max(200).default(50),
});

export const searchQuerySchema = z.object({
	q: z.string().default(''),
	type: z.string().nullable().default(null),
	limit: z.number().int().min(1).max(50).default(12),
	includeSemantic: z.boolean().default(true),
});

export const reindexStoryRequestSchema = z.object({
	storyId: z.string().min(1),
	runNow: z.boolean().default(false),
	recordTypes: z.array(z.string()).default([]),
	recreate: z.boolean().default(false),
	provider: z.string().nullable().default(null),
	model: z.string().nullable().default(null),
	/** Also queue a whole-story `backfill_memory_embeddings` pass in the background lane (vectors from another model are cleared and rebuilt). */
	memoryNodes: z.boolean().default(false),
});

export const smallBrainRunRequestSchema = z.object({
	storyId: z.string().min(1),
	mode: smallBrainModeSchema,
	entryId: z.string().min(1).optional(),
	query: z.string().max(4000).optional(),
	sceneEntityIds: z.array(z.string()).max(24).optional(),
	presentNpcIds: z.array(z.string()).max(24).optional(),
	locationId: z.string().nullable().optional(),
	threadIds: z.array(z.string()).max(24).optional(),
	currentFactionId: z.string().nullable().optional(),
	includeSecret: z.boolean().optional(),
	tokenBudget: z.coerce.number().int().min(160).max(2400).optional(),
	limit: z.coerce.number().int().min(1).max(50).optional(),
	dryRun: z.boolean().optional(),
}).strict();

export const smallBrainRunResponseSchema = z.object({
	ok: z.boolean(),
	storyId: z.string(),
	mode: smallBrainModeSchema,
	model: z.string(),
	result: smallBrainResultSchema.nullable(),
	warnings: z.array(z.string()),
}).strict().superRefine((value, ctx) => {
	if (value.ok && value.result === null) {
		ctx.addIssue({
			code: 'custom',
			path: ['result'],
			message: 'Successful small-brain responses must include a result.',
		});
	}
	if (value.result !== null && value.mode !== value.result.mode) {
		ctx.addIssue({
			code: 'custom',
			path: ['mode'],
			message: 'Small-brain response mode must match result mode.',
		});
	}
});

export const engineRunDueJobsArgsSchema = z.object({
	workerId: z.string().min(1).optional(),
	limit: z.number().int().min(1).max(100).default(10),
	allStories: z.boolean().default(false),
	scope: z.enum(['all', 'faction', 'memory']).default('all'),
});

export const engineRollupArcJobArgsSchema = z.object({
	workerId: z.string().min(1).optional(),
	runNow: z.boolean().default(true),
	/** Accepted from older callers and ignored: arcs always cover CHAPTERS_PER_ARC consecutive chapters. */
	chaptersPerArc: z.number().int().min(1).max(50).optional(),
});

/** `world.chronicle.advance`: omitted dials use the story's last-used ones (`story.metadata.worldChronicle`). */
export const engineWorldChronicleAdvanceArgsSchema = z.object({
	span: worldChronicleSpanSchema,
	eventfulness: worldChronicleEventfulnessSchema.optional(),
	creativity: worldChronicleCreativitySchema.optional(),
	runNow: z.boolean().default(true),
	workerId: z.string().min(1).optional(),
}).strict();

export const engineWorldChronicleReviewArgsSchema = z.object({
	eventId: z.string().trim().min(1),
	action: worldChronicleReviewActionSchema,
	title: z.string().trim().min(1).max(200).optional(),
	body: z.string().trim().min(1).max(2000).optional(),
	visibility: memoryVisibilitySchema.optional(),
}).strict();

export const engineWorldChronicleListArgsSchema = z.object({
	limit: z.number().int().min(1).max(200).default(60),
}).strict();

/** `world.secret.list` / `world.secret.save` / `world.secret.reveal` (contracts/secretLeaks). */
export const engineSecretListArgsSchema = z.object({
	limit: z.number().int().min(1).max(500).default(200),
	includeRevealed: z.boolean().default(true),
}).strict();
export const engineSecretSaveArgsSchema = z.object({
	factId: z.string().trim().min(1).max(200),
	expectedVersion: z.number().int().min(0),
	leak: secretLeakSchema.nullable(),
}).strict();
export const engineSecretRevealArgsSchema = z.object({
	factId: z.string().trim().min(1).max(200),
	expectedVersion: z.number().int().min(0),
}).strict();

/**
 * `world.character.placement.reconcile`: a dry run unless `apply` is true (contracts/characterPlacement,
 * engine/characterPlacementReconcile).
 */
export const engineCharacterPlacementReconcileArgsSchema = z.object({
	apply: z.boolean().default(false),
}).strict();

/** `world.faction.standing.save`: the author sets how a faction treats the player (contracts/factionStanding). */
export const engineFactionStandingSaveArgsSchema = z.object({
	factionId: z.string().min(1).max(200),
	expectedVersion: z.number().int().positive(),
	tier: factionStandingTierSchema,
	reason: z.string().trim().min(1).max(400),
}).strict();

export const engineJobStatusArgsSchema = z.object({
	limit: z.number().int().min(1).max(200).default(80),
	allStories: z.boolean().default(false),
	status: z.enum(['queued', 'retry', 'running', 'complete', 'failed']).optional(),
});

export const engineRetryJobArgsSchema = z.object({
	jobId: z.string().min(1),
	// Preserve the exact database timestamp, including its fractional precision.
	expectedUpdatedAt: z.string().min(1).refine((value) => Number.isFinite(Date.parse(value)), 'Expected a valid job update timestamp.'),
});

export const engineMemoryRecoveryArgsSchema = z.object({
	limit: z.number().int().min(1).max(25).default(1),
	order: z.enum(['oldest', 'recent']).optional(),
});

export const SUMMARY_REBUILD_GENERATION_POLICY = 'historical-transcript-only-v4';

export const engineRebuildSummariesArgsSchema = z.object({
	dryRun: z.boolean().default(true),
	resumeJobId: z.string().min(1).optional(),
}).strict();

export const engineStoryVaultSyncJobArgsSchema = z.object({
	workerId: z.string().min(1).optional(),
	runNow: z.boolean().optional(),
	allStories: z.boolean().default(false),
	includeFresh: z.boolean().default(false),
	index: z.boolean().default(false),
	recreate: z.boolean().default(false),
	dryRun: z.boolean().default(false),
	clean: z.boolean().default(true),
	provider: z.string().nullable().default(null),
	model: z.string().nullable().default(null),
	limit: z.number().int().min(1).max(1000).default(500),
});

export const enginePromptPacketDebugArgsSchema = z.object({
	query: z.string().default('current scene'),
	tokenBudget: z.number().int().min(1).max(100000).default(1200),
	contextBudget: z.number().int().min(0).max(200000).optional(),
	recentDialogueTokens: z.number().int().min(512).max(64000).optional(),
	recentDialogueTurns: z.number().int().min(1).max(40).optional(),
});

export const apiCallLogCreateSchema = z.object({
	storyId: z.string().min(1).nullable().optional(),
	serviceId: z.string().min(1).nullable().optional(),
	operation: z.string().min(1),
	providerType: z.string().nullable().optional(),
	providerName: z.string().nullable().optional(),
	profileId: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	endpoint: z.string().nullable().optional(),
	status: z.enum(['success', 'error']).default('success'),
	durationMs: z.number().int().nonnegative(),
	requestTokens: z.number().int().nonnegative().nullable().optional(),
	responseTokens: z.number().int().nonnegative().nullable().optional(),
	totalTokens: z.number().int().nonnegative().nullable().optional(),
	promptChars: z.number().int().nonnegative().nullable().optional(),
	responseChars: z.number().int().nonnegative().nullable().optional(),
	error: z.string().nullable().optional(),
	metadata: jsonObjectSchema.default({}),
});

export const apiCallLogListArgsSchema = z.object({
	storyId: z.string().min(1).nullable().optional(),
	status: z.string().min(1).nullable().optional(),
	serviceId: z.string().min(1).nullable().optional(),
	limit: z.number().int().min(1).max(200).default(100),
});

export const campaignVaultStatusSchema = z.object({
	vaultPath: z.string(),
	fileCount: z.number().int().nonnegative().default(0),
	lastIndexedVersion: z.number().int().nonnegative().default(0),
	manifestHash: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});

export const engineCacheKindStatusSchema = z.object({
	kind: z.string(),
	entryCount: z.number().int().nonnegative().default(0),
	hitCount: z.number().int().nonnegative().default(0),
	missCount: z.number().int().nonnegative().default(0),
	invalidatedCount: z.number().int().nonnegative().default(0),
	tokenEstimate: z.number().int().nonnegative().default(0),
});

export const engineCacheSegmentDiagnosticsSchema = z.object({
	kind: z.string(),
	cacheKey: z.string(),
	contentHash: z.string(),
	tokenEstimate: z.number().int().nonnegative().default(0),
	hitCount: z.number().int().nonnegative().default(0),
	missCount: z.number().int().nonnegative().default(0),
	invalidatedCount: z.number().int().nonnegative().default(0),
	dependencyHashes: z.array(z.string()).default([]),
	metadata: jsonObjectSchema.default({}),
	lastHitAt: z.string().nullable().default(null),
	createdAt: z.string(),
	updatedAt: z.string(),
});

export const engineCacheStatusSchema = z.object({
	storyId: z.string().nullable().default(null),
	entryCount: z.number().int().nonnegative().default(0),
	hitCount: z.number().int().nonnegative().default(0),
	missCount: z.number().int().nonnegative().default(0),
	tokenEstimate: z.number().int().nonnegative().default(0),
	byKind: z.array(engineCacheKindStatusSchema).default([]),
	segments: z.array(engineCacheSegmentDiagnosticsSchema).default([]),
});

export const campaignProjectionSchema = z.object({
	mode: z.literal('control_surface'),
	story: jsonObjectSchema,
	entries: z.array(jsonObjectSchema).default([]),
	entities: z.array(jsonObjectSchema).default([]),
	threads: z.array(jsonObjectSchema).default([]),
	recentEvents: z.array(jsonObjectSchema).default([]),
	chapters: z.array(jsonObjectSchema).default([]),
	arcs: z.array(jsonObjectSchema).default([]),
	sagas: z.array(jsonObjectSchema).default([]),
	counts: z.object({
		entries: z.number().int().nonnegative().default(0),
		entities: z.number().int().nonnegative().default(0),
		events: z.number().int().nonnegative().default(0),
		memoryNodes: z.number().int().nonnegative().default(0),
		chapters: z.number().int().nonnegative().default(0),
		arcs: z.number().int().nonnegative().default(0),
		sagas: z.number().int().nonnegative().default(0),
	}),
	vault: campaignVaultStatusSchema,
	cache: engineCacheStatusSchema,
});

export const engineCommandRequestSchema = z.object({
	storyId: z.string().min(1),
	command: z.string().min(1),
	args: jsonObjectSchema.default({}),
	clientCommandId: z.string().min(1).optional(),
});

export const engineCampaignStatusArgsSchema = z.object({
	entryLimit: z.number().int().min(1).max(200).optional(),
	entityLimit: z.number().int().min(0).max(200).optional(),
	chapterLimit: z.number().int().min(1).max(200).optional(),
	arcLimit: z.number().int().min(1).max(200).optional(),
	sagaLimit: z.number().int().min(1).max(200).optional(),
	/** Every character and faction of the story, with entityLimit bounding only the other entity types. */
	includeFullCast: z.boolean().optional(),
	/** Leave out fields the browser never reads (projections.ts browserProjectionView). */
	browserView: z.boolean().optional(),
});

export const engineCacheStatusArgsSchema = z.object({
	includeSegments: z.boolean().default(false),
	segmentLimit: z.number().int().min(1).max(100).default(25),
	kind: z.string().min(1).optional(),
});

export const engineCampaignPageReadArgsSchema = z.object({
	kind: z.string().min(1),
	name: z.string().min(1).nullable().optional(),
	path: z.string().min(1).nullable().optional(),
	missingOk: z.boolean().default(false),
});

export const engineCampaignPageWriteArgsSchema = z.object({
	kind: z.string().min(1),
	name: z.string().min(1),
	title: z.string().nullable().optional(),
	body: z.string().default(''),
	tags: z.array(z.string()).default([]),
	entityIds: z.array(z.string()).default([]),
	factionIds: z.array(z.string()).default([]),
	sourceEntryIds: z.array(z.string()).default([]),
	sourceEventIds: z.array(z.string()).default([]),
	sourcePatchIds: z.array(z.string()).default([]),
	path: z.string().min(1).nullable().optional(),
	metadata: jsonObjectSchema.default({}),
	serverVersion: z.number().int().positive().optional(),
});

export const engineCampaignBootstrapArgsSchema = z.object({
	includeSecret: z.boolean().default(false),
	entryLimit: z.number().int().min(1).max(200).optional(),
	entityLimit: z.number().int().min(0).max(200).optional(),
	relationshipLimit: z.number().int().min(0).max(400).optional(),
	factionLimit: z.number().int().min(0).max(200).optional(),
	factionMembershipLimit: z.number().int().min(0).max(400).optional(),
	factionResourceLimit: z.number().int().min(0).max(400).optional(),
	factionGoalLimit: z.number().int().min(0).max(400).optional(),
	factionProjectLimit: z.number().int().min(0).max(400).optional(),
	agreementLimit: z.number().int().min(0).max(200).optional(),
	npcBeliefLimit: z.number().int().min(0).max(200).optional(),
	threadLimit: z.number().int().min(0).max(200).optional(),
	chapterLimit: z.number().int().min(0).max(200).optional(),
	arcLimit: z.number().int().min(0).max(200).optional(),
	sagaLimit: z.number().int().min(0).max(100).optional(),
	eventLimit: z.number().int().min(0).max(200).optional(),
	patchLimit: z.number().int().min(0).max(200).optional(),
	memoryNodeLimit: z.number().int().min(0).max(200).optional(),
	/** The bootstrap's projection carries every character and faction of the story (see engineCampaignStatusArgsSchema). */
	includeFullCast: z.boolean().optional(),
	/**
	 * The browser's story load: lists it takes from the projection (entries, entities) or never reads (relationships,
	 * faction tables, patches) are not sent at the top level, the projection does not repeat the chapters, arcs, sagas
	 * and events sent at the top level, and rows leave out fields the browser never reads.
	 */
	browserView: z.boolean().optional(),
});

export const engineTranscriptPageArgsSchema = z.object({
	beforePosition: z.number().int().nullable().optional(),
	cursor: z.number().int().nullable().optional(),
	limit: z.number().int().min(1).max(200).optional(),
	branchId: z.string().nullable().optional(),
});

export const engineEntriesAroundArgsSchema = z.object({
	position: z.number().int(),
	radius: z.number().int().min(0).max(100).default(40),
});

export const engineEntityDeleteArgsSchema = z.object({
	entityId: z.string().min(1),
});

const timelineLimitSchema = z.number().int().min(0).max(200).optional();

export const engineTimelineBriefArgsSchema = z.object({
	currentTurn: z.number().int().nonnegative().optional(),
	presentNpcIds: z.array(z.string()).default([]),
	sceneEntityIds: z.array(z.string()).default([]),
	includeSecret: z.boolean().default(false),
	recentLimit: timelineLimitSchema,
	scheduledLimit: timelineLimitSchema,
	dueLimit: timelineLimitSchema,
	npcLimit: timelineLimitSchema,
	npcEventLimit: timelineLimitSchema,
});

export const engineTimelineScheduleArgsSchema = z.object({
	type: storyEventTypeSchema,
	title: z.string().min(1),
	body: z.string().min(1),
	delayTurns: z.number().int().nonnegative().default(0),
	/** Schedule by world time instead of turns: due when the World Clock reaches now + this many minutes. */
	delayWorldMinutes: z.number().int().positive().max(366 * 24 * 60).optional(),
	currentTurn: z.number().int().nonnegative().optional(),
	currentWorldTime: z.string().nullable().optional(),
	worldTime: z.string().nullable().optional(),
	actorEntityIds: z.array(z.string()).default([]),
	targetEntityIds: z.array(z.string()).default([]),
	actorNpcEntityIds: z.array(z.string()).default([]),
	targetNpcEntityIds: z.array(z.string()).default([]),
	locationId: z.string().nullable().optional(),
	locationIds: z.array(z.string()).default([]),
	factionIds: z.array(z.string()).default([]),
	threadIds: z.array(z.string()).default([]),
	visibility: memoryVisibilitySchema.default('player_known'),
	memoryImpact: jsonObjectSchema.default({}),
	sourceEntryIds: z.array(z.string()).default([]),
	sourcePatchIds: z.array(z.string()).default([]),
	metadata: jsonObjectSchema.default({}),
	serverVersion: z.number().int().positive().optional(),
});

export const engineTimelineAdvanceArgsSchema = z.object({
	delta: z.number().int().nonnegative().default(1),
	presentNpcIds: z.array(z.string()).default([]),
	sceneEntityIds: z.array(z.string()).default([]),
	includeSecret: z.boolean().default(false),
	recentLimit: timelineLimitSchema,
	scheduledLimit: timelineLimitSchema,
	dueLimit: timelineLimitSchema,
	npcLimit: timelineLimitSchema,
	npcEventLimit: timelineLimitSchema,
	serverVersion: z.number().int().positive().optional(),
});

export const enginePlotBrainPlanArgsSchema = z.object({
	trigger: z.enum([
		'manual',
		'arc_created',
		'major_event',
		'scheme_threshold',
		'faction_shock',
		'scheme_exposed',
		'scheme_completed',
		'world_tick',
		'scheduled_refresh',
		'manual_debug_run',
	]).default('manual'),
	execute: z.boolean().default(false),
	currentTurn: z.number().int().nonnegative().default(0),
	currentWorldTime: z.string().nullable().default(null),
	includeSecret: z.boolean().default(true),
	contextBudget: z.number().int().positive().optional(),
	serverVersion: z.number().int().positive().optional(),
	frameId: z.string().trim().min(1).optional(),
	replacePendingFrameId: z.string().trim().min(1).optional(),
}).superRefine((value, ctx) => {
	if (value.frameId && !value.execute) {
		ctx.addIssue({ code: 'custom', path: ['frameId'], message: 'frameId can only be applied with execute=true.' });
	}
	if (value.frameId && value.replacePendingFrameId) {
		ctx.addIssue({ code: 'custom', path: ['replacePendingFrameId'], message: 'frameId and replacePendingFrameId cannot be combined.' });
	}
});

export const enginePlotBrainRetireArgsSchema = z.object({
	reason: z.string().trim().min(1).max(400),
	quietTurns: z.number().int().min(1).max(100).default(5),
	serverVersion: z.number().int().positive().optional(),
});

export const engineOrchestratorAgentRoleSchema = z.enum([
	'game_master',
	'memory_context',
	'player_guidance',
	// Older role IDs remain readable in saved run receipts.
	'dm_narrator',
	'rules_referee',
	'state_scribe',
	'lorekeeper',
	'lore_curator',
	'faction_simulator',
	'npc_memory',
	'continuity_auditor',
]);

export const engineOrchestratorModeSchema = z.enum([
	'turn',
	'world_tick',
	'audit',
	'memory',
	'lore_curation',
	'custom',
]);

export const engineOrchestratorContextSchema = z.object({
	locationId: z.string().nullable().optional(),
	sceneEntityIds: z.array(z.string()).default([]),
	presentNpcIds: z.array(z.string()).default([]),
	threadIds: z.array(z.string()).default([]),
	currentFactionId: z.string().nullable().optional(),
	memoryTokenBudget: z.number().int().min(0).max(100000).optional(),
	contextBudget: z.number().int().min(1).max(1000000).optional(),
	recentDialogueTokens: z.number().int().min(512).max(64000).optional(),
	recentDialogueTurns: z.number().int().min(1).max(40).optional(),
	includeSecret: z.boolean().default(false),
	currentTurn: z.number().int().nonnegative().optional(),
	currentWorldTime: z.string().nullable().optional(),
	entryLimit: z.number().int().min(1).max(200).optional(),
});

export const engineOrchestratorRunArgsSchema = z.object({
	mode: engineOrchestratorModeSchema.default('turn'),
	goal: z.string().min(1),
	playerText: z.string().min(1).optional(),
	clientTurnId: z.string().min(1).optional(),
	context: engineOrchestratorContextSchema.default({
		sceneEntityIds: [],
		presentNpcIds: [],
		threadIds: [],
		includeSecret: false,
	}),
	roles: z.array(engineOrchestratorAgentRoleSchema).optional(),
	execute: z.boolean().default(false),
	maxToolCalls: z.number().int().min(1).max(20).default(8),
});

export const engineCommandResponseSchema = z.object({
	commandId: z.string(),
	clientCommandId: z.string().nullable().default(null),
	storyId: z.string(),
	command: z.string(),
	status: z.enum(['queued', 'running', 'succeeded', 'failed']),
	result: z.unknown().nullable().default(null),
	projectionChanges: jsonObjectSchema.default({}),
	error: z.string().nullable().default(null),
	errorDetails: z.object({ code: z.string(), details: jsonObjectSchema }).optional(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

export type LlmServiceSetting = z.infer<typeof llmServiceSettingSchema>;
export type LlmServiceSettingPatch = z.infer<typeof llmServiceSettingPatchSchema>;
export type ModelSettingsProbeCommandResult = z.infer<typeof modelSettingsProbeCommandResultSchema>;
export type AiHelperGenerateCommandResult = z.infer<typeof aiHelperGenerateCommandResultSchema>;
export type RecordPatchRequest = z.infer<typeof recordPatchRequestSchema>;
export type SmallBrainRunRequest = z.infer<typeof smallBrainRunRequestSchema>;
export type SmallBrainRunResponse = z.infer<typeof smallBrainRunResponseSchema>;
export type EngineWorldRecordDetailArgs = z.infer<typeof engineWorldRecordDetailArgsSchema>;
export type EngineWorldRecordPatchArgs = z.infer<typeof engineWorldRecordPatchArgsSchema>;
export type ApiCallLogCreate = z.infer<typeof apiCallLogCreateSchema>;
export type ApiCallLogListArgs = z.infer<typeof apiCallLogListArgsSchema>;
export type CampaignProjection = z.infer<typeof campaignProjectionSchema>;
export type CampaignVaultStatus = z.infer<typeof campaignVaultStatusSchema>;
export type EngineCacheSegmentDiagnostics = z.infer<typeof engineCacheSegmentDiagnosticsSchema>;
export type EngineCacheStatus = z.infer<typeof engineCacheStatusSchema>;
export type EngineCommandRequest = z.infer<typeof engineCommandRequestSchema>;
export type EngineCommandResponse = z.infer<typeof engineCommandResponseSchema>;
export type EnginePlotBrainPlanArgs = z.infer<typeof enginePlotBrainPlanArgsSchema>;
export type EnginePlotBrainRetireArgs = z.infer<typeof enginePlotBrainRetireArgsSchema>;
export type EngineCampaignStatusArgs = z.infer<typeof engineCampaignStatusArgsSchema>;
export type EngineCacheStatusArgs = z.infer<typeof engineCacheStatusArgsSchema>;
export type EngineCampaignPageReadArgs = z.infer<typeof engineCampaignPageReadArgsSchema>;
export type EngineCampaignPageWriteArgs = z.infer<typeof engineCampaignPageWriteArgsSchema>;
export type EngineCampaignBootstrapArgs = z.infer<typeof engineCampaignBootstrapArgsSchema>;
export type EngineTranscriptPageArgs = z.infer<typeof engineTranscriptPageArgsSchema>;
export type EngineEntityDeleteArgs = z.infer<typeof engineEntityDeleteArgsSchema>;
export type EngineTimelineBriefArgs = z.infer<typeof engineTimelineBriefArgsSchema>;
export type EngineTimelineScheduleArgs = z.infer<typeof engineTimelineScheduleArgsSchema>;
export type EngineTimelineAdvanceArgs = z.infer<typeof engineTimelineAdvanceArgsSchema>;
export type EngineOrchestratorAgentRole = z.infer<typeof engineOrchestratorAgentRoleSchema>;
export type EngineOrchestratorMode = z.infer<typeof engineOrchestratorModeSchema>;
export type EngineOrchestratorContext = z.infer<typeof engineOrchestratorContextSchema>;
export type EngineOrchestratorRunArgs = z.infer<typeof engineOrchestratorRunArgsSchema>;
export type EngineRunDueJobsArgs = z.infer<typeof engineRunDueJobsArgsSchema>;
export type EngineRollupArcJobArgs = z.infer<typeof engineRollupArcJobArgsSchema>;
export type EngineWorldChronicleAdvanceArgs = z.infer<typeof engineWorldChronicleAdvanceArgsSchema>;
export type EngineWorldChronicleReviewArgs = z.infer<typeof engineWorldChronicleReviewArgsSchema>;
export type EngineSecretSaveArgs = z.infer<typeof engineSecretSaveArgsSchema>;
export type EngineFactionStandingSaveArgs = z.infer<typeof engineFactionStandingSaveArgsSchema>;
export type EngineJobStatusArgs = z.infer<typeof engineJobStatusArgsSchema>;
export type EngineRetryJobArgs = z.infer<typeof engineRetryJobArgsSchema>;
export type EngineMemoryRecoveryArgs = z.infer<typeof engineMemoryRecoveryArgsSchema>;
export type EngineStoryVaultSyncJobArgs = z.infer<typeof engineStoryVaultSyncJobArgsSchema>;
export type EnginePromptPacketDebugArgs = z.infer<typeof enginePromptPacketDebugArgsSchema>;
