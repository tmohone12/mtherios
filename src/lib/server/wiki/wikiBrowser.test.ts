import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getMtheriosAppConfig, type MtheriosAppConfig } from '$lib/server/app/config';
import { clearStoryMarkdownCache, getStoryMarkdownCacheStats } from '../../../../scripts/wiki-core/lib/markdownCache.mjs';
import {
	normalizeStoryId,
	readStoryWikiVault,
	storyWikiVaultRoot,
	StoryWikiNotFoundError,
	StoryWikiRequestError,
} from './wikiBrowser';

const roots: string[] = [];

async function makeVault(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mtherios-wiki-browser-'));
	roots.push(root);
	await mkdir(path.join(root, 'wiki', 'characters'), { recursive: true });
	await mkdir(path.join(root, 'raw', 'transcript'), { recursive: true });
	await mkdir(path.join(root, '.mtherios'), { recursive: true });
	await writeFile(path.join(root, '.mtherios', 'story-vault.json'), JSON.stringify({
		schemaVersion: 1,
		storyId: 'story_test',
		storyTitle: 'Test Story',
		serverVersion: 7,
		generatedAt: '2026-01-02T03:04:05.000Z',
	}), 'utf8');
	await writeFile(path.join(root, 'index.md'), [
		'---',
		'title: "Index"',
		'type: "index"',
		'---',
		'# Index',
		'',
		'- [[Mira]]',
		'- [[Missing Page]]',
		'- [[Entry 1 - narration]]',
		'',
	].join('\n'), 'utf8');
	await writeFile(path.join(root, 'wiki', 'characters', 'mira--abc12345.md'), [
		'---',
		'title: "Mira"',
		'name: "Mira"',
		'type: "character"',
		'tags: ["ally", "scout"]',
		'source_refs: ["entry_1"]',
		'id: "char_1"',
		'---',
		'# Mira',
		'',
		'Mira watches [[index|Index]].',
		'',
	].join('\n'), 'utf8');
	await writeFile(path.join(root, 'raw', 'transcript', '000001-narration--entry1.md'), [
		'---',
		'title: "Entry 1 - narration"',
		'type: "raw_source"',
		'entryId: "entry_1"',
		'---',
		'# Entry 1 - narration',
		'',
		'Mira arrived.',
		'',
	].join('\n'), 'utf8');
	return root;
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map(async (root) => {
		clearStoryMarkdownCache(root);
		await rm(root, { recursive: true, force: true });
	}));
});

