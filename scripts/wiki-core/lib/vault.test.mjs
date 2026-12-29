import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rename } from 'node:fs/promises';
import { loadVault, resolveLink } from './vault.mjs';
import { clearStoryMarkdownCache, createMarkdownCache, getStoryMarkdownCacheStats } from './markdownCache.mjs';

test('parallel vault loading preserves ordering, links, and fresh file contents across batches', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'mtherios-vault-'));
	try {
		await mkdir(path.join(root, 'wiki'));
		for (let i = 0; i < 35; i++) await writeFile(path.join(root, 'wiki', `${String(i).padStart(2, '0')}.md`), `# Page ${i}\n\n[[Page ${(i + 1) % 35}]]`);
		const before = await loadVault(root);
		assert.equal(before.pages.length, 35);
		assert.deepEqual(before.pages.map(p => p.title), Array.from({ length: 35 }, (_, i) => `Page ${i}`));
		assert.deepEqual(before.byPath.get('wiki/00.md').backlinks, ['wiki/34.md']);
		await writeFile(path.join(root, 'wiki/00.md'), '# Updated page\n\nNew lore.');
		const after = await loadVault(root);
		assert.equal(after.byPath.get('wiki/00.md').title, 'Updated page');
		assert.match(after.byPath.get('wiki/00.md').body, /New lore/);
	} finally {
		assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
		assert(path.basename(root).startsWith('mtherios-vault-'));
		await rm(root, { recursive: true, force: true });
	}
});

