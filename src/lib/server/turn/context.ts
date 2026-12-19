import { and, asc, desc, eq, getTableColumns, inArray, ne, or, sql } from 'drizzle-orm';
import { isNarrativeTimelineEvent } from '$lib/server/events/timeline';
import { getDb } from '$lib/server/db/client';
import { englishTsQuery } from '$lib/server/db/textSearch';
import type { GmTimelineBrief } from '$lib/contracts/memory';
import type { SceneCheckpoint } from '$lib/contracts/sceneCheckpoint';
import { loadSceneCheckpoint } from '$lib/server/memory/sceneCheckpoint';
import { loadLocationLore } from '$lib/server/memory/locationLore';
import type { LocationLoreContext } from '$lib/contracts/locationLore';
import { isOpenParallelPov, isParallelPovEntry, latestNarrationForPov, parseParallelPovCommand, type ParallelPovRequest } from '$lib/services/ai/context/parallelPov';
import { isNarrativeCommandInput, isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import { loadHistoryRetractions, RECENT_CHAPTERS } from './chapterEvidence';
import { loadPovEvidence, loadPovReferences } from './povEvidence';
import { plannedChapterWindowEnd } from '$lib/services/chapterCadence';
import { containsSceneActorMention } from '$lib/services/ai/context/sceneActorMention';
import { characterAliases, selectRelevantCharacters } from '$lib/utils/characterState';
import { sceneEvidenceExcerpt } from '$lib/utils/sceneEvidence';
import { memoryQueryTokens, normalizeLookup } from '$lib/server/memory/ranking';
import { recallNamePhrases } from '$lib/server/memory/retrieval';
import { selectProtagonistEntity } from './promptPacket';
import { pendingTimeSkip, TIME_SKIP_PROPOSERS, type PendingTimeSkip } from './timeSkip';
import {
	agreements,
	arcs,
	chapters,
	entities,
	factions,
	factionGoals,
	factionMemberships,
	factionProjects,
	factionResources,
	facts,
	npcBeliefs,
	patchProposals,
	relationships,
	sagas,
	stories,
	storyEntries,
	storyEvents,
	storyThreads,
	continuityWarnings,
	entityAliases,
	worldTimeChanges,
} from '$lib/server/db/schema';

export const NARRATOR_RECENT_ENTRY_LIMIT = 200;
export const TURN_CONTEXT_ENTITY_LIMIT = 1000;
export const TURN_CONTEXT_AGREEMENT_LIMIT = 80;

export interface TurnContext {
	story: typeof stories.$inferSelect;
	recentEntries: Array<typeof storyEntries.$inferSelect>;
	recentControlEntries?: Array<typeof storyEntries.$inferSelect>;
	sceneCheckpoint?: SceneCheckpoint | null;
	/** End of the last complete 20-turn chapter window, committed or still being summarized. The GM
	 * dialogue restarts after it, so a late or failing chapter cannot grow the transcript without bound. */
	plannedChapterEnd?: number;
	locationLore?: LocationLoreContext;
	scenePov?: ParallelPovRequest | null;
	/** Canonical actor for a cutaway, only when the request resolves unambiguously. */
	sceneActorId?: string;
	sceneLocationId?: string | null;
	entities: Array<typeof entities.$inferSelect>;
	factions: Array<typeof factions.$inferSelect>;
	factionMemberships: Array<typeof factionMemberships.$inferSelect>;
	factionResources: Array<typeof factionResources.$inferSelect>;
	factionGoals: Array<typeof factionGoals.$inferSelect>;
	factionProjects: Array<typeof factionProjects.$inferSelect>;
	agreements: Array<typeof agreements.$inferSelect>;
	relationships?: Array<typeof relationships.$inferSelect>;
	linkedNames?: Array<{ id: string; name: string }>;
	threads: Array<typeof storyThreads.$inferSelect>;
	events: Array<typeof storyEvents.$inferSelect>;
	beliefs: Array<typeof npcBeliefs.$inferSelect>;
	facts: Array<typeof facts.$inferSelect>;
	patchProposals: Array<typeof patchProposals.$inferSelect>;
	continuityWarnings: Array<typeof continuityWarnings.$inferSelect>;
	chapters: Array<typeof chapters.$inferSelect>;
	/** Compact loads hydrate historical candidates after current-scene recall. */
	chapterFocus?: string[];
	retractedSourceIds?: string[];
	povEvidence?: string[];
	povReferences?: Array<{ id: string; name: string }>;
	earlierChapters?: Array<{ id: string; number: number; excluded: boolean }>;
	arcs: Array<typeof arcs.$inferSelect>;
	sagas: Array<typeof sagas.$inferSelect>;
	gmBrief: GmTimelineBrief | null;
	/** A World Chronicle clock advance no narration has followed yet (see timeSkip.ts); the narrator reopens after the gap. */
	timeSkip?: PendingTimeSkip | null;
	/** Durable boundary for primary dialogue, independent of the pending notice. */
	sceneAfter?: string;
	/** Set when an earlier turn's gameplay state is still pending or failed (see unsettledStateNotice). */
	gameplayNotice?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function filterNarrativeContextEntries(
	entryRows: Array<typeof storyEntries.$inferSelect>,
): Array<typeof storyEntries.$inferSelect> {
	const nonCanonUserIds = new Set<string>();
	for (const entry of entryRows) {
		if (entry.type !== 'user_action') continue;
		const metadata = asRecord(entry.metadata);
		if (metadata.nonCanon === true || metadata.actionType === 'ooc' || isNarrativeControlInput(entry.content)) {
			nonCanonUserIds.add(entry.id);
		}
	}
	return entryRows.filter((entry) => {
		const metadata = asRecord(entry.metadata);
		if (metadata.nonCanon === true || metadata.actionType === 'ooc') return false;
		if (entry.type === 'user_action') return !nonCanonUserIds.has(entry.id) && !isNarrativeCommandInput(entry.content);
		if (entry.type === 'narration' && entry.parentId && nonCanonUserIds.has(entry.parentId)) return false;
		return true;
	});
}

// Older imports can carry the viewpoint on the command alone. Attach it
// to the in-memory narration before dropping commands from the dialogue.
function compactNarrativeEntries(entries: TurnContext['recentEntries'], raw: TurnContext['recentEntries']) {
	const parents = new Map(raw.filter(row => row.type === 'user_action').map(row => [row.id, row]));
	return entries.filter(row => isNarrativeTimelineEvent({ status: 'committed', metadata: row.metadata ?? {} }))
		.map(row => {
			if (row.type !== 'narration' || !row.parentId || row.metadata?.parallelPov) return row;
			const parent = parents.get(row.parentId);
			if (!parent || !isParallelPovEntry(parent)) return row;
			const parallelPov = parent.metadata?.parallelPov ?? parseParallelPovCommand(parent.content);
			return { ...row, metadata: { ...row.metadata, narrativeMode: 'parallel_pov', parallelPov } };
		});
}

function viewpointActorName(request: ParallelPovRequest, entries: TurnContext['recentEntries']) {
	if (!isOpenParallelPov(request)) return request.character;
	if (!request.direction?.startsWith('continue the latest parallel POV')) return '';
	for (const row of [...entries].reverse()) {
		if (row.type !== 'narration' || !isParallelPovEntry(row)) continue;
		const prior = asRecord(row.metadata?.parallelPov);
		if (typeof prior.character !== 'string') break;
		if (!isOpenParallelPov({ character: prior.character })) return prior.character;
		if (typeof prior.direction !== 'string' || !prior.direction.startsWith('continue the latest parallel POV')) break;
	}
	return '';
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

export function attachEntityAliases(
	entityRows: Array<typeof entities.$inferSelect>,
	aliasRows: Array<typeof entityAliases.$inferSelect>,
): Array<typeof entities.$inferSelect> {
	const aliasesByEntity = new Map<string, string[]>();
	for (const row of aliasRows) {
		const list = aliasesByEntity.get(row.entityId) ?? [];
		list.push(row.alias);
		aliasesByEntity.set(row.entityId, list);
	}
	return entityRows.map((entity) => {
		const aliases = aliasesByEntity.get(entity.id);
		if (!aliases?.length) return entity;
		const state = asRecord(entity.state);
		return {
			...entity,
			state: {
				...state,
				aliases: [...new Set([...asStringArray(state.aliases), ...aliases])],
			},
		};
	});
}

/** Item records for the classifier's gameplay state: held stacks first, then the rest (bounded). */
export async function loadGameplayItems(storyId: string): Promise<Array<typeof entities.$inferSelect>> {
	return getDb().select().from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'item'), ne(entities.status, 'deleted')))
		.orderBy(desc(sql`case when ${entities.state}->>'ownerId' is not null or ${entities.state}->>'inInventory' = 'true' then 1 else 0 end`), desc(entities.updatedAt))
		.limit(300);
}

