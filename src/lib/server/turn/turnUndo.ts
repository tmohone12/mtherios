/**
 * Taking the latest turn back so it can be written again ("Rewrite" on the latest reply).
 *
 * Saving a turn opens an undo scope for its story (migration 0059). While the scope is open a row
 * trigger logs every change to the story's record tables, whichever transaction or job makes it.
 * `rewriteLastTurn` reads that log backwards to work out how each touched row looked before the
 * turn was saved, puts the rows back, removes the turn's two transcript entries and closes the
 * scope. Everything changed since that turn was saved goes back, including edits made by hand.
 */
import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { enqueueBackendJob, enqueueStoryVaultSyncJob } from '$lib/server/jobs/outbox';

type Executor = Pick<ReturnType<typeof getDb>, 'execute'>;
type Row = Record<string, unknown>;

/** Logged tables, parents before children: rows are re-created in this order and removed in reverse. */
const UNDO_TABLES: ReadonlyArray<{ name: string; key: readonly string[] }> = [
	{ name: 'stories', key: ['id'] },
	{ name: 'scene_libraries', key: ['story_id', 'revision'] },
	{ name: 'story_entries', key: ['id'] },
	{ name: 'entities', key: ['id'] },
	{ name: 'factions', key: ['id'] },
	{ name: 'agreements', key: ['id'] },
	{ name: 'delivery_agreements', key: ['story_id', 'id'] },
	{ name: 'story_threads', key: ['id'] },
	{ name: 'story_events', key: ['id'] },
	{ name: 'entity_aliases', key: ['id'] },
	{ name: 'relationships', key: ['id'] },
	{ name: 'faction_memberships', key: ['id'] },
	{ name: 'faction_resources', key: ['id'] },
	{ name: 'faction_goals', key: ['id'] },
	{ name: 'faction_projects', key: ['id'] },
	{ name: 'npc_beliefs', key: ['id'] },
	{ name: 'npc_event_links', key: ['id'] },
	{ name: 'state_patches', key: ['id'] },
	{ name: 'facts', key: ['id'] },
	{ name: 'patch_proposals', key: ['id'] },
	{ name: 'continuity_warnings', key: ['id'] },
	{ name: 'memory_nodes', key: ['id'] },
	{ name: 'source_refs', key: ['id'] },
	{ name: 'world_clocks', key: ['story_id', 'branch'] },
	{ name: 'world_time_changes', key: ['id'] },
	{ name: 'gameplay_effects', key: ['id'] },
];
const TABLE_ORDER = new Map(UNDO_TABLES.map((table, index) => [table.name, index]));
/** Versions only go forward: a restored row is stamped with the story's new version instead. */
const STAMPED_COLUMNS = new Set(['server_version', 'updated_at']);
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
export const TURN_UNDO_MAX_AGE_MS = 24 * 60 * 60_000;

export type TurnUndoLogEntry = { id: number; table: string; key: Row; op: 'I' | 'U' | 'D'; old: Row | null };
export type TurnUndoRowPlan =
	| { action: 'none' }
	| { action: 'delete' }
	| { action: 'insert'; row: Row }
	| { action: 'update'; row: Row; columns: string[] };

function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value as Row).sort().map(key => `${JSON.stringify(key)}:${stable((value as Row)[key])}`).join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * How one row looked before the scope opened, from its log entries (newest first) and the row as
 * it is now, and what it takes to get back there.
 */
export function planTurnUndoRow(entriesNewestFirst: readonly TurnUndoLogEntry[], current: Row | null): TurnUndoRowPlan {
	let state: Row | null = current ? { ...current } : null;
	for (const entry of entriesNewestFirst) {
		if (entry.op === 'I') state = null;
		else if (entry.op === 'D') state = entry.old ? { ...entry.old } : state;
		else if (state) state = { ...state, ...(entry.old ?? {}) };
	}
	if (!state) return current ? { action: 'delete' } : { action: 'none' };
	if (!current) return { action: 'insert', row: state };
	const columns = Object.keys(state).filter(column => !STAMPED_COLUMNS.has(column) && stable(state![column]) !== stable(current[column]));
	return columns.length ? { action: 'update', row: state, columns } : { action: 'none' };
}

