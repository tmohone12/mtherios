import { describe, expect, it } from 'vitest';
import { memoryGraphRequestSchema } from '$lib/contracts/memoryGraph';
import { memoryNodeSchema, memoryRetrieveRequestSchema, type MemoryNode } from '$lib/contracts/memory';
import { projectMemoryGraph, receiptStatuses } from './graph';
import { activeMemoryCandidates, buildMemoryPacket, scoreMemoryNode } from './ranking';
import { actorScopedMemoryNodes } from './retrieval';

const keeper = { id: 'keeper', type: 'character', name: 'Ysra' };
const beacon = { id: 'beacon', type: 'location', name: 'Sea light' };
const base = memoryNodeSchema.parse({
	id: 'first', storyId: 'island', title: 'The bell', type: 'episodic', visibility: 'public',
	content: 'The bell rang before the light went out.', importance: 0.9, locationId: beacon.id,
	entityIds: [keeper.id, 'hidden_harbor'], sourceEntryIds: ['visible', 'hidden_entry'],
	metadata: { occurredTurn: 7, internal: 'raw prompt' },
	createdAt: '2026-10-31T09:00:00Z', updatedAt: '2026-10-31T09:00:00Z',
});
const request = memoryRetrieveRequestSchema.parse({
	storyId: 'island', sceneEntityIds: [keeper.id], locationId: beacon.id, query: 'bell',
});
const sources = [{ id: 'visible', position: 10, excerpt: 'Source passage.' }];
function graph(rows: MemoryNode[], actor: typeof keeper | null = null) {
	const packet = buildMemoryPacket(rows, request);
	return projectMemoryGraph({ ...packet, storyId: 'island', query: 'bell' }, 1200,
		actor, [keeper, beacon], sources, new Set(['first']));
}

describe('local recall graph', () => {
	it('separates the last prompt from player search and classifies only the memory group', () => {
		expect(memoryGraphRequestSchema.safeParse({ lastTurn: true, actorEntityId: 'keeper' }).success).toBe(false);
		expect(memoryGraphRequestSchema.safeParse({ lastTurn: true, query: 'anything' }).success).toBe(false);
		const statuses = receiptStatuses([
			{ kind: 'memoryNodes', sentIds: ['first', 'second'], partialIds: ['second'], omittedIds: ['third'] },
			{ kind: 'characters', sentIds: ['keeper'] },
		]);
		expect(Object.fromEntries(statuses)).toEqual({ first: 'sent', second: 'partial', third: 'omitted' });
		const packet = { ...buildMemoryPacket([base], request), storyId: 'island', query: 'bell' };
		expect(projectMemoryGraph(packet, 680, null, [keeper], sources, new Set(['first']), statuses, true)
			.memories[0]).toMatchObject({ promptStatus: 'sent', usedLastTurn: true });
		expect(receiptStatuses(null).size).toBe(0);
	});
	it('rejects privilege flags and unbounded inputs', () => {
		for (const input of [{ includeSecret: true }, { includeSemantic: true }, { storyId: 'other' },
			{ sceneEntityIds: Array(25).fill('a') }, { tokenBudget: 2500 }, { query: 'x'.repeat(501) }]) {
			expect(memoryGraphRequestSchema.safeParse(input).success).toBe(false);
		}
	});
	it('links only selected visible evidence, filters receipts, explains why and labels actual prior use', () => {
		const view = graph([base, { ...base, id: 'hidden', visibility: 'secret', content: 'undercover' },
			{ ...base, storyId: 'other', id: 'cross', content: 'foreign' },
			{ ...base, id: 'ooc', metadata: { nonCanon: true }, content: 'admin edit' }]);
		expect(view.memories).toHaveLength(1);
		expect(view.memories[0]).toMatchObject({ sources, usedLastTurn: true, turn: 7,
			signals: expect.arrayContaining(['In this scene', 'Here', 'Matches search']),
			links: [{ entityId: beacon.id, relation: 'at' }, { entityId: keeper.id, relation: 'involves' }],
		});
		expect(JSON.stringify(view)).not.toMatch(/hidden_|raw prompt|foreign|undercover|admin edit/);
	});
	it('reduces an actor to witnessed claims and its own belief, without the underlying player passages', () => {
		const nodes = actorScopedMemoryNodes([
			{ ...base, metadata: { occurredTurn: 7, actorClaims: [
				{ knownBy: ['keeper'], kind: 'witnessed', text: 'Heard the bell.' },
				{ knownBy: ['other'], kind: 'learned', text: 'Private confession.' },
			] } },
			{ ...base, id: 'doubt', type: 'npc_belief', title: 'Doubt', content: 'The bell may be cracked.',
				metadata: { believerEntityId: 'keeper', confidence: 0.63 } },
		], 'keeper');
		expect(nodes.every(node => !node.locationId && !node.sourceEntryIds.length && !node.sourceEventIds.length &&
			!node.sourcePatchIds.length && node.entityIds.length === 1 && node.entityIds[0] === keeper.id)).toBe(true);
		const view = graph(nodes, keeper);
		expect(view.memories.find(m => m.type === 'episodic')).toMatchObject({
			signals: expect.arrayContaining(['Witnessed']), turn: 7,
		});
		expect(view.entities).toEqual([keeper]);
		expect(view.memories.map(m => m.links[0].relation).sort()).toEqual(['believes', 'knows']);
		expect(view.memories.find(m => m.type === 'npc_belief')?.confidence).toBe(0.63);
		expect(JSON.stringify(view)).not.toMatch(/Source passage|light went out|Private confession|beacon|hidden_harbor/);
		expect(view.memories.every(m => !m.usedLastTurn && !m.sources.length)).toBe(true);
	});
	it('does not promote a withdrawn memory through a viewpoint switch', () => {
		const rows = activeMemoryCandidates([
			{ ...base, metadata: { actorClaims: [{ knownBy: [keeper.id], kind: 'learned', text: 'False.' }] } },
			{ ...base, id: 'withdrawn', metadata: { supersessionMarker: true, supersedesId: 'first' } },
		]);
		expect(graph(actorScopedMemoryNodes(rows, keeper.id), keeper).memories).toEqual([]);
	});
	it('gives a linked name a smaller boost than actual scene presence', () => {
		const remote = { ...request, sceneEntityIds: [] };
		const mentioned = { ...remote, mentionedEntityIds: [keeper.id] };
		expect(scoreMemoryNode(base, mentioned)).toBeGreaterThan(scoreMemoryNode(base, remote));
		expect(scoreMemoryNode(base, mentioned)).toBeLessThan(scoreMemoryNode(base, request));
	});
});
