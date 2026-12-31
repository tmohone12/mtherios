import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

async function importScriptModule<T>(filePath: string): Promise<T> {
	return import(pathToFileURL(resolve(process.cwd(), filePath)).href) as Promise<T>;
}

type WikiPage = {
	relPath: string;
	path?: string;
	title: string;
	titleKey: string;
	layer: string;
	visibility: string;
	gmOnly: boolean;
	curated?: boolean;
	aliases: string[];
	headings: string[];
	links: string[];
	resolvedLinks: string[];
	brokenLinks: string[];
	ambiguousLinks: Array<{ target: string; candidates: string[] }>;
	backlinks: string[];
	body?: string;
	text?: string;
};

type WikiVault = {
	root: string;
	pages: WikiPage[];
	byPath: Map<string, WikiPage>;
	fromLocalIndex?: boolean;
	indexMetadata?: { collection?: string | null; [key: string]: unknown };
};

type LocalIndexSummary = {
	pages: number;
	links: number;
	resolvedLinks: number;
	brokenLinks: number;
	ambiguousLinks: number;
	aliases: number;
	gmOnly: number;
	byLayer: Record<string, number>;
};

type LocalIndex = {
	schemaVersion: number;
	collection: string | null;
	fingerprint: string;
	summary: LocalIndexSummary;
	pages: WikiPage[];
};

type SearchResult = {
	query: string;
	semanticError: string | null;
	searchMode: string;
	results: Array<{
		path: string;
		title: string;
		score: number;
		layer: string;
		visibility: string;
		gmOnly: boolean;
		aliases: string[];
		links: string[];
		backlinks: string[];
		text: string;
		neighbors: Array<{ path: string; title: string; distance: number }>;
	}>;
};

const { loadVault, resolveLink, resolvePage, followGraph } = await importScriptModule<{
	loadVault: (root: string) => Promise<WikiVault>;
	resolveLink: (vault: WikiVault, target: string) => { target: string; status: string; path?: string; candidates: string[] };
	resolvePage: (vault: WikiVault, query: string) => WikiPage | null;
	followGraph: (vault: WikiVault, seed: string, depth?: number) => { start: WikiPage | null; nodes: Array<{ page: WikiPage; distance: number }>; edges: Array<{ from: string; to: string }> };
}>('scripts/wiki-core/lib/vault.mjs');

const {
	writeLocalIndex,
	loadLocalIndex,
	readLocalIndex,
	loadVaultForSearch,
	localIndexPath,
} = await importScriptModule<{
	writeLocalIndex: (vaultPath: string, options?: { collection?: string | null; recreate?: boolean }) => Promise<{ ok: boolean; root: string; path: string; relativePath: string; collection: string | null; index: LocalIndex; summary: LocalIndexSummary }>;
	loadLocalIndex: (vaultPath: string, options?: { requireFresh?: boolean }) => Promise<WikiVault | null>;
	readLocalIndex: (vaultPath: string, options?: { requireFresh?: boolean }) => Promise<LocalIndex | null>;
	loadVaultForSearch: (vaultPath: string) => Promise<WikiVault>;
	localIndexPath: (vaultPath: string) => string;
}>('scripts/wiki-core/lib/local-index.mjs');

const { searchVault } = await importScriptModule<{
	searchVault: (vault: WikiVault, query: string, options?: { limit?: number; followDepth?: number; exact?: boolean; layer?: string | null }) => Promise<SearchResult>;
}>('scripts/wiki-core/lib/search.mjs');

const { lintVault } = await importScriptModule<{
	lintVault: (vault: WikiVault, options?: { thinChars?: number; orphanLayer?: 'derived' | 'all' }) => Promise<{
		ok: boolean;
		summary: { issueCount: number; brokenLinks: number; ambiguousLinks: number; duplicateTitles: number; [key: string]: unknown };
		brokenLinks: Array<{ pagePath: string; target: string }>;
		ambiguousLinks: Array<{ pagePath: string; target: string; candidates: string[] }>;
		duplicateTitles: Array<{ titleKey: string; pages: Array<{ path: string }> }>;
	}>;
}>('scripts/wiki-core/lib/lint.mjs');

