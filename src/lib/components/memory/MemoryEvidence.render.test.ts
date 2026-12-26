import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import type { Character, Story } from '$lib/types';
import type { CampaignProjection } from '$lib/contracts/engine';
import MemoryEvidence from './MemoryEvidence.svelte';

const read = (path: string) => readFileSync(resolve(path), 'utf8');
const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story_local', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: {}, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

function seedStory() {
	story.currentStory = {
		id: 'story_local', serverStoryId: 'story_server', shelfId: 'shelf', title: 'Test story', description: null, genre: null, templateId: null,
		mode: 'adventure', createdAt: 1, updatedAt: 1, settings: null, memoryConfig: null, retryState: null, meters: [],
	} as unknown as Story;
	story.characters = [
		character({ id: 'pc', name: 'Torren Sand', relationship: 'self', metadata: { canonicalVisibility: 'player_known' } }),
		character({ id: 'mira', name: 'Mira', metadata: { canonicalVisibility: 'player_known' } }),
		character({ id: 'brom', name: 'Brom Tarn', metadata: { canonicalVisibility: 'public' } }),
		character({ id: 'npc_secret', name: 'SECRET_NPC', metadata: { canonicalVisibility: 'secret' } }),
	];
	story.campaignProjection = {
		mode: 'control_surface',
		story: { currentWorldTime: 'Day 3', serverVersion: 4, metadata: {} },
		entries: [], recentEvents: [], chapters: [], arcs: [], sagas: [], threads: [],
		entities: [{ id: 'npc_secret', type: 'character', name: 'SECRET_NPC', visibility: 'secret' }],
		counts: { entries: 0, entities: 0, events: 0, memoryNodes: 0, chapters: 0, arcs: 0, sagas: 0 },
		vault: { fileCount: 0, lastIndexedVersion: 4, vaultPath: null, manifestHash: null, updatedAt: null },
		cache: { storyId: 'story_server', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
	} as unknown as CampaignProjection;
}

describe('Memory tab evidence view', () => {
	beforeEach(seedStory);
	afterEach(() => {
		story.currentStory = null;
		story.characters = [];
		story.campaignProjection = null;
	});

	it('keeps the Memory tab with viewpoint, search, refresh and limit controls', () => {
		const { body } = render(MemoryEvidence);
		expect(body).toMatch(/<h2[^>]*>Agent memory<\/h2>/);
		expect(body).toContain('Preview what the engine recalls for this scene. Select a memory to see its sources.');
		expect(body).toContain('aria-label="Memory viewpoint"');
		expect(body).toMatch(/<option value=""[^>]*>Player view<\/option>/);
		expect(body).toContain('Mira');
		expect(body).toContain('Brom Tarn');
		expect(body).not.toContain('SECRET_NPC');
		expect(body).not.toContain('Torren Sand');
		expect(body).toContain('aria-label="Search memories"');
		expect(body).toContain('placeholder="Recall a person, place or promise…"');
		expect(body).toContain('Refresh');
		expect(body).toContain('title="Change the recall budget"');
		for (const removed of ['Graph view', 'List view', 'Memory graph', 'atlas-']) expect(body).not.toContain(removed);
	});

	it('asks to import a browser-only story instead of exposing engine memory controls', () => {
		story.currentStory = { ...story.currentStory!, serverStoryId: null };
		const { body } = render(MemoryEvidence);
		expect(body).toContain('Import this story to the local engine to explore its memory.');
		expect(body).not.toContain('aria-label="Search memories"');
		expect(body).not.toContain('aria-label="Memory viewpoint"');
	});
});

describe('memory evidence wiring', () => {
	it('reuses the scoped memory.graph projection for list/detail playback', () => {
		const source = read('src/lib/components/memory/MemoryEvidence.svelte');
		expect(source).toContain("import MemoryEvidenceView from './MemoryEvidenceView.svelte'");
		expect(source).toContain('fetchMemoryGraph');
		expect(source).toContain('memoryEvidenceRequest');
		expect(source).toContain('createLatestRequest');
		expect(source).toContain('app.takeMemoryQuery()');
		expect(source).toContain('app.openLore');
		expect(source).toContain('app.openStorySource');
		expect(source).toContain("app.selectStoryTab('play')");
		expect(source).toContain('requests.invalidate()');
		expect(source).toContain('story.currentStory?.serverVersion');
		expect(source).not.toContain('layoutAtlas');
		expect(source).not.toContain('<svg');
		expect(source).not.toContain('Graph view');
		expect(source).not.toContain('List view');
	});

	it('keeps the memory tab in StoryView and leaves Chapters on its own panel', () => {
		const storyView = read('src/lib/components/story/StoryView.svelte');
		expect(storyView).toContain("import('$lib/components/memory/MemoryEvidence.svelte')");
		expect(storyView).not.toContain('MemoryGraph.svelte');
		expect(storyView).toContain("workspaceTab === 'chapters'");
		expect(storyView).toContain("import('$lib/components/memory/StoryMemoryPanel.svelte')");
		const drawer = read('src/lib/components/story/WorldDrawer.svelte');
		expect(drawer).toContain('traceBelief');
		expect(drawer).toContain('onclick={() => traceBelief(memory.npcName)}');
		expect(drawer).not.toContain('Memory graph');
	});

	it('removes the layout-only atlas machinery and the graph canvas', () => {
		expect(existsSync(resolve('src/lib/components/memory/atlas.ts'))).toBe(false);
		expect(existsSync(resolve('src/lib/components/memory/MemoryGraph.svelte'))).toBe(false);
		const view = read('src/lib/components/memory/MemoryEvidenceView.svelte');
		expect(view).not.toContain('layoutAtlas');
		expect(view).not.toContain('class="sky"');
		expect(view).not.toContain('class="leaf');
		expect(view).not.toContain('class="trail');
		expect(view).not.toContain('class="dial"');
		expect(view).not.toContain('Graph view');
		expect(view).not.toContain('List view');
	});
});
