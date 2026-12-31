import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { memoryGraphSchema, type GraphEntity, type MemoryGraph } from '$lib/contracts/memoryGraph';
import MemoryEvidenceView from './MemoryEvidenceView.svelte';

const keeper: GraphEntity = { id: 'keeper', name: 'Ysra', type: 'character' };
const beacon: GraphEntity = { id: 'beacon', name: 'Sea light', type: 'location' };
const playerGraph: MemoryGraph = memoryGraphSchema.parse({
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
	],
});
const actorGraph: MemoryGraph = memoryGraphSchema.parse({
	...playerGraph,
	actor: keeper,
	entities: [keeper],
	memories: playerGraph.memories.map(memory => ({
		...memory,
		links: memory.links.filter(link => link.entityId === keeper.id),
		sources: [],
		usedLastTurn: false,
		promptStatus: undefined,
	})),
});
const emptyGraph: MemoryGraph = memoryGraphSchema.parse({ ...playerGraph, entities: [], memories: [] });

type Props = {
	graph?: MemoryGraph | null;
	busy?: boolean;
	failure?: string;
	selectedKey?: string;
	entityId?: string;
	historyOpen?: boolean;
	actorId?: string;
	canReset?: boolean;
	portrait?: Map<string, string>;
};

function props(overrides: Props = {}) {
	return {
		graph: playerGraph,
		busy: false,
		failure: '',
		selectedKey: 'm0',
		entityId: '',
		historyOpen: false,
		actorId: '',
		canReset: false,
		portrait: new Map<string, string>(),
		onSelectMemory: () => {},
		onSelectEntity: () => {},
		onSeeThrough: () => {},
		onOpenRecord: () => {},
		onReadSource: () => {},
		onRetry: () => {},
		onReset: () => {},
		onReturnToStory: () => {},
		...overrides,
	};
}

