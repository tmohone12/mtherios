import { describe, expect, it } from 'vitest';
import { memoryGraphSchema } from '$lib/contracts/memoryGraph';
import { layoutAtlas } from './atlas';

const entities = Array.from({ length: 8 }, (_, i) => ({ id: 'c' + i, type: 'character', name: 'Keeper ' + i }));
const graph = memoryGraphSchema.parse({
	actor: null, entities, tokenEstimate: 250, tokenBudget: 680, partial: false,
	memories: entities.map((entity, i) => ({
		key: 'm' + i, type: 'episodic', title: 'Encounter', text: 'A memory', turn: null,
		confidence: null, estimatedTokens: 20, signals: [], usedLastTurn: false,
		links: [{ entityId: entity.id, relation: 'involves' }], sources: [],
	})),
});
describe('memory atlas layout', () => {
	it.each([270, 375, 580, 860, 1330])('keeps evidence in bounds at width %d and draws only supported links', width => {
		const layout = layoutAtlas(graph, width, 'c7');
		expect(layout.leaves).toHaveLength(8);
		expect(layout.anchors.some(node => node.value.id === 'c7')).toBe(true);
		for (const node of [...layout.anchors, ...layout.leaves]) {
			expect(node.x).toBeGreaterThan(0);
			expect(node.x).toBeLessThan(width);
			expect(node.y).toBeGreaterThan(0);
			expect(node.y).toBeLessThan(layout.height);
		}
		for (const edge of layout.trails) {
			expect(graph.memories.find(m => m.key === edge.key)?.links).toContainEqual({ entityId: edge.entityId, relation: edge.relation });
			expect(edge.path).not.toContain('NaN');
		}
	});
	it('keeps memories without links available without inventing edges', () => {
		const layout = layoutAtlas({ ...graph, entities: [], memories: [{ ...graph.memories[0], links: [] }] }, 690, '');
		expect(layout.leaves).toHaveLength(1);
		expect(layout.trails).toEqual([]);
	});
});
