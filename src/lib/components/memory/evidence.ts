import type { GraphEntity, GraphMemory, MemoryGraph, MemoryGraphRequest } from '$lib/contracts/memoryGraph';

export const memoryLabels: Record<GraphMemory['type'], string> = {
	canonical: 'World fact', hot: 'Scene', episodic: 'Experience', plot_ledger: 'Commitment',
	npc_belief: 'Belief', faction: 'Faction', procedural: 'Rule',
};

export const relationLabel: Record<GraphMemory['links'][number]['relation'], string> = {
	involves: 'Involves', believes: 'Believed by', knows: 'Known by', at: 'Place',
};

export const promptLabels: Record<NonNullable<GraphMemory['promptStatus']>, string> = {
	sent: 'Sent to narrator', partial: 'Partly sent', omitted: 'Left out of prompt',
};

export function loreSection(entity: GraphEntity) {
	switch (entity.type) {
		case 'character': return 'characters';
		case 'location': return 'locations';
		case 'item': return 'items';
		case 'concept': return 'concepts';
		default: return 'entities';
	}
}

export interface EvidenceRequestInput {
	history: boolean;
	actorId: string;
	submitted: string;
	sceneEntityIds: string[];
	presentNpcIds: string[];
	tokenBudget: number;
}

/** One scoped memory.graph read: last turn wins over actor and search, matching the contract's player-only receipt. */
export function memoryEvidenceRequest(input: EvidenceRequestInput): MemoryGraphRequest {
	const query = input.history ? '' : input.submitted;
	return {
		query,
		...(input.history ? { lastTurn: true } : input.actorId ? { actorEntityId: input.actorId } : {}),
		sceneEntityIds: input.sceneEntityIds.slice(0, 24),
		presentNpcIds: input.presentNpcIds,
		tokenBudget: input.tokenBudget,
	};
}

export interface EvidenceSelection {
	selectedKey: string;
	entityId: string;
}

export function selectMemory(_selection: EvidenceSelection, memory: GraphMemory): EvidenceSelection {
	return { selectedKey: memory.key, entityId: '' };
}

export function selectEntity(selection: EvidenceSelection, entity: GraphEntity): EvidenceSelection {
	return { ...selection, entityId: entity.id };
}

export interface EvidenceView {
	selected: GraphMemory | null;
	focused: GraphEntity | null;
	records: Map<string, GraphEntity>;
	connections: GraphMemory[];
}

export function memoryEvidenceView(graph: MemoryGraph | null, selectedKey: string, entityId: string): EvidenceView {
	const selected = graph?.memories.find(item => item.key === selectedKey) ?? graph?.memories[0] ?? null;
	const focused = graph?.entities.find(item => item.id === entityId) ?? null;
	const records = new Map((graph?.entities ?? []).map(entity => [entity.id, entity] as const));
	const connections = graph?.memories.filter(item => item.links.some(edge => edge.entityId === entityId)) ?? [];
	return { selected, focused, records, connections };
}

/** Drops late results and failures from a previous story, viewpoint or history scope. */
export function createLatestRequest() {
	let latest = 0;
	return {
		start<T>(
			run: () => Promise<T>,
			onSuccess: (value: T) => void,
			onFailure: () => void,
			onSettled: () => void,
		): Promise<void> {
			const token = ++latest;
			return run().then(
				value => { if (token === latest) onSuccess(value); },
				() => { if (token === latest) onFailure(); },
			).finally(() => { if (token === latest) onSettled(); });
		},
		invalidate() { latest += 1; },
	};
}
