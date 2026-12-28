import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { backendJobs, stories, storyEntries } from '$lib/server/db/schema';
import { classifyBackendJobFailure, describeBackendJobError, manualRetryBlockCause } from './failureClassification';
import { nowIso } from '$lib/server/values';

export const backendJobTypes = [
	'validate_agent_settings',
	'generate_image',
	'assistant_batch_child',
	'create_memory_nodes_from_events',
	'embed_memory_nodes',
	'backfill_memory_embeddings',
	'summarize_chapter',
	'chapter_threads',
	'chapter_characters',
	'chapter_factions',
	'rebuild_summaries',
	'refresh_scene_checkpoint',
	'rollup_arc',
	'rollup_saga',
	'evaluate_world_sim_tick',
	'evaluate_npc_background_action',
	'update_faction_pressure',
	'rebuild_retrieval_projection',
	'index_canonical_records',
	'sync_story_vault',
	'extract_turn_state',
	'continuity_audit',
	'plan_plot_brain',
	'simulate_world_happenings',
] as const;

export type BackendJobType = typeof backendJobTypes[number];
export const factionWorkerJobTypes = [
	'update_faction_pressure',
	'evaluate_world_sim_tick',
	'plan_plot_brain',
] as const satisfies readonly BackendJobType[];

/** Faction and Director work, and World Chronicle batches; runs after a story's memory jobs and never holds up a turn. */
export const worldJobTypes = [
	...factionWorkerJobTypes,
	'simulate_world_happenings',
] as const satisfies readonly BackendJobType[];

/**
 * Runs after memory without holding up a turn: no turn prompt reads the canonical search index, and
 * the Markdown story vault (with its optional embedding index) is a derived copy that can be a turn
 * behind. A vault sync that indexes a large vault can take minutes; a turn must never wait for it.
 */
export const backgroundJobTypes = [
	'index_canonical_records',
	'sync_story_vault',
	// Whole-story embedding (reindex, model change, import): can take many minutes; a turn never waits for it.
	'backfill_memory_embeddings',
] as const satisfies readonly BackendJobType[];

/**
 * History writing: chapters, their thread and character consumers, arc and saga rollups. Runs right
 * after memory, but a turn never waits for it: until a chapter is written the narrator reads its
 * turns verbatim (everything after the last chapter), and a chapter or arc can take minutes.
 */
export const historyJobTypes = [
	'summarize_chapter',
	'chapter_threads',
	'chapter_characters',
	'chapter_factions',
	'rollup_arc',
	'rollup_saga',
	'rebuild_summaries',
] as const satisfies readonly BackendJobType[];

/** What a turn's context reads right away (extracted state, memory nodes, scene checkpoint); the next turn waits for these. */
export const memoryJobTypes = [
	'refresh_scene_checkpoint',
	'extract_turn_state',
	'create_memory_nodes_from_events',
	'rebuild_retrieval_projection',
	'embed_memory_nodes',
] as const satisfies readonly BackendJobType[];

export const projectJobTypes = [
	'validate_agent_settings',
	'generate_image',
	// Phase 1 retirement keeps leftovers claimable; remove only in phase 2 after live PG has no open rows.
	'assistant_batch_child',
] as const satisfies readonly BackendJobType[];

// These handlers upsert stable record IDs, or commit canon and an apply receipt
// together. Keep model-driven advancement and timestamp-keyed continuations out.
export const manuallyRetryableBackendJobTypes = [
	'validate_agent_settings',
	'refresh_scene_checkpoint',
	'create_memory_nodes_from_events',
	'rebuild_retrieval_projection',
	'embed_memory_nodes',
	'backfill_memory_embeddings',
	'extract_turn_state',
	// Chapter follow-ups commit their effects with a receipt on their own job row
	// (threads) or are keyed by stable proposal/event receipts, so a retry never
	// regenerates the chapter or repeats another consumer's effects.
	'chapter_threads',
	'chapter_characters',
	// Its model answer is saved on the job before any record changes, and each save is a no-op when repeated.
	'chapter_factions',
	'update_faction_pressure',
	// Its model call is checkpointed (a rerun replays a saved saga or failure instead of
	// buying it again) and each saga commits under a stable ID after rechecking coverage.
	'rollup_saga',
] as const satisfies readonly BackendJobType[];

// A missing model configuration fails these before any request or write (the chapter
// window records `needs_configuration` and reuses its frozen inputs), so once settings
// are fixed an explicit retry is safe. Other failures still need review.
export const configurationRetryableBackendJobTypes = [
	'summarize_chapter',
	'rollup_arc',
	// World Chronicle checks its model before any request; its batch is checkpointed.
	'simulate_world_happenings',
] as const satisfies readonly BackendJobType[];

const explicitlyRetryableBackendJobTypes: readonly BackendJobType[] = [...manuallyRetryableBackendJobTypes, ...configurationRetryableBackendJobTypes];

type BackendJobRetryInspection = Pick<typeof backendJobs.$inferSelect, 'status' | 'type' | 'lockedAt' | 'lockedBy'> &
	Partial<Pick<typeof backendJobs.$inferSelect, 'lastError' | 'metadata'>>;

export function backendJobRetryBlockReason(job: BackendJobRetryInspection): string | null {
	if (job.status !== 'failed') return 'Only failed jobs can be retried.';
	if (job.lockedAt !== null || job.lockedBy !== null) return 'This job still has a worker lock. Refresh after recovery.';
	const cause = typeof job.lastError === 'string' ? classifyBackendJobFailure(job.lastError).cause : null;
	if ((configurationRetryableBackendJobTypes as readonly string[]).includes(job.type)) {
		return cause === 'configuration' ? null
			: 'Manual retry is blocked for this job type unless it failed on missing model configuration; review its effects before another run.';
	}
	if (!(manuallyRetryableBackendJobTypes as readonly string[]).includes(job.type)) {
		return 'Manual retry is not available for this job type; its effects need review before another run.';
	}
	const metadata = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata) ? job.metadata as Record<string, unknown> : null;
	const recordedRetryable = metadata?.lastFailure && typeof metadata.lastFailure === 'object' && !Array.isArray(metadata.lastFailure)
		? (metadata.lastFailure as Record<string, unknown>).retryable
		: undefined;
	// A changed classifier can repair bad output; the explicit retry remains source- and lock-guarded.
	const correctedExtraction = job.type === 'extract_turn_state' && cause === 'provider_output';
	// A configuration failure is permanent until settings change; then an explicit retry is the fix.
	if (recordedRetryable === false && !correctedExtraction && cause !== 'configuration') return 'Manual retry is blocked for this recorded permanent failure; correct the source or configuration first.';
	if (cause && manualRetryBlockCause(cause) && !correctedExtraction) {
		return `Manual retry is blocked for ${cause.replaceAll('_', ' ')} failures; correct the source or configuration first.`;
	}
	return null;
}

