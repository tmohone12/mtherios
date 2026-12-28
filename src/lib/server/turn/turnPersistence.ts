import { eq, sql } from 'drizzle-orm';
import type { TurnRequest } from '$lib/contracts/memory';
import type { getDb } from '$lib/server/db/client';
import { stories, storyEntries, syncOps } from '$lib/server/db/schema';
import { allocateStoryEntryPosition } from '$lib/server/db/storyEntryPositions';
import { enqueueBackendJob, enqueueTurnStateExtractionJob } from '$lib/server/jobs/outbox';
import type { TimingRecorder } from '$lib/server/performance/timing';
import type { parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { applySecretLeakOutcome } from './secretLeaks';
import { openTurnUndoScope } from './turnUndo';
import { monotonicNow } from './turnValues';
import { saveScenePacket } from '../scene/operation';
import type { ClassifierPrior } from '../scene/classifier';

type Db = ReturnType<typeof getDb>;
type Extraction = Parameters<typeof enqueueTurnStateExtractionJob>[0];
type SecretUpdate = Parameters<typeof applySecretLeakOutcome>[0];

interface TurnSave {
	scenePacket?: {prior: ClassifierPrior; selection: unknown};
	db: Db;
	assertCanCommit: (tx: Pick<Db, 'execute'>) => Promise<void>;
	recorder: TimingRecorder;
	request: TurnRequest;
	effectiveActionType: string;
	oocMode: boolean;
	parallelPov: ReturnType<typeof parseParallelPovCommand>;
	playerEntryId: string;
	assistantEntryId: string;
	createdAt: string;
	narration: string;
	assistantEntryMetadata: Record<string, unknown>;
	factionPresentationUpdate: Record<string, unknown> | null;
	secrets: (Pick<SecretUpdate, 'currentTurn' | 'evaluation' | 'verifiedFactIds'> & {
		receipt: { triggered: number; asked: number; verified: number };
	}) | null;
	deferredExtraction: Pick<Extraction, 'timelineTurn' | 'retrievedMemoryIds' | 'dueEventCandidates' | 'factionCue' | 'memorySettings'> | null;
}

/** Owns the top-level transaction. Returned entry values describe intended inserts, not a database readback. */
export async function persistTurnEntries(input: TurnSave) {
	const { db, assertCanCommit, recorder, request, effectiveActionType, oocMode, parallelPov, playerEntryId,
		assistantEntryId, createdAt, narration, assistantEntryMetadata, factionPresentationUpdate, secrets, deferredExtraction } = input;
	return db.transaction(async (tx) => {
		// Lock the run before the story. Open undo before the first logged write.
		await assertCanCommit(tx);
		await openTurnUndoScope(tx, request.storyId, assistantEntryId);
		const allocationStarted = monotonicNow();
		const position = await allocateStoryEntryPosition(tx, request.storyId);
		const [storyVersion] = await tx.update(stories).set({
			serverVersion: sql`${stories.serverVersion} + 1`,
			...(factionPresentationUpdate ? { metadata: sql`jsonb_set(coalesce(${stories.metadata}, '{}'::jsonb), '{factionPresentation}',
				coalesce(${stories.metadata}->'factionPresentation', '{}'::jsonb) || ${JSON.stringify(factionPresentationUpdate)}::jsonb)` } : {}),
			updatedAt: createdAt,
		}).where(eq(stories.id, request.storyId)).returning({ serverVersion: stories.serverVersion });
		if (!storyVersion) throw new Error(`Story not found while allocating turn positions: ${request.storyId}`);
		const turnVersion = storyVersion.serverVersion;
		recorder.record('turn.persistence.allocate_position_version', monotonicNow() - allocationStarted, {
			position, serverVersion: turnVersion, serializedByStoryAdvisoryLock: true,
		});
		const playerEntryValue = {
			id: playerEntryId, storyId: request.storyId, type: 'user_action' as const,
			content: request.playerText, position, parentId: null, branchId: null,
			metadata: {
				clientTurnId: request.clientTurnId, source: 'server_turn', actionType: effectiveActionType,
				...(oocMode ? { narrativeMode: 'ooc', nonCanon: true } : {}),
				...(parallelPov ? { narrativeMode: 'parallel_pov', parallelPov } : {}),
			},
			serverVersion: turnVersion, createdAt, updatedAt: createdAt,
		};
		const assistantEntryValue = {
			id: assistantEntryId, storyId: request.storyId, type: 'narration' as const,
			content: narration, position: position + 1, parentId: playerEntryId, branchId: null,
			metadata: assistantEntryMetadata, serverVersion: turnVersion, createdAt, updatedAt: createdAt,
		};
		const writesStarted = monotonicNow();
		if (input.scenePacket) {
			// One new packet requires both new sources. A retry that lost the
			// allocation race must roll back its version and undo scope too.
			await tx.insert(storyEntries).values([playerEntryValue, assistantEntryValue]);
		} else {
			await tx.insert(storyEntries).values(playerEntryValue).onConflictDoNothing();
			await tx.insert(storyEntries).values(assistantEntryValue).onConflictDoNothing();
		}
		if (input.scenePacket) await saveScenePacket(tx, {
			...input.scenePacket, storyId:request.storyId, playerEntryId, assistantEntryId, turnVersion, position,
			playerText:request.playerText, narration,
		});
		let secretUpdateFailed = false;
		if (secrets && (secrets.verifiedFactIds.length || secrets.evaluation.askIncrements.length)) {
			const outcome = await recorder.time('turn.secret_leaks.apply', secrets.receipt, () => applySecretLeakOutcome({
				storyId: request.storyId, currentTurn: secrets.currentTurn, entryId: assistantEntryId,
				serverVersion: turnVersion, evaluation: secrets.evaluation, verifiedFactIds: secrets.verifiedFactIds, db: tx,
			}));
			secretUpdateFailed = outcome.failed;
		}
		if (!oocMode && !parallelPov) await enqueueBackendJob({
			storyId: request.storyId, type: 'refresh_scene_checkpoint',
			dedupeKey: `scene-${assistantEntryId}`, requeueExisting: false, maxAttempts: 3,
		}, tx);
		// Held until post-commit processing releases it; never publish a job without its narration.
		if (deferredExtraction) await enqueueTurnStateExtractionJob({
			storyId: request.storyId, playerEntryId, assistantEntryId, playerText: request.playerText, narration,
			clientTurnId: request.clientTurnId, ...deferredExtraction, serverVersion: turnVersion, hold: true,
			...(input.scenePacket ? {scenePriorRevision:input.scenePacket.prior.revision} : {}),
		}, tx);
		await tx.update(syncOps).set({
			payload: { playerText: request.playerText, actionType: request.actionType ?? null,
				clientContext: request.clientContext ?? null, status: 'applied', appliedAt: createdAt },
			clientVersion: request.localVersion, status: 'applied',
		}).where(eq(syncOps.id, `turn_${request.clientTurnId}`));
		recorder.record('turn.persistence.entries', monotonicNow() - writesStarted, {
			writes: 3, narrationChars: narration.length, playerTextChars: request.playerText.length,
		});
		return { position, turnVersion, playerEntryValue, assistantEntryValue, secretUpdateFailed };
	});
}