function identifier(name: string): ReturnType<typeof sql.identifier> {
	if (!IDENTIFIER.test(name)) throw new Error(`Unexpected identifier in the undo log: ${name}`);
	return sql.identifier(name);
}

function keyCondition(alias: string, key: Row): SQL {
	return sql.join(Object.entries(key).map(([column, value]) => sql`${sql.identifier(alias)}.${identifier(column)} = ${String(value)}`), sql` and `);
}

function setLocal(tx: Executor, name: string, value: string) {
	return tx.execute(sql`select set_config(${name}, ${value}, true)`);
}

/** Starts logging for this turn and drops the previous turn's log. Never fails the turn it is called from. */
export async function openTurnUndoScope(tx: Executor & Pick<ReturnType<typeof getDb>, 'transaction'>, storyId: string, scope: string): Promise<boolean> {
	try {
		// A savepoint, so a database without migration 0059 still saves the turn.
		await tx.transaction(async savepoint => {
			await savepoint.execute(sql`delete from turn_undo_log where story_id = ${storyId}`);
			await savepoint.execute(sql`insert into turn_undo_scopes (story_id, scope, opened_at, log_start_id, overflowed)
				values (${storyId}, ${scope}, now(), coalesce((select max(id) from turn_undo_log), 0), false)
				on conflict (story_id) do update set scope = excluded.scope, opened_at = excluded.opened_at,
					log_start_id = excluded.log_start_id, overflowed = false`);
		});
		return true;
	} catch (error) {
		console.warn(`[turn-undo] Could not open an undo scope for ${storyId}; this turn cannot be rewritten: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

/** Stops logging for a story and forgets its log. */
export async function closeTurnUndoScope(tx: Executor, storyId: string): Promise<void> {
	await tx.execute(sql`delete from turn_undo_scopes where story_id = ${storyId}`);
	await tx.execute(sql`delete from turn_undo_log where story_id = ${storyId}`);
}

/**
 * For a bulk restore, which replaces a story's rows wholesale: the open scope would log every row
 * and its log would no longer describe the story. Never fails the restore it is called from.
 */
export async function discardTurnUndo(tx: Executor & Pick<ReturnType<typeof getDb>, 'transaction'>, storyId: string): Promise<void> {
	try {
		await tx.transaction(savepoint => closeTurnUndoScope(savepoint, storyId));
	} catch (error) {
		console.warn(`[turn-undo] Could not discard the undo log for ${storyId}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export type TurnUndoCounts = { updated: number; removed: number; recreated: number };

/** Replays one scope's log backwards inside `tx`. The caller holds the story lock. */
export async function undoTurnScope(tx: Executor, input: { storyId: string; scope: string; serverVersion: number }): Promise<TurnUndoCounts> {
	// The undo's own writes, and the cascades they cause, are not changes to log.
	await setLocal(tx, 'mythengine.turn_undo_off', 'on');
	const logged = await tx.execute(sql`select id, table_name, row_key, op, old_row from turn_undo_log
		where story_id = ${input.storyId} and scope = ${input.scope} order by id desc`) as unknown as Array<Row>;
	const groups = new Map<string, { table: string; key: Row; firstLogId: number; entries: TurnUndoLogEntry[] }>();
	for (const raw of logged) {
		const table = String(raw.table_name);
		const spec = UNDO_TABLES.find(item => item.name === table);
		if (!spec) throw new Error(`The undo log names an unknown table: ${table}`);
		const key = raw.row_key as Row;
		if (spec.key.some(column => key?.[column] == null)) throw new Error(`The undo log has an incomplete key for ${table}.`);
		const groupKey = `${table}\u0000${stable(key)}`;
		const entry: TurnUndoLogEntry = { id: Number(raw.id), table, key, op: String(raw.op) as TurnUndoLogEntry['op'], old: (raw.old_row as Row | null) ?? null };
		const group = groups.get(groupKey) ?? { table, key, firstLogId: entry.id, entries: [] };
		group.entries.push(entry);
		group.firstLogId = Math.min(group.firstLogId, entry.id);
		groups.set(groupKey, group);
	}
	const plans: Array<{ table: string; key: Row; firstLogId: number; current: Row | null; plan: TurnUndoRowPlan }> = [];
	for (const group of groups.values()) {
		const [found] = await tx.execute(sql`select to_jsonb(t) as row from ${identifier(group.table)} t where ${keyCondition('t', group.key)}`) as unknown as Array<Row>;
		const current = (found?.row as Row | undefined) ?? null;
		plans.push({ table: group.table, key: group.key, firstLogId: group.firstLogId, current, plan: planTurnUndoRow(group.entries, current) });
	}
	const tableIndex = (table: string) => TABLE_ORDER.get(table) ?? 0;
	const now = new Date().toISOString();
	const stamped = (row: Row): Row => ({ ...row, ...('server_version' in row ? { server_version: input.serverVersion } : {}), ...('updated_at' in row ? { updated_at: now } : {}) });
	const counts: TurnUndoCounts = { updated: 0, removed: 0, recreated: 0 };

	// Re-create what was deleted (parents first), put changed rows back, then remove what was created (children first).
	for (const item of plans.filter(entry => entry.plan.action === 'insert').sort((a, b) => tableIndex(a.table) - tableIndex(b.table) || a.firstLogId - b.firstLogId)) {
		if (item.plan.action !== 'insert') continue;
		await tx.execute(sql`insert into ${identifier(item.table)} select * from jsonb_populate_record(null::${identifier(item.table)}, ${JSON.stringify(stamped(item.plan.row))}::jsonb) on conflict do nothing`);
		counts.recreated += 1;
	}
	for (const item of plans) {
		const plan = item.plan;
		if (plan.action !== 'update') continue;
		const current = item.current ?? {};
		// The restored columns, plus the version stamp where the table carries one.
		const source = stamped({ ...Object.fromEntries(plan.columns.map(column => [column, plan.row[column]])),
			...('server_version' in current ? { server_version: 0 } : {}), ...('updated_at' in current ? { updated_at: now } : {}) });
		const columns = Object.keys(source);
		await tx.execute(sql`update ${identifier(item.table)} as t set ${sql.join(columns.map(column => sql`${identifier(column)} = r.${identifier(column)}`), sql`, `)}
			from jsonb_populate_record(null::${identifier(item.table)}, ${JSON.stringify(source)}::jsonb) r where ${keyCondition('t', item.key)}`);
		counts.updated += 1;
	}
	for (const item of plans.filter(entry => entry.plan.action === 'delete').sort((a, b) => tableIndex(b.table) - tableIndex(a.table) || b.firstLogId - a.firstLogId)) {
		await tx.execute(sql`delete from ${identifier(item.table)} t where ${keyCondition('t', item.key)}`);
		counts.removed += 1;
	}
	return counts;
}

export type TurnRewriteResult = {
	storyId: string;
	serverVersion: number;
	removedEntryIds: string[];
	playerText: string;
	actionType: string | null;
	restored: TurnUndoCounts;
};

/**
 * Takes the story's latest turn back: its records return to how they were before the turn was
 * saved and its player move and narration leave the transcript. The caller then sends the move again.
 */
export async function rewriteLastTurn(storyId: string, input: { entryId: string }): Promise<TurnRewriteResult> {
	const entryId = input.entryId.trim();
	if (!entryId) throw new Error('Rewrite needs the reply to replace.');
	return getDb().transaction(async tx => {
		// The lock turn saves, transcript deletion and state extraction all take.
		await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mtherios:story-entry:${storyId}`}, 0))`);
		// Checked here, not through agentRunGuard: importing that module statically from this file made the
		// bundler fold its optional run id away for every caller, which refused all turns (2026-11-17).
		const [pendingRun] = await tx.execute(sql`select id from agent_runs where game_id = ${storyId} and status in ('running','awaiting_input','committing') limit 1`) as unknown as Array<Row>;
		if (pendingRun) throw new Error('A turn is still in progress. Wait for it to finish or stop it, then rewrite.');
		const latest = await tx.execute(sql`select id, type, position, parent_id, content, metadata from story_entries
			where story_id = ${storyId} order by position desc limit 2`) as unknown as Array<Row>;
		const [narration, player] = latest;
		if (!narration || narration.id !== entryId || narration.type !== 'narration') throw new Error('Only the latest reply can be rewritten.');
		if (!player || player.type !== 'user_action' || narration.parent_id !== player.id) throw new Error('This reply has no player move directly before it, so it cannot be rewritten.');
		const [scope] = await tx.execute(sql`select scope, overflowed, opened_at from turn_undo_scopes where story_id = ${storyId}`) as unknown as Array<Row>;
		if (!scope || scope.scope !== entryId) throw new Error('This reply was written before Rewrite was available, so what it changed was not recorded. Rewrite works from the next turn on.');
		if (scope.overflowed === true) throw new Error('Too much has changed in this story since that reply to take it back safely.');
		if (Date.now() - new Date(String(scope.opened_at)).getTime() > TURN_UNDO_MAX_AGE_MS) throw new Error('That reply is more than a day old; what changed after it is no longer tracked, so it cannot be rewritten.');
		const [chapter] = await tx.execute(sql`select id from chapters where story_id = ${storyId} and jsonb_exists(source_entry_ids, ${entryId}) limit 1`) as unknown as Array<Row>;
		if (chapter) throw new Error('That reply is already part of a written chapter, so it cannot be rewritten.');

		await setLocal(tx, 'mythengine.turn_undo_off', 'on');
		const [bumped] = await tx.execute(sql`update stories set server_version = server_version + 1, updated_at = now()
			where id = ${storyId} returning server_version`) as unknown as Array<Row>;
		if (!bumped) throw new Error(`Story not found: ${storyId}`);
		const serverVersion = Number(bumped.server_version);
		const restored = await undoTurnScope(tx, { storyId, scope: entryId, serverVersion });
		const removedEntryIds = [String(player.id), entryId];
		// Normally the log already removed both; this covers a scope that opened after its entries were written.
		await tx.execute(sql`delete from story_entries where story_id = ${storyId} and id in (${entryId}, ${String(player.id)})`);
		await closeTurnUndoScope(tx, storyId);
		const metadata = (narration.metadata ?? {}) as Row;
		// The finished run still holds the removed turn; cancelled, it is never offered back to the composer.
		if (typeof metadata.clientTurnId === 'string' && metadata.clientTurnId) {
			await tx.execute(sql`update agent_runs set status = 'cancelled', revision = revision + 1, updated_at = now()
				where game_id = ${storyId} and client_turn_id = ${metadata.clientTurnId} and status = 'completed'`);
		}
		await enqueueBackendJob({ storyId, type: 'refresh_scene_checkpoint', dedupeKey: `rewrite-scene-${serverVersion}`, maxAttempts: 3 }, tx);
		await enqueueStoryVaultSyncJob({ storyId, serverVersion, reason: 'turn-rewrite', payload: { rewrittenEntryId: entryId } }, tx);
		return {
			storyId, serverVersion, removedEntryIds, playerText: String(player.content ?? ''),
			actionType: typeof metadata.actionType === 'string' ? metadata.actionType : null, restored,
		};
	});
}
