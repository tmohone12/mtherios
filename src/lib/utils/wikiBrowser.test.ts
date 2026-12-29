import { describe, expect, it } from 'vitest';
import { defaultWikiPagePath, filterWikiPages, type WikiBrowserPage } from './wikiBrowser';
import { buildLocalWikiGraph } from './wikiGraph';

const pages: WikiBrowserPage[] = [
	{ path: 'index.md', title: 'Index', layer: 'root', tags: [], headings: ['Core'], excerpt: 'Start here.' },
	{ path: 'wiki/characters/mira.md', title: 'Mira', layer: 'wiki', type: 'character', tags: ['scout'], headings: ['Biography'], excerpt: 'Harbor scout.' },
	{ path: 'raw/transcript/000001.md', title: 'Entry 1 - narration', layer: 'raw', type: 'raw_source', tags: [], headings: [], excerpt: 'Mira arrived at the dock.' },
	{ path: 'synthesis.md', title: 'Synthesis', layer: 'root', tags: [], headings: ['Current Shape'], excerpt: 'The shape of the campaign.' },
];

describe('filterWikiPages', () => {
	it('matches title, tags, headings and excerpts across search tokens', () => {
		expect(filterWikiPages(pages, { query: 'scout' }).map((page) => page.title)).toEqual(['Mira']);
		expect(filterWikiPages(pages, { query: 'campaign shape' }).map((page) => page.title)).toEqual(['Synthesis']);
		expect(filterWikiPages(pages, { query: 'mira dock' }).map((page) => page.title)).toEqual(['Entry 1 - narration']);
	});

	it('filters wiki and raw sources without dropping ordinary pages from All', () => {
		expect(filterWikiPages(pages, { layer: 'wiki' }).map((page) => page.path)).toEqual(['wiki/characters/mira.md']);
		expect(filterWikiPages(pages, { layer: 'sources' }).map((page) => page.title)).toEqual(['Entry 1 - narration']);
		expect(filterWikiPages(pages, { layer: 'all' })).toHaveLength(4);
	});

	it('prefers index.md as the landing page', () => {
		expect(defaultWikiPagePath(pages)).toBe('index.md');
		expect(defaultWikiPagePath(pages.filter((page) => page.path !== 'index.md'))).toBe('synthesis.md');
		expect(defaultWikiPagePath([])).toBeNull();
	});
});

describe('buildLocalWikiGraph', () => {
	const graphPages = [
		{ path: 'a.md', title: 'Alpha', layer: 'root' },
		{ path: 'b.md', title: 'Beta', layer: 'wiki' },
		{ path: 'c.md', title: 'Gamma', layer: 'wiki' },
		{ path: 'd.md', title: 'Delta', layer: 'raw' },
	];
	const edges = [
		{ from: 'a.md', to: 'b.md' },
		{ from: 'c.md', to: 'a.md' },
		{ from: 'c.md', to: 'd.md' },
	];

	it('builds a bounded neighborhood around the focus page', () => {
		const graph = buildLocalWikiGraph(graphPages, edges, 'a.md');
		expect(graph.nodes.map((node) => node.path).sort()).toEqual(['a.md', 'b.md', 'c.md']);
		expect(graph.nodes.find((node) => node.center)?.path).toBe('a.md');
		expect(graph.edges).toEqual([
			{ from: 'a.md', to: 'b.md' },
			{ from: 'c.md', to: 'a.md' },
		]);
		expect(graph.nodes).toHaveLength(3);
	});

	it('is deterministic and caps the number of nodes', () => {
		const first = buildLocalWikiGraph(graphPages, edges, 'a.md', { maxNodes: 2 });
		const second = buildLocalWikiGraph(graphPages, edges, 'a.md', { maxNodes: 2 });
		expect(first).toEqual(second);
		expect(first.nodes).toHaveLength(2);
		expect(first.edges.every((edge) => first.nodes.some((node) => node.path === edge.from) && first.nodes.some((node) => node.path === edge.to))).toBe(true);
	});

	it('handles empty or unknown focus pages', () => {
		expect(buildLocalWikiGraph([], [], 'a.md').nodes).toEqual([]);
		expect(buildLocalWikiGraph(graphPages, [], 'missing.md').nodes[0]?.center).toBe(true);
	});
});
