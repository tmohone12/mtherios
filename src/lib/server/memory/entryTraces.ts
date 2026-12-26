/**
 * Deleting a message removes what the engine made from it, not only its text.
 *
 * Two ways back, used together:
 *  - The latest reply is taken back exactly, with the undo log that Rewrite uses (turn/turnUndo.ts).
 *  - An older message has no log. What it left is found through `source_entry_ids`, which every writer
 *    stamps on the rows it creates or changes: rows that came only from the deleted messages are removed,
 *    and a character, place, item or faction is put back field by field from its per-change snapshots
 *    (`canonical_content_history`) wherever the value the message wrote is still the current value.
 *    A field that something later changed again is left as it is.
 *
 * Not covered: a chapter, arc or saga already written from the message keeps its summary, and a change the
 * message made to an existing relationship, agreement or thread (tables without snapshots) stays.
 */
import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import { closeTurnUndoScope, TURN_UNDO_MAX_AGE_MS, undoTurnScope } from '$lib/server/turn/turnUndo';

type Tx = Pick<ReturnType<typeof getDb>, 'execute' | 'transaction'>;
type Row = Record<string, unknown>;

export type EntryTraceReport = {
	/** The latest turn was taken back exactly from the undo log. */
	exactUndo: boolean;
	/** Rows removed, by table. */
	removed: Record<string, number>;
	/** Characters, places, items and factions with fields put back. */
	recordsRestored: number;
	/** Records the deleted messages created that nothing else refers to. */
	recordsRemoved: number;
	clockRestored: boolean;
	jobsCancelled: number;
	/** Written chapters that still summarise a deleted message. */
	chaptersKeepingText: number;
};

/** Rows that exist only because of the deleted messages, children before parents. */
const DERIVED_TABLES = ['npc_event_links', 'npc_beliefs', 'facts', 'memory_nodes', 'patch_proposals', 'continuity_warnings',
	'state_patches', 'search_index_records', 'story_events'] as const;
/** Story records without per-change snapshots: removed when only the deleted messages made them. */
const RECORD_TABLES = ['entity_aliases', 'relationships', 'faction_memberships', 'faction_resources', 'faction_goals',
	'faction_projects', 'agreements', 'story_threads'] as const;
const SOURCE_TABLES = [...DERIVED_TABLES, ...RECORD_TABLES, 'entities', 'factions'] as const;
/** Columns that identify or stamp a row; never restored. */
const FIXED_COLUMNS = new Set(['id', 'story_id', 'entity_id', 'type', 'created_at', 'updated_at', 'server_version',
	'source_entry_ids', 'source_event_ids', 'source_patch_ids']);

