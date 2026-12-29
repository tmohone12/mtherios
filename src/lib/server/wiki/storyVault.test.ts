import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	agreements,
	arcs,
	chapters,
	entities,
	entityAliases,
	factions,
	factionGoals,
	factionMemberships,
	factionProjects,
	factionResources,
	memoryNodes,
	npcBeliefs,
	relationships,
	sagas,
	storyEntries,
	storyEvents,
	storyThreads,
	stories,
} from '$lib/server/db/schema';
import {
	deleteStoryVaultArtifacts,
	invalidateStoryVaultManifest,
	materializeStoryVault,
	resolveWikiTarget,
	storyVaultCollection,
} from './storyVault';

const mocks = vi.hoisted(() => ({
	config: null as null | {
		dataRoot: string;
		vaultRoot: string;
		defaultVault: string;
		allowExternalVaults: boolean;
	},
	db: { select: vi.fn() },
	curateStoryWiki: vi.fn(),
	manifestAtCuratorCall: [] as Array<string | null>,
}));

vi.mock('$lib/server/app/config', () => ({
	ensureServerDataDirs: vi.fn(),
	getMtheriosAppConfig: () => mocks.config,
	resolveVaultPath: (input: string | null | undefined, config: { defaultVault: string }) =>
		input?.trim() ? path.resolve(input) : config.defaultVault,
}));

vi.mock('$lib/server/db/client', () => ({
	getDb: () => mocks.db,
}));

vi.mock('./curator', () => ({
	curateStoryWiki: mocks.curateStoryWiki,
}));

const roots: string[] = [];
let fixture: Record<string, unknown[]>;

const defaultStory = {
	id: 'story_test',
	title: 'Harbor Test',
	description: 'A harbor campaign.',
	serverVersion: 1,
	updatedAt: '2026-01-01T00:00:00.000Z',
};