describe('memory evidence list and detail', () => {
	it('renders every recalled memory in a list and the selected player detail with sources and reasons', () => {
		const { body } = render(MemoryEvidenceView, { props: props() });
		expect(body).toContain('Scene recall');
		expect(body).toContain('2 memories');
		expect(body).toContain('~250 of 680 tokens');
		expect(body).toMatch(/<ul class="memory-list/);
		for (const label of ['The bell', 'Ysra’s belief', 'Experience · Turn 7', 'Belief · Turn 3']) {
			expect(body).toContain(label);
		}
		expect(body).toContain('The bell rang before the light went out.');
		expect(body).toContain('Why it surfaced');
		expect(body).toContain('Here');
		expect(body).toContain('Matches search');
		expect(body).toContain('Sent to narrator');
		expect(body).toContain('Linked records');
		expect(body).toContain('Sea light');
		expect(body).toContain('Ysra');
		expect(body).toContain('Place');
		expect(body).toContain('Involves');
		expect(body).toContain('Source passages');
		expect(body).toContain('Entry 11');
		expect(body).toContain('Source passage.');
		expect(body).toContain('Read in story');
		expect(body).not.toContain('Prompt details');
		expect(body).toContain('Local preview · No model calls.');
	});

	it('shows the selected memory first and marks list selection state for assistive tech', () => {
		const second = render(MemoryEvidenceView, { props: props({ selectedKey: 'm1' }) });
		expect(second.body).toContain('The bell may be cracked.');
		expect(second.body).toContain('Personal belief · 63% confidence. It may be mistaken.');
		expect(second.body).toContain('Recent turn');
		expect(second.body).toContain('Believed by');
		const rows = second.body.split('class="memory-row');
		expect(rows[1]).toContain('aria-pressed="false"');
		expect(rows[2]).toContain('aria-pressed="true"');
	});

	it('keeps graph-facing controls and drawing out of the evidence view', () => {
		const { body } = render(MemoryEvidenceView, { props: props() });
		for (const removed of ['Graph view', 'List view', 'class="sky"', 'class="dial"', 'class="trail', 'class="leaf', 'anchor-dot', 'atlas-']) {
			expect(body).not.toContain(removed);
		}
		expect(body).not.toMatch(/<svg[^>]*focusable="false"/);
	});

	it('distinguishes last-turn prompt evidence from the scene preview', () => {
		const history = render(MemoryEvidenceView, { props: props({ historyOpen: true }) });
		expect(history.body).toContain('Last turn');
		expect(history.body).toContain('Prompt details');
		expect(history.body).toContain('Sent to narrator');
		expect(history.body).toContain('Retrieval happens before the prompt is trimmed. Private and deleted records stay hidden.');
		expect(history.body).not.toContain('Why it surfaced');
		expect(history.body).not.toContain('~250 of 680 tokens');
		const omitted = render(MemoryEvidenceView, {
			props: props({ historyOpen: true, graph: { ...playerGraph, memories: [{ ...playerGraph.memories[0], promptStatus: 'omitted' }, playerGraph.memories[1]] } }),
		});
		expect(omitted.body).toContain('Left out of prompt');
	});

	it('renders an actor viewpoint without player source passages', () => {
		const { body } = render(MemoryEvidenceView, {
			props: props({ graph: actorGraph, actorId: 'keeper', selectedKey: 'm1' }),
		});
		expect(body).toMatch(/<strong[^>]*>Ysra<\/strong>/);
		expect(body).toContain('Only Ysra’s visible beliefs and learned claims are shown.');
		expect(body).toContain('Personal belief · 63% confidence. It may be mistaken.');
		expect(body).toContain('Believed by');
		expect(body).not.toContain('Source passages');
		expect(body).not.toContain('Read in story');
		expect(body).not.toContain('The bell rang before the light went out.');
	});
});

describe('memory evidence states', () => {
	it('renders linked-record details, connected memories, Lore and see-through actions', () => {
		const entity = render(MemoryEvidenceView, { props: props({ entityId: 'keeper' }) });
		expect(entity.body).toContain('Connected memories');
		expect(entity.body).toContain('Open in people and places');
		expect(entity.body).toContain('View their memories');
		expect(entity.body).toContain('The bell');
		expect(entity.body).toContain('Ysra’s belief');
		const actorEntity = render(MemoryEvidenceView, { props: props({ entityId: 'keeper', actorId: 'keeper' }) });
		expect(actorEntity.body).not.toContain('View their memories');
		expect(actorEntity.body).toContain('Open in people and places');
	});

	it.each([
		[{ graph: emptyGraph, canReset: false }, ['No memories to show yet', 'Return to the story']],
		[{ graph: emptyGraph, canReset: true }, ['No memories to show yet', 'Show the whole scene']],
		[{ graph: emptyGraph, historyOpen: true, canReset: true }, ['No visible memories on this turn', 'Show the whole scene']],
		[{ graph: { ...emptyGraph, actor: keeper }, actorId: 'keeper', canReset: true }, ['No shared memories for Ysra', 'Show the whole scene']],
	] as const)('renders the empty state %#', (overrides, expected) => {
		const { body } = render(MemoryEvidenceView, { props: props(overrides) });
		for (const text of expected) expect(body).toContain(text);
	});

	it('shows loading, retry and reset for failures', () => {
		const busy = render(MemoryEvidenceView, { props: props({ busy: true, graph: null }) });
		expect(busy.body).toContain('role="status"');
		expect(busy.body).toContain('Tracing memories…');

		const failed = render(MemoryEvidenceView, { props: props({ graph: null, failure: 'Could not read this viewpoint. Try again or choose another character.' }) });
		expect(failed.body).toContain('role="alert"');
		expect(failed.body).toContain('Could not read this viewpoint.');
		expect(failed.body).toContain('Try again');
		expect(failed.body).toContain('Return to player view');
	});

	it('keeps the partial-source warning above the evidence list', () => {
		const { body } = render(MemoryEvidenceView, { props: props({ graph: { ...playerGraph, partial: true } }) });
		expect(body).toContain('A memory source was unavailable. The preview may be incomplete.');
		expect(body.indexOf('A memory source was unavailable')).toBeLessThan(body.indexOf('The bell'));
	});
});