const { buildContextPack } = await importScriptModule<{
	buildContextPack: (vault: WikiVault, search: unknown, options: Record<string, unknown>) => {
		pages: Array<{ path: string; title: string; visibility: string; gmOnly: boolean }>;
		contextMarkdown: string;
	};
}>('scripts/wiki-core/lib/context.mjs');

const tempRoots: string[] = [];

afterEach(async () => {
	vi.unstubAllGlobals();
	await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createVault(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(os.tmpdir(), 'mtherios-local-wiki-'));
	tempRoots.push(root);
	for (const [relPath, content] of Object.entries(files)) {
		const abs = join(root, relPath);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, 'utf8');
	}
	return root;
}

function fixtureFiles(): Record<string, string> {
	return {
		'wiki/characters/mara--abcd1234.md': [
			'---',
			'title: "Mara Vance"',
			'type: "character"',
			'aliases: ["Mara", "The Ember"]',
			'---',
			'# Mara Vance',
			'',
			'Mara keeps [[events/bell|the bell]] and [[wiki/concepts/oath|the oath]] in mind.',
		].join('\n'),
		'events/bell--0000be11.md': [
			'---',
			'title: "The Bell"',
			'type: "event"',
			'---',
			'# The Bell',
			'',
			'The bell rings twice when [[Mara]] calls.',
		].join('\n'),
		'wiki/concepts/oath.md': [
			'---',
			'title: "Oath"',
			'aliases: "Promise, Vow"',
			'type: "concept"',
			'---',
			'# Oath',
			'',
			'The oath binds itself to [[events/bell]].',
		].join('\n'),
		'curated/notes/secret.md': [
			'---',
			'title: "Curated Note"',
			'---',
			'# Curated Note',
			'',
			'GM note links [[wiki/characters/mara|Mara]] and [[curated/missing|Gone]].',
		].join('\n'),
		'curated/.history/old.md': '# Old revision\n\n[[wiki/characters/mara]]',
		'.hidden/secret.md': '# Hidden folder\n\nShould never be indexed.',
	};
}