describe('story wiki browser reader', () => {
	it('counts unresolved targets, not the difference between aliases and unique destinations', async () => {
		const root = await makeVault();
		await writeFile(path.join(root,'port.md'),'---\ntitle: Harbor\naliases: [Port]\n---\n# Harbor');
		await writeFile(path.join(root,'log.md'),'[[Harbor]] [[Port]] [[port.md]] [[Lost]]');
		const { page } = await readStoryWikiVault(root,'story_test',{page:'log.md'});
		expect(page?.unresolvedLinkCount).toBe(1);
		expect(page?.links.map(link=>link.path)).toEqual(['port.md','port.md','port.md',null]);
	});
	it('builds a read-only index with resolved links, backlinks and graph edges', async () => {
		const root = await makeVault();
		const result = await readStoryWikiVault(root, 'story_test');
		expect(result.exists).toBe(true);
		expect(result.storyTitle).toBe('Test Story');
		expect(result.meta).toMatchObject({ serverVersion: 7, generatedAt: '2026-01-02T03:04:05.000Z' });
		expect(result.pages.map((page) => page.title)).toEqual(['Entry 1 - narration', 'Index', 'Mira']);
		const index = result.pages.find((page) => page.path === 'index.md')!;
		expect(index.layer).toBe('root');
		expect(index.links).toEqual([
			'wiki/characters/mira--abc12345.md',
			'raw/transcript/000001-narration--entry1.md',
		]);
		expect(index.unresolvedLinkCount).toBe(1);
		const mira = result.pages.find((page) => page.title === 'Mira')!;
		expect(mira.type).toBe('character');
		expect(mira.tags).toEqual(['ally', 'scout']);
		expect(mira.backlinks).toEqual(['index.md']);
		expect(result.edges).toEqual(expect.arrayContaining([
			{ from: 'index.md', to: 'wiki/characters/mira--abc12345.md' },
			{ from: 'index.md', to: 'raw/transcript/000001-narration--entry1.md' },
			{ from: 'wiki/characters/mira--abc12345.md', to: 'index.md' },
		]));
		expect(result.layerCounts).toMatchObject({ root: 1, wiki: 1, raw: 1 });
		expect(result.page).toBeNull();
		expect(result).not.toHaveProperty('vaultPath');
		expect(result).not.toHaveProperty('root');
	});

	it('returns one page with markdown, outgoing links, backlinks and raw sources', async () => {
		const root = await makeVault();
		const result = await readStoryWikiVault(root, 'story_test', {
			page: 'wiki/characters/mira--abc12345.md',
			storyTitle: 'Test Story',
		});
		const page = result.page!;
		expect(page.title).toBe('Mira');
		expect(page.markdown).toContain('# Mira');
		expect(page.markdown).not.toContain('source_refs');
		expect(page.links).toEqual([{ title: 'index', path: 'index.md' }]);
		expect(page.backlinkPages).toEqual([{ path: 'index.md', title: 'Index' }]);
		expect(page.sources).toEqual([{
			id: 'entry_1',
			path: 'raw/transcript/000001-narration--entry1.md',
			title: 'Entry 1 - narration',
		}]);
		expect(result.page?.sources.some((source) => source.path === page.path)).toBe(false);
		const raw = await readStoryWikiVault(root, 'story_test', { page: 'raw/transcript/000001-narration--entry1.md' });
		expect(raw.page?.sources).toEqual([]);
	});

	it('keeps a vault-relative lookup exact and refuses paths outside the vault', async () => {
		const root = await makeVault();
		await writeFile(path.join(path.dirname(root), 'outside-wiki-browser-secret.md'), '# Outside secret\n', 'utf8');
		await expect(readStoryWikiVault(root, 'story_test', { page: '../../outside-wiki-browser-secret.md' }))
			.rejects.toBeInstanceOf(StoryWikiNotFoundError);
		await expect(readStoryWikiVault(root, 'story_test', { page: path.join(root, 'index.md') }))
			.rejects.toBeInstanceOf(StoryWikiNotFoundError);
		await rm(path.join(path.dirname(root), 'outside-wiki-browser-secret.md'), { force: true });
	});

	it('reports a missing vault without creating or reading anything', async () => {
		const root = path.join(os.tmpdir(), `mtherios-missing-vault-${Date.now()}`);
		const result = await readStoryWikiVault(root, 'story_test', { storyTitle: 'Absent Story' });
		expect(result).toMatchObject({
			storyId: 'story_test',
			storyTitle: 'Absent Story',
			exists: false,
			pages: [],
			edges: [],
			page: null,
		});
	});

	it('derives a story-scoped vault path even from hostile story ids', () => {
		const base = getMtheriosAppConfig();
		const config = { ...base, vaultRoot: path.join(os.tmpdir(), 'mtherios-root-check') } satisfies MtheriosAppConfig;
		const storiesRoot = path.resolve(config.vaultRoot, 'stories');
		for (const storyId of ['../../etc/passwd', 'story_a', 'Story ID / with spaces']) {
			const root = storyWikiVaultRoot(storyId, config);
			expect(path.relative(storiesRoot, root).startsWith('..')).toBe(false);
			expect(path.isAbsolute(path.relative(storiesRoot, root))).toBe(false);
			expect(path.dirname(root)).toBe(storiesRoot);
		}
		expect(() => normalizeStoryId('   ')).toThrow(StoryWikiRequestError);
		expect(() => normalizeStoryId('bad\nid')).toThrow(StoryWikiRequestError);
	});

	it('picks up manual edits, replacements and deletions through the shared cache', async () => {
		const root = await makeVault();
		clearStoryMarkdownCache(root);
		const miraPath = 'wiki/characters/mira--abc12345.md';
		const miraFile = path.join(root, miraPath);
		const initial = await readStoryWikiVault(root, 'story_test', { page: miraPath });
		expect(initial.page?.markdown).toContain('Mira watches [[index|Index]].');

		const editedMarkdown = [
			'---',
			'title: "Mira"',
			'name: "Mira"',
			'type: "character"',
			'tags: ["ally", "scout"]',
			'source_refs: ["entry_1"]',
			'id: "char_1"',
			'---',
			'# Mira',
			'',
			'Mira guards [[index|Index]].',
			'',
		].join('\n');
		await writeFile(miraFile, editedMarkdown, 'utf8');
		const edited = await readStoryWikiVault(root, 'story_test', { page: miraPath });
		expect(edited.page?.markdown).toContain('Mira guards [[index|Index]].');
		expect(edited.page?.markdown).not.toContain('Mira watches');
		expect(edited.pages.find((page) => page.path === miraPath)?.excerpt).toContain('Mira guards');

		const rawPath = 'raw/transcript/000001-narration--entry1.md';
		await rm(path.join(root, rawPath));
		const deleted = await readStoryWikiVault(root, 'story_test');
		expect(deleted.pages.some((page) => page.path === rawPath)).toBe(false);
		expect(getStoryMarkdownCacheStats(root).entries).toBe(2);

		const replacement = path.join(root, 'index.next');
		await writeFile(replacement, '---\ntitle: "Index Replaced"\ntype: "index"\n---\n# Index Replaced\n\n- [[Mira]]\n', 'utf8');
		await rename(replacement, path.join(root, 'index.md'));
		const replaced = await readStoryWikiVault(root, 'story_test', { page: 'index.md' });
		expect(replaced.page?.title).toBe('Index Replaced');
		expect(replaced.page?.markdown).toContain('# Index Replaced');
		expect(replaced.pages.find((page) => page.path === 'index.md')?.excerpt).toContain('Index Replaced');
	});
});
