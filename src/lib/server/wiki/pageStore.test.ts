import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	PAGE_STORE_PATH,
	isStoredPageCurrent,
	readPageStore,
	writeGeneratedPages,
} from './pageStore';

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function vault(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mtherios-page-store-'));
	roots.push(root);
	return root;
}

function page(input: { id?: string; entityId?: string; type?: string; title: string; body: string; extra?: string }): string {
	return [
		'---',
		input.id ? `id: ${JSON.stringify(input.id)}` : '',
		input.entityId ? `entityId: ${JSON.stringify(input.entityId)}` : '',
		`type: ${JSON.stringify(input.type ?? 'entity')}`,
		`title: ${JSON.stringify(input.title)}`,
		'storyId: "story_1"',
		input.extra ?? '',
		'---',
		`# ${input.title}`,
		'',
		input.body,
		'',
	].filter((line, index) => index !== 0 || line !== '').join('\n');
}

async function fileList(root: string, prefix: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(dir: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as { code?: string }).code === 'ENOENT') return;
			throw error;
		}
		for (const entry of entries) {
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) await walk(abs);
			else out.push(path.relative(root, abs).split(path.sep).join('/'));
		}
	}
	await walk(path.join(root, prefix));
	return out.sort();
}

describe('incremental page storage', () => {
	it('writes only changed pages, is idempotent per version, and keeps version history', async () => {
		const root = await vault();
		const first = new Map([
			['index.md', '# Index\n\n[[wiki/characters/mira--char_1]]\n'],
			['wiki/characters/mira--char_1.md', page({ entityId: 'char_1', type: 'character', title: 'Mira', body: 'Mira keeps the harbor.' })],
		]);
		const v1 = { storyId: 'story_1', serverVersion: 1, generatedAt: '2026-01-01T00:00:00.000Z' };
		const initial = await writeGeneratedPages(root, first, v1);
		expect(initial.created).toEqual(['index.md', 'wiki/characters/mira--char_1.md']);
		expect(initial.updated).toEqual([]);
		expect(await readFile(path.join(root, 'wiki/characters/mira--char_1.md'), 'utf8')).toContain('Mira keeps the harbor.');

		const old = new Date('2020-01-01T00:00:00.000Z');
		for (const relPath of initial.files) await utimes(path.join(root, relPath), old, old);

		// Same version and same contents: no page write, no history snapshot, no state churn.
		const replay = await writeGeneratedPages(root, first, v1);
		expect(replay.created).toEqual([]);
		expect(replay.updated).toEqual([]);
		expect(replay.unchanged).toEqual(['index.md', 'wiki/characters/mira--char_1.md']);
		expect((await stat(path.join(root, 'wiki/characters/mira--char_1.md'))).mtimeMs).toBe(old.getTime());
		expect((await stat(path.join(root, 'index.md'))).mtimeMs).toBe(old.getTime());
		expect(await fileList(root, '.mtherios/history')).toEqual([]);

		// A new story version changes only the page whose content actually changed.
		const second = new Map(first);
		second.set('wiki/characters/mira--char_1.md', page({ entityId: 'char_1', type: 'character', title: 'Mira', body: 'Mira keeps the harbor and the ledger.' }));
		const v2 = await writeGeneratedPages(root, second, { storyId: 'story_1', serverVersion: 2, generatedAt: '2026-01-02T00:00:00.000Z' });
		expect(v2.updated).toEqual(['wiki/characters/mira--char_1.md']);
		expect(v2.unchanged).toEqual(['index.md']);
		expect((await stat(path.join(root, 'index.md'))).mtimeMs).toBe(old.getTime());
		expect(await readFile(path.join(root, 'wiki/characters/mira--char_1.md'), 'utf8')).toContain('and the ledger.');

		const history = await fileList(root, '.mtherios/history');
		expect(history).toHaveLength(1);
		expect(history[0]).toContain('mira--char_1--v1');
		expect(await readFile(path.join(root, history[0]!), 'utf8')).toContain('Mira keeps the harbor.\n');
		expect(await fileList(root, '.mtherios/history')).toHaveLength(1);

		// Re-running the same version does not create another history snapshot or log entry.
		await writeGeneratedPages(root, second, { storyId: 'story_1', serverVersion: 2, generatedAt: '2026-01-03T00:00:00.000Z' });
		expect(await fileList(root, '.mtherios/history')).toHaveLength(1);
		const state = await readPageStore(root);
		expect(state?.serverVersion).toBe(2);
		expect(state?.log.map((entry) => entry.serverVersion)).toEqual([1, 2]);
		expect(state?.log.find((entry) => entry.serverVersion === 2)?.updated).toEqual(['wiki/characters/mira--char_1.md']);

		// State is saved beside the vault manifest, hidden from wiki indexing.
		expect(PAGE_STORE_PATH).toBe('.mtherios/pages.json');
		expect(await readFile(path.join(root, PAGE_STORE_PATH), 'utf8')).toContain('"serverVersion": 2');
	});

	it('keeps stable page paths by identity, preserves human edits, and leaves user pages alone', async () => {
		const root = await vault();
		const oldPath = 'wiki/characters/mira--char_1.md';
		const initial = new Map([
			[oldPath, page({
				entityId: 'char_1',
				id: 'char_1',
				type: 'character',
				title: 'Mira Vey',
				body: [
					'[bio]: Mira keeps the harbor.',
					'',
					'## Human Edits',
					'<!-- character-human-edits:start -->',
					'My handwritten note.',
					'<!-- character-human-edits:end -->',
				].join('\n'),
			})],
		]);
		await writeGeneratedPages(root, initial, { storyId: 'story_1', serverVersion: 1, generatedAt: '2026-01-01T00:00:00.000Z' });

		const userPage = path.join(root, 'notes/private.md');
		await mkdir(path.dirname(userPage), { recursive: true });
		await writeFile(userPage, '# Private\n\nDo not touch.\n', 'utf8');
		const editedPath = path.join(root, oldPath);
		const edited = (await readFile(editedPath, 'utf8'))
			.replace('My handwritten note.', 'My handwritten note, revised.')
			.replace('Mira keeps the harbor.', 'Mira keeps the harbor.\nA freeform line outside the block.');
		await writeFile(editedPath, edited, 'utf8');

		const renamedDesiredPath = 'wiki/characters/mira-renamed--char_1.md';
		const next = new Map([
			[renamedDesiredPath, page({
				entityId: 'char_1',
				id: 'char_1',
				type: 'character',
				title: 'Mira Renamed',
				body: [
					'[bio]: Mira now runs the glass market.',
					'',
					'## Human Edits',
					'<!-- character-human-edits:start -->',
					'_(empty)_',
					'<!-- character-human-edits:end -->',
				].join('\n'),
			})],
		]);
		const result = await writeGeneratedPages(root, next, { storyId: 'story_1', serverVersion: 2, generatedAt: '2026-01-02T00:00:00.000Z' });

		expect(result.files).toEqual([oldPath]);
		expect(result.created).toEqual([]);
		expect(result.updated).toEqual([oldPath]);
		expect(await readFile(editedPath, 'utf8')).toContain('Mira Renamed');
		expect(await readFile(editedPath, 'utf8')).toContain('Mira now runs the glass market.');
		expect(await readFile(editedPath, 'utf8')).toContain('My handwritten note, revised.');
		await expect(stat(path.join(root, renamedDesiredPath))).rejects.toThrow();

		// Unrelated user page and free-form edits are preserved (backed up outside the active wiki tree).
		expect(await readFile(userPage, 'utf8')).toBe('# Private\n\nDo not touch.\n');
		const backup = await readFile(path.join(root, '.mtherios/user-edits', oldPath), 'utf8');
		expect(backup).toContain('A freeform line outside the block.');
		expect(backup).toContain('My handwritten note, revised.');
	});

	it('removes stale generated pages on correction while preserving user-edited copies', async () => {
		const root = await vault();
		const keepPath = 'wiki/characters/mira--char_1.md';
		const stalePath = 'wiki/characters/valen--char_2.md';
		const initial = new Map([
			[keepPath, page({ entityId: 'char_1', title: 'Mira', body: 'Mira lives.' })],
			[stalePath, page({ entityId: 'char_2', title: 'Valen', body: 'Valen lives.' })],
		]);
		await writeGeneratedPages(root, initial, { storyId: 'story_1', serverVersion: 1, generatedAt: '2026-01-01T00:00:00.000Z' });

		const userPage = path.join(root, 'notes/mine.md');
		await mkdir(path.dirname(userPage), { recursive: true });
		await writeFile(userPage, '# Mine\n', 'utf8');
		await writeFile(path.join(root, stalePath), page({ entityId: 'char_2', title: 'Valen', body: 'Valen lives.\nUser note: remember the bridge.' }), 'utf8');

		const corrected = new Map([
			[keepPath, page({ entityId: 'char_1', title: 'Mira', body: 'Mira lives, corrected.' })],
		]);
		const result = await writeGeneratedPages(root, corrected, { storyId: 'story_1', serverVersion: 2, generatedAt: '2026-01-02T00:00:00.000Z' });

		expect(result.removed).toEqual([stalePath]);
		expect(result.preserved).toEqual([stalePath]);
		await expect(stat(path.join(root, stalePath))).rejects.toThrow();
		expect(await readFile(path.join(root, keepPath), 'utf8')).toContain('Mira lives, corrected.');
		expect(await readFile(path.join(root, '.mtherios/user-edits', stalePath), 'utf8')).toContain('remember the bridge');
		expect(await readFile(userPage, 'utf8')).toBe('# Mine\n');
		const history = await fileList(root, '.mtherios/history');
		expect(history.some((name) => name.includes('valen--char_2--v1-removed'))).toBe(true);
		const state = await readPageStore(root);
		expect(state?.pages[stalePath]).toBeUndefined();
		expect(state?.identities['entity:char_2']).toBeUndefined();
	});

	it('does not hijack manual notes that carry id or entityId on first materialization', async () => {
		const root = await vault();
		const manualPath = 'notes/mira.md';
		await mkdir(path.dirname(path.join(root, manualPath)), { recursive: true });
		await writeFile(path.join(root, manualPath), [
			'---',
			'id: "char_1"',
			'entityId: "char_1"',
			'title: "My Mira Notes"',
			'---',
			'# My Mira Notes',
			'',
			'Handwritten notes that must survive.',
			'',
		].join('\n'), 'utf8');

		const generatedPath = 'wiki/characters/mira--char_1.md';
		const result = await writeGeneratedPages(root, new Map([
			[generatedPath, page({ id: 'char_1', entityId: 'char_1', type: 'character', title: 'Mira', body: 'Generated biography.' })],
		]), { storyId: 'story_1', serverVersion: 1, generatedAt: '2026-01-01T00:00:00.000Z' });

		expect(result.files).toEqual([generatedPath]);
		expect(await readFile(path.join(root, manualPath), 'utf8')).toContain('Handwritten notes that must survive.');
		expect(await readFile(path.join(root, generatedPath), 'utf8')).toContain('Generated biography.');
	});

	it('protects manual files from colliding with generated paths, even when the manual file has generated-looking identity metadata', async () => {
		const root = await vault();
		const manualPath = 'wiki/characters/mira--char_1.md';
		await mkdir(path.dirname(path.join(root, manualPath)), { recursive: true });
		await writeFile(path.join(root, manualPath), page({
			id: 'char_1',
			entityId: 'char_1',
			type: 'character',
			title: 'Mira Manual',
			body: 'This is my own character note.',
		}), 'utf8');

		const desired = new Map([
			[manualPath, page({ id: 'char_1', entityId: 'char_1', type: 'character', title: 'Mira', body: 'Generated biography.' })],
		]);
		const first = await writeGeneratedPages(root, desired, {
			storyId: 'story_1',
			serverVersion: 1,
			generatedAt: '2026-01-01T00:00:00.000Z',
		});

		expect(first.files).toHaveLength(1);
		expect(first.files[0]).not.toBe(manualPath);
		expect(first.files[0]).toMatch(/^wiki\/characters\/mira--char_1--[a-f0-9]{8}\.md$/);
		expect(await readFile(path.join(root, manualPath), 'utf8')).toBe(page({
			id: 'char_1',
			entityId: 'char_1',
			type: 'character',
			title: 'Mira Manual',
			body: 'This is my own character note.',
		}));
		expect(await readFile(path.join(root, first.files[0]!), 'utf8')).toContain('Generated biography.');

		// The generated copy keeps its collision-safe path and the manual file stays untouched.
		const second = await writeGeneratedPages(root, desired, {
			storyId: 'story_1',
			serverVersion: 2,
			generatedAt: '2026-01-02T00:00:00.000Z',
		});
		expect(second.files).toEqual(first.files);
		expect(await readFile(path.join(root, manualPath), 'utf8')).toContain('This is my own character note.');
	});

	it('preserves legacy generated page paths on first materialization', async () => {
		const root = await vault();
		const legacyPath = 'wiki/characters/mira-legacy--char_1.md';
		await mkdir(path.dirname(path.join(root, legacyPath)), { recursive: true });
		await writeFile(path.join(root, legacyPath), page({
			id: 'char_1',
			entityId: 'char_1',
			type: 'character',
			title: 'Mira Legacy',
			body: [
				'Legacy generated biography.',
				'',
				'## Human Edits',
				'<!-- character-human-edits:start -->',
				'Keep my legacy note.',
				'<!-- character-human-edits:end -->',
			].join('\n'),
		}), 'utf8');

		const desiredPath = 'wiki/characters/mira--char_1.md';
		const result = await writeGeneratedPages(root, new Map([
			[desiredPath, page({
				id: 'char_1',
				entityId: 'char_1',
				type: 'character',
				title: 'Mira Renamed',
				body: [
					'Updated generated biography.',
					'',
					'## Human Edits',
					'<!-- character-human-edits:start -->',
					'_(empty)_',
					'<!-- character-human-edits:end -->',
				].join('\n'),
			})],
		]), { storyId: 'story_1', serverVersion: 1, generatedAt: '2026-01-01T00:00:00.000Z' });

		expect(result.files).toEqual([legacyPath]);
		expect(result.updated).toEqual([legacyPath]);
		expect(await readFile(path.join(root, legacyPath), 'utf8')).toContain('Updated generated biography.');
		expect(await readFile(path.join(root, legacyPath), 'utf8')).toContain('Keep my legacy note.');
		await expect(stat(path.join(root, desiredPath))).rejects.toThrow();
	});

	it('ignores unowned notes with non-generated types even under generated paths or id suffixes', async () => {
		const root = await vault();
		const manualInDir = 'wiki/characters/my-note.md';
		const manualWithSuffix = 'notes/outside--char_2.md';
		await mkdir(path.dirname(path.join(root, manualInDir)), { recursive: true });
		await mkdir(path.dirname(path.join(root, manualWithSuffix)), { recursive: true });
		await writeFile(path.join(root, manualInDir), page({
			id: 'char_1',
			entityId: 'char_1',
			type: 'note',
			title: 'My Character Note',
			body: 'Manual note inside the generated directory.',
		}), 'utf8');
		await writeFile(path.join(root, manualWithSuffix), page({
			id: 'char_2',
			entityId: 'char_2',
			type: 'note',
			title: 'My Suffixed Note',
			body: 'Manual note with a generated-looking suffix.',
		}), 'utf8');

		const desired = new Map([
			['wiki/characters/mira--char_1.md', page({ id: 'char_1', entityId: 'char_1', type: 'character', title: 'Mira', body: 'Generated Mira.' })],
			['wiki/characters/valen--char_2.md', page({ id: 'char_2', entityId: 'char_2', type: 'character', title: 'Valen', body: 'Generated Valen.' })],
		]);
		const result = await writeGeneratedPages(root, desired, {
			storyId: 'story_1',
			serverVersion: 1,
			generatedAt: '2026-01-01T00:00:00.000Z',
		});

		expect(result.files).toEqual([
			'wiki/characters/mira--char_1.md',
			'wiki/characters/valen--char_2.md',
		]);
		expect(await readFile(path.join(root, manualInDir), 'utf8')).toContain('Manual note inside the generated directory.');
		expect(await readFile(path.join(root, manualWithSuffix), 'utf8')).toContain('Manual note with a generated-looking suffix.');
		expect(await readFile(path.join(root, 'wiki/characters/mira--char_1.md'), 'utf8')).toContain('Generated Mira.');
		expect(await readFile(path.join(root, 'wiki/characters/valen--char_2.md'), 'utf8')).toContain('Generated Valen.');
	});

	it('stores dependency hashes and exposes whether a generated page can be reused', async () => {
		const root = await vault();
		const charPath = 'wiki/characters/mira--char_1.md';
		const content = page({ entityId: 'char_1', type: 'character', title: 'Mira', body: 'Mira lives.' });
		const first = await writeGeneratedPages(root, new Map([[charPath, content]]), {
			storyId: 'story_1',
			serverVersion: 1,
			generatedAt: '2026-01-01T00:00:00.000Z',
			dependencies: { [charPath]: 'deps-a' },
		});
		expect(first.state.pages[charPath]?.dependencyHash).toBe('deps-a');
		const existing = await readFile(path.join(root, charPath), 'utf8');
		const store = await readPageStore(root);
		expect(isStoredPageCurrent(store, { relPath: charPath, dependencyHash: 'deps-a', existingContent: existing })).toBe(true);
		expect(isStoredPageCurrent(store, { relPath: charPath, dependencyHash: 'deps-b', existingContent: existing })).toBe(false);
		expect(isStoredPageCurrent(store, { relPath: charPath, dependencyHash: 'deps-a', existingContent: `${existing}edited` })).toBe(false);

		// Updating only the dependency hash records the new inputs without rewriting unchanged markdown.
		const old = new Date('2020-01-01T00:00:00.000Z');
		await utimes(path.join(root, charPath), old, old);
		const second = await writeGeneratedPages(root, new Map([[charPath, content]]), {
			storyId: 'story_1',
			serverVersion: 2,
			generatedAt: '2026-01-02T00:00:00.000Z',
			dependencies: { [charPath]: 'deps-b' },
		});
		expect(second.unchanged).toEqual([charPath]);
		expect(second.updated).toEqual([]);
		expect((await stat(path.join(root, charPath))).mtimeMs).toBe(old.getTime());
		expect((await readPageStore(root))?.pages[charPath]?.dependencyHash).toBe('deps-b');
	});
});