function entry(id: string, position: number, content: string, type = 'user_action') {
	return {
		id,
		storyId: 'story_test',
		type,
		position,
		content,
		branchId: null,
		metadata: null,
		serverVersion: 1,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function entity(id: string, name: string, type: string, description: string, state: Record<string, unknown> = {}) {
	return {
		id,
		storyId: 'story_test',
		type,
		name,
		description,
		status: 'active',
		visibility: 'player_known',
		state,
		metadata: {},
		sourceEntryIds: ['entry_1'],
		sourceEventIds: [],
		sourcePatchIds: [],
		serverVersion: 1,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function event(id: string, title: string, body: string) {
	return {
		id,
		storyId: 'story_test',
		type: 'discovery',
		status: 'committed',
		title,
		body,
		actorEntityIds: ['char_mira_1234'],
		targetEntityIds: [],
		locationId: null,
		locationIds: [],
		factionIds: [],
		threadIds: [],
		visibility: 'player_known',
		createdTurn: 1,
		occurredTurn: 1,
		scheduledTurn: null,
		worldTime: null,
		memoryImpact: {},
		sourceEntryIds: ['entry_1'],
		sourcePatchIds: [],
		metadata: {},
		serverVersion: 1,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function chapter(id: string, number: number, title: string, outcome: string) {
	return {
		id,
		storyId: 'story_test',
		number,
		title,
		sceneOutcome: outcome,
		irreversibleChanges: [],
		npcKnowledgeChanges: [],
		promisesDebtsOaths: [],
		discoveredClues: [],
		relationshipChanges: [],
		factionChanges: [],
		openThreads: [],
		sourceEntryIds: ['entry_1'],
		sourceEventIds: [],
		metadata: {},
		serverVersion: 1,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function memoryNode(id: string, title: string, content: string, summary: string) {
	return {
		id,
		storyId: 'story_test',
		type: 'episodic',
		title,
		content,
		summary,
		keywords: ['harbor'],
		entityIds: ['char_mira_1234'],
		factionIds: [],
		threadIds: [],
		locationId: null,
		visibility: 'player_known',
		importance: 0.8,
		sourceEntryIds: ['entry_1'],
		sourceEventIds: [],
		sourcePatchIds: [],
		metadata: {},
		serverVersion: 1,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
	};
}

function installDb() {
	mocks.db.select.mockImplementation(() => {
		let table: unknown = null;
		const builder = {
			from(next: unknown) {
				table = next;
				return builder;
			},
			where() {
				return builder;
			},
			orderBy() {
				return builder;
			},
			limit(count: number) {
				return Promise.resolve(resolveTable(table, count));
			},
		};
		return builder;
	});
}

function resolveTable(table: unknown, count: number): unknown[] {
	const keyByTable = new Map<unknown, string>([
		[stories, 'stories'],
		[storyEntries, 'entries'],
		[entities, 'entities'],
		[entityAliases, 'aliases'],
		[relationships, 'relationships'],
		[factions, 'factions'],
		[factionMemberships, 'factionMemberships'],
		[factionResources, 'factionResources'],
		[factionGoals, 'factionGoals'],
		[factionProjects, 'factionProjects'],
		[npcBeliefs, 'npcBeliefs'],
		[agreements, 'agreements'],
		[storyThreads, 'threads'],
		[chapters, 'chapters'],
		[arcs, 'arcs'],
		[sagas, 'sagas'],
		[storyEvents, 'events'],
		[memoryNodes, 'memoryNodes'],
	]);
	const key = keyByTable.get(table);
	if (!key) return [];
	return (fixture[key] ?? []).slice(0, count);
}

beforeEach(async () => {
	fixture = {};
	installDb();
	mocks.curateStoryWiki.mockReset();
	mocks.manifestAtCuratorCall = [];
	mocks.curateStoryWiki.mockImplementation(async (input: { vaultPath: string }) => {
		const manifest = await readFile(path.join(input.vaultPath, '.mtherios/story-vault.json'), 'utf8')
			.catch(() => null);
		mocks.manifestAtCuratorCall.push(manifest);
		return { pages: 0, pending: 0 };
	});
	const root = await mkdtemp(path.join(os.tmpdir(), 'mtherios-story-vault-'));
	roots.push(root);
	mocks.config = {
		dataRoot: root,
		vaultRoot: path.join(root, 'vaults'),
		defaultVault: path.join(root, 'vaults', 'default'),
		allowExternalVaults: true,
	};
});

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function seedVersionOne() {
	fixture = {
		stories: [defaultStory],
		entries: [
			entry('entry_1', 1, 'Mira arrives at the harbor.'),
			entry('entry_2', 2, 'A bell rings once.', 'assistant_narrative'),
		],
		entities: [
			entity('char_mira_1234', 'Mira Vey', 'character', 'Mira keeps the harbor.', { bio: 'Mira Vey is a harbor fixer.' }),
			entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor.', {}),
		],
		chapters: [chapter('chapter_1', 1, 'Arrival', 'Mira steps off the ferry into the fog.')],
		events: [event('ev_1', 'Dockside Bell', 'The bell rings across the quay.')],
		memoryNodes: [memoryNode('mem_1', 'Harbor Night', 'Mira hears the bell.', 'A bell marks the harbor night.')],
		threads: [{
			id: 'thread_1',
			storyId: 'story_test',
			description: 'Who rang the dockside bell?',
			status: 'open',
			significance: 'high',
			relatedFactionIds: [],
			relatedEntityIds: ['char_mira_1234'],
			sourceEntryIds: ['entry_1'],
			sourceEventIds: [],
			serverVersion: 1,
			updatedAt: '2026-01-01T00:00:00.000Z',
		}],
	};
}

describe('story vault persistent materialization', () => {
	it('writes incrementally, preserves user edits/pages, cites raw turns, and runs the curator hook', async () => {
		seedVersionOne();
		const first = await materializeStoryVault({ storyId: 'story_test' });
		expect(first.collection).toMatch(/^mythengine_wiki_story_test_[a-f0-9]{16}$/);

		expect(mocks.curateStoryWiki).toHaveBeenCalledTimes(1);
		const firstCall = mocks.curateStoryWiki.mock.calls[0]![0];
		expect(firstCall).toMatchObject({
			vaultPath: first.vaultPath,
			storyId: 'story_test',
			serverVersion: 1,
			generate: false,
		});
		expect(firstCall.files).toBeInstanceOf(Map);
		const firstFiles = firstCall.files as Map<string, string>;
		expect(firstFiles.get('index.md')).toContain('[[curated/atlas|Atlas]]');
		expect(mocks.manifestAtCuratorCall[0]).toBeNull();

		const indexContent = await readFile(path.join(first.vaultPath, 'index.md'), 'utf8');
		expect(indexContent).toContain('[[curated/atlas|Atlas]]');
		const entityPath = first.files.find((file) => file.startsWith('wiki/characters/'))!;
		const entityContent = await readFile(path.join(first.vaultPath, entityPath), 'utf8');
		expect(entityContent).toContain('storyId: "story_test"');
		expect(entityContent).toContain('[[Entry 1 - user action]]');
		expect(entityContent).toContain('raw/transcript/000001-user-action--entry_1.md');
		const locationPath = first.files.find((file) => file.startsWith('wiki/locations/'))!;
		expect(await readFile(path.join(first.vaultPath, locationPath), 'utf8')).toContain('entityId: "loc_harbor_1234"');
		const eventPath = first.files.find((file) => file.startsWith('events/'))!;
		const chapterPath = first.files.find((file) => file.startsWith('chapters/'))!;
		expect(await readFile(path.join(first.vaultPath, eventPath), 'utf8')).toContain('eventId: "ev_1"');
		expect(await readFile(path.join(first.vaultPath, chapterPath), 'utf8')).toContain('chapterId: "chapter_1"');
		const memoryPath = first.files.find((file) => file.startsWith('memory/'))!;
		const rawEntryTwo = first.files.find((file) => file.startsWith('raw/transcript/000002-'))!;

		const synthesis = await readFile(path.join(first.vaultPath, 'synthesis.md'), 'utf8');
		expect(synthesis).toContain('[[Mira Vey]]');
		expect(synthesis).toContain('Mira Vey is a harbor fixer.');
		expect(synthesis).toContain('[[Chapter 1: Arrival]]');
		expect(synthesis).toContain('[[Entry 1 - user action]]');
		expect(synthesis).toContain('[[curated/atlas|Atlas]]');
		for (const [file, content] of firstFiles) {
			expect(content, file).not.toMatch(/qdrant/i);
		}

		// User edits a generated page's Human Edits block and adds unrelated pages.
		const editedEntity = entityContent.replace(
			'_Add manual notes in this block and keep them between the marker comments._',
			'User note about Mira.',
		);
		expect(editedEntity).toContain('User note about Mira.');
		await writeFile(path.join(first.vaultPath, entityPath), editedEntity, 'utf8');
		const notesDir = path.join(first.vaultPath, 'notes');
		await mkdir(notesDir, { recursive: true });
		await writeFile(path.join(notesDir, 'keep.md'), '# Keep\n\nMy own note.\n', 'utf8');
		const customCharacter = path.join(first.vaultPath, 'wiki/characters/mine.md');
		await writeFile(customCharacter, '# Mine\n\nNot generated.\n', 'utf8');

		// Correct story state: new version changes an entry, removes an entry/event/memory.
		fixture.stories = [{ ...defaultStory, serverVersion: 2 }];
		fixture.entries = [entry('entry_1', 1, 'Mira arrives at the harbor at dusk.')];
		fixture.entities = [
			entity('char_mira_1234', 'Mira Vey', 'character', 'Mira keeps the harbor.', { bio: 'Mira Vey is a harbor fixer working at dusk.' }),
			entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor.', {}),
		];
		fixture.events = [];
		fixture.memoryNodes = [];

		const second = await materializeStoryVault({ storyId: 'story_test', clean: true, curate: true });
		expect(mocks.curateStoryWiki).toHaveBeenCalledTimes(2);
		const secondCall = mocks.curateStoryWiki.mock.calls[1]![0];
		expect(secondCall).toMatchObject({
			vaultPath: second.vaultPath,
			storyId: 'story_test',
			serverVersion: 2,
			generate: true,
		});
		// Manifest is written after curation: the curator still saw version 1.
		expect(mocks.manifestAtCuratorCall[1]).toContain('"serverVersion": 1');
		const manifest = JSON.parse(await readFile(path.join(second.vaultPath, '.mtherios/story-vault.json'), 'utf8')) as { serverVersion: number };
		expect(manifest.serverVersion).toBe(2);

		// No vault deletion: unrelated pages and human edits survive the update.
		expect(await readFile(path.join(notesDir, 'keep.md'), 'utf8')).toBe('# Keep\n\nMy own note.\n');
		expect(await readFile(customCharacter, 'utf8')).toBe('# Mine\n\nNot generated.\n');
		const updatedEntity = await readFile(path.join(second.vaultPath, entityPath), 'utf8');
		expect(updatedEntity).toContain('working at dusk');
		expect(updatedEntity).toContain('User note about Mira.');

		// Corrections refresh citations and remove stale generated pages with history.
		const rawEntryOne = second.files.find((file) => file.startsWith('raw/transcript/000001-'))!;
		expect(await readFile(path.join(second.vaultPath, rawEntryOne), 'utf8')).toContain('at dusk');
		await expect(stat(path.join(second.vaultPath, rawEntryTwo))).rejects.toThrow();
		await expect(stat(path.join(second.vaultPath, eventPath))).rejects.toThrow();
		await expect(stat(path.join(second.vaultPath, memoryPath))).rejects.toThrow();
		await expect(stat(path.join(second.vaultPath, chapterPath))).resolves.toBeTruthy();
		const historyFiles = await listFiles(path.join(second.vaultPath, '.mtherios/history'));
		expect(historyFiles.some((file) => file.includes(`${path.basename(eventPath, '.md')}--v1-removed`))).toBe(true);
		expect(historyFiles.some((file) => file.includes(`${path.basename(rawEntryOne, '.md')}--v1-updated`))).toBe(true);

		const updatedSynthesis = await readFile(path.join(second.vaultPath, 'synthesis.md'), 'utf8');
		expect(updatedSynthesis).toContain('working at dusk');
		expect(updatedSynthesis).not.toContain('Dockside Bell');
		expect(updatedSynthesis).toContain('[[Entry 1 - user action]]');

		// A repeated materialize at the same version does not rewrite unchanged pages or duplicate history.
		const beforeReplay = await stat(path.join(second.vaultPath, 'synthesis.md'));
		const historyCountBefore = (await listFiles(path.join(second.vaultPath, '.mtherios/history'))).length;
		await materializeStoryVault({ storyId: 'story_test' });
		expect((await stat(path.join(second.vaultPath, 'synthesis.md'))).mtimeMs).toBe(beforeReplay.mtimeMs);
		expect((await listFiles(path.join(second.vaultPath, '.mtherios/history'))).length).toBe(historyCountBefore);

		// Synthesis accumulates the last known summary when a newer record is blank.
		fixture.stories = [{ ...defaultStory, serverVersion: 3 }];
		fixture.entities = [
			entity('char_mira_1234', 'Mira Vey', 'character', '', { bio: '' }),
			entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor.', {}),
		];
		await materializeStoryVault({ storyId: 'story_test' });
		const accumulated = await readFile(path.join(second.vaultPath, 'synthesis.md'), 'utf8');
		expect(accumulated).toContain('Mira Vey is a harbor fixer working at dusk.');
		expect(await readFile(path.join(second.vaultPath, entityPath), 'utf8')).toContain('User note about Mira.');
	});

	it('invalidates a replacement at the same revision without dropping user pages or conflict copies', async () => {
		fixture = { stories: [defaultStory] };
		const { vaultPath } = await materializeStoryVault({ storyId: 'story_test' });
		const notes = ['mine.md', 'mine.restored-1.md'];
		for (const name of notes) await writeFile(path.join(vaultPath, name), name);
		await invalidateStoryVaultManifest('story_test');
		await expect(stat(path.join(vaultPath, '.mtherios/story-vault.json'))).rejects.toMatchObject({ code: 'ENOENT' });
		await materializeStoryVault({ storyId: 'story_test' });
		for (const name of notes) expect(await readFile(path.join(vaultPath, name), 'utf8')).toBe(name);
	});

	it('keeps the local collection namespace and removes remote Qdrant deletion', async () => {
		const fetchMock = vi.fn(() => { throw new Error('no network expected'); });
		vi.stubGlobal('fetch', fetchMock);
		try {
			const target = resolveWikiTarget({ storyId: 'story_local' }, mocks.config as never);
			expect(target.collection).toBe(storyVaultCollection('story_local'));
			expect(target.collection).toMatch(/^mythengine_wiki_story_local_[a-f0-9]{16}$/);

			const terra = await materializeStoryVault({ storyId: 'story_missing' }).catch((error) => error as Error);
			expect(terra).toBeInstanceOf(Error);
			expect(String(terra)).toContain('Story not found');

			fixture = { stories: [{ ...defaultStory, id: 'story_delete' }] };
			const cleaned = await deleteStoryVaultArtifacts('story_delete', mocks.config as never);
			expect(cleaned.vaultDeleted).toBe(false);
			expect(Object.keys(cleaned).sort()).toEqual(['collection', 'storyId', 'vaultDeleted', 'vaultPath']);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('tracks character projection dependencies so unchanged pages are reused and edits rebuild safely', async () => {
		seedVersionOne();
		const mira = entity('char_mira_1234', 'Mira Vey', 'character', 'Mira keeps the harbor.', { bio: 'Mira Vey is a harbor fixer.' });
		const valen = entity('char_valen_5678', 'Valen', 'character', 'Valen watches the docks.', { bio: 'Valen watches the docks at night.' });
		fixture.entities = [mira, valen, entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor.', {})];
		fixture.relationships = [{
			id: 'rel_1',
			storyId: 'story_test',
			sourceEntityId: 'char_mira_1234',
			targetEntityId: 'char_valen_5678',
			type: 'ally',
			strength: 5,
			label: null,
		}];

		const first = await materializeStoryVault({ storyId: 'story_test' });
		expect(first.incremental?.characterPages).toEqual({ total: 2, reused: 0, rebuilt: 2 });
		const miraPath = first.files.find((file) => file.includes('mira-vey'))!;
		const valenPath = first.files.find((file) => file.includes('valen--'))!;
		const miraFile = path.join(first.vaultPath, miraPath);
		const valenFile = path.join(first.vaultPath, valenPath);
		expect(await readFile(miraFile, 'utf8')).toContain('[[Valen]]');
		const storeAfterFirst = JSON.parse(await readFile(path.join(first.vaultPath, '.mtherios/pages.json'), 'utf8')) as {
			pages: Record<string, { dependencyHash?: string }>;
		};
		expect(storeAfterFirst.pages[miraPath]?.dependencyHash).toMatch(/^[a-f0-9]{64}$/);

		const editedMira = (await readFile(miraFile, 'utf8')).replace(
			'_Add manual notes in this block and keep them between the marker comments._',
			'Mira human note.',
		);
		await writeFile(miraFile, editedMira, 'utf8');
		const edited = await materializeStoryVault({ storyId: 'story_test' });
		expect(edited.incremental?.characterPages).toEqual({ total: 2, reused: 1, rebuilt: 1 });
		expect(await readFile(miraFile, 'utf8')).toContain('Mira human note.');

		// An unrelated entity update does not dirty either character projection.
		fixture.stories = [{ ...defaultStory, serverVersion: 2 }];
		fixture.entities = [mira, valen, entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor at dawn.', {})];
		const oldTime = new Date('2020-01-01T00:00:00.000Z');
		await utimes(miraFile, oldTime, oldTime);
		await utimes(valenFile, oldTime, oldTime);
		const unrelated = await materializeStoryVault({ storyId: 'story_test' });
		expect(unrelated.incremental?.characterPages).toEqual({ total: 2, reused: 2, rebuilt: 0 });
		expect((await stat(miraFile)).mtimeMs).toBe(oldTime.getTime());
		expect((await stat(valenFile)).mtimeMs).toBe(oldTime.getTime());
		expect(await readFile(miraFile, 'utf8')).toContain('Mira human note.');

		// A relevant biography change rebuilds only the affected character.
		fixture.stories = [{ ...defaultStory, serverVersion: 3 }];
		fixture.entities = [
			entity('char_mira_1234', 'Mira Vey', 'character', 'Mira keeps the harbor.', { bio: 'Mira Vey now runs the glass market.' }),
			valen,
			entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor at dawn.', {}),
		];
		const bioChanged = await materializeStoryVault({ storyId: 'story_test' });
		expect(bioChanged.incremental?.characterPages).toEqual({ total: 2, reused: 1, rebuilt: 1 });
		expect(await readFile(miraFile, 'utf8')).toContain('now runs the glass market');
		expect(await readFile(miraFile, 'utf8')).toContain('Mira human note.');

		// Renaming a linked character invalidates both the renamed page and pages linking to it.
		fixture.stories = [{ ...defaultStory, serverVersion: 4 }];
		fixture.entities = [
			entity('char_mira_1234', 'Mira Vey', 'character', 'Mira keeps the harbor.', { bio: 'Mira Vey now runs the glass market.' }),
			entity('char_valen_5678', 'Valen Renamed', 'character', 'Valen watches the docks.', { bio: 'Valen watches the docks at night.' }),
			entity('loc_harbor_1234', 'Harbor', 'location', 'A fog-bound harbor at dawn.', {}),
		];
		const renamed = await materializeStoryVault({ storyId: 'story_test' });
		expect(renamed.incremental?.characterPages).toEqual({ total: 2, reused: 0, rebuilt: 2 });
		expect(await readFile(miraFile, 'utf8')).toContain('[[Valen Renamed]]');
		expect(await readFile(miraFile, 'utf8')).toContain('Mira human note.');
		expect(renamed.manifest.serverVersion).toBe(4);
	});
});

async function listFiles(dir: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(current: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch (error) {
			if ((error as { code?: string }).code === 'ENOENT') return;
			throw error;
		}
		for (const item of entries) {
			const abs = path.join(current, item.name);
			if (item.isDirectory()) await walk(abs);
			else out.push(path.relative(dir, abs).split(path.sep).join('/'));
		}
	}
	await walk(dir);
	return out;
}