export function backendJobRetryWhere(storyId: string | null, jobId: string, expectedUpdatedAt: string, projectId?: string) {
	if (!storyId && !projectId) throw new Error('Retry requires a game or project scope.');
	return and(
		storyId ? eq(backendJobs.storyId, storyId) : isNull(backendJobs.storyId),
		projectId ? eq(backendJobs.projectId, projectId) : undefined,
		eq(backendJobs.id, jobId),
		eq(backendJobs.status, 'failed'),
		eq(backendJobs.updatedAt, expectedUpdatedAt),
		inArray(backendJobs.type, [...explicitlyRetryableBackendJobTypes]),
		isNull(backendJobs.lockedAt),
		isNull(backendJobs.lockedBy),
	)!;
}

export async function retryBackendJob(input: { storyId: string | null; projectId?: string; jobId: string; expectedUpdatedAt: string }) {
	if (!input.storyId && !input.projectId) throw new Error('Retry requires a game or project scope.');
	const [current] = await getDb()
		.select({ status: backendJobs.status, type: backendJobs.type, lockedAt: backendJobs.lockedAt, lockedBy: backendJobs.lockedBy, lastError: backendJobs.lastError, metadata: backendJobs.metadata })
		.from(backendJobs)
		.where(and(input.storyId ? eq(backendJobs.storyId, input.storyId) : isNull(backendJobs.storyId), input.projectId ? eq(backendJobs.projectId, input.projectId) : undefined, eq(backendJobs.id, input.jobId), eq(backendJobs.updatedAt, input.expectedUpdatedAt)))
		.limit(1);
	if (current?.status === 'failed') {
		const retryReason = backendJobRetryBlockReason(current);
		if (retryReason?.startsWith('Manual retry is blocked')) throw new Error(retryReason);
	}
	const requestedAt = nowIso();
	const [job] = await getDb().update(backendJobs).set({
		status: 'retry',
		attemptCount: 0,
		runAfter: requestedAt,
		lastError: null,
		// Merge in SQL so a durable apply receipt cannot be replaced by stale data.
		metadata: sql`${backendJobs.metadata} || jsonb_build_object('manualRetryHistory',
			coalesce(${backendJobs.metadata}->'manualRetryHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
				'requestedAt', ${requestedAt}::text, 'previousUpdatedAt', ${backendJobs.updatedAt},
				'attemptCount', ${backendJobs.attemptCount}, 'maxAttempts', ${backendJobs.maxAttempts},
				'error', ${backendJobs.lastError}, 'failure', ${backendJobs.metadata}->'lastFailure'
			)))`,
		updatedAt: sql`greatest(clock_timestamp(), ${backendJobs.updatedAt} + interval '1 microsecond')`,
	}).where(backendJobRetryWhere(input.storyId, input.jobId, input.expectedUpdatedAt, input.projectId)).returning();
	if (!job) throw new Error('Job changed, is not failed, or cannot be retried safely. Refresh Jobs before trying again.');
	return job;
}

export const backendJobClaimPriorityOrder = sql<number>`case
	when ${backendJobs.type} = 'refresh_scene_checkpoint' then 0
	when ${backendJobs.type} = 'extract_turn_state' then 1
	when ${backendJobs.type} = 'evaluate_world_sim_tick' then 5
	when ${backendJobs.type} = 'simulate_world_happenings' then 5
	when ${backendJobs.type} = 'plan_plot_brain'
		and ${backendJobs.payload}->>'trigger' = 'scheduled_refresh' then 5
	else 3
end`;

export type ClaimedBackendJob = Pick<
	typeof backendJobs.$inferSelect,
	'id' | 'attemptCount' | 'maxAttempts' | 'lockedAt' | 'lockedBy'
>;

export type EnqueueBackendJobInput = ({ storyId: string; projectId?: string; type: Exclude<BackendJobType, 'validate_agent_settings' | 'generate_image'> } | { projectId: string; storyId?: string | null; type: 'validate_agent_settings' | 'generate_image' }) & {
	payload?: Record<string, unknown>;
	dedupeKey?: string;
	requeueExisting?: boolean;
	runAfter?: string;
	maxAttempts?: number;
	metadata?: Record<string, unknown>;
}

type OutboxDb = ReturnType<typeof getDb>;
type OutboxTx = Parameters<Parameters<OutboxDb['transaction']>[0]>[0];

const DEFAULT_STALE_LOCK_MS = 30 * 60_000;
const DEFAULT_TURN_STORY_VAULT_SYNC_EVERY = 5;

function staleLockMs(): number {
	const parsed = Number(process.env.MTHERIOS_JOB_STALE_LOCK_MS ?? DEFAULT_STALE_LOCK_MS);
	return Number.isFinite(parsed) ? Math.max(60_000, Math.trunc(parsed)) : DEFAULT_STALE_LOCK_MS;
}

