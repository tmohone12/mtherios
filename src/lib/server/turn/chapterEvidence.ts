import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import { getDb } from '$lib/server/db/client';
import { chapters, storyEvents } from '$lib/server/db/schema';
import { memoryQueryTokens } from '$lib/server/memory/ranking';
import { transcriptRetractions } from '$lib/server/memory/retrieval';
import type { TurnContext } from './context';
import { currentBond, effectiveHistoryEvent, effectiveHistoryFlags, excludedHistory, historyRetractions, supersededSourceIds } from './continuityWindow';

// The latest chapters carry the actual dialogue boundary. Older ones are
// candidates for recall only. Do not send every source id or summary to Node.
export const RECENT_CHAPTERS = 4;
const CANDIDATE_LIMIT = 32;
const stringArray = (values: readonly string[]) => sql`array(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

// Read correction links independently of the recent event and dialogue tails.
// An old correction cannot expire just because its original no longer fits.
export async function loadHistoryRetractions(storyId: string, atTurn: number) {
	const [events, transcripts] = await Promise.all([
		getDb().select({ id: storyEvents.id, createdTurn: storyEvents.createdTurn, occurredTurn: storyEvents.occurredTurn,
			sourcePatchIds: storyEvents.sourcePatchIds, type: storyEvents.type, status: storyEvents.status, metadata: storyEvents.metadata,
			sourceEntryIds: storyEvents.sourceEntryIds }).from(storyEvents)
			.where(and(eq(storyEvents.storyId, storyId), eq(storyEvents.type, 'correction'))),
		transcriptRetractions(storyId, atTurn),
	]);
	const accepted = events.filter(event => effectiveHistoryEvent(event, atTurn))
		.sort((a, b) => b.createdTurn - a.createdTurn);
	const retired = supersededSourceIds(transcripts.filter(row => effectiveHistoryFlags(row.metadata, atTurn)));
	// Compare peers only against newer turns. Conflicts silence both replacements
	// but never cancel either one's veto over the original sources.
	for (let i = 0; i < accepted.length;) {
		const turn = accepted[i].createdTurn;
		const pending = new Set<string>();
		const owners = new Map<string, string>();
		while (i < accepted.length && accepted[i].createdTurn === turn) {
			const row = accepted[i++];
			if (retired.has(row.id) || row.sourcePatchIds?.some(id => retired.has(id))
				|| row.sourceEntryIds.some(id => retired.has(id))) {
				pending.add(row.id);
				continue;
			}
			for (const id of row.sourceEntryIds) {
				const prior = owners.get(id);
				if (prior && prior !== row.id) {
					pending.add(prior);
					pending.add(row.id);
				}
				owners.set(id, row.id);
				pending.add(id);
			}
			for (const id of supersededSourceIds([row])) pending.add(id);
		}
		for (const id of pending) retired.add(id);
	}
	return [...retired];
}

function anchors(ctx: TurnContext, packet: RetrievedMemoryPacket, focus: readonly string[]) {
	const ids = new Set(focus);
	const sources = new Set<string>();
	for (const node of packet.nodes) {
		if (node.storyId !== ctx.story.id || node.visibility === 'secret') continue;
		for (const id of [...node.sourceEntryIds, ...node.sourceEventIds]) sources.add(id);
		for (const id of node.entityIds) ids.add(id);
	}
	for (const edge of ctx.relationships ?? []) {
		if (!currentBond(ctx, edge)) continue;
		if (!focus.includes(edge.sourceEntityId) && !focus.includes(edge.targetEntityId)) continue;
		ids.add(edge.sourceEntityId);
		ids.add(edge.targetEntityId);
		for (const id of [...edge.sourceEntryIds, ...edge.sourceEventIds]) sources.add(id);
	}
	const names = ctx.entities.filter(entity => entity.status === 'active' && entity.visibility !== 'secret'
		&& ids.has(entity.id) && !entity.metadata?.mergedInto).map(entity => entity.name);
	const parties = new Set([...names, ...ids]);
	for (const row of ctx.agreements) {
		if (row.secrecy === 'secret' || !['active', 'contested'].includes(row.status) || !row.parties.some(name => parties.has(name))) continue;
		for (const id of [...row.sourceEntryIds, ...row.sourceEventIds]) sources.add(id);
	}
	for (const row of ctx.beliefs) {
		if (row.visibility === 'secret' || !ids.has(row.believerEntityId)) continue;
		for (const id of [...row.sourceEntryIds, ...row.sourceEventIds, ...row.evidenceEventIds]) sources.add(id);
	}
	return { names, sources: [...sources].slice(0, 256) };
}

/** Preliminary shortlist only. Canon and visibility are checked again on the
 * actual records at render time. Neither a match nor an edge conveys knowledge. */
export async function loadChapterEvidence(ctx: TurnContext, packet: RetrievedMemoryPacket) {
	const focus = ctx.chapterFocus;
	if (!focus || ctx.scenePov || ctx.chapters.length < RECENT_CHAPTERS) return {};
	const db = getDb();
	const { names, sources } = anchors(ctx, packet, focus);
	const words = memoryQueryTokens(packet.query, 16);
	const people = memoryQueryTokens(names.join(' '), 16).filter(word => !words.includes(word));
	const replacements = [...historyRetractions(ctx, packet)];
	const linked = (ids: string[]) => ids.length
		? sql`(${chapters.sourceEntryIds} ?| ${stringArray(ids)} or ${chapters.sourceEventIds} ?| ${stringArray(ids)})`
		: sql`false`;
	// Materialize the searchable text once per row; literal matches have no
	// wildcard semantics. An uncommon second term beats a frequent name alone.
	const document = sql`lower(concat_ws(' ', ${chapters.title}, ${chapters.sceneOutcome}, ${chapters.promisesDebtsOaths},
		${chapters.irreversibleChanges}, ${chapters.npcKnowledgeChanges}, ${chapters.discoveredClues},
		${chapters.relationshipChanges}, ${chapters.factionChanges}))`;
	const score = (keys: string[], weight: number) => keys.length
		? sql`(${sql.join(keys.map(term => sql`(strpos(doc.body, ${term}) > 0)::int`), sql` + `)}) * ${weight}::int`
		: sql`0`;
	// Apply the same visibility rules as the prompt before limiting the
	// shortlist. A large number of hidden matches must not displace evidence.
	type Hit = { id: string; number: number; metadata: Record<string, unknown>; removed: boolean; score: number };
	const rows = await db.execute<Hit>(sql`
		with doc as materialized (
			select ${chapters.id}, ${chapters.number}, ${linked(replacements)} as removed,
				${chapters.metadata} - array['completion','trackedEntityIds','legacyKeywords','legacyCharacters',
					'legacyLocations','branchIds','openThreadIds']::text[] as metadata,
				${linked(sources)} as linked, ${document} as body
			from ${chapters} where ${eq(chapters.storyId, ctx.story.id)} and ${lt(chapters.number, ctx.chapters[0].number)}
		)
		select id, number, metadata, removed,
			(${score(words, 9)} + ${score(people, 4)} + case when linked then 15 else 0 end)::int as score
		from doc order by number`);
	const retired = new Set(replacements);
	const candidates: Hit[] = [];
	const earlierChapters = rows.map(row => {
		const excluded = row.removed || retired.has(row.id) || excludedHistory(row.metadata);
		if (!excluded && row.score > 0) candidates.push(row);
		return { id: row.id, number: row.number, excluded };
	});
	const ids = candidates.sort((a, b) => b.score - a.score || b.number - a.number || a.id.localeCompare(b.id))
		.slice(0, CANDIDATE_LIMIT).map(row => row.id);
	const earlier = ids.length ? await db.select().from(chapters)
		.where(and(eq(chapters.storyId, ctx.story.id), inArray(chapters.id, ids)))
		.orderBy(asc(chapters.number), asc(chapters.id)) : [];
	return { earlierChapters, chapters: [...earlier, ...ctx.chapters] };
}
