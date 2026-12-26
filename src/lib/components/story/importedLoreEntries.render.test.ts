import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import { storyUi } from '$lib/stores/storyUi.svelte';
import type { CampaignProjection } from '$lib/contracts/engine';
import type { Entry, Story } from '$lib/types';
import LoreEntryPreview from '$lib/components/database/LoreEntryPreview.svelte';
import WorldSheet from './WorldSheet.svelte';
import WorldDrawer from './WorldDrawer.svelte';

// Existing records written by the retired external lorebook importer keep their stored shape and stay readable.
const importedConcept: Entry = {
	id: 'import_concept_1',
	storyId: 'story_local',
	branchId: null,
	name: 'The Ashen Court',
	type: 'concept',
	description: 'A quiet tribunal that meets after dark.',
	hiddenInfo: null,
	aliases: ['Ashen'],
	state: { type: 'concept', revealed: true, comprehensionLevel: 'basic', relatedEntries: [] },
	adventureState: null,
	creativeState: null,
	injection: { mode: 'keyword', keywords: ['ashen', 'court'], priority: 100 },
	firstMentioned: null,
	lastMentioned: null,
	mentionCount: 0,
	createdBy: 'import',
	createdAt: 1,
	updatedAt: 1,
	loreManagementBlacklisted: false,
};

const importedFaction: Entry = {
	id: 'import_faction_1',
	storyId: 'story_local',
	branchId: null,
	name: 'Harbor Watch',
	type: 'faction',
	description: 'Keepers of the quay lamps.',
	hiddenInfo: null,
	aliases: [],
	state: { type: 'faction', playerStanding: 0, status: 'unknown', knownMembers: [] },
	adventureState: null,
	creativeState: null,
	injection: { mode: 'keyword', keywords: ['harbor'], priority: 100 },
	firstMentioned: null,
	lastMentioned: null,
	mentionCount: 0,
	createdBy: 'import',
	createdAt: 2,
	updatedAt: 2,
	loreManagementBlacklisted: false,
};

function seedStory() {
	story.currentStory = {
		id: 'story_local', serverStoryId: 'story_server', shelfId: 'shelf', title: 'Legacy story', description: null,
		genre: null, templateId: null, mode: 'adventure', createdAt: 1, updatedAt: 1, settings: null,
		memoryConfig: null, retryState: null,
	} as unknown as Story;
	story.characters = [];
	story.locations = [];
	story.items = [];
	story.lorebookEntries = [importedConcept, importedFaction];
	story.factionActions = [];
	story.agreements = [];
	story.schemes = [];
	story.rumors = [];
	story.worldEvents = [];
	story.campaignProjection = {
		mode: 'control_surface',
		story: { currentWorldTime: 'Day 3', serverVersion: 1, metadata: {} },
		entries: [], recentEvents: [], chapters: [], arcs: [], sagas: [],
		entities: [
			{ id: importedConcept.id, type: 'concept', name: importedConcept.name, visibility: 'player_known' },
			{ id: importedFaction.id, type: 'faction', name: importedFaction.name, visibility: 'player_known' },
		],
		counts: { entries: 0, entities: 0, events: 0, memoryNodes: 0, chapters: 0, arcs: 0, sagas: 0 },
		vault: { fileCount: 0, lastIndexedVersion: 1, vaultPath: null, manifestHash: null, updatedAt: null },
		cache: { storyId: 'story_server', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
		threads: [],
	} as unknown as CampaignProjection;
}

describe('existing imported lore entries remain readable', () => {
	beforeEach(seedStory);
	afterEach(() => {
		story.currentStory = null;
		story.characters = [];
		story.locations = [];
		story.items = [];
		story.lorebookEntries = [];
		story.factionActions = [];
		story.agreements = [];
		story.schemes = [];
		story.rumors = [];
		story.worldEvents = [];
		story.campaignProjection = null;
		storyUi.reset();
	});

	it('renders an imported concept entry in the Lore preview', () => {
		const { body } = render(LoreEntryPreview, { props: { record: importedConcept as unknown as Record<string, unknown> } });
		expect(body).toContain('A quiet tribunal that meets after dark.');
		expect(body).toContain('Revealed to player');
		expect(body).toContain('Basic');
	});

	it('renders an imported faction in the GM world feed and counts it as a player-visible lore reference', () => {
		const feed = render(WorldDrawer, { props: { open: true, tab: 'world' } }).body;
		expect(feed).toContain('The Ashen Court');
		expect(feed).toContain('A quiet tribunal that meets after dark.');
		expect(feed).toContain('Harbor Watch');
		expect(feed).toContain('Keepers of the quay lamps.');
		expect(feed).toContain('Lore change');

		const factions = render(WorldSheet, { props: { tab: 'factions' } }).body;
		expect(factions).toContain('1 faction-like lore references remain available in Lore');
	});
});