function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value as Row).sort().map(key => `${JSON.stringify(key)}:${stable((value as Row)[key])}`).join(',')}}`;
	}
	return JSON.stringify(value ?? null);
}

const isObject = (value: unknown): value is Row => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const idList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

export type RecordSnapshot = { revision: number; record: Row };

/**
 * Puts back what the deleted messages wrote to one record. `snapshots` are the record after each change,
 * oldest first, starting with the last one from before the earliest deleted message when there is one.
 * A change belongs to a deleted message when it added that message's id to the record's sources.
 * Returns the columns to write, or null when nothing can be put back.
 */
export function planRecordRestore(snapshots: readonly RecordSnapshot[], current: Row, deleted: ReadonlySet<string>): Row | null {
	let state: Row = { ...current };
	for (let index = snapshots.length - 1; index >= 1; index -= 1) {
		const after = snapshots[index].record;
		const before = snapshots[index - 1].record;
		const earlier = new Set(idList(before.source_entry_ids));
		if (!idList(after.source_entry_ids).some(id => deleted.has(id) && !earlier.has(id))) continue;
		for (const column of Object.keys(after)) {
			if (FIXED_COLUMNS.has(column) || !(column in state)) continue;
			const wrote = after[column], had = before[column], now = state[column];
			if (isObject(wrote) && isObject(had) && isObject(now)) {
				// One level down: a character's state holds many independent fields.
				const next = { ...now };
				for (const key of new Set([...Object.keys(wrote), ...Object.keys(had)])) {
					if (stable(wrote[key]) === stable(had[key]) || stable(now[key]) !== stable(wrote[key])) continue;
					if (key in had) next[key] = had[key];
					else delete next[key];
				}
				state = { ...state, [column]: next };
			} else if (stable(wrote) !== stable(had) && stable(now) === stable(wrote)) {
				state = { ...state, [column]: had };
			}
		}
	}
	const changed = Object.keys(state).filter(column => !FIXED_COLUMNS.has(column) && stable(state[column]) !== stable(current[column]));
	return changed.length ? Object.fromEntries(changed.map(column => [column, state[column]])) : null;
}

function rows(result: unknown): Row[] {
	return result as Row[];
}

/**
 * Removes what the given transcript entries left in the story. Call it inside the transaction that deletes
 * them, before they are deleted, holding the story's entry lock.
 */
export async function removeEntryTraces(tx: Tx, input: {
	storyId: string; entryIds: readonly string[]; serverVersion: number;
	/**
	 * Leave the story's records, their source links and the clock alone and remove only memory and context rows.
	 * For messages deleted long ago, where a record that only they cite may since have become part of the story.
	 */
	memoryOnly?: boolean;
}): Promise<EntryTraceReport> {
	const report: EntryTraceReport = { exactUndo: false, removed: {}, recordsRestored: 0, recordsRemoved: 0, clockRestored: false, jobsCancelled: 0, chaptersKeepingText: 0 };
	const ids = [...new Set(input.entryIds.filter(Boolean))];
	if (!ids.length) return report;
	const { storyId } = input;
	const deleted = new Set(ids);
	const json = JSON.stringify(ids);
	const idArray = sql`array(select jsonb_array_elements_text(${json}::jsonb))`;
	const [span] = rows(await tx.execute(sql`select min(created_at) as earliest from story_entries where story_id = ${storyId} and id = any(${idArray})`));
	// A row made from a deleted message cannot be older than that message.
	const earliest = span?.earliest ? new Date(String(span.earliest)).toISOString() : new Date(0).toISOString();

	const records = input.memoryOnly !== true;
	if (records) await tx.execute(sql`update standing_history set revision=gen_random_uuid(), acts=coalesce((
		select jsonb_agg(a order by ord) from jsonb_array_elements(acts) with ordinality t(a,ord)
		where not (a->>'entryId'=any(${idArray}) or a->>'parentId'=any(${idArray}))
	), '[]'::jsonb) where story_id=${storyId}`);
	if (records) report.exactUndo = await undoLatestTurn(tx, { storyId, deleted, serverVersion: input.serverVersion });

	// From here on the changes are the deletion itself: an open undo scope must not log them, or a later
	// Rewrite of the newest reply would bring the deleted material back.
	await tx.execute(sql`select set_config('mythengine.turn_undo_off', 'on', true)`);
	const touches = (alias: string): SQL => sql`jsonb_typeof(${sql.identifier(alias)}.source_entry_ids) = 'array' and jsonb_exists_any(${sql.identifier(alias)}.source_entry_ids, ${idArray})`;
	const onlyFromDeleted = (alias: string): SQL => sql`jsonb_typeof(${sql.identifier(alias)}.source_entry_ids) = 'array'
		and jsonb_array_length(${sql.identifier(alias)}.source_entry_ids) > 0 and ${sql.identifier(alias)}.source_entry_ids <@ ${json}::jsonb
		and ${sql.identifier(alias)}.created_at >= ${earliest}::timestamptz`;

	[report.chaptersKeepingText] = rows(await tx.execute(sql`select count(*)::int as n from chapters t where t.story_id = ${storyId} and ${touches('t')}`)).map(row => Number(row.n));

	if (records) {
		await restoreSnapshotRecords(tx, { storyId, deleted, earliest, idArray, json, serverVersion: input.serverVersion, report });
		report.clockRestored = await restoreClock(tx, { storyId, idArray });
	}

	const count = (table: string, n: number) => { if (n) report.removed[table] = (report.removed[table] ?? 0) + n; };
	count('gameplay_effects', rows(await tx.execute(sql`delete from gameplay_effects where story_id = ${storyId} and source_entry_id = any(${idArray}) returning id`)).length);
	const gone: Record<string, string[]> = {};
	for (const table of DERIVED_TABLES) {
		const removed = rows(await tx.execute(sql`delete from ${sql.identifier(table)} t where t.story_id = ${storyId} and ${onlyFromDeleted('t')} returning t.id`));
		gone[table] = removed.map(row => String(row.id));
		count(table, removed.length);
	}
	// Memory written from an event that is now gone (jobs/processor.ts `create_memory_nodes_from_events`).
	if (gone.story_events.length) {
		const events = JSON.stringify(gone.story_events);
		count('memory_nodes', rows(await tx.execute(sql`delete from memory_nodes t where t.story_id = ${storyId}
			and jsonb_typeof(t.source_event_ids) = 'array' and jsonb_array_length(t.source_event_ids) > 0 and t.source_event_ids <@ ${events}::jsonb
			and t.created_at >= ${earliest}::timestamptz returning t.id`)).length);
	}
	for (const table of records ? RECORD_TABLES : []) {
		const removed = rows(await tx.execute(sql`delete from ${sql.identifier(table)} t where t.story_id = ${storyId} and ${onlyFromDeleted('t')} returning t.id`));
		report.recordsRemoved += removed.length;
		count(table, removed.length);
	}
	for (const table of records ? SOURCE_TABLES : DERIVED_TABLES) {
		await tx.execute(sql`update ${sql.identifier(table)} t set source_entry_ids = coalesce((select jsonb_agg(e) from jsonb_array_elements(t.source_entry_ids) e
			where not jsonb_exists(${json}::jsonb, e #>> '{}')), '[]'::jsonb) where t.story_id = ${storyId} and ${touches('t')}`);
	}
	// Campaign facts live on the story row, each with the entry it was read from.
	await tx.execute(sql`update stories set metadata = jsonb_set(metadata, '{campaignState}', coalesce((select jsonb_agg(f) from jsonb_array_elements(metadata->'campaignState') f
		where not jsonb_exists(${json}::jsonb, coalesce(f->>'sourceEntryId', ''))), '[]'::jsonb))
		where id = ${storyId} and jsonb_typeof(metadata->'campaignState') = 'array'
			and exists (select 1 from jsonb_array_elements(metadata->'campaignState') f where jsonb_exists(${json}::jsonb, coalesce(f->>'sourceEntryId', '')))`);
	// Work still queued for a deleted message would write its traces back.
	report.jobsCancelled = rows(await tx.execute(sql`update backend_jobs set status = 'cancelled', updated_at = now()
		where story_id = ${storyId} and status = 'queued'
			and (payload->>'assistantEntryId' = any(${idArray}) or payload->>'playerEntryId' = any(${idArray})) returning id`)).length;
	return report;
}

/** Takes the newest turn back from the undo log when its reply is among the deleted entries. */
async function undoLatestTurn(tx: Tx, input: { storyId: string; deleted: ReadonlySet<string>; serverVersion: number }): Promise<boolean> {
	const { storyId } = input;
	try {
		// A savepoint: a database without the undo log, or a log that cannot be replayed, falls back to the source links.
		return await tx.transaction(async (savepoint) => {
			const [scope] = rows(await savepoint.execute(sql`select scope, overflowed, opened_at from turn_undo_scopes where story_id = ${storyId}`));
			const scopeId = typeof scope?.scope === 'string' ? scope.scope : '';
			if (!scopeId || !input.deleted.has(scopeId) || scope.overflowed === true) return false;
			if (Date.now() - new Date(String(scope.opened_at)).getTime() > TURN_UNDO_MAX_AGE_MS) return false;
			const [latest] = rows(await savepoint.execute(sql`select id, metadata from story_entries where story_id = ${storyId} order by position desc limit 1`));
			if (!latest || latest.id !== scopeId) return false;
			const [running] = rows(await savepoint.execute(sql`select id from agent_runs where game_id = ${storyId} and status in ('running','awaiting_input','committing') limit 1`));
			const [chapter] = rows(await savepoint.execute(sql`select id from chapters where story_id = ${storyId} and jsonb_exists(source_entry_ids, ${scopeId}) limit 1`));
			if (running || chapter) return false;
			// The log also removes the turn's other entry (the player's move). It stays unless it was deleted too.
			const created = rows(await savepoint.execute(sql`select to_jsonb(e) as row from story_entries e where e.story_id = ${storyId}
				and e.id in (select l.row_key->>'id' from turn_undo_log l where l.story_id = ${storyId} and l.scope = ${scopeId} and l.table_name = 'story_entries' and l.op = 'I')`));
			await undoTurnScope(savepoint, { storyId, scope: scopeId, serverVersion: input.serverVersion });
			const kept = created.map(entry => entry.row as Row).filter(row => !input.deleted.has(String(row.id)));
			if (kept.length) {
				// Generated columns (the search vector) cannot be written; the database fills them in.
				const columns = rows(await savepoint.execute(sql`select column_name from information_schema.columns
					where table_schema = current_schema() and table_name = 'story_entries' and is_generated = 'NEVER' order by ordinal_position`))
					.map(column => sql.identifier(String(column.column_name)));
				for (const row of kept) {
					await savepoint.execute(sql`insert into story_entries (${sql.join(columns, sql`, `)}) select ${sql.join(columns.map(column => sql`r.${column}`), sql`, `)}
						from jsonb_populate_record(null::story_entries, ${JSON.stringify(row)}::jsonb) r on conflict do nothing`);
				}
			}
			await closeTurnUndoScope(savepoint, storyId);
			const clientTurnId = (latest.metadata as Row | null)?.clientTurnId;
			if (typeof clientTurnId === 'string' && clientTurnId) {
				await savepoint.execute(sql`update agent_runs set status = 'cancelled', revision = revision + 1, updated_at = now()
					where game_id = ${storyId} and client_turn_id = ${clientTurnId} and status = 'completed'`);
			}
			return true;
		});
	} catch (error) {
		console.warn(`[entry-traces] Could not take the latest turn back from the undo log for ${storyId}: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

/** Characters, places, items and factions: fields put back from snapshots, or the record removed when the deleted messages made it. */
async function restoreSnapshotRecords(tx: Tx, input: { storyId: string; deleted: ReadonlySet<string>; earliest: string; idArray: SQL; json: string; serverVersion: number; report: EntryTraceReport }): Promise<void> {
	const { storyId, deleted, report } = input;
	const [story] = rows(await tx.execute(sql`select current_location_id from stories where id = ${storyId}`));
	const now = new Date().toISOString();
	for (const table of ['entities', 'factions'] as const) {
		const touched = rows(await tx.execute(sql`select to_jsonb(t) as row from ${sql.identifier(table)} t where t.story_id = ${storyId}
			and jsonb_typeof(t.source_entry_ids) = 'array' and jsonb_exists_any(t.source_entry_ids, ${input.idArray})`));
		for (const item of touched) {
			const current = item.row as Row;
			const recordId = String(current.id);
			// The last snapshot from before the earliest deleted message, and every one since.
			const history = rows(await tx.execute(sql`select h.revision, h.reason, h.snapshot->'record' as record
				from canonical_content c join canonical_content_history h on h.content_id = c.id
				where c.game_id = ${storyId} and c.record_id = ${recordId} and c.kind ${table === 'factions' ? sql`= 'factions'` : sql`<> 'factions'`}
					and h.reason not like 'Canonical source removed%'
					and h.revision >= coalesce((select max(h2.revision) from canonical_content_history h2 where h2.content_id = c.id and h2.created_at < ${input.earliest}::timestamptz), 0)
				order by h.revision`));
			const snapshots: RecordSnapshot[] = history.filter(entry => isObject(entry.record)).map(entry => ({ revision: Number(entry.revision), record: entry.record as Row }));
			const sources = idList(current.source_entry_ids);
			const madeByDeleted = sources.length > 0 && sources.every(id => deleted.has(id))
				&& new Date(String(current.created_at)).getTime() >= new Date(input.earliest).getTime()
				&& (!history.length || history[0].reason === 'Canonical creation baseline');
			if (madeByDeleted) {
				// Never the player character or the place the story stands in.
				if (table === 'entities' && (isPlayerCharacterRecord(current) || story?.current_location_id === recordId)) continue;
				await tx.execute(sql`delete from ${sql.identifier(table)} where story_id = ${storyId} and id = ${recordId}`);
				report.recordsRemoved += 1;
				report.removed[table] = (report.removed[table] ?? 0) + 1;
				continue;
			}
			const restore = planRecordRestore(snapshots, current, deleted);
			if (!restore) continue;
			const source = { ...restore, server_version: input.serverVersion, updated_at: now };
			const columns = Object.keys(source);
			await tx.execute(sql`update ${sql.identifier(table)} as t set ${sql.join(columns.map(column => sql`${sql.identifier(column)} = r.${sql.identifier(column)}`), sql`, `)}
				from jsonb_populate_record(null::${sql.identifier(table)}, ${JSON.stringify(source)}::jsonb) r where t.story_id = ${storyId} and t.id = ${recordId}`);
			report.recordsRestored += 1;
		}
	}
}

/** Sets the clock back when the deleted messages made its newest changes; an older change stays, since later time was counted from it. */
async function restoreClock(tx: Tx, input: { storyId: string; idArray: SQL }): Promise<boolean> {
	const { storyId } = input;
	const changes = rows(await tx.execute(sql`select branch, clock_revision, before_minutes, before_label, after_minutes from world_time_changes
		where story_id = ${storyId} and status = 'applied' and source_entry_id = any(${input.idArray}) order by clock_revision`));
	let restored = false;
	for (const branch of new Set(changes.map(change => String(change.branch)))) {
		const mine = changes.filter(change => String(change.branch) === branch);
		const first = mine[0], last = mine[mine.length - 1];
		const [later] = rows(await tx.execute(sql`select id from world_time_changes where story_id = ${storyId} and branch = ${branch} and status = 'applied'
			and clock_revision > ${Number(first.clock_revision)} and (source_entry_id is null or not (source_entry_id = any(${input.idArray}))) limit 1`));
		const [clock] = rows(await tx.execute(sql`select minutes from world_clocks where story_id = ${storyId} and branch = ${branch}`));
		if (later || !clock || first.before_minutes == null || Number(clock.minutes) !== Number(last.after_minutes)) continue;
		await tx.execute(sql`update world_clocks set minutes = ${Number(first.before_minutes)}, label = coalesce(${first.before_label as string | null}, label),
			revision = revision + 1, updated_at = now() where story_id = ${storyId} and branch = ${branch}`);
		if (typeof first.before_label === 'string' && first.before_label) {
			await tx.execute(sql`update stories set current_world_time = ${first.before_label} where id = ${storyId} and current_world_time is not null`);
		}
		await tx.execute(sql`delete from world_time_changes where story_id = ${storyId} and branch = ${branch} and source_entry_id = any(${input.idArray})`);
		restored = true;
	}
	return restored;
}
