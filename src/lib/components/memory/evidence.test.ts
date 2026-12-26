import { describe, expect, it } from 'vitest';
import { memoryGraphRequestSchema, memoryGraphSchema, type GraphEntity, type MemoryGraph } from '$lib/contracts/memoryGraph';
import {
	createLatestRequest,
	loreSection,
	memoryEvidenceRequest,
	memoryEvidenceView,
	memoryLabels,
	promptLabels,
	relationLabel,
	selectEntity,
	selectMemory,
} from './evidence';

const keeper: GraphEntity = { id: 'keeper', name: 'Ysra', type: 'character' };
const beacon: GraphEntity = { id: 'beacon', name: 'Sea light', type: 'location' };
const graph = memoryGraphSchema.parse({
	actor: null,
	entities: [keeper, beacon],
	tokenEstimate: 250,
	tokenBudget: 680,
	partial: false,
	memories: [
		{
			key: 'm0', type: 'episodic', title: 'The bell', text: 'The bell rang before the light went out.',
			turn: 7, confidence: null, estimatedTokens: 20, signals: ['Here', 'Matches search'],
			usedLastTurn: true, promptStatus: 'sent',
			links: [{ entityId: beacon.id, relation: 'at' }, { entityId: keeper.id, relation: 'involves' }],
			sources: [{ id: 'entry-1', position: 10, excerpt: 'Source passage.' }],
		},
		{
			key: 'm1', type: 'npc_belief', title: 'Ysra’s belief', text: 'The bell may be cracked.',
			turn: 3, confidence: 0.63, estimatedTokens: 18, signals: ['Recent turn'],
			usedLastTurn: false, links: [{ entityId: keeper.id, relation: 'believes' }], sources: [],
		},
		{
			key: 'm2', type: 'canonical', title: 'Harbor law', text: 'No bell after dark.',
			turn: null, confidence: null, estimatedTokens: 12, signals: ['Importance'],
			usedLastTurn: false, links: [], sources: [],
		},
	],
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

describe('memory evidence request', () => {
	const base = {
		history: false,
		actorId: '',
		submitted: 'bell',
		sceneEntityIds: Array.from({ length: 30 }, (_, index) => `entity-${index}`),
		presentNpcIds: ['keeper'],
		tokenBudget: 680,
	};

	it('asks for a bounded scene preview with the submitted search and no viewpoint override', () => {
		const request = memoryEvidenceRequest(base);
		expect(request).toEqual({
			query: 'bell',
			sceneEntityIds: base.sceneEntityIds.slice(0, 24),
			presentNpcIds: ['keeper'],
			tokenBudget: 680,
		});
		expect(request).not.toHaveProperty('lastTurn');
		expect(request).not.toHaveProperty('actorEntityId');
		expect(request.sceneEntityIds).toHaveLength(24);
		expect(request.sceneEntityIds).not.toBe(base.sceneEntityIds);
		expect(memoryGraphRequestSchema.safeParse(request).success).toBe(true);
	});

	it('keeps the search while reading through an actor viewpoint', () => {
		const request = memoryEvidenceRequest({ ...base, actorId: 'keeper' });
		expect(request).toMatchObject({ query: 'bell', actorEntityId: 'keeper' });
		expect(request).not.toHaveProperty('lastTurn');
		expect(memoryGraphRequestSchema.safeParse(request).success).toBe(true);
	});

	it('makes last turn a player-only receipt read even when an actor was selected', () => {
		const request = memoryEvidenceRequest({ ...base, history: true, actorId: 'keeper', submitted: 'bell' });
		expect(request).toEqual({
			query: '',
			lastTurn: true,
			sceneEntityIds: base.sceneEntityIds.slice(0, 24),
			presentNpcIds: ['keeper'],
			tokenBudget: 680,
		});
		expect(request).not.toHaveProperty('actorEntityId');
		expect(memoryGraphRequestSchema.safeParse(request).success).toBe(true);
		// Contrast: combining last turn with an actor or query is rejected by the contract.
		expect(memoryGraphRequestSchema.safeParse({ lastTurn: true, actorEntityId: 'keeper', query: 'bell' }).success).toBe(false);
	});
});

describe('memory evidence selection', () => {
	it('falls back to the first memory and resolves linked records for the detail pane', () => {
		const view = memoryEvidenceView(graph, '', '');
		expect(view.selected).toEqual(graph.memories[0]);
		expect(view.focused).toBeNull();
		expect(view.records.get('keeper')).toEqual(keeper);
		expect(view.records.get('beacon')).toEqual(beacon);
		expect(view.connections).toEqual([]);
	});

	it('moves between memories, linked records and back without losing the selected memory', () => {
		const initial = { selectedKey: '', entityId: '' };
		const first = selectMemory(initial, graph.memories[1]);
		expect(first).toEqual({ selectedKey: 'm1', entityId: '' });
		const memoryView = memoryEvidenceView(graph, first.selectedKey, first.entityId);
		expect(memoryView.selected).toEqual(graph.memories[1]);
		expect(memoryView.focused).toBeNull();

		const focusedSelection = selectEntity(first, keeper);
		const entityView = memoryEvidenceView(graph, focusedSelection.selectedKey, focusedSelection.entityId);
		expect(entityView.focused).toEqual(keeper);
		expect(entityView.connections.map(memory => memory.key)).toEqual(['m0', 'm1']);
		expect(entityView.selected).toEqual(graph.memories[1]);

		const back = selectMemory(focusedSelection, graph.memories[2]);
		expect(back).toEqual({ selectedKey: 'm2', entityId: '' });
		const backView = memoryEvidenceView(graph, back.selectedKey, back.entityId);
		expect(backView.selected).toEqual(graph.memories[2]);
		expect(backView.focused).toBeNull();
	});

	it('has no selection, records or connections without a response', () => {
		const view = memoryEvidenceView(null, 'm0', 'keeper');
		expect(view).toEqual({ selected: null, focused: null, records: new Map(), connections: [] });
	});
});

describe('latest request gate', () => {
	it('applies only the newest success and settles it once', async () => {
		const requests = createLatestRequest();
		const first = deferred<MemoryGraph>();
		const second = deferred<MemoryGraph>();
		const events: string[] = [];
		const firstRun = requests.start(
			() => first.promise,
			() => events.push('first applied'),
			() => events.push('first failed'),
			() => events.push('first settled'),
		);
		const secondRun = requests.start(
			() => second.promise,
			() => events.push('second applied'),
			() => events.push('second failed'),
			() => events.push('second settled'),
		);
		const actorGraph = { ...graph, actor: keeper };
		second.resolve(actorGraph);
		await secondRun;
		first.resolve(graph);
		await firstRun;
		expect(events).toEqual(['second applied', 'second settled']);
	});

	it('hides a late failure from a changed viewpoint or story', async () => {
		const requests = createLatestRequest();
		const first = deferred<MemoryGraph>();
		const second = deferred<MemoryGraph>();
		const events: string[] = [];
		const firstRun = requests.start(
			() => first.promise,
			() => events.push('first applied'),
			() => events.push('first failed'),
			() => events.push('first settled'),
		);
		const secondRun = requests.start(
			() => second.promise,
			() => events.push('second applied'),
			() => events.push('second failed'),
			() => events.push('second settled'),
		);
		first.reject(new Error('old viewpoint failed'));
		await firstRun;
		second.reject(new Error('current viewpoint failed'));
		await secondRun;
		expect(events).toEqual(['second failed', 'second settled']);
	});

	it('ignores a response after its effect was invalidated', async () => {
		const requests = createLatestRequest();
		const pending = deferred<MemoryGraph>();
		const events: string[] = [];
		const run = requests.start(
			() => pending.promise,
			() => events.push('applied'),
			() => events.push('failed'),
			() => events.push('settled'),
		);
		requests.invalidate();
		pending.resolve(graph);
		await run;
		expect(events).toEqual([]);
	});

	it('reports a current failure and settles once', async () => {
		const requests = createLatestRequest();
		const pending = deferred<MemoryGraph>();
		const events: string[] = [];
		const run = requests.start(
			() => pending.promise,
			() => events.push('applied'),
			() => events.push('failed'),
			() => events.push('settled'),
		);
		pending.reject(new Error('offline'));
		await run;
		expect(events).toEqual(['failed', 'settled']);
	});
});

describe('memory evidence labels', () => {
	it('keeps the memory types, relations, prompt statuses and lore sections mapped', () => {
		expect(memoryLabels).toEqual({
			canonical: 'World fact', hot: 'Scene', episodic: 'Experience', plot_ledger: 'Commitment',
			npc_belief: 'Belief', faction: 'Faction', procedural: 'Rule',
		});
		expect(relationLabel).toEqual({ involves: 'Involves', believes: 'Believed by', knows: 'Known by', at: 'Place' });
		expect(promptLabels).toEqual({ sent: 'Sent to narrator', partial: 'Partly sent', omitted: 'Left out of prompt' });
		expect(loreSection({ id: 'c', name: 'C', type: 'character' })).toBe('characters');
		expect(loreSection({ id: 'l', name: 'L', type: 'location' })).toBe('locations');
		expect(loreSection({ id: 'i', name: 'I', type: 'item' })).toBe('items');
		expect(loreSection({ id: 'k', name: 'K', type: 'concept' })).toBe('concepts');
		expect(loreSection({ id: 'e', name: 'E', type: 'faction' })).toBe('entities');
	});
});
