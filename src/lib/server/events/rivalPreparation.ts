import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import { readNpcAgency } from '$lib/contracts/npcAgency';
import { getDb } from '../db/client';
import { characterAliases } from '$lib/utils/characterState';
import { sameScenePlace } from '$lib/utils/scenePlace';
import type { WorldTimeChangeResult } from './worldClock';

type Db = Pick<ReturnType<typeof getDb>, 'select' | 'execute'>;
const text = z.string().trim().min(1).max(600);
export const rivalCommand = z.discriminatedUnion('action', [
	z.object({ action: z.literal('read') }).strict(),
	z.object({ action: z.literal('cancel'), entityId: text }).strict(),
	z.object({ action: z.literal('enroll'), entityId: text, awayId: text, goal: text, plan: text }).strict(),
]);

type Candidate = {
	entity_id: string; generation: string; away_id: string; scene: string; name: string;
	state: Record<string, unknown>; metadata: Record<string, unknown>; aliases: string[];
};

const DEAD_LIFE_STATUSES = new Set(['dead', 'deceased', 'historical', 'inactive']);

// Current metadata and imported legacy layers can both carry a lifeStatus. An active
// record flag does not override contradictory death evidence (same markers as autonomy).
export function ineligibleLifeStatus(state: Record<string, unknown>, metadata: Record<string, unknown>) {
	if (typeof state.status !== 'string' || !['active', 'alive'].includes(state.status) || (state.lifeStatus !== undefined && state.lifeStatus !== 'alive')
		|| state.dead === true || state.isDead === true || state.alive === false) return true;
	for (let layer: unknown = metadata; layer && typeof layer === 'object' && !Array.isArray(layer); layer = (layer as Record<string, unknown>).originalMetadata) {
		const value = (layer as Record<string, unknown>).lifeStatus;
		if (typeof value === 'string' && DEAD_LIFE_STATUSES.has(value.trim().toLowerCase())) return true;
	}
	return false;
}

// A reviewed place is positive evidence. Neither a default false nor omission from the cast suffices.
// Only the reviewed character and two exact, live location rows are needed, irrespective of cast size.
export async function rivalAtBoundary(db: Db, storyId: string, lock = false) {
	const [row] = await db.execute<Candidate & { away: string; here: string }>(sql`
		select r.*, s.current_location_id as scene, a.name as away, p.name as here, e.name, e.state, e.metadata,
		 array(select alias from entity_aliases where story_id=s.id and entity_id=e.id) as aliases
		from rival_preparation r join stories s on s.id=r.story_id
		join entities e on e.story_id=s.id and e.id=r.entity_id and e.type='character'
		join entities a on a.story_id=s.id and a.id=r.away_id and a.type='location'
		join entities p on p.story_id=s.id and p.id=s.current_location_id and p.type='location'
		where s.id=${storyId} and a.id<>p.id and a.name<>p.name and btrim(e.name)<>''
		 and e.id is distinct from s.settings->>'playerEntityId' and e.id is distinct from s.metadata->>'playerEntityId'
		 and jsonb_typeof(e.metadata #> '{originalMetadata,playerPrompt}') is distinct from 'string'
		 and coalesce(e.metadata #>> '{relationship,status}', '') not in ('self','player_character')
		 and coalesce(e.metadata #>> '{originalMetadata,relationship,status}', '') not in ('self','player_character')
		 and e.status='active' and a.status='active' and p.status='active'
		 and not (e.metadata ? 'mergedInto' or a.metadata ? 'mergedInto' or p.metadata ? 'mergedInto')
		 and e.state->>'currentLocationId'=a.id and e.state->>'currentLocation'=a.name
		 and coalesce(e.state->>'locationId',a.id)=a.id and coalesce(e.state->>'current_location',a.name)=a.name
		 and coalesce(e.state->>'location',a.name)=a.name
		 and coalesce(a.state->>'current','false')='false' and coalesce(a.state->>'isCurrentLocation','false')='false'
		 ${lock ? sql`for update of e,a,p` : sql``}`);
	if (!row || isPlayerCharacterRecord(row) || !row.away.trim() || !row.here.trim() || sameScenePlace(row.away, row.here)) return null;
	const state = row.state;
	if (state.present !== false || state.isPresent !== false || state.partyMember === true || row.metadata.partyMember === true ||
		row.metadata.present === true || row.metadata.isPresent === true || ineligibleLifeStatus(state, row.metadata)) return null;
	const { currentGoal, currentPlan } = readNpcAgency(state, row.metadata);
	if (!currentGoal || !currentPlan) return null;
	return { ...row, currentGoal, currentPlan };
}