export async function loadClassifierAgreements(storyId: string, text: string): Promise<Array<typeof agreements.$inferSelect>> {
	const tokens = memoryQueryTokens(text);
	const matches = tokens.length ? sql`to_tsvector('english', ${agreements.terms} || ' ' || ${agreements.parties}::text)
		@@ ${englishTsQuery(tokens.join(' | '))}` : sql`false`;
	return getDb().select().from(agreements).where(and(eq(agreements.storyId, storyId), sql`${agreements.status} != 'deleted'`))
		.orderBy(desc(sql`case when ${matches} then 1 else 0 end`), desc(agreements.updatedAt), asc(agreements.id)).limit(40);
}

export async function loadCanonicalCharacters(storyId: string): Promise<Array<typeof entities.$inferSelect>> {
	const db = getDb();
	const [rows, aliases] = await Promise.all([
		db.select().from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'character'))).orderBy(desc(entities.updatedAt)),
		db.select().from(entityAliases).where(eq(entityAliases.storyId, storyId)),
	]);
	return attachEntityAliases(rows.filter(row => row.status !== 'deleted' && !(asRecord(row.metadata).mergedInto)), aliases);
}

export async function loadClassifierLocations(storyId: string): Promise<Array<{ id: string; name: string }>> {
	return getDb().select({ id: entities.id, name: entities.name }).from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.type, 'location'), eq(entities.status, 'active'))).orderBy(asc(entities.id));
}

