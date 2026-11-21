import { describe, expect, it } from 'vitest';
import { compactWikiContextForPrompt } from './promptPacket';
import { buildMemoryPacket, memoryQueryNameTokens, memoryQueryTokens } from '$lib/server/memory/ranking';
import type { MemoryNode, MemoryRetrieveRequest } from '$lib/contracts/memory';

const page = [
	'# Wiki Context',
	'',
	'Query: Scene setting: The Red Keep, the small council chamber',
	'',
	'## Sources',
	'[1] The Red Keep, the small council chamber (wiki/locations/the-red-keep--entity_9.md)',
	'',
	'## [1] The Red Keep, the small council chamber',
	'Path: wiki/locations/the-red-keep--entity_9.md',
	'Layer: wiki; distance: 0',
	'',
	'The Red Keep   the small council chamber',
	'Identity',
	'  Type: location',
	'  Status: active',
	'  Visibility: player known',
	'  Aliases: The Red Keep, the small council chamber',
	'Description',
	'Cedar fire on the hearth and four marble spheres on the long oak table.',
	'Related Events',
	'  Turn resolved (scene transition, player known)',
	'  Braavosi envoy invited to court (rumor, public)',
	'  Turn resolved (scene transition, player known)',
	'Canon State',
	'',
	'Sources',
	'  source entry: narration 5dca4489 1af9 400a',
	'',
	'## [2] The lower vaults',
	'Path: wiki/locations/the-lower-vaults--entity_6.md',
	'Description',
	' No description yet.',
	'Related Events',
	'  Turn resolved (scene transition, player known)',
].join('\n');

describe('wiki context for the narrator', () => {
	it('keeps descriptions and titled events and drops paths, record fields, source ids and event stubs', () => {
		const compact = compactWikiContextForPrompt(page);
		expect(compact).toContain('## [1] The Red Keep, the small council chamber');
		expect(compact).toContain('Cedar fire on the hearth');
		expect(compact).toContain('Braavosi envoy invited to court (rumor, public)');
		for (const noise of ['Path:', 'Layer:', 'Type: location', 'Visibility:', 'Turn resolved', 'source entry', 'No description yet', 'Canon State', 'Aliases:', '## Sources', 'Identity']) expect(compact).not.toContain(noise);
		expect(compact.length).toBeLessThan(page.length * 0.5);
		expect(compactWikiContextForPrompt(null)).toBe('');
	});
});

function node(id: string, content: string, patch: Partial<MemoryNode> = {}): MemoryNode {
	return { id, storyId: 'story', type: 'episodic', title: 'Earlier narration', content, summary: null, keywords: [], entityIds: [], locationId: null,
		factionIds: [], threadIds: [], importance: 0.45, visibility: 'player_known', sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [],
		metadata: {}, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...patch } as MemoryNode;
}

const request = (query: string): MemoryRetrieveRequest => ({ storyId: 'story', query, includeSecret: true, sceneEntityIds: [], presentNpcIds: [], threadIds: [], tokenBudget: 1200 }) as MemoryRetrieveRequest;

describe('memory recall ranks on what the player asked about', () => {
	it('ignores filler words and finds the names', () => {
		expect(memoryQueryTokens('I ask Sansa what she wants to do now, and whether she wishes to go home to Winterfell')).toEqual(['sansa', 'home', 'winterfell']);
		expect(memoryQueryTokens('I continue.')).toEqual([]);
		expect(memoryQueryNameTokens('What did Tyrion tell me about his first wife Tysha?')).toEqual(['tyrion', 'tysha']);
	});

	it('puts the passage about the named person ahead of one that only shares common words', () => {
		const filler = node('filler', 'She wants to know now whether he wishes to go home, and she wants it settled now, whether or not he wishes it.');
		const about = node('about', 'Sansa stood at the rail and said nothing of Winterfell.');
		const ranked = buildMemoryPacket([filler, about], request('I ask Sansa what she wants to do now, and whether she wishes to go home to Winterfell'));
		expect(ranked.nodes[0].id).toBe('about');
	});

	it('sends only scene-tied memory when the player just says to continue', () => {
		const old = node('old', 'A bargain struck long ago about a warehouse.', { type: 'plot_ledger', importance: 0.9 } as Partial<MemoryNode>);
		const here = node('here', 'Varys waits in this room with a letter.', { entityIds: ['varys'] });
		const ranked = buildMemoryPacket([old, here], { ...request('I continue.'), sceneEntityIds: ['varys'] } as MemoryRetrieveRequest);
		expect(ranked.nodes.map(item => item.id)).toEqual(['here']);
	});
});