describe('local Markdown wiki index', () => {
	it('indexes curated pages as gm-only wiki markdown, excludes hidden folders, and resolves path links and aliases', async () => {
		const root = await createVault(fixtureFiles());
		const vault = await loadVault(root);

		const paths = vault.pages.map((page) => page.relPath).sort();
		expect(paths).toEqual([
			'curated/notes/secret.md',
			'events/bell--0000be11.md',
			'wiki/characters/mara--abcd1234.md',
			'wiki/concepts/oath.md',
		]);
		expect(paths).not.toContain('curated/.history/old.md');
		expect(paths).not.toContain('.hidden/secret.md');

		const curated = vault.byPath.get('curated/notes/secret.md')!;
		expect(curated.layer).toBe('wiki');
		expect(curated.visibility).toBe('gm_only');
		expect(curated.gmOnly).toBe(true);
		expect(curated.curated).toBe(true);

		const mara = vault.byPath.get('wiki/characters/mara--abcd1234.md')!;
		expect(mara.aliases).toEqual(expect.arrayContaining(['Mara', 'The Ember']));
		expect(mara.resolvedLinks).toEqual(expect.arrayContaining([
			'events/bell--0000be11.md',
			'wiki/concepts/oath.md',
		]));
		// Stable path links work with or without the hash suffix and .md extension.
		expect(resolveLink(vault, 'wiki/characters/mara').path).toBe('wiki/characters/mara--abcd1234.md');
		expect(resolveLink(vault, 'events/bell').path).toBe('events/bell--0000be11.md');
		expect(resolveLink(vault, 'The Ember').path).toBe('wiki/characters/mara--abcd1234.md');
		expect(resolveLink(vault, 'wiki/characters/mara--abcd1234.md').status).toBe('resolved');
		expect(resolveLink(vault, 'curated/missing')).toMatchObject({ status: 'broken' });

		const bell = vault.byPath.get('events/bell--0000be11.md')!;
		expect(bell.backlinks).toEqual(expect.arrayContaining([
			'wiki/characters/mara--abcd1234.md',
			'wiki/concepts/oath.md',
		]));
		expect(curated.backlinks).toEqual([]);
	});

	it('writes and reads a fresh local index with search, links and aliases and no network access', async () => {
		const root = await createVault(fixtureFiles());
		const fetchMock = vi.fn(async () => { throw new Error('network must not be used'); });
		vi.stubGlobal('fetch', fetchMock);

		const written = await writeLocalIndex(root, { collection: 'story_local_ns' });
		expect(written.ok).toBe(true);
		expect(written.path).toBe(localIndexPath(root));
		expect(written.summary.pages).toBe(4);
		expect(written.summary.gmOnly).toBe(1);
		expect(written.summary.brokenLinks).toBe(1);
		expect(written.collection).toBe('story_local_ns');

		const stored = JSON.parse(await readFile(written.path, 'utf8')) as LocalIndex;
		expect(stored.schemaVersion).toBe(1);
		expect(stored.collection).toBe('story_local_ns');
		expect(stored.pages.map((page) => page.path)).not.toContain('curated/.history/old.md');
		expect(stored.pages.find((page) => page.path === 'curated/notes/secret.md')?.visibility).toBe('gm_only');

		const indexed = await loadVaultForSearch(root);
		expect(indexed.fromLocalIndex).toBe(true);
		expect(indexed.indexMetadata?.collection).toBe('story_local_ns');

		const byAlias = await searchVault(indexed, 'The Ember', { followDepth: 1 });
		expect(byAlias.semanticError).toBeNull();
		expect(byAlias.searchMode).toBe('local-lexical');
		expect(byAlias.results[0]?.path).toBe('wiki/characters/mara--abcd1234.md');
		expect(byAlias.results[0]?.aliases).toEqual(expect.arrayContaining(['The Ember']));
		expect(byAlias.results[0]?.backlinks).toEqual(expect.arrayContaining(['curated/notes/secret.md', 'events/bell--0000be11.md']));
		expect(byAlias.results[0]?.neighbors.length).toBeGreaterThan(0);

		const curatedSearch = await searchVault(indexed, 'GM note', { layer: 'wiki', followDepth: 0 });
		expect(curatedSearch.results[0]).toMatchObject({
			path: 'curated/notes/secret.md',
			visibility: 'gm_only',
			gmOnly: true,
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('detects stale local indexes and falls back to fresh Markdown', async () => {
		const root = await createVault(fixtureFiles());
		await writeLocalIndex(root);
		expect(await loadLocalIndex(root)).not.toBeNull();

		await writeFile(
			join(root, 'wiki/characters/mara--abcd1234.md'),
			'---\ntitle: "Mara Storm"\naliases: ["Mara"]\n---\n\n# Mara Storm\n\nA brand new storm description.',
			'utf8',
		);
		expect(await loadLocalIndex(root)).toBeNull();
		expect(await readLocalIndex(root)).toBeNull();

		const fresh = await loadVaultForSearch(root);
		expect(fresh.fromLocalIndex).toBeUndefined();
		const result = await searchVault(fresh, 'brand new storm', { followDepth: 0 });
		expect(result.results[0]?.title).toBe('Mara Storm');
	});

	it('keeps local indexes isolated per vault and namespace', async () => {
		const rootA = await createVault({
			'wiki/shared.md': '---\ntitle: "Shared"\n---\n\nAlpha token lives only in vault A.',
		});
		const rootB = await createVault({
			'wiki/shared.md': '---\ntitle: "Shared"\n---\n\nBeta token lives only in vault B.',
		});
		await writeLocalIndex(rootA, { collection: 'story_a_namespace' });
		await writeLocalIndex(rootB, { collection: 'story_b_namespace' });

		const indexA = await loadLocalIndex(rootA);
		const indexB = await loadLocalIndex(rootB);
		expect(indexA?.indexMetadata?.collection).toBe('story_a_namespace');
		expect(indexB?.indexMetadata?.collection).toBe('story_b_namespace');
		expect((await searchVault(indexA!, 'Alpha', { followDepth: 0 })).results[0]?.path).toBe('wiki/shared.md');
		expect((await searchVault(indexB!, 'Alpha', { followDepth: 0 })).results).toEqual([]);
		expect((await searchVault(indexB!, 'Beta', { followDepth: 0 })).results[0]?.path).toBe('wiki/shared.md');
		expect(localIndexPath(rootA)).not.toBe(localIndexPath(rootB));
	});

	it('reports broken and ambiguous links while keeping stable path links unambiguous', async () => {
		const root = await createVault({
			'wiki/alpha--11111111.md': [
				'---',
				'title: "Twin"',
				'aliases: ["Shared"]',
				'---',
				'Links: [[Shared]] [[Twin]] [[wiki/beta|Beta]] [[wiki/missing|Missing]]',
			].join('\n'),
			'wiki/beta--22222222.md': [
				'---',
				'title: "Twin"',
				'aliases: ["Shared"]',
				'---',
				'A stable path link [[wiki/alpha|Alpha]] and alias [[Shared]].',
			].join('\n'),
		});
		const vault = await loadVault(root);
		const alpha = vault.byPath.get('wiki/alpha--11111111.md')!;
		expect(alpha.resolvedLinks).toContain('wiki/beta--22222222.md');
		expect(alpha.brokenLinks).toEqual(expect.arrayContaining(['wiki/missing']));
		expect(alpha.ambiguousLinks.map((item) => item.target)).toEqual(expect.arrayContaining(['Shared', 'Twin']));
		expect(alpha.ambiguousLinks.find((item) => item.target === 'Shared')?.candidates).toEqual([
			'wiki/alpha--11111111.md',
			'wiki/beta--22222222.md',
		]);

		const report = await lintVault(vault, { orphanLayer: 'all' });
		expect(report.ok).toBe(false);
		expect(report.summary.brokenLinks).toBe(1);
		expect(report.summary.ambiguousLinks).toBe(3);
		expect(report.summary.duplicateTitles).toBe(1);
		expect(report.brokenLinks).toEqual([
			{ pagePath: 'wiki/alpha--11111111.md', pageTitle: 'Twin', target: 'wiki/missing' },
		]);
		expect(report.duplicateTitles[0]?.titleKey).toBe('twin');
		expect(report.ambiguousLinks.map((item) => item.target)).toEqual(expect.arrayContaining(['Shared', 'Twin']));
	});

	it('includes gm-only visibility in context packs and serializes concurrent index writes atomically', async () => {
		const root = await createVault(fixtureFiles());
		const [first, second] = await Promise.all([writeLocalIndex(root), writeLocalIndex(root)]);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		const entries = await readdir(join(root, '.mtherios'));
		expect(entries).toContain('wiki-index.json');
		expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false);
		expect(entries).not.toContain('wiki-index.lock');

		const indexed = await loadLocalIndex(root);
		const search = await searchVault(indexed!, 'GM note', { followDepth: 0 });
		const context = buildContextPack(indexed!, search, {
			followDepth: 0,
			pageLimit: 4,
			pageChars: 800,
			maxChars: 4000,
		});
		expect(context.pages[0]).toMatchObject({
			path: 'curated/notes/secret.md',
			visibility: 'gm_only',
			gmOnly: true,
		});
		expect(context.contextMarkdown).toContain('Visibility: gm_only');
	});

	it('navigates links and backlinks through curated pages with path links', async () => {
		const root = await createVault(fixtureFiles());
		const vault = await loadVault(root);
		const graph = followGraph(vault, 'wiki/characters/mara', 1);
		expect(graph.start?.relPath).toBe('wiki/characters/mara--abcd1234.md');
		const neighborPaths = graph.nodes.map((node) => node.page.relPath);
		expect(neighborPaths).toEqual(expect.arrayContaining([
			'events/bell--0000be11.md',
			'wiki/concepts/oath.md',
			'curated/notes/secret.md',
		]));
		expect(resolvePage(vault, 'events/bell')?.relPath).toBe('events/bell--0000be11.md');
	});
});