export async function loadClassifierFactions(storyId: string): Promise<Array<{ id: string; name: string }>> {
	return getDb().select({ id: factions.id, name: factions.name }).from(factions)
		.where(eq(factions.storyId, storyId)).orderBy(asc(factions.id));
}

export async function loadTurnContext(storyId: string, presentNpcIds: string[] = [], sceneEntityIds: string[] = [], actionText = '', compact = false): Promise<TurnContext> {
	const db = getDb();
	const [story] = await db.select().from(stories).where(eq(stories.id, storyId)).limit(1);
	if (!story) throw new Error(`Story not found: ${storyId}`);
	const playerId = compact && typeof story.settings?.playerEntityId === 'string' ? story.settings.playerEntityId : '';
	const requestedEntityIds = [...new Set([...presentNpcIds, ...sceneEntityIds, playerId, story.currentLocationId ?? ''].map((id) => id.trim()).filter((id) => id.length > 0))];

	const [
		recentEntriesTail,
		entityRows,
		requestedEntityRows,
		factionRows,
		factionMembershipRows,
		factionResourceRows,
		factionGoalRows,
		factionProjectRows,
		threadRows,
		eventRows,
		retractedSourceIds,
		chapterRows,
		arcRows,
		sagaRows,
		aliasRows,
		clockChangeRows,
	] = await Promise.all([
		// Never hydrate old request traces, model timing arrays or audit receipts
		// into the context window. Preserve filtering, branch and mechanics metadata.
		db.select({ ...getTableColumns(storyEntries), ...(compact ? {
			metadata: sql<Record<string, unknown> | null>`${storyEntries.metadata}
				- array['contextReceipt','gmTurnReceipt','generationTimings','performance','wikiContextCitations']::text[]`,
		} : {}) }).from(storyEntries).where(and(
			eq(storyEntries.storyId, storyId),
			inArray(storyEntries.type, ['user_action', 'narration']),
		)).orderBy(desc(storyEntries.position)).limit(NARRATOR_RECENT_ENTRY_LIMIT),
		db.select().from(entities).where(eq(entities.storyId, storyId)).orderBy(desc(entities.updatedAt)).limit(TURN_CONTEXT_ENTITY_LIMIT),
		requestedEntityIds.length
			? db.select().from(entities).where(and(eq(entities.storyId, storyId), inArray(entities.id, requestedEntityIds))).limit(requestedEntityIds.length)
			: Promise.resolve([] as Array<typeof entities.$inferSelect>),
		// Rank factions against the scene in prompt assembly, not an arbitrary
		// database page. The rendered faction count and fields remain bounded.
		db.select().from(factions).where(eq(factions.storyId, storyId)).orderBy(asc(factions.id)),
		db.select().from(factionMemberships).where(and(eq(factionMemberships.storyId, storyId), ne(factionMemberships.status, 'archived'))).orderBy(asc(factionMemberships.id)),
		db.select().from(factionResources).where(eq(factionResources.storyId, storyId)).orderBy(asc(factionResources.id)),
		db.select().from(factionGoals).where(eq(factionGoals.storyId, storyId)).orderBy(asc(factionGoals.id)),
		db.select().from(factionProjects).where(eq(factionProjects.storyId, storyId)).orderBy(asc(factionProjects.id)),
		db.select().from(storyThreads).where(and(eq(storyThreads.storyId, storyId), inArray(storyThreads.status, ['open', 'imminent', 'stalled']))).limit(80),
		db.select().from(storyEvents).where(eq(storyEvents.storyId, storyId)).orderBy(desc(storyEvents.updatedAt)).limit(80),
		compact ? loadHistoryRetractions(storyId, story.currentTurn) : Promise.resolve([]),
		compact
			? db.select().from(chapters).where(eq(chapters.storyId, storyId)).orderBy(desc(chapters.number)).limit(RECENT_CHAPTERS).then(rows => rows.reverse())
			: db.select().from(chapters).where(eq(chapters.storyId, storyId)).orderBy(asc(chapters.number)),
		db.select().from(arcs).where(eq(arcs.storyId, storyId)).orderBy(asc(arcs.number)),
		db.select().from(sagas).where(eq(sagas.storyId, storyId)).orderBy(asc(sagas.number)),
		db.select().from(entityAliases).where(eq(entityAliases.storyId, storyId)).limit(500),
		db.select().from(worldTimeChanges).where(and(eq(worldTimeChanges.storyId, storyId), eq(worldTimeChanges.branch, 'primary'),
			eq(worldTimeChanges.status, 'applied'), sql`${worldTimeChanges.appliedMinutes} > 0`,
			inArray(worldTimeChanges.proposer, [...TIME_SKIP_PROPOSERS]))).orderBy(desc(worldTimeChanges.createdAt)).limit(12),
	]);

	// The initial bounded read is only an optimization. It must not become a
	// sliding prompt window while the current chapter is still being written.
	const lastChapterEnd = chapterRows.at(-1)?.metadata?.endPosition;
	const tailCoversChapter = typeof lastChapterEnd === 'number'
		&& (recentEntriesTail.at(-1)?.position ?? Infinity) < lastChapterEnd - 4;
	// Compact mode needs a short dialogue bridge, even when chapter writing
	// fell behind. A partial tail cannot establish a new chapter boundary.
	const partialTail = recentEntriesTail.length >= NARRATOR_RECENT_ENTRY_LIMIT && !tailCoversChapter;
	const recentEntriesDesc = !compact && partialTail
		? await db.select().from(storyEntries).where(and(eq(storyEntries.storyId, storyId),
			inArray(storyEntries.type, ['user_action', 'narration']))).orderBy(desc(storyEntries.position))
		: recentEntriesTail;
	// The recent list is only a fast path. Older named records, aliases and
	// the local ruling faction may fall outside it in large imported worlds.
	const crowded = compact && entityRows.length >= TURN_CONTEXT_ENTITY_LIMIT;
	if (crowded) {
		const latest = latestNarrationForPov(filterNarrativeContextEntries([...recentEntriesDesc].reverse()), parseParallelPovCommand(actionText), recentEntriesDesc);
		const phrases = [...new Set([...recallNamePhrases(actionText), ...recallNamePhrases(sceneEvidenceExcerpt(latest?.content ?? '', 900))])];
		const labels = sql`array(select jsonb_array_elements_text(${JSON.stringify(phrases)}::jsonb))`;
		const aliases = await db.select().from(entityAliases).where(and(eq(entityAliases.storyId, storyId),
			sql`${entityAliases.normalizedAlias} = any(${labels})`)).limit(96);
		aliasRows.push(...aliases);
		const localIds = factionRows.filter(row => story.currentLocationId && row.territoryIds.includes(story.currentLocationId))
			.map(row => row.entityId).filter((id): id is string => Boolean(id)).slice(0, 64);
		const missing = await db.select().from(entities).where(and(
			eq(entities.storyId, storyId), eq(entities.status, 'active'), inArray(entities.visibility, ['public', 'player_known']),
			or(inArray(entities.id, [...localIds, ...aliases.map(row => row.entityId)]),
				sql`trim(regexp_replace(lower(${entities.name}), '[^a-z0-9]+', ' ', 'g')) = any(${labels})`,
				!playerId ? sql`${entities.type}='character' and (${entities.state}->>'relationship'='self' or ${entities.state}->>'isProtagonist'='true')` : undefined),
		)).orderBy(desc(entities.updatedAt), asc(entities.id)).limit(128);
		const recentIds = new Set(entityRows.map(row => row.id));
		entityRows.push(...missing.filter(row => !recentIds.has(row.id)));
	}
	const requestedEntityById = new Map(requestedEntityRows.map((entity) => [entity.id, entity]));
	const broadEntityById = new Map(entityRows.map((entity) => [entity.id, entity]));
	const mergedEntityRows = [
		...requestedEntityIds.map((entityId) => requestedEntityById.get(entityId) ?? broadEntityById.get(entityId)).filter((entity): entity is typeof entities.$inferSelect => Boolean(entity)),
		...entityRows.filter((entity) => !requestedEntityIds.includes(entity.id)),
	];
	const requestedSet = new Set(requestedEntityIds);
	const canonicalEntities = attachEntityAliases(compact ? mergedEntityRows.filter(row => row.status !== 'deleted') : mergedEntityRows, aliasRows);
	const narrativeEntries = filterNarrativeContextEntries([...recentEntriesDesc].reverse());
	const retired = new Set(retractedSourceIds);
	const sceneAfter = clockChangeRows[0]?.createdAt;
	const primaryCutoff = compact && sceneAfter && !parseParallelPovCommand(actionText) ? Date.parse(sceneAfter) : undefined;
	const eligibleEntries = compact ? compactNarrativeEntries(narrativeEntries, recentEntriesDesc)
		.filter(row => !retired.has(row.id) && !(row.parentId && retired.has(row.parentId))) : narrativeEntries;
	// A primary narration closes earlier gaps even when a newer skip excludes it from dialogue.
	const recentEntries = primaryCutoff === undefined ? eligibleEntries
		: eligibleEntries.filter(row => Date.parse(row.createdAt) > primaryCutoff);
	// Plan the pending chapter windows from the raw rows the chapter job reads, before /pov filtering.
	const lastChapterSourceIds = new Set(chapterRows.at(-1)?.sourceEntryIds ?? []);
	const committedChapterEnd = recentEntriesDesc.reduce((end, entry) => lastChapterSourceIds.has(entry.id) ? Math.max(end, entry.position) : end,
		typeof lastChapterEnd === 'number' && Number.isFinite(lastChapterEnd) ? lastChapterEnd : -1);
	// Like the job's loader, an earlier action already in any chapter is not pulled into a later window.
	const chapteredIds = chapterRows.flatMap(chapter => chapter.sourceEntryIds ?? []);
	const plannedChapterEnd = compact && partialTail ? committedChapterEnd : plannedChapterWindowEnd([...recentEntriesDesc].reverse(), committedChapterEnd, chapteredIds);
	const latestPosition = recentEntriesDesc[0]?.position ?? 0;
	const recentControlEntries = [...recentEntriesDesc].reverse().filter(entry => entry.type === 'user_action'
		&& entry.position >= latestPosition - 60
		&& (asRecord(entry.metadata).nonCanon === true || asRecord(entry.metadata).actionType === 'ooc'
			|| isNarrativeControlInput(entry.content) || isNarrativeCommandInput(entry.content))).slice(-12);
	const scenePov = parseParallelPovCommand(actionText);
	let sceneLocationId = story.currentLocationId;
	let sceneActorId: string | undefined;
	if (scenePov) {
		const name = normalizeLookup(compact ? viewpointActorName(scenePov, recentEntries) : scenePov.character);
		const actors = canonicalEntities.filter(entity => entity.type === 'character' && (!compact
			|| (name && entity.status === 'active' && !entity.metadata?.mergedInto && entity.visibility !== 'secret'))
			&& [entity.id, entity.name, ...characterAliases(entity)].some(label => normalizeLookup(label) === name));
		if (actors.length === 1) sceneActorId = actors[0].id;
		const state = actors.length === 1 ? asRecord(actors[0].state) : {};
		const reference = String(state.currentLocationId ?? state.currentLocation ?? state.current_location ?? '');
		const locations = canonicalEntities.filter(entity => entity.type === 'location' && (entity.id === reference || normalizeLookup(entity.name) === normalizeLookup(reference)));
		sceneLocationId = locations.length === 1 ? locations[0].id : null;
	}
	const scene = sceneEvidenceExcerpt(latestNarrationForPov(recentEntries, scenePov, recentEntriesDesc)?.content ?? '', 6000);
	// Browser cast hints can lag a scene transition. Load beliefs for actors the
	// server can see in canon or narration before the prompt selects its cast.
	const narratedActorIds = new Set<string>();
	const addressedActorIds = new Set<string>();
	const normalizedAction = ` ${normalizeLookup(actionText)} `;
	const beliefActors = canonicalEntities.filter((entity) => {
		if (entity.type !== 'character' || entity.status === 'deleted' || asRecord(entity.metadata).mergedInto) return false;
		const state = asRecord(entity.state);
		if ([entity.name, ...characterAliases(entity)].some((name) => containsSceneActorMention(scene, name))) narratedActorIds.add(entity.id);
		if ([entity.name, ...characterAliases(entity)].some((name) => {
			const normalizedName = normalizeLookup(name);
			return normalizedName.length >= 3 && normalizedAction.includes(` ${normalizedName} `);
		})) addressedActorIds.add(entity.id);
		return requestedSet.has(entity.id) || state.present === true || state.isPresent === true
			|| narratedActorIds.has(entity.id) || addressedActorIds.has(entity.id);
	});
	const beliefActorIds = selectRelevantCharacters(beliefActors, [scene, actionText], beliefActors.length, [...requestedSet])
		.sort((a, b) => Number(addressedActorIds.has(b.id)) - Number(addressedActorIds.has(a.id))
			|| Number(narratedActorIds.has(b.id)) - Number(narratedActorIds.has(a.id)))
		.slice(0, 32).map((entity) => entity.id);
	const protagonistId = selectProtagonistEntity(canonicalEntities)?.id;
	const sceneParties = [...new Set(canonicalEntities.filter((entity) => entity.id !== protagonistId
		&& entity.status !== 'deleted' && !asRecord(entity.metadata).mergedInto
		&& (beliefActorIds.includes(entity.id) || requestedSet.has(entity.id)
			|| [entity.name, ...characterAliases(entity)].some((name) => containsSceneActorMention(actionText, name))))
		.flatMap((entity) => [entity.id, entity.name, ...characterAliases(entity)]).map(normalizeLookup).filter(Boolean))];
	const actionTokens = memoryQueryTokens(actionText);
	const partyScore = sceneParties.length ? sql`case when exists (
		select 1 from jsonb_array_elements_text(${agreements.parties}) as party
		where trim(regexp_replace(lower(party), '[^a-z0-9]+', ' ', 'g')) in (${sql.join(sceneParties.map((party) => sql`${party}`), sql`, `)})
	) then 8 else 0 end` : sql`0`;
	const actionScore = actionTokens.length ? sql`least(6, (
		select count(*) from unnest(array[${sql.join(actionTokens.map((token) => sql`${token}`), sql`, `)}]::text[]) as token
		where to_tsvector('english', ${agreements.terms} || ' ' || ${agreements.parties}::text) @@ ${englishTsQuery(sql`token`, 'plain')}
	))` : sql`0`;
	const dueScore = sql`case when exists (
		select 1 from ${storyEvents} where ${storyEvents.storyId} = ${storyId}
		and ${agreements.sourceEventIds} ? ${storyEvents.id}
		and (${storyEvents.status} = 'due' or (${storyEvents.status} = 'scheduled' and ${storyEvents.scheduledTurn} <= ${story.currentTurn}))
	) then 4 else 0 end`;
	// Rank against scene identities, action and due events before the bounded
	// fetch, so an old promise survives a roster of newer unrelated agreements.
	const focusIds = [...new Set([...addressedActorIds, ...narratedActorIds, ...beliefActorIds,
		...(protagonistId ? [protagonistId] : []), ...(sceneLocationId ? [sceneLocationId] : [])])].slice(0, 36);
	const [beliefRows, agreementRows, relationshipRows, locationLore, sceneCheckpoint, carriedRows] = await Promise.all([
		beliefActorIds.length
			? db.select().from(npcBeliefs).where(and(eq(npcBeliefs.storyId, storyId), inArray(npcBeliefs.believerEntityId, beliefActorIds))).orderBy(desc(npcBeliefs.updatedAt)).limit(120)
			: Promise.resolve([]),
		db.select().from(agreements).where(and(eq(agreements.storyId, storyId), inArray(agreements.status, ['active', 'contested'])))
			.orderBy(desc(sql`(${partyScore} + ${actionScore} + ${dueScore})`), desc(agreements.updatedAt), asc(agreements.id))
			.limit(TURN_CONTEXT_AGREEMENT_LIMIT),
		// Traverse a single indexed hop in this story. Edges are evidence for the
		// narrator only, never permission for an actor to see another actor's memory.
		compact && !scenePov && focusIds.length ? db.select().from(relationships).where(and(
			eq(relationships.storyId, storyId),
			or(inArray(relationships.sourceEntityId, focusIds), inArray(relationships.targetEntityId, focusIds)),
			sql`${relationships.type} not in ('owns', 'located-in')`,
		)).orderBy(desc(and(inArray(relationships.sourceEntityId, focusIds), inArray(relationships.targetEntityId, focusIds))!),
			desc(relationships.updatedAt), asc(relationships.id)).limit(48) : Promise.resolve([]),
		loadLocationLore({ storyId, locationId: sceneLocationId, atTurn: story.currentTurn, db }),
		loadSceneCheckpoint(story, recentEntries).catch(() => null),
		crowded && !scenePov && focusIds.length ? db.select().from(entities).where(and(
			eq(entities.storyId, storyId), eq(entities.type, 'item'), eq(entities.status, 'active'),
			or(inArray(sql<string>`${entities.state}->>'ownerId'`, focusIds), sql`${entities.state}->>'inInventory' = 'true'`,
				sql`${entities.state}->>'location' = 'inventory' or ${entities.state}->>'currentLocation' = 'inventory'`),
		)).orderBy(desc(entities.updatedAt), asc(entities.id)).limit(300) : Promise.resolve([]),
	]);
	const visibleIds = new Set(canonicalEntities.map(row => row.id));
	for (const row of carriedRows) if (!visibleIds.has(row.id)) canonicalEntities.push(row);
	// A link to someone off stage may need their name, never their entire
	// personality, inventory or a presence flag from an older scene.
	const missingLinks = [...new Set(relationshipRows.flatMap(row => [row.sourceEntityId, row.targetEntityId]))]
		.filter(id => !visibleIds.has(id));
	const linkedNames = missingLinks.length ? await db.select({ id: entities.id, name: entities.name }).from(entities)
		.where(and(eq(entities.storyId, storyId), inArray(entities.id, missingLinks),
			eq(entities.status, 'active'), inArray(entities.visibility, ['public', 'player_known']),
			sql`${entities.metadata}->>'mergedInto' is null`)) : [];
	const povReferences = crowded && sceneActorId
		? await loadPovReferences(storyId, canonicalEntities.find(row => row.id === sceneActorId)!) : [];
	return {
		story,
		recentEntries,
		recentControlEntries,
		plannedChapterEnd,
		scenePov,
		sceneLocationId,
		locationLore,
		sceneCheckpoint: sceneCheckpoint?.sceneAfter !== sceneAfter || sceneCheckpoint?.sourceEntryIds.some(id => retired.has(id))
			? null : sceneCheckpoint,
		...(compact ? { sceneActorId, relationships: relationshipRows, linkedNames, chapterFocus: focusIds, retractedSourceIds,
			povReferences, povEvidence: sceneActorId ? await loadPovEvidence(story, canonicalEntities, sceneActorId, retired, recentEntriesDesc, eventRows, povReferences) : [] } : {}),
		entities: canonicalEntities,
		factions: factionRows,
		factionMemberships: factionMembershipRows,
		factionResources: factionResourceRows,
		factionGoals: factionGoalRows,
		factionProjects: factionProjectRows,
		agreements: agreementRows,
		threads: threadRows,
		events: eventRows,
		beliefs: beliefRows,
		// ponytail: repair/audit tables stay out of normal narration; repair tools load them directly.
		facts: [],
		patchProposals: [],
		continuityWarnings: [],
		chapters: chapterRows,
		arcs: arcRows,
		sagas: sagaRows,
		gmBrief: null,
		sceneAfter,
		timeSkip: pendingTimeSkip(clockChangeRows, eligibleEntries),
	};
}
