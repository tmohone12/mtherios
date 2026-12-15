import { and, desc, eq, ilike, inArray, ne, not, or, sql, type SQLWrapper } from 'drizzle-orm';
import { agreements, memoryNodes, entityAliases, entities, factions, npcBeliefs, stories, storyEntries, storyEvents } from '$lib/server/db/schema';
import { isCurrentAgreement } from '$lib/contracts/agreements';
import { getDb } from '$lib/server/db/client';
import { recallColumns } from '$lib/server/db/recallColumns';
import { englishTsQuery } from '$lib/server/db/textSearch';
import { isNarrativeTimelineEvent, storyEventNarrativeCanonCondition } from '$lib/server/events/timeline';
import { isWorldSimEligibleFaction } from '$lib/services/ai/context/factionEligibility';
import {
	memoryRetrieveRequestSchema,
	retrievedMemoryPacketSchema,
	type MemoryNode,
	type MemoryRetrieveRequest,
	type RetrievedMemoryPacket,
} from '$lib/contracts/memory';
import {
	embedMemoryText,
	memoryEmbeddingConfig,
	validateMemoryEmbeddingVector,
} from '$lib/server/memory/embeddings';
import { isNarrativeCommandInput, NARRATIVE_COMMAND_PATTERN, NARRATIVE_CONTROL_PREFIX_PATTERN } from '$lib/services/ai/context/controlInput';
import { activeMemoryCandidates, buildMemoryPacket, isOocControlText, isUnsafeDurableMemory, lookupMentioned, MEMORY_REVISION_KEYS, MEMORY_SUPERSESSION_KEYS, memoryQueryTokens, normalizeLookup, relevantMemoryExcerpt, storyTurn } from './ranking';
import { retrieveMemorySource } from './retrievalSource';
import { currentServerProviderHooks, type ServerProviderRequestHooks } from '$lib/server/turn/provider';

type MemoryNodeRow = Omit<typeof memoryNodes.$inferSelect, 'embedding'>;

type NpcBeliefRow = typeof npcBeliefs.$inferSelect;
type StoryEventRow = typeof storyEvents.$inferSelect;
type TranscriptEntryRow = Pick<typeof storyEntries.$inferSelect, 'id' | 'storyId' | 'type' | 'content' | 'position' | 'createdAt' | 'updatedAt'> & {
	parentId?: string | null;
	metadata?: Record<string, unknown> | null;
	matchedQueryTokens?: string[];
};
type EntityLookup = { entityId: string; label: string };

