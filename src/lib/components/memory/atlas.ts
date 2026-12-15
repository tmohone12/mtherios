import type { GraphEntity, GraphMemory, MemoryGraph } from '$lib/contracts/memoryGraph';

export const memoryLabels: Record<GraphMemory['type'], string> = {
	canonical: 'World fact', hot: 'Scene', episodic: 'Experience', plot_ledger: 'Commitment',
	npc_belief: 'Belief', faction: 'Faction', procedural: 'Rule',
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

type Position = { x: number; y: number };
type Anchor = Position & { value: GraphEntity; degree: number };
type Leaf = Position & { value: GraphMemory; right: boolean };
export interface Trail {
	path: string; key: string; entityId: string; relation: GraphMemory['links'][number]['relation'];
}

/** Keep all memories visible. When many people are linked, pin the selected ones
 * in the center and leave the rest accessible from the evidence inspector. */
export function layoutAtlas(graph: MemoryGraph, width: number, focusId: string) {
	const narrow = width < 570;
	const counts = new Map<string, number>();
	for (const memory of graph.memories) {
		for (const link of memory.links) counts.set(link.entityId, (counts.get(link.entityId) ?? 0) + 1);
	}
	const ordered = graph.entities.map(value => ({ value, degree: counts.get(value.id) ?? 0 }))
		.sort((a, b) => b.degree - a.degree || a.value.name.localeCompare(b.value.name));
	const primary = ordered.slice(0, 5);
	const pinned = ordered.find(item => item.value.id === focusId);
	if (pinned && !primary.includes(pinned)) primary[primary.length - 1] = pinned;
	const size = graph.memories.length;
	const lateralRows = narrow ? size : Math.ceil(size / 2);
	const height = Math.max(narrow ? 285 : 365, lateralRows * (narrow ? 72 : 98), primary.length * 81) + 24;
	const y = (index: number, count: number) => Math.round((index + 0.5) * (height - 24) / count + 12);
	const first = narrow ? Math.round(width * 0.42) : Math.min(166, Math.round(width * .237));
	const anchors: Anchor[] = primary.map(({ value, degree }, i) => ({
		value, degree, x: narrow ? Math.round(width * .78) : Math.round(width / 2),
		y: y(i, primary.length),
	}));
	const leaves: Leaf[] = graph.memories.map((value, i) => {
		const right = !narrow && i % 2 === 1;
		const count = right ? size - lateralRows : lateralRows;
		return { value, right, x: right ? width - first : first, y: y(narrow ? i : Math.floor(i / 2), count) };
	});
	const trails: Trail[] = [];
	for (const leaf of leaves) {
		for (const link of leaf.value.links) {
			const anchor = anchors.find(node => node.value.id === link.entityId);
			if (!anchor) continue;
			const control = (leaf.x + anchor.x) / 2;
			trails.push({ key: leaf.value.key, ...link,
				path: `M ${leaf.x} ${leaf.y} C ${control} ${leaf.y}, ${control} ${anchor.y}, ${anchor.x} ${anchor.y}`,
			});
		}
	}
	return { width, height, narrow, leaves, anchors, trails, ordered };
}