test('vault loader resolves stable path links and aliases, marks curated gm-only, and skips hidden folders', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'mtherios-vault-'));
	try {
		await mkdir(path.join(root, 'wiki/characters'), { recursive: true });
		await mkdir(path.join(root, 'wiki/notes'), { recursive: true });
		await mkdir(path.join(root, 'curated/.history'), { recursive: true });
		await writeFile(path.join(root, 'wiki/characters/mara--abcd1234.md'), '---\ntitle: "Mara Vance"\naliases: ["Mara"]\n---\n\n# Mara Vance\n\nSee [[wiki/notes/plan|the plan]].');
		await writeFile(path.join(root, 'wiki/notes/plan.md'), '---\ntitle: "Plan"\n---\n\nThe plan mentions [[Mara]].');
		await writeFile(path.join(root, 'curated/secret.md'), '---\ntitle: "Curated Secret"\n---\n\nGM only.');
		await writeFile(path.join(root, 'curated/.history/old.md'), '# Old\n\nDo not load.');
		const vault = await loadVault(root);
		assert.deepEqual(vault.pages.map(p => p.relPath).sort(), ['curated/secret.md', 'wiki/characters/mara--abcd1234.md', 'wiki/notes/plan.md']);
		assert.equal(vault.byPath.get('wiki/characters/mara--abcd1234.md').resolvedLinks[0], 'wiki/notes/plan.md');
		assert.equal(resolveLink(vault, 'wiki/characters/mara').path, 'wiki/characters/mara--abcd1234.md');
		assert.equal(resolveLink(vault, 'Mara').path, 'wiki/characters/mara--abcd1234.md');
		assert.equal(vault.byPath.get('curated/secret.md').visibility, 'gm_only');
		assert.equal(vault.byPath.get('curated/secret.md').layer, 'wiki');
		assert.deepEqual(vault.byPath.get('wiki/characters/mara--abcd1234.md').backlinks, ['wiki/notes/plan.md']);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('markdown cache is story-scoped, bounded LRU, and invalidates manual edits, replacement and deletion', async () => {
	const rootA = await mkdtemp(path.join(tmpdir(), 'mtherios-cache-a-'));
	const rootB = await mkdtemp(path.join(tmpdir(), 'mtherios-cache-b-'));
	const rootC = await mkdtemp(path.join(tmpdir(), 'mtherios-cache-c-'));
	try {
		const cache = createMarkdownCache({ maxEntries: 2, maxChars: 4096 });
		await writeFile(path.join(rootA, 'page.md'), '---\ntitle: "Original"\n---\n# Original\n\nORIGINAL_DETAIL');
		await writeFile(path.join(rootB, 'page.md'), '---\ntitle: "Other Story"\n---\n# Other Story\n\nOTHER_DETAIL');

		const first = await cache.read(rootA, 'page.md');
		const repeat = await cache.read(rootA, 'page.md');
		const other = await cache.read(rootB, 'page.md');
		assert.equal(first.vault.frontmatter.title, 'Original');
		assert.equal(first.curated.meta.title, 'Original');
		assert.equal(repeat, first);
		assert.notEqual(other, first);
		assert.equal(other.curated.meta.title, 'Other Story');
		assert.equal(cache.stats(rootA).entries, 1);
		assert.equal(cache.stats(rootB).entries, 1);

		await writeFile(path.join(rootA, 'page.md'), '---\ntitle: "Edited"\n---\n# Edited\n\nEDITED_DETAIL');
		const edited = await cache.read(rootA, 'page.md');
		assert.notEqual(edited, first);
		assert.equal(edited.vault.frontmatter.title, 'Edited');
		assert.match(edited.vault.body, /EDITED_DETAIL/);

		const replacement = path.join(rootA, 'page.next');
		await writeFile(replacement, '---\ntitle: "Replaced"\n---\n# Replaced\n\nREPLACED_DETAIL');
		await rename(replacement, path.join(rootA, 'page.md'));
		const replaced = await cache.read(rootA, 'page.md');
		assert.equal(replaced.vault.frontmatter.title, 'Replaced');
		assert.match(replaced.raw, /REPLACED_DETAIL/);

		await rm(path.join(rootA, 'page.md'));
		assert.equal(await cache.read(rootA, 'page.md'), null);
		assert.equal(cache.stats(rootA).entries, 0);

		for (const name of ['a', 'b', 'c']) {
			await writeFile(path.join(rootC, `${name}.md`), `# ${name}\n\n${name.toUpperCase()}_DETAIL`);
		}
		const docA = await cache.read(rootC, 'a.md');
		const docB = await cache.read(rootC, 'b.md');
		assert.equal(await cache.read(rootC, 'a.md'), docA);
		await cache.read(rootC, 'c.md');
		assert.equal(cache.stats(rootC).entries, 2);
		assert.equal(await cache.read(rootC, 'a.md'), docA);
		const docBReloaded = await cache.read(rootC, 'b.md');
		assert.notEqual(docBReloaded, docB);

		const tiny = createMarkdownCache({ maxEntries: 4, maxChars: 8 });
		const large = await tiny.read(rootC, 'a.md');
		assert.match(large.raw, /A_DETAIL/);
		assert.equal(tiny.stats(rootC).entries, 0);
	} finally {
		clearStoryMarkdownCache(rootA);
		clearStoryMarkdownCache(rootB);
		clearStoryMarkdownCache(rootC);
		await Promise.all([rootA, rootB, rootC].map((root) => rm(root, { recursive: true, force: true })));
	}
});

test('loadVault drops deleted pages and reloads replaced pages through the shared cache', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'mtherios-vault-'));
	try {
		await writeFile(path.join(root, 'keep.md'), '# Keep\n\nOriginal keep.');
		await writeFile(path.join(root, 'gone.md'), '# Gone\n\n[[Keep]]');
		const before = await loadVault(root);
		assert.equal(before.pages.length, 2);
		assert.equal(before.byPath.get('keep.md').backlinks[0], 'gone.md');
		await rm(path.join(root, 'gone.md'));
		const replacement = path.join(root, 'keep.next');
		await writeFile(replacement, '# Keep\n\nReplaced keep.');
		await rename(replacement, path.join(root, 'keep.md'));
		const after = await loadVault(root);
		assert.deepEqual(after.pages.map((page) => page.relPath), ['keep.md']);
		assert.match(after.byPath.get('keep.md').body, /Replaced keep/);
		assert.deepEqual(after.byPath.get('keep.md').backlinks, []);
		assert.equal(getStoryMarkdownCacheStats(root).entries, 1);
	} finally {
		clearStoryMarkdownCache(root);
		await rm(root, { recursive: true, force: true });
	}
});