const TRANSCRIPT_RECALL_ENTRY_LIMIT = 200;
const TRANSCRIPT_SEARCH_LIMIT = 80;
const TRANSCRIPT_EXCERPT_CHAR_LIMIT = 1_400;
const GENERATED_FACTION_MEMORY_SOURCE_TYPES = new Set([
	'terminal_faction_pressure_job',
	'terminal_world_sim_tick',
	'terminal_world_sim_signal',
]);
const REVISION_QUERY_PATTERN = /\b(?:after|before|earlier|old|previous|current|replaced|replace|correction|corrected|withdrawn|instead|now|valid)\b/i;

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function toMemoryNode(row: MemoryNodeRow): MemoryNode {
	return {
		id: row.id,
		storyId: row.storyId,
		type: row.type as MemoryNode['type'],
		title: row.title,
		content: row.content,
		summary: row.summary ?? null,
		keywords: asStringArray(row.keywords),
		entityIds: asStringArray(row.entityIds),
		factionIds: asStringArray(row.factionIds),
		threadIds: asStringArray(row.threadIds),
		locationId: row.locationId ?? null,
		visibility: row.visibility as MemoryNode['visibility'],
		importance: row.importance,
		sourceEntryIds: asStringArray(row.sourceEntryIds),
		sourceEventIds: asStringArray(row.sourceEventIds),
		sourcePatchIds: asStringArray(row.sourcePatchIds),
		metadata: row.metadata,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function beliefToMemoryNode(row: NpcBeliefRow): MemoryNode {
	return {
		id: row.id,
		storyId: row.storyId,
		type: 'npc_belief',
		title: 'NPC belief',
		content: row.belief,
		summary: row.belief,
		keywords: [],
		entityIds: [row.believerEntityId, row.subjectEntityId].filter((id): id is string => Boolean(id)),
		factionIds: [],
		threadIds: [],
		locationId: null,
		visibility: row.visibility as MemoryNode['visibility'],
		importance: row.confidence,
		sourceEntryIds: asStringArray(row.sourceEntryIds),
		sourceEventIds: [...asStringArray(row.sourceEventIds), ...asStringArray(row.evidenceEventIds)],
		sourcePatchIds: asStringArray(row.sourcePatchIds),
		metadata: { believerEntityId: row.believerEntityId, confidence: row.confidence },
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function agreementToMemoryNode(row: typeof agreements.$inferSelect): MemoryNode {
	return {
		id: `agreement_memory_${row.id}`, storyId: row.storyId, type: 'plot_ledger',
		title: `${row.category}: ${row.parties.join(' + ')}`, content: row.terms, summary: row.terms,
		keywords: row.parties, entityIds: [], factionIds: [], threadIds: [], locationId: null,
		visibility: row.secrecy === 'secret' ? 'secret' : row.secrecy === 'public' ? 'public' : 'player_known',
		importance: 0.9, sourceEntryIds: row.sourceEntryIds, sourceEventIds: row.sourceEventIds, sourcePatchIds: row.sourcePatchIds,
		metadata: { recordKind: 'agreement', agreementId: row.id, agreementStatus: row.status, temporalState: isCurrentAgreement(row) ? 'current' : 'historical' },
		createdAt: row.createdAt, updatedAt: row.updatedAt,
	};
}

function eventToMemoryNode(row: StoryEventRow): MemoryNode {
	const correctionSourceEntryIds = row.type === 'correction' ? asStringArray(row.sourceEntryIds) : [];
	return {
		id: `event_memory_${row.id}`,
		storyId: row.storyId,
		type: row.type === 'faction_move' ? 'faction' : row.type === 'agreement' ? 'plot_ledger' : 'episodic',
		title: row.title,
		content: row.body,
		summary: row.body,
		keywords: [row.type],
		entityIds: [...asStringArray(row.actorEntityIds), ...asStringArray(row.targetEntityIds)],
		factionIds: [],
		threadIds: asStringArray(row.threadIds),
		locationId: row.locationId ?? null,
		visibility: row.visibility as MemoryNode['visibility'],
		importance: row.type === 'promise' || row.type === 'betrayal' || row.type === 'agreement' ? 0.85 : 0.65,
		sourceEntryIds: asStringArray(row.sourceEntryIds),
		sourceEventIds: [row.id],
		sourcePatchIds: asStringArray(row.sourcePatchIds),
		metadata: {
			...row.metadata,
			eventType: row.type,
			status: row.status,
			createdTurn: row.createdTurn,
			occurredTurn: row.occurredTurn,
			scheduledTurn: row.scheduledTurn,
			...(row.type === 'correction' ? {
				isCorrection: true,
				supersessionMarker: true,
				supersedesEntryIds: [
					...asStringArray(row.metadata.supersedesEntryIds),
					...correctionSourceEntryIds,
				],
			} : {}),
		},
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function retrievalIdentity(node: MemoryNode): string {
	const [eventId] = node.sourceEventIds;
	if (node.sourceEventIds.length === 1
		&& (node.id === `mem_event_${eventId}` || node.id === `event_memory_${eventId}`)) {
		return `event_projection:${node.storyId}:${eventId}`;
	}
	return `node:${node.id}`;
}

export function dedupeMemoryCandidates(nodes: MemoryNode[]): MemoryNode[] {
	const byIdentity = new Map<string, MemoryNode>();
	for (const node of nodes) {
		const identity = retrievalIdentity(node);
		const existing = byIdentity.get(identity);
		if (!existing) {
			byIdentity.set(identity, node);
			continue;
		}
		if (identity.startsWith('event_projection:')) {
			const live = node.id.startsWith('event_memory_') ? node : existing;
			byIdentity.set(identity, { ...live, score: Math.max(existing.score ?? 0, node.score ?? 0) });
		} else if ((node.score ?? 0) > (existing.score ?? 0)
			|| Number(record(record(node.metadata).retrieval).vectorScore ?? 0) > Number(record(record(existing.metadata).retrieval).vectorScore ?? 0)) {
			byIdentity.set(identity, node);
		}
	}
	return [...byIdentity.values()];
}

function generatedFactionIdsForMemory(node: MemoryNode): string[] {
	const metadata = record(node.metadata);
	if (!GENERATED_FACTION_MEMORY_SOURCE_TYPES.has(String(metadata.sourceType ?? '').trim())) return [];
	return [...new Set([
		...node.factionIds,
		typeof metadata.factionId === 'string' ? metadata.factionId : '',
	].filter(id => id.startsWith('faction_tag_')))];
}

export function filterIneligibleGeneratedFactionMemories(
	nodes: MemoryNode[],
	factionRows: Array<Pick<typeof factions.$inferSelect, 'id' | 'metadata'>>,
): MemoryNode[] {
	const eligibleIds = new Set(factionRows
		.filter(row => row.id.startsWith('faction_tag_') && isWorldSimEligibleFaction(row))
		.map(row => row.id));
	return nodes.filter(node => {
		const generatedFactionIds = generatedFactionIdsForMemory(node);
		return generatedFactionIds.length === 0 || generatedFactionIds.every(id => eligibleIds.has(id));
	});
}

function transcriptExcerpt(value: string, queryTokens: string[]): string {
	const blocks = value.split(/\r?\n\s*\r?\n/).map(block => block.trim()).filter(Boolean);
	const ranked = blocks.map((block, index) => {
		const words = normalizeLookup(block).split(/\s+/);
		return { block, index, hits: queryTokens.filter(token => words.some(word => word === token
			|| (Math.min(word.length, token.length) >= 5 && (word.startsWith(token) || token.startsWith(word))))).length };
	}).sort((a, b) => b.hits - a.hits || b.block.length - a.block.length || a.index - b.index);
	return relevantMemoryExcerpt(ranked[0]?.hits ? ranked[0].block : value, queryTokens, TRANSCRIPT_EXCERPT_CHAR_LIMIT);
}

function isNonCanonTranscriptEntry(entry: TranscriptEntryRow): boolean {
	return entry.metadata?.nonCanon === true
		|| entry.metadata?.non_canon === true
		|| String(entry.metadata?.actionType ?? entry.metadata?.action_type ?? '').toLowerCase() === 'ooc'
		|| String(entry.metadata?.narrativeMode ?? entry.metadata?.narrative_mode ?? '').toLowerCase() === 'ooc'
		|| isOocControlText(entry.content);
}

function isPairedControlEntry(entry: TranscriptEntryRow): boolean {
	return entry.metadata?.nonCanon === true
		|| entry.metadata?.non_canon === true
		|| String(entry.metadata?.actionType ?? entry.metadata?.action_type ?? '').toLowerCase() === 'ooc'
		|| String(entry.metadata?.narrativeMode ?? entry.metadata?.narrative_mode ?? '').toLowerCase() === 'ooc'
		|| (!isNarrativeCommandInput(entry.content) && isOocControlText(entry.content));
}

function transcriptMatchedQueryTokens(content: string, queryTokens: string[]): string[] {
	const words = normalizeLookup(content).split(/\s+/).filter(Boolean);
	return queryTokens.filter((token) => words.some((word) => word === token
		|| (Math.min(word.length, token.length) >= 5 && word.slice(0, 5) === token.slice(0, 5))));
}

/** Resolve exact names even when an actor falls outside the incidental transcript lookup window.
 * Bound the number of index probes on long inputs. */
export function recallNamePhrases(input: string): string[] {
	const normalized = normalizeLookup(input);
	const words = normalized.split(' ');
	const phrases = new Set<string>();
	if (normalized.length >= 3 && normalized.length <= 256) phrases.add(normalized);
	const windows = words.length <= 64 ? [words] : [words.slice(0, 40), words.slice(-24)];
	for (const block of windows) {
		for (let i = 0; i < block.length; i++) {
			let phrase = '';
			for (let j = i; j < Math.min(i + 6, block.length); j++) {
				phrase = phrase ? phrase + ' ' + block[j] : block[j];
				if (phrase.length >= 3 && phrase.length <= 256) phrases.add(phrase);
			}
		}
	}
	return [...phrases];
}

async function expandSceneEntities(request: MemoryRetrieveRequest): Promise<{ sceneEntityIds: string[]; entityLookups: EntityLookup[]; scratchEntityIds: string[] }> {
	const db = getDb();
	const knownSceneIds = [...request.sceneEntityIds, ...request.presentNpcIds];
	const phrases = recallNamePhrases(request.query);
	if (request.anchor === 'actor' || !phrases.length) return { sceneEntityIds: [...new Set(knownSceneIds)], entityLookups: [], scratchEntityIds: [] };

	const visible = request.includeSecret ? undefined : inArray(entities.visibility, ['public', 'player_known']);
	const active = sql`${entities.status} not in ('merged', 'deleted')`;
	const labels = sql`array(select jsonb_array_elements_text(${JSON.stringify(phrases)}::jsonb))`;
	const primaryName = sql`trim(regexp_replace(lower(${entities.name}), '[^a-z0-9]+', ' ', 'g'))`;
	const names = (targeted: boolean) => db.select({ id: entities.id, name: entities.name, scratch: sql<boolean>`
		${entities.metadata}->'scratchSeed' = 'true'::jsonb or ${entities.state}->'scratchSeed' = 'true'::jsonb` })
		.from(entities).where(and(eq(entities.storyId, request.storyId), visible, active,
			targeted ? or(inArray(entities.id, knownSceneIds), sql`${primaryName} = any(${labels})`) : undefined))
		.limit(targeted ? 96 : 240);
	const aliases = (targeted: boolean) => db.select({ entityId: entityAliases.entityId, alias: entityAliases.alias })
		.from(entityAliases)
		.innerJoin(entities, and(eq(entities.id, entityAliases.entityId), eq(entities.storyId, entityAliases.storyId)))
		.where(and(eq(entityAliases.storyId, request.storyId), visible, active,
			targeted ? or(inArray(entityAliases.entityId, knownSceneIds), sql`${entityAliases.normalizedAlias} = any(${labels})`) : undefined))
		.limit(targeted ? 96 : 500);
	const [matched, others, matchedAliases, otherAliases] = await Promise.all([names(true), names(false), aliases(true), aliases(false)]);
	const entityRows = [...new Map([...matched, ...others].map(row => [row.id, row])).values()];
	const aliasRows = [...new Map([...matchedAliases, ...otherAliases].map(row => [row.entityId + '\0' + row.alias, row])).values()];
	const entityLookups = [
		...entityRows.map(row => ({ entityId: row.id, label: row.name })),
		...aliasRows.map(row => ({ entityId: row.entityId, label: row.alias })),
	];
	const scratchEntityIds = entityRows.filter(row => row.scratch || row.id.startsWith('veil_scratch_')).map(row => row.id);
	return {
		// A name in the player's question is a retrieval lookup, not evidence that
		// the named actor occupies the current scene. Callers supply trusted scene
		// and present-NPC ids separately. Conflating the two gave every memory for
		// an off-screen sovereign the much stronger scene-entity boost.
		sceneEntityIds: [...new Set(knownSceneIds)],
		entityLookups,
		scratchEntityIds,
	};
}

export function transcriptMemoryCandidates(
	entries: TranscriptEntryRow[],
	request: MemoryRetrieveRequest,
	entityLookups: EntityLookup[],
): MemoryNode[] {
	const queryTokens = memoryQueryTokens(request.query);
	if (queryTokens.length === 0) return [];
	const sceneEntityIds = new Set(request.sceneEntityIds);
	const namesByFirstWord = new Map<string, EntityLookup[]>();
	for (const row of entityLookups) {
		const label = normalizeLookup(row.label);
		if (label.length < 3) continue;
		const key = label.split(' ', 1)[0];
		const matches = namesByFirstWord.get(key) ?? [];
		matches.push({ entityId: row.entityId, label });
		namesByFirstWord.set(key, matches);
	}
	const controlUserEntries = entries.filter((entry) => entry.type === 'user_action' && isPairedControlEntry(entry));
	const controlUserIds = new Set(controlUserEntries.map((entry) => entry.id));
	const controlUserPositions = new Set(controlUserEntries
		.map((entry) => entry.position));
	const seenNarration = new Set<string>();

	// Recent dialogue and bounded full-history matches share the same canon filter.
	const candidates = entries.flatMap((entry): MemoryNode[] => {
		if (entry.type !== 'user_action' && entry.type !== 'narration') return [];
		if (entry.storyId !== request.storyId) return [];
		const visibility = entry.metadata?.visibility === 'secret' || entry.metadata?.secrecy === 'secret' ? 'secret' : 'player_known';
		if (visibility === 'secret' && !request.includeSecret) return [];
		if (isNonCanonTranscriptEntry(entry)
			|| (entry.type === 'narration' && ((entry.parentId && controlUserIds.has(entry.parentId))
				|| controlUserPositions.has(entry.position - 1)))) return [];
		const content = ` ${normalizeLookup(entry.content)} `;
		if (entry.type === 'narration') {
			if (seenNarration.has(content)) return [];
			seenNarration.add(content);
		}
		const keywords = [...new Set([
			...queryTokens.filter((token) => content.includes(` ${token} `)),
			...(entry.matchedQueryTokens ?? []).filter((token) => queryTokens.includes(token)),
		])];
		const mentioned = new Set<string>();
		for (const word of new Set(content.split(' '))) {
			for (const row of namesByFirstWord.get(word) ?? []) {
				if (content.includes(` ${row.label} `)) mentioned.add(row.entityId);
			}
		}
		const entityIds = [...mentioned];
		if (keywords.length === 0 && !entityIds.some((id) => sceneEntityIds.has(id))) return [];
		return [{
			id: `transcript_${entry.id}`,
			storyId: entry.storyId,
			type: 'episodic',
			title: entry.type === 'user_action' ? 'Earlier player action' : 'Earlier narration',
			content: transcriptExcerpt(entry.content, queryTokens),
			summary: null,
			keywords,
			entityIds,
			factionIds: [],
			threadIds: [],
			locationId: null,
			visibility,
			importance: 0.45,
			sourceEntryIds: [entry.id],
			sourceEventIds: [],
			sourcePatchIds: [],
			metadata: {
				...(entry.metadata ?? {}),
				sourcePosition: entry.position,
				retrieval: { source: 'transcript', position: entry.position },
			},
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt,
		}];
	});
	const lexicalMatches = candidates.filter((node) => node.keywords.length > 0);
	return lexicalMatches.length > 0 ? lexicalMatches : candidates;
}

function transcriptControlCondition(row: { metadata: SQLWrapper; content: SQLWrapper }, includeCommands: boolean) {
	return or(
		sql`coalesce(${row.metadata}->>'nonCanon', 'false') = 'true'`,
		sql`coalesce(${row.metadata}->>'non_canon', 'false') = 'true'`,
		sql`lower(coalesce(${row.metadata}->>'actionType', ${row.metadata}->>'action_type', '')) = 'ooc'`,
		sql`lower(coalesce(${row.metadata}->>'narrativeMode', ${row.metadata}->>'narrative_mode', '')) = 'ooc'`,
		sql`${row.content} ~* ${NARRATIVE_CONTROL_PREFIX_PATTERN.source}`,
		includeCommands ? sql`${row.content} ~* ${NARRATIVE_COMMAND_PATTERN.source}` : undefined,
	)!;
}

/** Keep control exchanges and private evidence out of recall and graph source links.
 * Check just the two possible parent keys, including legacy adjacency. */
export function playerTranscriptCondition(includeSecret = false) {
	const parent = { metadata: sql`p.metadata`, content: sql`p.content` };
	const visible = (metadata: SQLWrapper) => sql`lower(coalesce(${metadata}->>'visibility', 'player_known')) in ('player_known','public','known')
		and lower(coalesce(${metadata}->>'secrecy', 'known')) in ('player_known','public','known')`;
	return and(
		inArray(storyEntries.type, ['user_action', 'narration']),
		not(transcriptControlCondition(storyEntries, true)),
		includeSecret ? undefined : visible(storyEntries.metadata),
		or(ne(storyEntries.type, 'narration'), sql`not exists (
			select 1 from story_entries p where p.story_id = ${storyEntries.storyId} and p.type = 'user_action'
			and (p.id = ${storyEntries.parentId} or p.position = ${storyEntries.position} - 1)
			and (${or(transcriptControlCondition(parent, false), includeSecret ? undefined : not(visible(parent.metadata)))})
		)`),
	);
}

function transcriptColumns() {
	return {
		id: storyEntries.id, storyId: storyEntries.storyId, type: storyEntries.type,
		content: storyEntries.content, position: storyEntries.position, parentId: storyEntries.parentId,
		createdAt: storyEntries.createdAt, updatedAt: storyEntries.updatedAt,
		metadata: sql<Record<string, unknown>>`jsonb_build_object('visibility', ${storyEntries.metadata}->'visibility',
			'secrecy', ${storyEntries.metadata}->'secrecy')`,
	};
}

async function transcriptRecallRows(request: MemoryRetrieveRequest): Promise<TranscriptEntryRow[]> {
	const db = getDb();
	const filters = [eq(storyEntries.storyId, request.storyId), playerTranscriptCondition(request.includeSecret)];
	// Keep large provider and turn receipts inside PostgreSQL.
	const columns = transcriptColumns();
	// Tokens are normalized alphanumerics; OR allows partial action/name matches.
	const queryTokens = memoryQueryTokens(request.query);
	const query = englishTsQuery(queryTokens.join(' | '));
	// The stored projection avoids rebuilding the same tsvector for every ranked
	// historical match. It is derived from content and intentionally omitted from
	// world-database exports; the canonical transcript remains the source of truth.
	const document = sql`content_search_vector`;
	const [recent, matches] = await Promise.all([
		db.select(columns).from(storyEntries).where(and(...filters))
			.orderBy(desc(storyEntries.position)).limit(TRANSCRIPT_RECALL_ENTRY_LIMIT),
		(async () => {
			const rows = await db.select(columns).from(storyEntries).where(and(...filters, sql`${document} @@ ${query}`))
				.orderBy(desc(sql`ts_rank_cd(${document}, ${query})`), desc(storyEntries.position)).limit(TRANSCRIPT_SEARCH_LIMIT);
			// PostgreSQL has already established the FTS match. Reconstruct only
			// the tokens present in each row so unrelated question words do not
			// receive a false keyword boost.
			return rows.map((row) => ({ ...row, matchedQueryTokens: transcriptMatchedQueryTokens(row.content, queryTokens) }));
		})(),
	]);
	const selected = [...new Map([...recent, ...matches].map(row => [row.id, row])).values()];
	return selected.sort((a, b) => b.position - a.position);
}

/** Resolve a receipt by ID against current player-visible records. Never accept these
 * identifiers directly from a browser or use stale titles from diagnostic data. */
export async function visibleReceiptNodes(storyId: string, requested: string[]): Promise<MemoryNode[]> {
	const ids = [...new Set(requested)].slice(0, 32);
	if (!ids.length) return [];
	const publicScopes = ['public', 'player_known'];
	const prefixed = (prefix: string) => ids.filter(id => id.startsWith(prefix)).map(id => id.slice(prefix.length));
	const eventIds = prefixed('event_memory_');
	const entryIds = prefixed('transcript_');
	const agreementIds = prefixed('agreement_memory_');
	const db = getDb();
	const [memory, beliefs, events, entries, pacts] = await Promise.all([
		db.select(recallColumns()).from(memoryNodes).where(and(
			eq(memoryNodes.storyId, storyId), inArray(memoryNodes.id, ids), inArray(memoryNodes.visibility, publicScopes),
			sql`coalesce(${memoryNodes.metadata}->>'playerDeleted', 'false') != 'true'`,
		)),
		db.select().from(npcBeliefs).where(and(eq(npcBeliefs.storyId, storyId), inArray(npcBeliefs.id, ids), inArray(npcBeliefs.visibility, publicScopes))),
		!eventIds.length ? [] : db.select().from(storyEvents).where(and(eq(storyEvents.storyId, storyId), inArray(storyEvents.id, eventIds),
			inArray(storyEvents.visibility, publicScopes), storyEventNarrativeCanonCondition())),
		!entryIds.length ? [] : db.select(transcriptColumns()).from(storyEntries)
			.where(and(eq(storyEntries.storyId, storyId), inArray(storyEntries.id, entryIds), playerTranscriptCondition())),
		!agreementIds.length ? [] : db.select().from(agreements).where(and(eq(agreements.storyId, storyId), inArray(agreements.id, agreementIds),
			ne(agreements.status, 'deleted'), ne(agreements.secrecy, 'secret'))),
	]);
	const history = entries.filter(entry => !isNonCanonTranscriptEntry(entry)).map((entry): MemoryNode => ({
		id: 'transcript_' + entry.id, storyId, type: 'episodic', visibility: 'player_known',
		title: entry.type === 'user_action' ? 'Earlier player action' : 'Earlier narration',
		content: entry.content.slice(0, 2000), summary: null, importance: 0.45,
		sourceEntryIds: [entry.id], sourceEventIds: [], sourcePatchIds: [], keywords: [],
		entityIds: [], factionIds: [], threadIds: [], locationId: null, metadata: { sourcePosition: entry.position },
		createdAt: entry.createdAt, updatedAt: entry.updatedAt,
	}));
	const nodes = [...memory.map(toMemoryNode), ...beliefs.map(beliefToMemoryNode),
		...events.filter(isNarrativeTimelineEvent).map(eventToMemoryNode), ...pacts.map(agreementToMemoryNode), ...history];
	const byId = new Map(nodes.map(node => [node.id, node]));
	return ids.flatMap(id => byId.get(id) ?? []);
}

async function candidateNodes(request: MemoryRetrieveRequest): Promise<{ nodes: MemoryNode[]; request: MemoryRetrieveRequest; debug: string[] }> {
	const db = getDb();
	const hadQuery = Boolean(request.query.trim());
	const searchRequest = { ...request, query: memoryQueryTokens(request.query).join(' '), rawQuery: request.query };
	const { sceneEntityIds, entityLookups, scratchEntityIds } = await expandSceneEntities(request);
	const scratchEntityIdSet = new Set(scratchEntityIds);
	const sourceTypeFilter = request.sourceTypes?.length
		? inArray(memoryNodes.type, request.sourceTypes)
		: undefined;
	const visibilityFilter = request.includeSecret
		? undefined
		: or(eq(memoryNodes.visibility, 'public'), eq(memoryNodes.visibility, 'player_known'));

	const baseFilters = [
		eq(memoryNodes.storyId, request.storyId),
		sql`coalesce(${memoryNodes.metadata}->>'playerDeleted', 'false') != 'true'`,
		// A rebuilt/vector-backed plot ledger must not resurrect a manually closed thread.
		sql`not (${memoryNodes.type} = 'plot_ledger' and exists (
			select 1 from story_threads t where t.story_id = ${request.storyId}
			and t.status in ('closed', 'abandoned', 'resolved') and ${memoryNodes.threadIds} ? t.id
		))`,
		visibilityFilter,
		sourceTypeFilter,
		request.excludeHistorySummaries ? sql`${memoryNodes.id} !~ '^mem_(chapter|arc|saga)_'` : undefined,
	].filter(Boolean);
	const mentionedEntityIds = [...new Set(entityLookups
		.filter(row => lookupMentioned(request.query, row.label))
		.map(row => row.entityId))].slice(0, 12);
	const linkedIds = [...new Set([...mentionedEntityIds, ...sceneEntityIds])].slice(0, 28);
	const beliefIds = request.anchor === 'actor' && request.actorEntityId
		? [request.actorEntityId] : [...new Set([...sceneEntityIds, ...mentionedEntityIds])];
	const actor = request.anchor === 'actor' ? request.actorEntityId : undefined;
	const expandedRequest = { ...searchRequest, sceneEntityIds, mentionedEntityIds };
	const debug: string[] = [];
	const revisionQuery = REVISION_QUERY_PATTERN.test(request.query);
	// Match any meaningful term; score term coverage before the candidate cap.
	const lexicalQuery = englishTsQuery(memoryQueryTokens(request.query).join(' | '));
	// The same title-weighted vector serves filtering and ranking, including a sequential scan on common words.
	const lexicalDocument = sql`memory_search_vector`;

	const [broad, textMatches, vectorMatches, beliefRows, eventRows, transcriptRows, agreementRows, revisionRows, linkedRows] = await Promise.all([
		retrieveMemorySource('Canonical memory', () => db
		.select(recallColumns())
		.from(memoryNodes)
		.where(and(...baseFilters))
		.orderBy(desc(memoryNodes.importance), desc(memoryNodes.updatedAt), memoryNodes.id)
		.limit(180), debug),

		retrieveMemorySource('Lexical memory', async () => searchRequest.query
		? await db
			.select(recallColumns())
			.from(memoryNodes)
			.where(and(
				...baseFilters,
				or(
					ilike(memoryNodes.title, `%${searchRequest.query}%`),
					ilike(memoryNodes.content, `%${searchRequest.query}%`),
					sql`${lexicalDocument} @@ ${lexicalQuery}`,
				),
			))
			.orderBy(desc(sql`ts_rank_cd((${lexicalDocument}), ${lexicalQuery})`), desc(memoryNodes.importance), memoryNodes.id)
			.limit(80)
		: [], debug),

		retrieveMemorySource('Vector memory', async signal => searchRequest.query && request.includeSemantic !== false
		? await vectorCandidateNodes(searchRequest, baseFilters, signal)
		: [], debug, 1_200),

		retrieveMemorySource('Character beliefs', async () => beliefIds.length > 0
		? await db
			.select()
			.from(npcBeliefs)
			.where(and(
				eq(npcBeliefs.storyId, request.storyId),
				inArray(npcBeliefs.believerEntityId, beliefIds),
				request.includeSecret ? undefined : or(eq(npcBeliefs.visibility, 'public'), eq(npcBeliefs.visibility, 'player_known')),
			))
			.orderBy(desc(npcBeliefs.updatedAt), npcBeliefs.id)
			.limit(40)
		: [], debug),

		retrieveMemorySource('Timeline memory', async () => actor || searchRequest.query
		? await db
			.select()
			.from(storyEvents)
			.where(and(
				eq(storyEvents.storyId, request.storyId),
				storyEventNarrativeCanonCondition(),
				request.includeSecret ? undefined : or(eq(storyEvents.visibility, 'public'), eq(storyEvents.visibility, 'player_known')),
				actor ? or(
					sql`${storyEvents.metadata} ? 'actorClaims' and (${storyEvents.metadata}->'actorClaims') @> ${JSON.stringify([{ knownBy: [actor] }])}::jsonb`,
					eq(storyEvents.type, 'correction'),
				) : or(
					eq(storyEvents.type, 'correction'),
					ilike(storyEvents.title, `%${searchRequest.query}%`),
					ilike(storyEvents.body, `%${searchRequest.query}%`),
					sql`to_tsvector('english', coalesce(${storyEvents.title}, '') || ' ' || coalesce(${storyEvents.body}, '')) @@ ${englishTsQuery(searchRequest.query, 'plain')}`,
				),
			))
			.orderBy(desc(storyEvents.updatedAt), storyEvents.id)
			.limit(80)
		: hadQuery ? [] : await db
			.select()
			.from(storyEvents)
			.where(and(
				eq(storyEvents.storyId, request.storyId),
				storyEventNarrativeCanonCondition(),
				request.includeSecret ? undefined : or(eq(storyEvents.visibility, 'public'), eq(storyEvents.visibility, 'player_known')),
			))
			.orderBy(desc(storyEvents.updatedAt))
			.limit(40), debug),

		retrieveMemorySource('Transcript recall', async () => !actor && searchRequest.query && (!request.sourceTypes || request.sourceTypes.includes('episodic'))
		? await transcriptRecallRows(searchRequest)
		: [], debug),

		retrieveMemorySource('Agreement memory', async () => !actor && (!request.sourceTypes || request.sourceTypes.includes('plot_ledger'))
			? await db.select().from(agreements).where(and(
				eq(agreements.storyId, request.storyId), ne(agreements.status, 'deleted'), request.includeSecret ? undefined : ne(agreements.secrecy, 'secret'),
				searchRequest.query ? sql`to_tsvector('english', ${agreements.terms} || ' ' || ${agreements.parties}::text)
					@@ ${englishTsQuery(memoryQueryTokens(searchRequest.query).join(' | '))}` : undefined,
			)).orderBy(desc(agreements.updatedAt)).limit(40) : [], debug),

		retrieveMemorySource('Revision memory', async () => revisionQuery
			? await db.select(recallColumns()).from(memoryNodes).where(and(
				...baseFilters,
				or(
					sql`${memoryNodes.metadata} ? 'supersedesId'`,
					sql`${memoryNodes.metadata} ? 'supersedesIds'`,
					sql`${memoryNodes.metadata} ? 'replacesId'`,
					sql`${memoryNodes.metadata} ? 'replacesIds'`,
					sql`${memoryNodes.metadata} ? 'correctionKey'`,
					sql`${memoryNodes.metadata} ? 'supersessionKey'`,
				),
			)).orderBy(desc(memoryNodes.updatedAt), desc(memoryNodes.importance)).limit(80)
			: [], debug),

		// One bounded hop reaches older evidence beyond the global importance window.
		// An NPC can only recall what the claim explicitly says it knows.
		retrieveMemorySource('Linked memory', async () => actor || linkedIds.length || request.locationId
			? await db.select(recallColumns()).from(memoryNodes).where(and(
				...baseFilters,
				actor ? sql`${memoryNodes.metadata} ? 'actorClaims' and (${memoryNodes.metadata}->'actorClaims') @> ${JSON.stringify([{ knownBy: [actor] }])}::jsonb`
					: or(
						linkedIds.length ? sql`${memoryNodes.entityIds} ?| array[${sql.join(linkedIds.map(id => sql`${id}`), sql`, `)}]::text[]` : undefined,
						request.locationId ? eq(memoryNodes.locationId, request.locationId) : undefined,
					),
			)).orderBy(
				...(!actor && mentionedEntityIds.length ? [desc(sql`${memoryNodes.entityIds} ?| array[${sql.join(mentionedEntityIds.map(id => sql`${id}`), sql`, `)}]::text[]`)] : []),
				desc(memoryNodes.updatedAt), desc(memoryNodes.importance), memoryNodes.id,
			).limit(48)
			: [], debug),
	]);

	const rawNodes = [
		...broad.map(toMemoryNode),
		...linkedRows.map(toMemoryNode),
		...textMatches.map(toMemoryNode),
		...vectorMatches,
		...beliefRows.map(beliefToMemoryNode),
		...eventRows.filter(isNarrativeTimelineEvent).map(eventToMemoryNode),
		...transcriptMemoryCandidates(transcriptRows, expandedRequest, entityLookups),
		...agreementRows.map(agreementToMemoryNode),
		...revisionRows.map(toMemoryNode),
	];
	// Corrections are dependencies, not optional search hits. Follow explicit links
	// even when the correction has no query words or falls outside the broad cap.
	// Never guess semantic equivalence or rewrite the underlying historical evidence.
	const knownIds = new Set(rawNodes.map(node => node.id));
	const initialCount = knownIds.size;
	let frontier = rawNodes;
	for (let round = 0; frontier.length; round++) {
		if (round === 4) throw new Error('Memory correction chain exceeds the safe retrieval limit.');
		const corrections = await db.select(recallColumns()).from(memoryNodes).where(and(
			...baseFilters,
			memoryCorrectionCondition(frontier),
		)).orderBy(desc(memoryNodes.updatedAt), memoryNodes.id).limit(1001);
		if (corrections.length > 1000) throw new Error('Too many linked memory corrections to resolve safely.');
		frontier = corrections.filter(row => !knownIds.has(row.id)).map(toMemoryNode);
		for (const node of frontier) knownIds.add(node.id);
		rawNodes.push(...frontier);
	}
	if (knownIds.size > initialCount) debug.push(`Resolved ${knownIds.size - initialCount} linked memory revision(s) before ranking.`);
	const generatedFactionIds = [...new Set(rawNodes.flatMap(generatedFactionIdsForMemory))];
	const generatedFactionRows = generatedFactionIds.length > 0
		? await db.select({ id: factions.id, metadata: factions.metadata })
			.from(factions)
			.where(and(eq(factions.storyId, request.storyId), inArray(factions.id, generatedFactionIds)))
			.limit(generatedFactionIds.length)
		: [];
	const nodes = filterIneligibleGeneratedFactionMemories(rawNodes, generatedFactionRows).map((node) => {
		const scratchEntityMatch = node.entityIds.length > 0 && node.entityIds.every((id) => scratchEntityIdSet.has(id));
		const metadata: Record<string, unknown> = node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata)
			? node.metadata as Record<string, unknown>
			: {};
		const retrieval = metadata.retrieval && typeof metadata.retrieval === 'object' && !Array.isArray(metadata.retrieval)
			? metadata.retrieval as Record<string, unknown>
			: {};
		return scratchEntityMatch ? {
			...node,
			metadata: { ...metadata, retrieval: { ...retrieval, scratchEntityMatch: true } },
		} : node;
	});

	return { nodes: dedupeMemoryCandidates(nodes), request: expandedRequest, debug };
}

export function memoryCorrectionCondition(nodes: MemoryNode[]) {
	const ids = [...new Set(nodes.flatMap(node => [node.id, ...node.sourceEntryIds, ...node.sourceEventIds, ...node.sourcePatchIds]))];
	const targets = sql`array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
	const references = MEMORY_SUPERSESSION_KEYS.map(key => sql`(
		${memoryNodes.metadata}->>${key} = any(${targets})
		or (${memoryNodes.metadata}->${key}) ?| ${targets}
	)`);
	const topics = MEMORY_REVISION_KEYS.flatMap(key => {
		const values = [...new Set(nodes.flatMap(node => {
			const value = record(node.metadata)[key];
			return typeof value === 'string' && value.trim() ? [value.trim()] : [];
		}))];
		return values.length ? [sql`btrim(${memoryNodes.metadata}->>${key}) in (${sql.join(values.map(value => sql`${value}`), sql`, `)})`] : [];
	});
	// Most records have no correction metadata. Avoid testing every ID against thirteen
	// possible reference keys on each ordinary row. Include topic-only revisions too.
	const keys = [...MEMORY_SUPERSESSION_KEYS, ...MEMORY_REVISION_KEYS];
	return and(sql`${memoryNodes.metadata} ?| array[${sql.join(keys.map(key => sql`${key}`), sql`, `)}]::text[]`, or(...references, ...topics));
}

async function vectorCandidateNodes(
	request: MemoryRetrieveRequest,
	baseFilters: Array<ReturnType<typeof eq> | ReturnType<typeof or> | undefined>,
	signal: AbortSignal,
): Promise<MemoryNode[]> {
	const config = memoryEmbeddingConfig();
	if (!config) return [];
	const queryVector = validateMemoryEmbeddingVector(await embedMemoryText(request.query, config, signal), config.dimensions);
	signal.throwIfAborted();
	const vectorLiteral = `[${queryVector.join(',')}]`;
	const distance = sql<number>`${memoryNodes.embedding} <=> ${vectorLiteral}::vector`;
	const rows = await getDb()
		.select({ ...recallColumns(), cosineDistance: distance })
		.from(memoryNodes)
		.where(and(
			...baseFilters,
			sql`${memoryNodes.embedding} is not null`,
			// Vectors left by an earlier model/width are cleared by the next embedding job; never compare across widths.
			sql`vector_dims(${memoryNodes.embedding}) = ${config.dimensions}`,
		))
		.orderBy(distance)
		.limit(80);
	return rows.map((row) => ({
		...toMemoryNode(row),
		metadata: {
			...row.metadata,
			retrieval: {
				...(typeof row.metadata.retrieval === 'object' && row.metadata.retrieval !== null && !Array.isArray(row.metadata.retrieval) ? row.metadata.retrieval : {}),
				vectorScore: Math.max(0, Math.min(1, 1 - Number(row.cosineDistance))),
				cosineDistance: Number(row.cosineDistance),
			},
		},
	}));
}

const inFlightRetrievals = new Map<string, Promise<RetrievedMemoryPacket>>();
const scopedInFlightRetrievals = new WeakMap<ServerProviderRequestHooks, Map<string, Promise<RetrievedMemoryPacket>>>();

/** Actor recall requires a learned projection; visibility and source linkage confer no knowledge. */
export function actorScopedMemoryNodes(nodes: MemoryNode[], actorId: string | undefined): MemoryNode[] {
	if (!actorId) return [];
	return nodes.flatMap((node): MemoryNode[] => {
		const metadata = (node.metadata ?? {}) as Record<string, unknown>;
		// A viewpoint carries no route back to a private passage, other participants or an
		// undisclosed location. The underlying row keeps the original evidence for revision.
		const scoped = {
			...node, entityIds: [actorId], locationId: null, keywords: [], factionIds: [], threadIds: [],
			sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [],
		};
		if (node.type === 'npc_belief' && metadata.believerEntityId === actorId) return [{
			...scoped, title: 'Personal belief', summary: node.content,
			metadata: { believerEntityId: actorId, confidence: metadata.confidence },
		}];
		const claims = Array.isArray(metadata.actorClaims) ? metadata.actorClaims : [];
		const learned = claims.flatMap(raw => {
			const claim = record(raw);
			const kind = String(claim.kind);
			return ['learned', 'witnessed', 'shared'].includes(kind) && asStringArray(claim.knownBy).includes(actorId)
				&& typeof claim.text === 'string' && claim.text.trim()
				? [{ kind, text: claim.text.trim().slice(0, 360) }] : [];
		}).slice(0, 3);
		if (!learned.length) return [];
		const content = learned.map(claim => claim.text).join('\n');
		const occurredTurn = storyTurn(node);
		return [{
			...scoped, title: 'Personally learned claim', content, summary: content,
			metadata: { knownBy: [actorId], claimKinds: [...new Set(learned.map(claim => claim.kind))],
				...(occurredTurn === null ? {} : { occurredTurn }) },
		}];
	});
}

export async function retrieveMemoryPacket(input: unknown): Promise<RetrievedMemoryPacket> {
	const request = memoryRetrieveRequestSchema.parse(input);
	const [story] = await getDb().select({
		currentTurn: stories.currentTurn,
		currentLocationId: stories.currentLocationId,
	}).from(stories).where(eq(stories.id, request.storyId)).limit(1);
	const rankedRequest = withAuthoritativeStoryAnchor(request, story ?? null);
	const key = JSON.stringify(rankedRequest);
	// A request/receipt belongs to one run; never share a paid in-flight embedding across run scopes.
	const scope = currentServerProviderHooks();
	let pending = scope ? scopedInFlightRetrievals.get(scope) : inFlightRetrievals;
	if (!pending) { pending = new Map(); scopedInFlightRetrievals.set(scope!, pending); }
	const active = pending.get(key);
	if (active) return active;

	const task = (async () => {
		const { nodes, request: expandedRequest, debug } = await candidateNodes(rankedRequest);
		// Resolve replacements before reducing a claim to its actor-visible fields.
		// Otherwise the projection would discard the evidence of a retraction.
		const scoped = request.anchor === 'actor'
			? actorScopedMemoryNodes(activeMemoryCandidates(nodes.filter(node =>
				request.includeSecret || ['public', 'player_known'].includes(node.visibility)), rankedRequest.currentTurn)
				.filter(node => !isUnsafeDurableMemory(node)), request.actorEntityId)
			: nodes;
		const packet = buildMemoryPacket(scoped, expandedRequest);
		return retrievedMemoryPacketSchema.parse({
			storyId: request.storyId,
			query: request.query,
			...packet,
			retrievalDebug: [...packet.retrievalDebug, ...debug.sort()],
		});
	})();
	pending.set(key, task);
	try {
		return await task;
	} finally {
		if (pending.get(key) === task) pending.delete(key);
	}
}

export function withAuthoritativeStoryAnchor(
	request: MemoryRetrieveRequest,
	story: { currentTurn: number; currentLocationId: string | null } | null,
): MemoryRetrieveRequest {
	if (!story || request.anchor === 'actor') return { ...request, currentTurn: request.currentTurn ?? story?.currentTurn };
	const staleClientLocationId = request.locationId && request.locationId !== story.currentLocationId
		? request.locationId
		: null;
	return {
		...request,
		currentTurn: request.currentTurn ?? story.currentTurn,
		locationId: story.currentLocationId,
		sceneEntityIds: [...new Set([
			...request.sceneEntityIds.filter((id) => id !== staleClientLocationId),
			...(story.currentLocationId ? [story.currentLocationId] : []),
		])],
	};
}
