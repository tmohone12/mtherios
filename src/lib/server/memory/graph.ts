import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { memoryGraphRequestSchema, memoryGraphSchema, type GraphEntity, type GraphMemory, type MemoryGraph } from '$lib/contracts/memoryGraph';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import { getDb } from '$lib/server/db/client';
import { entities, storyEntries } from '$lib/server/db/schema';
import { isUnsafeDurableMemory, memoryQueryTokens, relevantMemoryExcerpt, storyTurn } from './ranking';
import { playerTranscriptCondition, retrieveMemoryPacket, visibleReceiptNodes } from './retrieval';

type Source = GraphMemory['sources'][number];
const visible = ['public', 'player_known'];
const signalLabels: [string, string][] = [
	['same location', 'Here'], ['scene entity', 'In this scene'], ['linked name', 'Linked name'],
	['present npc', 'Present character'], ['thread ', 'Open thread'], ['current faction', 'Faction'],
	['keyword ', 'Matches search'], ['names ', 'Name match'], ['story recency', 'Recent turn'],
	['recency ', 'Recently updated'], ['correction ', 'Correction'], ['revision query', 'Revised'],
	['plot ledger', 'Outstanding plot'], ['due soon', 'Due soon'], ['overdue', 'Overdue'],
];

function unique(ids: string[]) {
	return [...new Set(ids)];
}

function compact(text: string, size: number) {
	const value = text.replace(/\s+/g, ' ').trim();
	return value.length > size ? value.slice(0, size - 1).trimEnd() + '…' : value;
}

export function projectMemoryGraph(
	packet: RetrievedMemoryPacket,
	tokenBudget: number,
	actor: GraphEntity | null,
	records: GraphEntity[],
	sources: Source[],
	lastTurn: Set<string>,
	statuses = new Map<string, NonNullable<GraphMemory['promptStatus']>>(),
	saved = false,
): MemoryGraph {
	const known = new Map(records.map(record => [record.id, record]));
	const evidence = new Map(sources.map(source => [source.id, source]));
	const query = memoryQueryTokens(packet.query);
	const memories: GraphMemory[] = [];
	for (const node of packet.nodes) {
		if (node.storyId !== packet.storyId || !visible.includes(node.visibility) || isUnsafeDurableMemory(node)) continue;
		const metadata = (node.metadata ?? {}) as Record<string, unknown>;
		const believer = node.type === 'npc_belief' ? metadata.believerEntityId : null;
		const learned = actor && Array.isArray(metadata.knownBy) && metadata.knownBy.includes(actor.id);
		if (actor && !learned && believer !== actor.id) continue;
		const trace = packet.retrievalTrace.find(item => item.included && item.id === node.id);
		// Trace strings can contain raw IDs, other actors and internal ranking data.
		const signals = signalLabels.filter(([prefix]) =>
			trace?.signals.some(value => value.startsWith(prefix))).map(([, label]) => label);
		if (learned && Array.isArray(metadata.claimKinds)) {
			const kinds = metadata.claimKinds;
			const labels = ['Witnessed', 'Learned', 'Shared'].filter(kind => kinds.includes(kind.toLowerCase()));
			signals.unshift(...labels);
		}
		const links: GraphMemory['links'] = [];
		const ids = actor ? [actor.id] : unique([
			...(typeof believer === 'string' ? [believer] : []),
			...(node.locationId ? [node.locationId] : []),
			...node.entityIds.slice(0, 24),
		]);
		for (const id of ids) {
			if (!known.has(id)) continue;
			links.push({
				entityId: id,
				relation: id === believer ? 'believes' : learned ? 'knows' : id === node.locationId ? 'at' : 'involves',
			});
		}
		const turn = storyTurn(node);
		const owner = typeof believer === 'string' ? known.get(believer) : undefined;
		const title = learned ? compact(node.content, 48)
			: owner ? owner.name + '’s belief' : node.title;
		memories.push({
			key: 'm' + memories.length,
			type: node.type,
			title: compact(title, 110),
			text: relevantMemoryExcerpt(node.content || node.summary || '', query, 860),
			turn: turn !== null && turn >= 0 ? turn : null,
			confidence: believer && typeof metadata.confidence === 'number' ? metadata.confidence : null,
			signals: saved ? ['Turn history'] : signals.length ? signals : ['Importance'],
			estimatedTokens: trace?.tokenEstimate ?? 0,
			links,
			// Never let an actor's reduced claim navigate to the player's original scene.
			sources: actor ? [] : unique(node.sourceEntryIds).flatMap(id => evidence.get(id) ?? []).slice(0, 3),
			usedLastTurn: !actor && lastTurn.has(node.id),
			...(!actor && lastTurn.has(node.id) && statuses.has(node.id) ? { promptStatus: statuses.get(node.id) } : {}),
		});
	}
	const linked = new Set(memories.flatMap(memory => memory.links.map(link => link.entityId)));
	return memoryGraphSchema.parse({
		actor, memories, tokenBudget, tokenEstimate: packet.tokenEstimate,
		entities: records.filter(record => linked.has(record.id)),
		partial: packet.retrievalDebug.some(line => /timed out|unavailable/.test(line)),
	});
}