type Boundary = Awaited<ReturnType<typeof rivalAtBoundary>>;

// A mention is a veto, never evidence that someone arrived, spoke, or learned anything.
export function mayParticipate(row: Candidate, passage: string) {
	const words = new Set(passage.toLowerCase().split(/[^\p{L}\p{N}]+/u));
	const aliases = characterAliases({ ...row, id: row.entity_id });
	return [row.name, ...aliases].some(name => typeof name === 'string' &&
		name.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(part => part && words.has(part)));
}

/** Stamp only a newly applied interval inside the caller's story transaction, after placement and agenda edits. */
export async function creditRival(db: Db, storyId: string, before: Boundary, change: WorldTimeChangeResult | null) {
	if (!before || change?.status !== 'applied' || !change.changeId || change.appliedMinutes <= 0) return;
	const after = await rivalAtBoundary(db, storyId, true);
	if (after?.generation !== before.generation || after.scene !== before.scene) return;
	await db.execute(sql`update world_time_changes c set rival_generation=${before.generation},
		rival_source=(select rival_source_key(n,p) from story_entries n join story_entries p on p.story_id=n.story_id and p.id=n.parent_id
		 where n.story_id=c.story_id and n.id=c.source_entry_id)
		where story_id=${storyId} and branch='primary' and id=${change.changeId} and kind='advance'
		and status='applied' and applied_minutes>0 and rival_generation is null`);
}

// No checkpoint reconstruction from labels. A set/anchor starts a new window. Re-fold
// source validity on read so withdrawing a turn and withdrawing its correction both work.
export async function preparationMinutes(db: Db, storyId: string, generation: string) {
	const rows = await db.execute<{ entry: string | null; parent: string | null; minutes: number }>(sql`
		select c.source_entry_id as entry, e.parent_id as parent, c.applied_minutes as minutes
		from world_time_changes c join world_clocks w using(story_id,branch)
		join stories s on s.id=c.story_id left join story_entries e on e.id=c.source_entry_id and e.story_id=s.id
		where c.story_id=${storyId} and c.branch='primary' and c.rival_generation=${generation}
		and w.label is not distinct from s.current_world_time and c.clock_revision<=w.revision
		and c.status='applied' and c.kind='advance' and c.applied_minutes>0
		and (c.proposer='world_chronicle' or (e.type='narration' and c.source_turn<=s.current_turn
		 and c.rival_source=(select rival_source_key(e,p) from story_entries p where p.story_id=s.id and p.id=e.parent_id)))
		and c.clock_revision>coalesce((select max(clock_revision) from world_time_changes
		 where story_id=s.id and branch='primary' and status='applied' and kind in ('set','anchor')),0)
		order by c.clock_revision desc limit 1440`);
	const { retiredSources } = await import('../engine/standingHistory');
	const retired = await retiredSources(db, storyId, rows.flatMap(r => r.entry ? [{ entryId: r.entry }] : []));
	return Math.min(1440, rows.reduce((total, r) => total + (r.entry && (retired.has(r.entry) || retired.has(r.parent!)) ? 0 : r.minutes), 0));
}

export async function reviewRival(storyId: string, raw: unknown) {
	const args = rivalCommand.parse(raw);
	return getDb().transaction(async tx => {
		const [story] = await tx.execute(sql`select id from stories where id=${storyId} for update`);
		if (!story) throw Error('Unknown story');
		if (args.action === 'cancel') await tx.execute(sql`delete from rival_preparation where story_id=${storyId} and entity_id=${args.entityId}`);
		if (args.action === 'enroll') {
			// Never replace another review implicitly. An identical retry keeps the generation.
			await tx.execute(sql`insert into rival_preparation(story_id,entity_id,away_id) values(${storyId},${args.entityId},${args.awayId}) on conflict do nothing`);
			const row = await rivalAtBoundary(tx, storyId, true);
			if (row?.entity_id !== args.entityId || row.away_id !== args.awayId || row.currentGoal !== args.goal || row.currentPlan !== args.plan)
				throw Error('Review does not match');
		}
		const [review] = await tx.execute<{ entity_id: string; generation: string }>(sql`select entity_id,generation from rival_preparation where story_id=${storyId}`);
		return { entityId: review?.entity_id ?? null, minutes: review ? await preparationMinutes(tx, storyId, review.generation) : 0 };
	});
}
