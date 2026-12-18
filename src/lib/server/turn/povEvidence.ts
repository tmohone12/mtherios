import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { chapters, storyEntries, storyEvents, entities as roster } from '$lib/server/db/schema';
import { recallNamePhrases } from '$lib/server/memory/retrieval';
import { isNarrativeCommandInput, isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import { OPEN_POV_CHARACTER, isOpenParallelPov, isParallelPovEntry, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { characterAliases } from '$lib/utils/characterState';
import { effectiveHistoryEvent, effectiveHistoryFlags } from './continuityWindow';
import type { TurnContext } from './context';

type Entity = TurnContext['entities'][number];
const normalize = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const fields = ['goals', 'goal', 'currentGoal', 'pressures', 'motivations'];
type Subject = Pick<Entity, 'id' | 'name'>;
const mentions = (text: string, entity: Subject) => [entity.name, ...('state' in entity ? characterAliases(entity as Entity) : [])]
	.some(name => name.length >= 3 && normalize(text).includes(normalize(name)));

function profileText(actor: Entity) {
	return [actor.state, actor.metadata].flatMap(row => fields.flatMap(key => row?.[key] ?? [])).join('\n');
}

// A profile reference is not a cast hint. Fetch only names, never cards or beliefs.
export async function loadPovReferences(storyId: string, actor: Entity) {
	const phrases = recallNamePhrases(profileText(actor));
	if (!phrases.length) return [];
	const labels = sql`array(select jsonb_array_elements_text(${JSON.stringify(phrases)}::jsonb))`;
	return getDb().select({ id: roster.id, name: roster.name }).from(roster).where(and(
		eq(roster.storyId, storyId), eq(roster.type, 'character'), inArray(roster.visibility, ['public', 'player_known']),
		sql`${roster.status} <> 'deleted' and ${roster.metadata}->>'mergedInto' is null`,
		sql`trim(regexp_replace(lower(${roster.name}), '[^a-z0-9]+', ' ', 'g')) = any(${labels})`,
	)).orderBy(roster.id).limit(24);
}

function profileSubjects(actor: Entity, entities: Entity[], references: Subject[] = [], link = '') {
	const profile = `${profileText(actor)}\n${link}`;
	const loaded = entities.filter(row => row.type === 'character' && row.id !== actor.id && row.visibility !== 'secret'
		&& !row.metadata?.mergedInto && mentions(profile, row));
	return [...loaded, ...references.filter(row => row.id !== actor.id && !loaded.some(item => item.id === row.id) && mentions(profile, row))];
}

// Project before either card or secondary portrayal is built. Never mutate the save.
export function projectPovProfile(actor: Entity, entities: Entity[], references?: Subject[]) {
	const subjects = profileSubjects(actor, entities, references);
	if (!subjects.length) return { entities, warning: '' };
	// Referencing someone does not by itself require them to be available.
	const interaction = /\b(?:track|watch|meet|follow|shadow|monitor|visit|speak to|talk to|contact|question|confront|interrogate|summon|escort|negotiate with|persuade|report to|spy on|guard|arrest|capture|rescue|kill)(?:s|ing)?\b/i;
	const stale = (value: unknown) => typeof value === 'string' && interaction.test(value)
		&& subjects.some(subject => mentions(value, subject));
	function project(row: Record<string, unknown>) {
		const copy = { ...row };
		for (const key of fields) {
			const value = copy[key];
			if (Array.isArray(value)) copy[key] = value.filter(item => !stale(item));
			else if (stale(value)) delete copy[key];
		}
		return copy;
	}
	const names = subjects.slice(0, 8).map(row => row.name.slice(0, 80));
	return {
		entities: entities.map(row => row !== actor ? row : { ...actor, state: project(actor.state), metadata: project(actor.metadata) }),
		warning: `Unverified profile goals/pressures involving ${JSON.stringify(names)}. Do not assume these people are alive, available, present or still in their starting roles.`,
	};
}

function eligible(meta: Record<string, unknown> | null, turn: number): boolean {
	return !!meta && effectiveHistoryFlags(meta, turn) && (!meta.visibility || meta.visibility === 'public')
		&& (!meta.secrecy || meta.secrecy === 'public') && !meta.private && !meta.hidden
		&& (!meta.originalMetadata || eligible(meta.originalMetadata as Record<string, unknown>, turn));
}

// An account can locate an entry, never supply text or an audience. Shortlist
// across the archive without changing the dialogue boundary or hydrating chapters.
async function chapterLinks(story: TurnContext['story'], subjects: Subject[], retired: Set<string>) {
	const links = new Map<string, string>();
	if (!subjects.length) return links;
	const hits = subjects.map(row => sql`strpos(lower(${chapters.metadata}->>'sourceAccounts'), ${row.name.toLowerCase()}) > 0`);
	const rows = await getDb().select({ id: chapters.id, storyId: chapters.storyId, sourceEntryIds: chapters.sourceEntryIds,
		metadata: sql<Record<string, unknown>>`${chapters.metadata} - 'completion'` }).from(chapters)
		.where(and(eq(chapters.storyId, story.id), sql`(${sql.join(hits, sql` or `)})`)).orderBy(desc(chapters.number)).limit(12);
	for (const row of rows) {
		if (row.storyId !== story.id || retired.has(row.id) || !eligible(row.metadata, story.currentTurn)) continue;
		const accounts = row.metadata.sourceAccounts;
		if (!Array.isArray(accounts)) continue;
		for (const account of accounts) {
			if (typeof account?.sourceId !== 'string' || !row.sourceEntryIds.includes(account.sourceId) || retired.has(account.sourceId)) continue;
			if (typeof account.summary === 'string' && subjects.some(actor => mentions(account.summary, actor))) links.set(account.sourceId, row.id);
			if (links.size >= 24) return links;
		}
	}
	return links;
}

const neutralReference = 'Related public account; outcome not established by this reference.';

// Keep a short published account intact. For longer reports, don't detach a
// sentence from qualifications elsewhere in the account. Never excerpt a correction.
function excerpt(body: string, subjects: Subject[], published = false) {
	const text = body.trim();
	if (!subjects.some(subject => mentions(text, subject))) return;
	if (published && text.length <= 220 && !/["“”]/u.test(text)) return text;
	const lines = text.split(/(?<=[.!?])\s+/u);
	const index = lines.findIndex(line => subjects.some(subject => mentions(line, subject)));
	const line = lines[index];
	const qualifier = /\b(?:rumou?r|report(?:ed|edly)?|claim(?:ed)?|unconfirmed|denied|false|not|never|uncertain|however|but|disputed|retract\w*|recant\w*|withdraw\w*|withdrew|contradict\w*|untrue|unverified|mistaken|disprov\w*)\b/i;
	if (!line || line.length > 220 || /["“”]/u.test(line) || lines.some((other, i) => i !== index
		&& (qualifier.test(other) || subjects.some(subject => mentions(other, subject))))) return neutralReference;
	return line;
}

async function linkedEvents(storyId: string, ids: string[]) {
	const keys = sql`array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
	return getDb().select({ id: storyEvents.id, storyId: storyEvents.storyId, body: storyEvents.body,
		status: storyEvents.status, type: storyEvents.type, metadata: storyEvents.metadata, visibility: storyEvents.visibility,
		createdTurn: storyEvents.createdTurn, occurredTurn: storyEvents.occurredTurn, sourceEntryIds: storyEvents.sourceEntryIds,
		sourcePatchIds: storyEvents.sourcePatchIds }).from(storyEvents).where(and(eq(storyEvents.storyId, storyId),
		eq(storyEvents.visibility, 'public'), eq(storyEvents.status, 'committed'), sql`${storyEvents.sourceEntryIds} ?| ${keys}`))
		.orderBy(desc(storyEvents.createdTurn), desc(storyEvents.id)).limit(48);
}

export async function loadPovEvidence(story: TurnContext['story'], entities: Entity[], actorId: string,
	retired: Set<string>, recentDesc: TurnContext['recentEntries'], events: TurnContext['events'], references: Subject[]) {
	const actor = entities.find(row => row.id === actorId)!;
	const latest = recentDesc[0];
	const lastPosition = latest?.position ?? 0;
	const validSource = (row: Pick<TurnContext['recentEntries'][number], 'id' | 'storyId' | 'branchId' | 'position' | 'metadata' | 'content'>) =>
		row.storyId === story.id && !row.branchId && row.position <= lastPosition
		&& eligible(row.metadata ?? {}, story.currentTurn) && !isNarrativeControlInput(row.content);
	const isPublished = (event: Awaited<ReturnType<typeof linkedEvents>>[number]) => event.storyId === story.id && event.visibility === 'public'
		&& !retired.has(event.id) && !event.sourcePatchIds?.some(id => retired.has(id))
		&& effectiveHistoryEvent(event, story.currentTurn) && eligible(event.metadata, story.currentTurn);
	const published = events.filter(isPublished);
	// Across viewpoints, carry only the independent public event, never the preceding dialogue.
	const command = recentDesc.find(row => row.id === latest?.parentId);
	const linked = latest?.type === 'narration' && validSource(latest) && command?.type === 'user_action' && validSource(command)
		&& !retired.has(command.id) && !retired.has(latest.id)
		&& command.position + 1 === latest.position && command.metadata?.clientTurnId === latest.metadata?.clientTurnId
		&& isOpenParallelPov(parseParallelPovCommand(command.content))
		&& (latest.metadata?.parallelPov as { character?: string })?.character === OPEN_POV_CHARACTER;
	const handoff = linked ? published.find(row => row.type !== 'correction' && row.sourceEntryIds.length === 1
		&& row.sourceEntryIds[0] === latest.id && excerpt(row.body, [actor], true)
		&& (row.metadata.sourceType === 'turn_timeline_event' || (latest.metadata?.visibility === 'public'
			&& command.metadata?.visibility === 'public' && latest.content.split(/(?<=[.!?])\s+|\n/u).includes(row.body)))) : undefined;
	const handoffText = handoff && excerpt(handoff.body, [actor], true);
	const subjects = profileSubjects(actor, entities, references, handoffText).slice(0, 8);
	const corrections = published.filter(event => event.type === 'correction' && event.sourceEntryIds.length > 0
		&& event.sourceEntryIds.length <= 8 && subjects.some(row => event.targetEntityIds.includes(row.id) && mentions(event.body, row)))
		.slice(0, 2);
	const constraints: string[] = [];
	const links = await chapterLinks(story, subjects, retired);
	if (handoff && handoffText) constraints.push(`Public handoff (report only) [${latest.id} / ${handoff.id}]: ${JSON.stringify(handoffText)}`);
	const ids = [...new Set([...links.keys(), ...corrections.flatMap(event => event.sourceEntryIds)])];
	if (!ids.length) return constraints;
	const rows = getDb().select({ id: storyEntries.id, storyId: storyEntries.storyId, type: storyEntries.type,
		parentId: storyEntries.parentId, branchId: storyEntries.branchId, position: storyEntries.position,
		metadata: sql<Record<string, unknown>>`${storyEntries.metadata} - array['contextReceipt','gmTurnReceipt','generationTimings','performance','wikiContextCitations']::text[]`,
		content: storyEntries.content }).from(storyEntries).where(and(eq(storyEntries.storyId, story.id),
		sql`(${inArray(storyEntries.id, ids)} or ${storyEntries.id} in (
			select ${storyEntries.parentId} from ${storyEntries} where ${eq(storyEntries.storyId, story.id)} and ${inArray(storyEntries.id, ids)}))`));
	const [entries, archive] = await Promise.all([rows, linkedEvents(story.id, ids)]);
	const sources = new Map(entries.filter(validSource).map(row => [row.id, row]));
	const reports = archive.filter(event => isPublished(event) && event.type !== 'correction'
		&& event.metadata.sourceType === 'turn_timeline_event' && event.sourceEntryIds.length === 1);
	function pair(id: string) {
		const source = sources.get(id);
		const parent = source?.parentId && sources.get(source.parentId);
		if (!source || source.type !== 'narration' || !parent || parent.type !== 'user_action' || retired.has(parent.id)) return;
		if (parent.position + 1 !== source.position || parent.metadata?.clientTurnId !== source.metadata?.clientTurnId
			|| isParallelPovEntry(source) || isParallelPovEntry(parent) || isNarrativeCommandInput(parent.content)) return;
		return { source, parent };
	}
	// A correction retires its own source. Check its structure but never quote that source.
	for (const correction of corrections) {
		if (!correction.sourceEntryIds.every(pair)) continue;
		const body = correction.body.trim();
		const account = body.length <= 220 && !/["“”]/u.test(body) ? body : neutralReference;
		constraints.push(`Correction source [${correction.id}] (preserve uncertainty): ${JSON.stringify(account)}`);
	}
	for (const id of links.keys()) {
		const validated = pair(id);
		if (!validated || retired.has(id)) continue;
		const { source, parent } = validated;
		const event = reports.find(row => row.sourceEntryIds[0] === id && excerpt(row.body, subjects, true));
		const line = event ? excerpt(event.body, subjects, true) : source.metadata?.visibility === 'public' && parent.metadata?.visibility === 'public'
			? excerpt(source.content, subjects) : undefined;
		if (line) constraints.push(`Unverified report [${links.get(id)} / ${id}${event ? ` / ${event.id}` : ''}]: ${JSON.stringify(line)}`);
		if (constraints.length >= 4) break;
	}
	return constraints;
}