async function visibleEntities(storyId: string, ids: string[]): Promise<GraphEntity[]> {
	if (!ids.length) return [];
	return getDb().select({ id: entities.id, name: entities.name, type: entities.type }).from(entities)
		.where(and(eq(entities.storyId, storyId), inArray(entities.id, unique(ids)),
			inArray(entities.visibility, visible), notInArray(entities.status, ['merged', 'deleted'])))
		.orderBy(entities.name, entities.id);
}

export function receiptStatuses(groups: unknown) {
	const result = new Map<string, NonNullable<GraphMemory['promptStatus']>>();
	if (!Array.isArray(groups)) return result;
	const memory = groups.find(group => group && group.kind === 'memoryNodes');
	for (const [key, status] of [['omittedIds', 'omitted'], ['sentIds', 'sent'], ['partialIds', 'partial']] as const) {
		const values = memory?.[key];
		if (Array.isArray(values)) for (const id of values.slice(0, 128)) if (typeof id === 'string') result.set(id, status);
	}
	return result;
}

export async function getMemoryGraph(storyId: string, args: unknown): Promise<MemoryGraph> {
	const request = memoryGraphRequestSchema.parse(args ?? {});
	const actorId = request.actorEntityId;
	const selected = await visibleEntities(storyId, actorId ? [actorId] : [...request.sceneEntityIds, ...request.presentNpcIds]);
	const actor = actorId ? selected.find(row => row.id === actorId && row.type === 'character') ?? null : null;
	if (actorId && !actor) throw new Error('That viewpoint is unavailable in this story.');
	const ids = selected.map(row => row.id);
	const db = getDb();
	const [preview, recent] = await Promise.all([
		request.lastTurn ? null : retrieveMemoryPacket({
			storyId, query: request.query, tokenBudget: request.tokenBudget,
			sceneEntityIds: ids, anchor: actor ? 'actor' : 'player', actorEntityId: actor?.id,
			presentNpcIds: actor ? [actor.id] : selected.filter(row =>
				row.type === 'character' && request.presentNpcIds.includes(row.id)).map(row => row.id),
			includeSemantic: false, includeSecret: false, includeHistorical: false,
		}),
		actor ? [] : db.select({
			id: storyEntries.id, position: storyEntries.position,
			ids: sql<unknown>`${storyEntries.metadata}->'retrievedMemoryIds'`,
			groups: sql<unknown>`${storyEntries.metadata}#>'{contextReceipt,selection,groups}'`,
		})
			.from(storyEntries).where(and(eq(storyEntries.storyId, storyId), eq(storyEntries.type, 'narration'), playerTranscriptCondition()))
			.orderBy(desc(storyEntries.position)).limit(1),
	]);
	const row = recent[0];
	const idsUsed = Array.isArray(row?.ids) ? row.ids.filter((id): id is string => typeof id === 'string' && id.length < 512).slice(0, 32) : [];
	const packet: RetrievedMemoryPacket = preview ?? {
		storyId, query: '', packet: '', nodes: await visibleReceiptNodes(storyId, idsUsed),
		retrievalTrace: [], retrievalDebug: [], tokenEstimate: 0,
	};
	const referenced = packet.nodes.flatMap(node => [node.locationId ?? '', ...node.entityIds.slice(0, 24)]).filter(Boolean);
	const sourceIds = unique(packet.nodes.flatMap(node => node.sourceEntryIds.slice(0, 6)));
	const [records, sources] = await Promise.all([
		actor ? [actor] : visibleEntities(storyId, referenced),
		actor || !sourceIds.length ? [] : db.select({
			id: storyEntries.id, position: storyEntries.position,
			excerpt: sql<string>`left(${storyEntries.content}, 200)`,
		}).from(storyEntries).where(and(
			eq(storyEntries.storyId, storyId), inArray(storyEntries.id, sourceIds), playerTranscriptCondition(),
		)),
	]);
	const result = projectMemoryGraph(packet, request.tokenBudget, actor, records, sources.map(source =>
		({ ...source, excerpt: compact(source.excerpt, 160) })), new Set(idsUsed), receiptStatuses(row?.groups), request.lastTurn);
	if (!actor && row && Array.isArray(row.ids)) result.lastTurn = { entryId: row.id, position: row.position };
	return result;
}
