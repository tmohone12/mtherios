import { createHash } from 'node:crypto';
import type { TurnContext } from '../turn/context';
import type { buildSceneGraph, SceneGraphInput, SceneLink } from './graph';
import { sourceSentences } from './integrityEvidence';
import { visibleEntity, visibleSource, withRetractions, type SceneFocus } from './selection';

type Chapter = TurnContext['chapters'][number];
type Context = Pick<TurnContext, 'story' | 'chapters' | 'scenePov' | 'sceneActorId' | 'retractedSourceIds'> & {
	entities: SceneGraphInput['entities'];
	recentEntries: SceneGraphInput['entries'];
	events?: SceneGraphInput['events'];
};

/** Server-side only. A tool gets the matched text and its source pointer, never
 * this entire object, the chapter title, other sentences or unrelated IDs. */
export interface AuthorizedHistory {
	id: string;
	actorId: string;
	storyId: string;
	revision: number;
	position: number;
	turn?: number;
	branchId?: string | null;
	chapterNumber: number;
	entryId: string;
	sourcePosition: number;
	text: string;
	sourceIds: string[];
	recipients: string[];
}

function eligibleActor(focus: SceneFocus, actorId: string) {
	return !focus.cutaway && !focus.povId && !focus.ambiguous && !focus.unresolvedAudience && !focus.tentative.length
		&& actorId === (focus.addressed[0] ?? focus.playerId);
}

/** Revalidate the selected holder and the original snapshot on both tool calls. */
export function historyAvailable(row: AuthorizedHistory, focus: SceneFocus, actorId: string) {
	return eligibleActor(focus, actorId) && row.actorId === actorId && row.storyId === focus.storyId
		&& row.revision === focus.revision && row.position === focus.position && row.turn === focus.turn
		&& row.branchId === focus.branchId && row.sourcePosition <= focus.position
		&& focus.addressed.every(id => row.recipients.includes(id))
		&& !row.sourceIds.some(id => focus.retractedSourceIds?.includes(id));
}

function chapterScope(meta: Record<string, unknown>, focus: SceneFocus, position: number): boolean {
	const { campaignId, storyId, branchIds, pov, startPosition, endPosition, completion, originalMetadata } = meta;
	if ((campaignId != null && campaignId !== focus.storyId) || (storyId != null && storyId !== focus.storyId)
		|| (pov != null && pov !== 'primary') || (completion != null && (completion as {state?:unknown}).state !== 'committed')) return false;
	if (branchIds != null && (!Array.isArray(branchIds) || branchIds.some(id =>
		id !== 'primary' && id !== 'main' && (!focus.branchId || id !== focus.branchId)))) return false;
	if (startPosition != null || endPosition != null) {
		if (typeof startPosition !== 'number' || typeof endPosition !== 'number'
			|| !Number.isSafeInteger(startPosition) || !Number.isSafeInteger(endPosition)
			|| startPosition < 0 || position < startPosition || position > endPosition || endPosition > focus.position) return false;
	}
	return !originalMetadata || chapterScope(originalMetadata as Record<string, unknown>, focus, position);
}

function chapterSentences(row: Chapter) {
	// Do not search titles, metadata, NPC notes or open plans for keywords.
	const fields = [row.sceneOutcome, ...row.irreversibleChanges, ...row.promisesDebtsOaths,
		...row.discoveredClues, ...row.relationshipChanges, ...row.factionChanges];
	return new Set(fields.filter(text => typeof text === 'string').flatMap(sourceSentences));
}

/** A chapter confirms an exact, already authorized quotation. It cannot grant
 * awareness or supply adjacent prose, even when several speakers share a page. */
