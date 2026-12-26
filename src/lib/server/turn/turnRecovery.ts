import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { storyEntries, syncOps } from '$lib/server/db/schema';
import { gmTurnReceiptSchema, turnContextReceiptSchema, type TurnRequest, type TurnResponse } from '$lib/contracts/memory';
import { getSyncChanges } from '$lib/server/memory/canonical';
import { nowIso, asRecord } from './turnValues';


/** What the GM and player are told when an earlier turn's state has not been saved yet. */
export function unsettledStateNotice(rows: Array<{ status: string; lastError: string | null }>): string | null {
	if (!rows.length) return null;
	const failed = rows.filter(row => row.status === 'failed');
	const pending = rows.length - failed.length;
	return [failed.length ? `State from ${failed.length} recent turn(s) could not be saved (${(failed[0].lastError ?? 'extraction failed').slice(0, 160)}).` : '',
		pending ? `State from ${pending} recent turn(s) is still being saved.` : '',
		'HP, conditions and items may not include those turns yet.'].filter(Boolean).join(' ');
}

export function isCompletePersistedTurnPair(
	player: { content?: unknown } | null | undefined,
	assistant: { content?: unknown } | null | undefined,
): boolean {
	return Boolean(
		player
		&& assistant
		&& typeof assistant.content === 'string'
		&& assistant.content.trim().length > 0,
	);
}

export async function existingTurn(storyId: string, clientTurnId: string, localVersion = 0): Promise<TurnResponse | null> {
	const db = getDb();
	const playerEntryId = `entry_${clientTurnId}`;
	const assistantEntryId = `narration_${clientTurnId}`;
	const rows = await db
		.select()
		.from(storyEntries)
		.where(and(
			eq(storyEntries.storyId, storyId),
			inArray(storyEntries.id, [playerEntryId, assistantEntryId]),
		))
		.limit(2);
	const player = rows.find((entry) => entry.id === playerEntryId);
	const assistant = rows.find((entry) => entry.id === assistantEntryId);
	if (!isCompletePersistedTurnPair(player, assistant)) return null;
	const serverVersion = Math.max(player?.serverVersion ?? 0, assistant?.serverVersion ?? 0);
	const storedReceipt = gmTurnReceiptSchema.safeParse(asRecord(assistant?.metadata).gmTurnReceipt);
	const storedContextReceipt = turnContextReceiptSchema.safeParse(asRecord(assistant?.metadata).contextReceipt);
	return {
		narration: assistant?.content ?? '',
		entries: [player, assistant].filter(Boolean) as Array<Record<string, unknown>>,
		playerEntryId: player?.id ?? null,
		assistantEntryId: assistant?.id ?? null,
		statePatchIds: [],
		eventIds: [],
		retrievedMemoryIds: [],
		memoryNodeIds: [],
		serverVersion,
		syncChanges: await getSyncChanges(storyId, localVersion),
		warnings: ['Turn was already processed; returning existing backend entries.'],
		generationTimings: [],
		performance: null,
		contextReceipt: storedContextReceipt.success && storedContextReceipt.data.storyId === storyId ? storedContextReceipt.data : null,
		gmTurnReceipt: storedReceipt.success ? storedReceipt.data : null,
	};
}

export async function reserveTurnCommand(request: TurnRequest, createdAt: string): Promise<boolean> {
	const [row] = await getDb().insert(syncOps).values({
		id: `turn_${request.clientTurnId}`,
		storyId: request.storyId,
		type: 'turn_command',
		payload: {
			playerText: request.playerText,
			actionType: request.actionType ?? null,
			clientContext: request.clientContext ?? null,
			status: 'running',
			reservedAt: createdAt,
		},
		clientVersion: request.localVersion,
		status: 'running',
		createdAt,
	}).onConflictDoNothing().returning({ id: syncOps.id });
	return Boolean(row);
}

export async function markTurnCommandApplied(request: TurnRequest, updatedAt: string): Promise<void> {
	await getDb().update(syncOps).set({
		payload: {
			playerText: request.playerText,
			actionType: request.actionType ?? null,
			clientContext: request.clientContext ?? null,
			status: 'applied',
			appliedAt: updatedAt,
		},
		clientVersion: request.localVersion,
		status: 'applied',
	}).where(eq(syncOps.id, `turn_${request.clientTurnId}`));
}

export async function markTurnCommandFailed(request: TurnRequest, error: unknown): Promise<void> {
	const failedAt = nowIso();
	await getDb().update(syncOps).set({
		payload: {
			playerText: request.playerText,
			actionType: request.actionType ?? null,
			clientContext: request.clientContext ?? null,
			status: 'failed',
			failedAt,
			error: error instanceof Error ? error.message : String(error),
		},
		clientVersion: request.localVersion,
		status: 'failed',
	}).where(eq(syncOps.id, `turn_${request.clientTurnId}`));
}