function id(prefix: string): string {
	return `${prefix}_${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
}

function turnStoryVaultSyncEvery(): number {
	const raw = Number(process.env.MTHERIOS_TURN_STORY_VAULT_SYNC_EVERY ?? DEFAULT_TURN_STORY_VAULT_SYNC_EVERY);
	return Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : DEFAULT_TURN_STORY_VAULT_SYNC_EVERY;
}

export function shouldQueueTurnStoryVaultSync(serverVersion: number, cadence = turnStoryVaultSyncEvery()): boolean {
	if (cadence <= 0) return false;
	const version = Number.isFinite(serverVersion) ? Math.max(1, Math.trunc(serverVersion)) : 1;
	return version % cadence === 0;
}

export function stableJobId(storyId: string, type: BackendJobType, dedupeKey: string): string {
	const scopedKey = `${storyId}:${dedupeKey}`;
	const normalized = scopedKey
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
	const hash = createHash('sha256')
		.update(JSON.stringify(['backend_job', storyId, type, dedupeKey]))
		.digest('hex')
		.slice(0, 16);
	return `job_${type}_${(normalized || 'dedupe').slice(0, 80)}_${hash}`;
}

export async function enqueueBackendJob(
	input: EnqueueBackendJobInput,
	db: Pick<OutboxDb, 'insert'> = getDb(),
): Promise<string> {
	// Phase 1 retirement: leftover assistant_batch_child rows remain claimable, but nothing may enqueue new work.
	if ((input.type as string) === 'assistant_batch_child') throw new Error('Batch authoring is retired; assistant_batch_child jobs can only be drained, not enqueued.');
	if (input.type === 'validate_agent_settings' ? (!input.projectId || !!input.storyId) : input.type === 'generate_image' ? !input.projectId : !input.storyId) throw new Error('Invalid project/game scope for job type.');
	const createdAt = nowIso();
	const jobId = input.dedupeKey ? stableJobId(input.storyId ?? `project:${input.projectId}`, input.type, input.dedupeKey) : id('job');
	const insert = db.insert(backendJobs).values({
		id: jobId,
		storyId: input.storyId ?? null,
		projectId: input.projectId ?? sql`(select shelf_id from stories where id = ${input.storyId ?? null})`,
		type: input.type,
		payload: input.payload ?? {},
		status: 'queued',
		attemptCount: 0,
		maxAttempts: input.maxAttempts ?? 5,
		runAfter: input.runAfter ?? createdAt,
		lockedAt: null,
		lockedBy: null,
		lastError: null,
		metadata: input.metadata ?? {},
		createdAt,
		updatedAt: createdAt,
	});
	if (input.requeueExisting === false) {
		await insert.onConflictDoNothing();
		kickAfterEnqueue(input);
		return jobId;
	}
	await insert.onConflictDoUpdate({
		target: backendJobs.id,
		set: {
			payload: input.payload ?? {},
			status: 'queued',
			attemptCount: 0,
			maxAttempts: input.maxAttempts ?? 5,
			runAfter: input.runAfter ?? createdAt,
			lockedAt: null,
			lockedBy: null,
			lastError: null,
			metadata: input.metadata ?? {},
			updatedAt: createdAt,
		},
		setWhere: inArray(backendJobs.status, ['queued', 'retry', 'complete', 'failed']),
	});
	kickAfterEnqueue(input);
	return jobId;
}

function kickAfterEnqueue(input: EnqueueBackendJobInput): void {
	const scope = input.storyId ? { storyId: input.storyId } : { projectId: input.projectId as string };
	// Imported lazily: the runner imports this module.
	void import('./turnJobs').then(jobs => jobs.scheduleJobKick(scope), () => undefined);
}

// Timers and startup discovery include future jobs. Only claims require a due time.
function backendJobWaitingWhere(dueAt?: string) {
	return and(
		inArray(backendJobs.status, ['queued', 'retry']),
		sql`coalesce(${backendJobs.payload}->>'execution','') <> 'api'`,
		dueAt === undefined ? undefined : lte(backendJobs.runAfter, dueAt),
	)!;
}

/** Earliest run time (ms) among a story's or project's waiting jobs of these types. */
export async function nextBackendJobDueAt(scope: { storyId?: string; projectId?: string }, types: readonly BackendJobType[]): Promise<number | null> {
	const filters = [backendJobWaitingWhere(), inArray(backendJobs.type, [...types])];
	if (scope.storyId) filters.push(eq(backendJobs.storyId, scope.storyId));
	if (scope.projectId) filters.push(eq(backendJobs.projectId, scope.projectId));
	const [row] = await getDb()
		.select({ dueAt: sql<string | null>`(extract(epoch from min(${backendJobs.runAfter})) * 1000)::bigint::text` })
		.from(backendJobs)
		.where(and(...filters));
	return row?.dueAt == null ? null : Number(row.dueAt);
}

/**
 * Every story or project that has a queued or retrying job (due now or later): what a fresh
 * process must kick once at startup, since nothing else would run work queued before it started.
 */
/** Lane workers are named `turn_jobs_<pid>`; a lane whose process is gone will never finish or release its jobs. */
export function deadLaneWorkers(lockedBy: Array<string | null>, isAlive: (pid: number) => boolean): string[] {
	return [...new Set(lockedBy.filter((worker): worker is string => typeof worker === 'string'))].filter((worker) => {
		const match = /^turn_jobs_(\d+)$/.exec(worker);
		return match ? !isAlive(Number(match[1])) : false;
	});
}

export function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user; anything else means it is gone.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * Jobs a previous app process was running when it stopped go back to the queue at startup (the
 * attempt it never finished is given back), so a restart needs neither the 30-minute stale-lock
 * wait nor a manual requeue. Manual workers (`manual_*`, `worker_*`) are not pid-named and stay
 * with the stale-lock recovery.
 */
export async function requeueJobsOfDeadLanes(isAlive: (pid: number) => boolean = processAlive): Promise<number> {
	const db = getDb();
	const rows = await db.selectDistinct({ lockedBy: backendJobs.lockedBy }).from(backendJobs)
		.where(and(eq(backendJobs.status, 'running'), sql`${backendJobs.lockedBy} like 'turn_jobs_%'`));
	const dead = deadLaneWorkers(rows.map((row) => row.lockedBy), isAlive);
	if (!dead.length) return 0;
	const now = new Date().toISOString();
	const updated = await db.update(backendJobs).set({
		status: 'queued', lockedAt: null, lockedBy: null, runAfter: now, updatedAt: now,
		attemptCount: sql`greatest(0, ${backendJobs.attemptCount} - 1)`,
	}).where(and(eq(backendJobs.status, 'running'), inArray(backendJobs.lockedBy, dead))).returning({ id: backendJobs.id });
	return updated.length;
}

export async function listBackendJobScopesQueued(): Promise<Array<{ storyId: string | null; projectId: string }>> {
	const rows = await getDb()
		.selectDistinct({ storyId: backendJobs.storyId, projectId: backendJobs.projectId })
		.from(backendJobs)
		.where(and(backendJobWaitingWhere(), lt(backendJobs.attemptCount, backendJobs.maxAttempts)));
	return rows;
}

export async function enqueueStoryVaultSyncJob(input: {
	storyId: string;
	serverVersion: number;
	reason: string;
	payload?: Record<string, unknown>;
}, db: OutboxDb | OutboxTx = getDb()): Promise<string> {
	return enqueueBackendJob({
		storyId: input.storyId,
		type: 'sync_story_vault',
		dedupeKey: `${input.reason}-story-vault-${input.serverVersion}`,
		payload: {
			...(input.payload ?? {}),
			serverVersion: input.serverVersion,
			reason: input.reason,
		},
		maxAttempts: 3,
	}, db);
}

export function turnStateExtractionDedupeKey(input: { assistantEntryId: string }): string {
	return `turn-state-${input.assistantEntryId}`;
}

export function turnStateSourceFingerprint(playerText: string, narration: string): string {
	return createHash('sha256').update(JSON.stringify([playerText, narration])).digest('hex');
}

export async function enqueueTurnStateExtractionJob(input: {
	scenePriorRevision?: number;
	storyId: string;
	playerEntryId: string;
	assistantEntryId: string;
	playerText: string;
	narration: string;
	clientTurnId: string;
	timelineTurn: number;
	serverVersion: number;
	retrievedMemoryIds: string[];
	dueEventCandidates?: import('$lib/server/events/dueEventFeedback').DueEventCandidate[];
	factionCue?: { cardId: string; sourceKey: string; sceneKey: string; title: string; logline: string };
	memorySettings?: {
		chapterThreshold?: number;
		postChapterBuffer?: number;
		chaptersPerArc?: number;
	};
	/** Saved with the narration but held until its turn finishes (see releaseTurnStateExtractionJob). */
	hold?: boolean;
	/** Insert only: an existing job for this narration (queued, running or finished) is left untouched. */
	keepExisting?: boolean;
}, db: OutboxDb | OutboxTx = getDb()): Promise<string> {
	return enqueueBackendJob({
		storyId: input.storyId,
		type: 'extract_turn_state',
		dedupeKey: turnStateExtractionDedupeKey({ assistantEntryId: input.assistantEntryId }),
		...(input.hold ? { runAfter: new Date(Date.now() + TURN_STATE_EXTRACTION_HOLD_MS).toISOString() } : {}),
		...(input.hold || input.keepExisting ? { requeueExisting: false } : {}),
		payload: {
			playerEntryId: input.playerEntryId,
			assistantEntryId: input.assistantEntryId,
			playerText: input.playerText,
			narration: input.narration,
			sourceFingerprint: turnStateSourceFingerprint(input.playerText, input.narration),
			...(input.scenePriorRevision !== undefined ? {scenePriorRevision:input.scenePriorRevision} : {}),
			clientTurnId: input.clientTurnId,
			timelineTurn: input.timelineTurn,
			serverVersion: input.serverVersion,
			retrievedMemoryIds: input.retrievedMemoryIds,
			dueEventCandidates: input.dueEventCandidates ?? [],
			...(input.factionCue ? { factionCue: input.factionCue } : {}),
			memorySettings: input.memorySettings ?? {},
		},
		maxAttempts: 3,
		metadata: { subagent: 'memory_context', task: 'turn_memory', sourceEntryIds: [input.playerEntryId, input.assistantEntryId] },
	}, db);
}

/**
 * A deferred extraction is queued in the transaction that saves its narration, held this long so
 * it never runs before its own turn has finished. The turn releases it when it ends; if the process
 * stops first, the next turn's state boundary (or this delay) still runs it, so no narration is
 * left without extraction.
 */
export const TURN_STATE_EXTRACTION_HOLD_MS = 30 * 60_000;

/** Makes a held extraction due now. Null when it already started or no held job exists. */
export async function releaseTurnStateExtractionJob(storyId: string, assistantEntryId: string, db: Pick<OutboxDb, 'update'> = getDb()): Promise<string | null> {
	const now = nowIso();
	const [row] = await db.update(backendJobs).set({ runAfter: now, updatedAt: now }).where(and(
		eq(backendJobs.id, stableJobId(storyId, 'extract_turn_state', turnStateExtractionDedupeKey({ assistantEntryId }))),
		eq(backendJobs.status, 'queued'), eq(backendJobs.attemptCount, 0),
	)).returning({ id: backendJobs.id });
	return row?.id ?? null;
}

/**
 * Before a turn reads state: extractions held or backing off for earlier turns become due now.
 * Returns how many were released (the caller runs them before building context).
 */
export async function releaseEarlierTurnStateExtractions(storyId: string, db: Pick<OutboxDb, 'update'> = getDb()): Promise<number> {
	const now = nowIso();
	const released = await db.update(backendJobs).set({ runAfter: now, updatedAt: now }).where(and(
		eq(backendJobs.storyId, storyId), eq(backendJobs.type, 'extract_turn_state'), inArray(backendJobs.status, ['queued', 'retry']),
		sql`${backendJobs.runAfter} > ${now}`, sql`${backendJobs.attemptCount} < ${backendJobs.maxAttempts}`,
	)).returning({ id: backendJobs.id });
	return released.length;
}

/** Extractions for the story's latest narrations that have not settled (pending, running or failed). */
export async function unsettledTurnStateExtractions(storyId: string, db: Pick<OutboxDb, 'select'> = getDb()): Promise<Array<{
	assistantEntryId: string; status: string; lastError: string | null;
}>> {
	const recent = await db.select({ id: storyEntries.id }).from(storyEntries)
		.where(and(eq(storyEntries.storyId, storyId), eq(storyEntries.type, 'narration'))).orderBy(sql`${storyEntries.position} desc`).limit(5);
	if (!recent.length) return [];
	const rows = await db.select({ status: backendJobs.status, lastError: backendJobs.lastError, payload: backendJobs.payload }).from(backendJobs).where(and(
		eq(backendJobs.storyId, storyId), eq(backendJobs.type, 'extract_turn_state'), inArray(backendJobs.status, ['queued', 'retry', 'running', 'failed']),
		inArray(sql<string>`${backendJobs.payload}->>'assistantEntryId'`, recent.map(row => row.id)),
	));
	return rows.map(row => ({ assistantEntryId: String((row.payload as Record<string, unknown>).assistantEntryId), status: row.status, lastError: row.lastError ?? null }));
}

export async function recordCompletedInlineTurnMemory(input: Parameters<typeof enqueueTurnStateExtractionJob>[0] & {
	changeCount: number; patchIds: string[]; eventIds: string[];
}): Promise<string> {
	return getDb().transaction(async tx => {
		const jobId = await enqueueTurnStateExtractionJob(input, tx);
		const [completed] = await tx.update(backendJobs).set({
			status: 'complete', lastError: null, updatedAt: nowIso(),
			metadata: sql`${backendJobs.metadata} || ${JSON.stringify({ inlineTurnMemory: {
				version: 1, changeCount: input.changeCount, patchIds: input.patchIds, eventIds: input.eventIds,
			} })}::jsonb`,
		}).where(and(eq(backendJobs.id, jobId), eq(backendJobs.status, 'queued'))).returning({ id: backendJobs.id });
		if (!completed) throw new Error('Inline turn memory job was not queued for this source.');
		return jobId;
	});
}

export async function enqueueChapterSummaryJob(input: {
	storyId: string;
	serverVersion: number;
	eventIds?: string[];
	patchIds?: string[];
	dedupeKey?: string;
	/** A deferred re-check, e.g. while classifier work on the window's turns finishes. */
	runAfter?: string;
	memorySettings?: {
		chapterThreshold?: number;
		postChapterBuffer?: number;
		chaptersPerArc?: number;
	};
}, db: OutboxDb | OutboxTx = getDb()): Promise<string> {
	return enqueueBackendJob({
		storyId: input.storyId,
		type: 'summarize_chapter',
		dedupeKey: input.dedupeKey ?? `chapter-summary-${input.serverVersion}`,
		...(input.runAfter ? { runAfter: input.runAfter } : {}),
		payload: {
			eventIds: input.eventIds ?? [],
			patchIds: input.patchIds ?? [],
			serverVersion: input.serverVersion,
			...(input.memorySettings ?? {}),
		},
	}, db);
}

/** Durable consumers of one committed chapter. Keys include the chapter's commit
 * revision: a chapter deleted and regenerated under the same stable ID gets fresh
 * consumers, while a duplicate attempt for the same commit can never reset one. */
export const chapterFollowUpKinds = ['arcRollup', 'threads', 'characters', 'factions', 'factionPressure', 'embedding', 'vault'] as const;
export type ChapterFollowUpKind = typeof chapterFollowUpKinds[number];

const chapterFollowUpJobs: Record<ChapterFollowUpKind, { type: BackendJobType; prefix: string; maxAttempts: number }> = {
	arcRollup: { type: 'rollup_arc', prefix: 'arc-rollup', maxAttempts: 3 },
	threads: { type: 'chapter_threads', prefix: 'chapter-threads', maxAttempts: 5 },
	characters: { type: 'chapter_characters', prefix: 'chapter-characters', maxAttempts: 5 },
	factions: { type: 'chapter_factions', prefix: 'chapter-factions', maxAttempts: 3 },
	factionPressure: { type: 'update_faction_pressure', prefix: 'chapter-faction-pressure', maxAttempts: 5 },
	embedding: { type: 'embed_memory_nodes', prefix: 'chapter-embed', maxAttempts: 3 },
	vault: { type: 'sync_story_vault', prefix: 'chapter-vault', maxAttempts: 3 },
};

function chapterFollowUpDedupeKey(kind: ChapterFollowUpKind, chapterId: string, chapterServerVersion: number): string {
	return `${chapterFollowUpJobs[kind].prefix}-${chapterId}-r${chapterServerVersion}`;
}

export function chapterFollowUpJobId(storyId: string, chapterId: string, chapterServerVersion: number, kind: ChapterFollowUpKind): string {
	return stableJobId(storyId, chapterFollowUpJobs[kind].type, chapterFollowUpDedupeKey(kind, chapterId, chapterServerVersion));
}

export interface ChapterFollowUpInput {
	storyId: string;
	chapterId: string;
	chapterNumber: number;
	chapterServerVersion: number;
	projectionFingerprint: string;
	sourceJobId: string;
	sourceEventIds: string[];
	memoryNodeId: string;
	threadPlan: unknown;
	/** Defaults to every kind. A reviewed runner chapter has no thread, character or event evidence to apply. */
	kinds?: readonly ChapterFollowUpKind[];
}

/** Enqueue every chapter consumer in the caller's commit transaction. */
export async function enqueueChapterFollowUpJobs(input: ChapterFollowUpInput, db: OutboxDb | OutboxTx): Promise<Partial<Record<ChapterFollowUpKind, string>>> {
	const chapter = {
		chapterId: input.chapterId,
		chapterNumber: input.chapterNumber,
		chapterServerVersion: input.chapterServerVersion,
		projectionFingerprint: input.projectionFingerprint,
		sourceJobId: input.sourceJobId,
	};
	const payloads: Partial<Record<ChapterFollowUpKind, Record<string, unknown>>> = {
		arcRollup: { chapterId: input.chapterId },
		threads: { ...chapter, threadPlan: input.threadPlan },
		characters: chapter,
		factions: chapter,
		// Without source events the chapter has no pressure evidence; never fall back to a campaign-wide scan.
		...(input.sourceEventIds.length ? { factionPressure: { ...chapter, eventIds: input.sourceEventIds, serverVersion: input.chapterServerVersion, deferWorldTick: true } } : {}),
		embedding: { ...chapter, memoryNodeIds: [input.memoryNodeId], serverVersion: input.chapterServerVersion },
		vault: { ...chapter, serverVersion: input.chapterServerVersion, reason: 'chapter' },
	};
	const ids: Partial<Record<ChapterFollowUpKind, string>> = {};
	for (const kind of chapterFollowUpKinds) {
		const payload = payloads[kind];
		if (!payload || (input.kinds && !input.kinds.includes(kind))) continue;
		const job = chapterFollowUpJobs[kind];
		ids[kind] = await enqueueBackendJob({
			storyId: input.storyId, type: job.type as Exclude<BackendJobType, 'validate_agent_settings' | 'generate_image' | 'assistant_batch_child'>,
			dedupeKey: chapterFollowUpDedupeKey(kind, input.chapterId, input.chapterServerVersion), payload, maxAttempts: job.maxAttempts, requeueExisting: false,
			metadata: { chapterFollowUp: { kind, chapterId: input.chapterId, chapterServerVersion: input.chapterServerVersion } },
		}, db);
	}
	return ids;
}

const FACTION_TICK_TURN_INTERVAL = 5;

export function factionCadenceDue(currentTurn: number): boolean {
	return Number.isInteger(currentTurn) && currentTurn > 0 && currentTurn % FACTION_TICK_TURN_INTERVAL === 0;
}

export async function enqueueFactionCadenceJob(input: { storyId: string; currentTurn: number; worldTimeJump?: boolean; worldTime?: string | null },
	db: Pick<OutboxDb, 'insert'> = getDb()): Promise<string | null> {
	if (!factionCadenceDue(input.currentTurn) && !input.worldTimeJump) return null;
	if (factionCadenceDue(input.currentTurn)) {
		await enqueueBackendJob({
			storyId: input.storyId,
			type: 'update_faction_pressure',
			dedupeKey: `faction-pressure-cooling-turn-${input.currentTurn}`,
			payload: { decayOnly: true },
			requeueExisting: false,
		}, db);
	}
	return enqueueBackendJob({
		storyId: input.storyId,
		type: 'evaluate_world_sim_tick',
		dedupeKey: input.worldTimeJump ? `faction-world-time-${input.worldTime}` : `world-sim-turn-${input.currentTurn}`,
		payload: { ambient: true, force: false, scheduledForTurn: input.currentTurn },
		requeueExisting: false,
	}, db);
}

export async function enqueuePlotBrainJob(input: {
	storyId: string;
	trigger: 'scheduled_refresh' | 'chapter_committed' | 'arc_created' | 'faction_shock';
	scopeId: string;
}, db: OutboxDb | OutboxTx = getDb()): Promise<string> {
	const [story] = input.trigger === 'scheduled_refresh'
		? await db.select({ currentTurn: stories.currentTurn, metadata: stories.metadata }).from(stories).where(eq(stories.id, input.storyId)).limit(1)
		: [];
	const workflow = story?.metadata?.factionWorkflow as Record<string, unknown> | undefined;
 const gardener = workflow?.gardener as Record<string, unknown> | undefined;
 if (story && typeof gardener?.lastTurn === 'number' && story.currentTurn - gardener.lastTurn < 8) return '';
 const scopeId = story
		? `${input.storyId}-turn-${Math.max(0, Math.floor(story.currentTurn))}`
		: input.scopeId;
	return enqueueBackendJob({
		storyId: input.storyId,
		type: 'plan_plot_brain',
		dedupeKey: `plot-brain-${input.trigger}-${scopeId}`,
		payload: {
			trigger: input.trigger,
			...(story ? { scheduledForTurn: Math.max(0, Math.floor(story.currentTurn)) } : {}),
		},
		requeueExisting: false,
		maxAttempts: 3,
	}, db);
}

export function backendJobFailureIsRetryable(error: unknown): boolean {
	if (error && typeof error === 'object') {
		const retryable = (error as { retryable?: unknown }).retryable;
		if (retryable === false) return false;
		if (retryable === true) return true;
	}
	const message = error instanceof Error || typeof error === 'string' ? describeBackendJobError(error) : '';
	// Automatic retries follow the classifier's decision. Manual recovery has a
	// separate policy; treating everything outside its blocklist as transient
	// repeatedly dispatches unknown/deterministic summary failures.
	return classifyBackendJobFailure(message).retryable;
}

export async function enqueueTurnProjectionJobs(input: {
	storyId: string;
	eventIds: string[];
	memoryNodeIds: string[];
	patchIds: string[];
	serverVersion: number;
	chapterDedupeKey?: string;
	memorySettings?: {
		chapterThreshold?: number;
		postChapterBuffer?: number;
		chaptersPerArc?: number;
	};
}, db: OutboxDb | OutboxTx = getDb()): Promise<string[]> {
	const jobs: Promise<string>[] = [];
	const memorySettings = input.memorySettings ?? {};
	if (input.eventIds.length > 0) {
  const material = await db.execute(sql`select id, faction_ids from story_events where story_id=${input.storyId} and id in (${sql.join(input.eventIds.map(id => sql`${id}`), sql`,`)}) and status='committed' and (type in ('agreement','death','faction_move') or metadata->>'material'='true' or (jsonb_typeof(metadata->'actorClaims')='array' and metadata->'actorClaims'<>'[]'::jsonb))`);
  if (material.length) {
   const factionIds = [...new Set(material.flatMap(row => Array.isArray(row.faction_ids) ? row.faction_ids as string[] : []))].slice(0, 2);
   jobs.push(enqueueBackendJob({ storyId: input.storyId, type: 'evaluate_world_sim_tick', dedupeKey: `faction-material-${input.serverVersion}`, payload: { materialFactionIds: factionIds }, requeueExisting: false, maxAttempts: 2 }, db));
   jobs.push(enqueueBackendJob({ storyId: input.storyId, type: 'plan_plot_brain', dedupeKey: `gardener-material-${input.serverVersion}`, payload: { trigger: 'faction_shock' }, requeueExisting: false, maxAttempts: 2 }, db));
  }
		jobs.push(enqueueBackendJob({
			storyId: input.storyId,
			type: 'create_memory_nodes_from_events',
			dedupeKey: `turn-events-${input.serverVersion}`,
			payload: { eventIds: input.eventIds, patchIds: input.patchIds, serverVersion: input.serverVersion },
		}, db));
		jobs.push(enqueueBackendJob({
			storyId: input.storyId,
			type: 'update_faction_pressure',
			dedupeKey: `faction-pressure-${input.serverVersion}`,
			payload: { eventIds: input.eventIds, patchIds: input.patchIds, serverVersion: input.serverVersion },
		}, db));
	}
	if (input.memoryNodeIds.length > 0) {
		jobs.push(enqueueBackendJob({
			storyId: input.storyId,
			type: 'embed_memory_nodes',
			dedupeKey: `embed-memory-${input.serverVersion}`,
			payload: { memoryNodeIds: input.memoryNodeIds, serverVersion: input.serverVersion },
		}, db));
	}
	jobs.push(enqueueBackendJob({
		storyId: input.storyId,
		type: 'index_canonical_records',
		dedupeKey: `canonical-index-${input.serverVersion}`,
		payload: { eventIds: input.eventIds, patchIds: input.patchIds, serverVersion: input.serverVersion },
		maxAttempts: 3,
	}, db));
	jobs.push(enqueueChapterSummaryJob({
		storyId: input.storyId,
		serverVersion: input.serverVersion,
		eventIds: input.eventIds,
		patchIds: input.patchIds,
		dedupeKey: input.chapterDedupeKey,
		memorySettings,
	}, db));
	if (shouldQueueTurnStoryVaultSync(input.serverVersion)) {
		jobs.push(enqueueBackendJob({
			storyId: input.storyId,
			type: 'sync_story_vault',
			dedupeKey: `story-vault-${input.serverVersion}`,
			payload: {
				eventIds: input.eventIds,
				patchIds: input.patchIds,
				serverVersion: input.serverVersion,
				reason: 'turn_cadence',
				cadence: turnStoryVaultSyncEvery(),
			},
			maxAttempts: 3,
		}, db));
	}
	return Promise.all(jobs);
}

export async function enqueueImportProjectionJobs(input: {
	storyId: string;
	counts: Record<string, number>;
	serverVersion: number;
}): Promise<string[]> {
	// Restoring a save rebuilds indexes; it must not advance factions, arcs, or the plot.
	return Promise.all([
		enqueueBackendJob({
			storyId: input.storyId,
			type: 'refresh_scene_checkpoint',
			dedupeKey: `import-scene-${input.serverVersion}`,
			maxAttempts: 3,
		}),
		enqueueBackendJob({
			storyId: input.storyId,
			type: 'rebuild_retrieval_projection',
			dedupeKey: `import-retrieval-${input.serverVersion}`,
			payload: { counts: input.counts, serverVersion: input.serverVersion },
		}),
		enqueueBackendJob({
			storyId: input.storyId,
			type: 'backfill_memory_embeddings',
			dedupeKey: `import-embed-${input.serverVersion}`,
			payload: { counts: input.counts, serverVersion: input.serverVersion },
		}),
		enqueueBackendJob({
			storyId: input.storyId,
			type: 'index_canonical_records',
			dedupeKey: `import-canonical-index-${input.serverVersion}`,
			payload: { counts: input.counts, serverVersion: input.serverVersion },
			maxAttempts: 3,
		}),
		enqueueBackendJob({
			storyId: input.storyId,
			type: 'sync_story_vault',
			dedupeKey: `import-story-vault-${input.serverVersion}`,
			payload: { counts: input.counts, serverVersion: input.serverVersion },
			maxAttempts: 3,
		}),
	]);
}

function backendJobClaimSet(workerId: string, claimedAt: string) {
	return {
		status: 'running' as const, attemptCount: sql`${backendJobs.attemptCount} + 1`,
		lockedAt: claimedAt, lockedBy: workerId, updatedAt: claimedAt,
	};
}

export function backendJobManualClaimWhere(jobId: string, claimedAt: string) {
	return and(
		eq(backendJobs.id, jobId), backendJobWaitingWhere(claimedAt),
		lt(backendJobs.attemptCount, backendJobs.maxAttempts),
		isNull(backendJobs.lockedAt), isNull(backendJobs.lockedBy),
	)!;
}

export async function claimBackendJob(jobId: string, workerId: string) {
	const claimedAt = nowIso();
	const [job] = await getDb().update(backendJobs).set(backendJobClaimSet(workerId, claimedAt))
		.where(backendJobManualClaimWhere(jobId, claimedAt)).returning();
	return job ?? null;
}

export async function claimBackendJobs(workerId: string, limit = 10, storyId?: string | null, projectId?: string, types?: readonly BackendJobType[]) {
	const db = getDb();
	const claimedAt = nowIso();
	await recoverStaleBackendJobs(staleLockMs(), storyId, types);
	const waiting = backendJobWaitingWhere(claimedAt);
	const filters = [waiting];
	if (storyId) filters.push(eq(backendJobs.storyId, storyId));
	if (projectId) filters.push(eq(backendJobs.projectId, projectId));
	if (types) filters.push(inArray(backendJobs.type, [...types]));
	const candidates = await db
		.select({ id: backendJobs.id })
		.from(backendJobs)
		.where(and(...filters))
		.orderBy(backendJobClaimPriorityOrder, asc(backendJobs.runAfter), asc(backendJobs.createdAt))
		.limit(limit);
	const ids = candidates.map((job) => job.id);
	if (ids.length === 0) return [];
	const claimed = await db.update(backendJobs).set(backendJobClaimSet(workerId, claimedAt)).where(and(
		inArray(backendJobs.id, ids), waiting,
		types ? inArray(backendJobs.type, [...types]) : undefined,
	)).returning();
	return orderClaimedBackendJobs(claimed, ids);
}

export function orderClaimedBackendJobs<T extends { id: string }>(jobs: T[], orderedIds: string[]): T[] {
	const order = new Map(orderedIds.map((id, index) => [id, index]));
	return [...jobs].sort((left, right) => (order.get(left.id) ?? orderedIds.length) - (order.get(right.id) ?? orderedIds.length));
}

export function claimedBackendJobWhere(job: Pick<ClaimedBackendJob, 'id' | 'lockedAt' | 'lockedBy'>) {
	return and(
		eq(backendJobs.id, job.id),
		eq(backendJobs.status, 'running'),
		job.lockedAt === null ? isNull(backendJobs.lockedAt) : eq(backendJobs.lockedAt, job.lockedAt),
		job.lockedBy === null ? isNull(backendJobs.lockedBy) : eq(backendJobs.lockedBy, job.lockedBy),
	);
}

export async function recoverStaleBackendJobs(staleMs = staleLockMs(), storyId?: string | null, types?: readonly BackendJobType[]): Promise<number> {
	const db = getDb();
	const recoveredAt = nowIso();
	const cutoff = new Date(Date.now() - Math.max(60_000, staleMs)).toISOString();
	const filters = [
		eq(backendJobs.status, 'running'),
		lte(backendJobs.lockedAt, cutoff),
	];
	if (storyId) filters.push(eq(backendJobs.storyId, storyId));
	if (types) filters.push(inArray(backendJobs.type, [...types]));
	const rows = await db
		.select({
			id: backendJobs.id,
			type: backendJobs.type,
			projectId: backendJobs.projectId,
			storyId: backendJobs.storyId,
			attemptCount: backendJobs.attemptCount,
			maxAttempts: backendJobs.maxAttempts,
			lockedAt: backendJobs.lockedAt,
			lockedBy: backendJobs.lockedBy,
			payload: backendJobs.payload,
		})
		.from(backendJobs)
		.where(and(...filters));

	for (const job of rows) {
		// A provider response may have been persisted just before the worker died.
		// Replay that stored image to finish attachment, but never make an uncertain
		// second paid request when no asset receipt exists.
		const imageAsset = job.type === 'generate_image'
			? (await db.execute(sql`select id from assets where origin_job_id=${job.id} and project_id=${job.projectId}
				and game_id is not distinct from ${job.storyId} limit 1`))[0]
			: null;
		const exhausted = job.type === 'generate_image' ? job.payload.execution === 'api' || !imageAsset : job.attemptCount >= job.maxAttempts;
		await db.update(backendJobs).set({
			status: exhausted ? 'failed' : 'retry',
			...(imageAsset ? { maxAttempts: Math.max(job.maxAttempts, job.attemptCount + 1) } : {}),
			runAfter: recoveredAt,
			lockedAt: null,
			lockedBy: null,
			lastError: `Recovered stale job lock from ${job.lockedBy ?? 'unknown worker'} after ${Math.round(staleMs / 1000)}s.`,
			updatedAt: recoveredAt,
		}).where(claimedBackendJobWhere(job));
	}
	return rows.length;
}

export async function markBackendJobComplete(job: ClaimedBackendJob, metadataPatch?: Record<string, unknown>): Promise<boolean> {
	const completedAt = nowIso();
	const [updated] = await getDb().update(backendJobs).set({
		status: 'complete',
		lockedAt: null,
		lockedBy: null,
		lastError: null,
		...(metadataPatch ? { metadata: sql`${backendJobs.metadata} || ${JSON.stringify(metadataPatch)}::jsonb` } : {}),
		updatedAt: completedAt,
	}).where(claimedBackendJobWhere(job)).returning({ id: backendJobs.id });
	return !!updated;
}

const BACKEND_JOB_CONTENTION_DELAY_MS = 10_000;
const BACKEND_JOB_CONTENTION_WINDOW_MINUTES = 10;

/** Refund contended claims for a bounded interval, preserving the job's inputs and durable receipts. */
export async function deferClaimedBackendJob(job: ClaimedBackendJob, reason: string) {
	const now = Date.now();
	const nowIso = new Date(now).toISOString();
	const expiredBefore = new Date(now - BACKEND_JOB_CONTENTION_WINDOW_MINUTES * 60_000).toISOString();
	const count = sql`coalesce((${backendJobs.metadata}->>'contentionDeferrals')::integer, 0)`;
	const startedAt = sql`coalesce(${backendJobs.metadata}->>'contentionStartedAt', ${nowIso}::text)`;
	const exhausted = sql`(${startedAt})::timestamptz <= ${expiredBefore}::timestamptz`;
	const error = `Contention deferral window expired after ${BACKEND_JOB_CONTENTION_WINDOW_MINUTES} minutes (${reason}).`;
	const [updated] = await getDb().update(backendJobs).set({
		status: sql`case when ${exhausted} then 'failed' else 'retry' end`,
		attemptCount: sql`greatest(0, ${backendJobs.attemptCount} - 1)`,
		metadata: sql`${backendJobs.metadata} || jsonb_build_object('contentionStartedAt', ${startedAt},
			'contentionDeferrals', case when ${exhausted} then ${count} else ${count} + 1 end)`,
		lastError: sql`case when ${exhausted} then ${error} else ${backendJobs.lastError} end`,
		runAfter: sql`case when ${exhausted} then ${backendJobs.runAfter} else ${new Date(now + BACKEND_JOB_CONTENTION_DELAY_MS).toISOString()}::timestamptz end`,
		lockedAt: null,
		lockedBy: null,
		updatedAt: nowIso,
	}).where(claimedBackendJobWhere(job)).returning({ storyId: backendJobs.storyId, attemptCount: backendJobs.attemptCount, status: backendJobs.status });
	// The in-process lane already wakes when its next job is due. Standalone/manual runs
	// must notify it too, in case it last looked while this row was still locked.
	if (!updated) return;
	if (updated.status === 'failed') return { status: 'failed' as const, error, attemptCount: updated.attemptCount };
	if (updated.storyId && job.lockedBy !== `turn_jobs_${process.pid}`) {
		const storyId = updated.storyId;
		void import('./turnJobs').then(jobs => jobs.scheduleJobKick({ storyId }), () => undefined);
	}
	return { status: 'deferred' as const, attemptCount: updated.attemptCount };
}

export function backendJobFailure(job: Pick<ClaimedBackendJob, 'attemptCount' | 'maxAttempts'>, error: unknown) {
	const retryable = backendJobFailureIsRetryable(error);
	const status = retryable && job.attemptCount < job.maxAttempts ? 'retry' : 'failed';
	return { retryable, status } as const;
}

export async function markBackendJobFailed(job: ClaimedBackendJob, error: unknown) {
	const failedAt = nowIso();
	const { retryable, status } = backendJobFailure(job, error);
	const providerDelayMs = error && typeof error === 'object' && 'result' in error
		? Number((error as { result?: { retryAfterMs?: unknown } }).result?.retryAfterMs) : 0;
	const delayMs = Math.max(Math.min(60_000, 1000 * Math.max(1, job.attemptCount) ** 2),
		Number.isFinite(providerDelayMs) ? Math.max(0, providerDelayMs) : 0);
	const [updated] = await getDb().update(backendJobs).set({
		status,
		runAfter: new Date(Date.now() + delayMs).toISOString(),
		lockedAt: null,
		lockedBy: null,
		lastError: describeBackendJobError(error),
		metadata: sql`${backendJobs.metadata} || ${JSON.stringify({ lastFailure: {
			kind: !retryable ? 'non_retryable' : status === 'failed' ? 'attempts_exhausted' : 'retry_scheduled',
			failedAt, retryable, attemptCount: job.attemptCount, maxAttempts: job.maxAttempts,
		} })}::jsonb`,
		updatedAt: failedAt,
	}).where(claimedBackendJobWhere(job)).returning({ id: backendJobs.id });
	return updated ? status : null;
}