export function authorizedHistory(ctx: Context, graph: ReturnType<typeof buildSceneGraph>,
	focus: SceneFocus, actorId: string): AuthorizedHistory[] {
	if (!eligibleActor(focus, actorId) || ctx.scenePov || ctx.sceneActorId || !ctx.chapters.length
		|| ctx.story.id !== focus.storyId || ctx.story.serverVersion !== focus.revision
		|| (focus.turn != null && ctx.story.currentTurn !== focus.turn)) return [];
	const scope = withRetractions({ ...focus, retractedSourceIds: [...focus.retractedSourceIds ?? [], ...ctx.retractedSourceIds ?? []] }, ctx.events ?? []);
	if (!ctx.entities.some(row => row.id === actorId && row.type === 'character'
		&& visibleEntity(row, scope.storyId, scope.revision, scope))) return [];
	const retired = new Set(scope.retractedSourceIds);
	const entries = new Map(ctx.recentEntries.filter(row => visibleSource(row,scope)).map(row => [row.id, row]));
	const events = new Map(ctx.events?.filter(row => row.status === 'committed' && visibleSource(row,scope)).map(row => [row.id,row]));
	const byEntry = new Map<string, SceneLink[]>();
	for (const link of graph.links) {
		const {evidence, text} = link;
		if (link.storyId !== scope.storyId || link.recordedRevision > scope.revision || link.status === 'revoked'
			|| link.fromPosition > scope.position || (link.untilPosition != null && link.untilPosition <= scope.position)
			|| !link.audienceIds.includes(actorId) || !focus.addressed.every(id => link.audienceIds.includes(id))
			|| retired.has(link.id) || retired.has(evidence.id) || evidence.kind === 'belief' || evidence.kind === 'author'
			|| !text.trim() || text.length > 360 || /[\r\n]/.test(text)) continue;
		const entry = entries.get(evidence.entryId);
		if (!entry || entry.type !== 'narration' || entry.position > link.fromPosition
			|| entry.serverVersion > link.recordedRevision || entry.content.slice(evidence.start,evidence.end) !== text) continue;
		if (entry.parentId) {
			const parent = entries.get(entry.parentId);
			if (!parent || parent.type !== 'user_action' || parent.position >= entry.position) continue;
		}
		if (evidence.kind === 'event') {
			const event = events.get(evidence.id);
			if (!event || event.serverVersion > link.recordedRevision || !event.sourceEntryIds.includes(entry.id)) continue;
		}
		const existing = byEntry.get(entry.id) ?? [];
		existing.push(link);
		byEntry.set(entry.id, existing);
	}

	const matches: AuthorizedHistory[] = [];
	for (const chapter of ctx.chapters) {
		if (!visibleSource(chapter, scope) || !Number.isSafeInteger(chapter.number) || chapter.number <= 0) continue;
		// Without a reliable range, all sources must be in the verified snapshot.
		if (chapter.metadata.endPosition == null && !chapter.sourceEntryIds.every(id => entries.has(id))) continue;
		const links = chapter.sourceEntryIds.flatMap(id => byEntry.get(id) ?? []);
		if (!links.length) continue;
		const sentences = chapterSentences(chapter);
		for (const link of links) {
			const { entryId, id: sourceId, kind } = link.evidence;
			const entry = entries.get(entryId)!;
			if (!sentences.has(link.text) || chapter.serverVersion < entry.serverVersion
				|| !chapterScope(chapter.metadata, focus, entry.position)
				|| (kind === 'event' && chapter.sourceEventIds.length && !chapter.sourceEventIds.includes(sourceId))) continue;
			const sourceIds = [...new Set([chapter.id, link.id, sourceId, entryId, ...(entry.parentId ? [entry.parentId] : [])])];
			const {storyId, revision, position, turn, branchId} = focus;
			const handle = JSON.stringify([storyId, revision, position, turn, branchId, actorId, sourceIds, link.text]);
			const id = 'history_' + createHash('sha256').update(handle).digest('hex').slice(0, 32);
			matches.push({id, actorId, storyId, revision, position, turn, branchId, chapterNumber:chapter.number,
				entryId, sourcePosition:entry.position, text:link.text, sourceIds, recipients:[...focus.addressed]});
		}
	}
	const seen = new Set<string>();
	return matches.sort((a,b) => b.sourcePosition - a.sourcePosition || a.chapterNumber - b.chapterNumber || a.id.localeCompare(b.id))
		.filter(row => {
			const key = JSON.stringify([row.entryId,row.text]);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
}
