import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import { storyUi } from '$lib/stores/storyUi.svelte';
import type { Agreement, Character, Entry, FactionActionRecord, Item, Location, Scheme, Story } from '$lib/types';
import type { CampaignProjection } from '$lib/contracts/engine';
import WorldPanel from './WorldPanel.svelte';
import WorldSheet from './WorldSheet.svelte';
import WorldDrawer from './WorldDrawer.svelte';
import StoryView from './StoryView.svelte';

// Server render of the first paint (no effects run). It checks the Player/GM visibility boundary
// with markers that must never reach the Player view.
const SECRET_MARKERS = [
	'SECRET_AEGON', 'SECRET_NPC_NOTE', 'SECRET_AGREEMENT', 'SECRET_SCHEME', 'SECRET_SCHEME_HOOK', 'SECRET_PLOT_CARD', 'DELETED_SCHEME', 'CAMPAIGN_FACT_SECRET',
	// Records whose canonical visibility is 'gm' or 'secret'.
	'GM_ONLY_NPC', 'SECRET_NPC', 'GM_ONLY_PLACE', 'SECRET_FACTION', 'GM_ONLY_ITEM',
];
const PLAYER_TABS = ['scene', 'character', 'party', 'people', 'places', 'factions', 'journal', 'inventory'];

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story_local', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: {}, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

const agreement = (overrides: Partial<Agreement>): Agreement => ({
	id: 'agreement', storyId: 'story_local', parties: ['Torren Sand', 'Mira'], category: 'promise', terms: '', status: 'active', secrecy: 'public',
	createdChapterNumber: null, resolvedChapterNumber: null, consequences: [], metadata: null, createdAt: 1, updatedAt: 1, ...overrides,
}) as Agreement;

const scheme = (overrides: Partial<Scheme>): Scheme => ({
	id: 'scheme', storyId: 'story_local', ownerType: 'faction', ownerName: 'Harbor Watch', goal: '', trigger: '', status: 'active', secrecy: 'known',
	pressure: 10, stages: [], currentStageIndex: 0, ...overrides,
}) as unknown as Scheme;

function seedStory() {
	story.currentStory = {
		id: 'story_local', serverStoryId: 'story_server', shelfId: 'shelf', title: 'Test story', description: null, genre: null, templateId: null,
		mode: 'adventure', createdAt: 1, updatedAt: 1, settings: null, memoryConfig: null, retryState: null, meters: [{ name: 'Resolve', value: 7, max: 10, visible: true }],
		campaignState: [{ key: 'fact', statement: 'CAMPAIGN_FACT_SECRET', kind: 'state_change', evidence: 'quote', sourceEntryId: 'entry_1', sourcePosition: 1 }],
	} as unknown as Story;
	story.characters = [
		character({ id: 'pc', name: 'Torren Sand', relationship: 'self', description: 'A sellsword from Dorne.\n[secret] SECRET_AEGON', metadata: { canonicalVisibility: 'player_known' } }),
		character({ id: 'npc', name: 'Mira', description: 'Harbor scout.\\n[gm-only] SECRET_NPC_NOTE', metadata: { canonicalVisibility: 'player_known', lastSeenLocation: 'Dock', partyMember: true } }),
		// Server characters carry their entity visibility as metadata.canonicalVisibility.
		character({ id: 'npc_gm', name: 'GM_ONLY_NPC', metadata: { canonicalVisibility: 'gm', lastSeenLocation: 'Dock' } }),
		character({ id: 'npc_secret', name: 'SECRET_NPC', metadata: { canonicalVisibility: 'secret', lastSeenLocation: 'Dock', partyMember: true } }),
	];
	story.locations = [
		{ id: 'loc', storyId: 'story_local', name: 'Dock', description: 'Wet planks.', visited: true, current: true, connections: [], metadata: null, branchId: null } as Location,
		{ id: 'loc_gm', storyId: 'story_local', name: 'GM_ONLY_PLACE', description: null, visited: true, current: false, connections: [], metadata: null, branchId: null } as Location,
	];
	story.items = [
		{ id: 'rope', storyId: 'story_local', name: 'Rope', description: null, quantity: 2, equipped: true, location: '', metadata: null, branchId: null } as Item,
		{ id: 'item_gm', storyId: 'story_local', name: 'GM_ONLY_ITEM', description: null, quantity: 1, equipped: false, location: '', metadata: null, branchId: null } as Item,
	];
	const faction = (id: string, name: string) => ({ id, storyId: 'story_local', name, type: 'faction', description: '', deleted: false, state: { type: 'faction', operational: true, goals: [] } }) as unknown as Entry;
	story.lorebookEntries = [faction('faction_watch', 'Harbor Watch'), faction('faction_secret', 'SECRET_FACTION')];
	story.factionActions = [{
		id: 'move', storyId: 'story_local', factionName: 'Harbor Watch', action: 'Doubles the night patrols.', actionType: 'scheme', target: null,
		motivation: 'MOVE_MOTIVATION', consequences: ['CONSEQUENCE_ONE', 'CONSEQUENCE_TWO', 'CONSEQUENCE_THREE'], urgency: 'medium', affectedRegions: [],
		chapterNumber: null, status: 'active', createdAt: 5,
	} as FactionActionRecord];
	story.agreements = [agreement({ id: 'secret', terms: 'SECRET_AGREEMENT', secrecy: 'secret' }), agreement({ id: 'public', terms: 'PUBLIC_PACT' })];
	story.schemes = [
		scheme({ id: 'secret', goal: 'SECRET_SCHEME', secrecy: 'secret' }),
		scheme({ id: 'known', goal: 'KNOWN_SCHEME' }),
		// Deleted in GM › Plot: the scheme keeps status 'active'; the deletion lives in story metadata and the closed thread.
		scheme({ id: 'deleted', goal: 'DELETED_SCHEME' }),
	];
	story.campaignProjection = {
		mode: 'control_surface',
		story: { currentWorldTime: 'Day 3', serverVersion: 4, metadata: { deletedCommitments: { 'scheme:deleted': { status: 'open', deletedAt: '2026-10-20T00:00:00.000Z' } } } },
		entries: [], recentEvents: [], chapters: [], arcs: [], sagas: [],
		// Projected entity rows carry each record's canonical visibility.
		entities: [
			{ id: 'loc', type: 'location', name: 'Dock', visibility: 'player_known' },
			{ id: 'loc_gm', type: 'location', name: 'GM_ONLY_PLACE', visibility: 'gm' },
			{ id: 'rope', type: 'item', name: 'Rope', visibility: 'player_known' },
			{ id: 'item_gm', type: 'item', name: 'GM_ONLY_ITEM', visibility: 'gm' },
			{ id: 'faction_watch', type: 'faction', name: 'Harbor Watch', visibility: 'player_known' },
			{ id: 'faction_secret', type: 'faction', name: 'SECRET_FACTION', visibility: 'secret' },
		],
		counts: { entries: 0, entities: 0, events: 0, memoryNodes: 0, chapters: 0, arcs: 0, sagas: 0 },
		vault: { fileCount: 0, lastIndexedVersion: 4, vaultPath: null, manifestHash: null, updatedAt: null },
		cache: { storyId: 'story_server', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
		// Thread rows as getCampaignProjection returns them, tagged by classifyProjectedThreads.
		threads: [
			{ id: 't1', description: 'OPEN_THREAD', status: 'open', significance: 'major', closureReason: null, source: 'story', visibility: 'player_known' },
			// Every scheme has a linked thread (id = scheme id) holding its owner, goal and stage hooks.
			{ id: 'secret', description: 'Harbor Watch: SECRET_SCHEME\nSECRET_SCHEME_HOOK', status: 'open', significance: 'major', closureReason: null, source: 'scheme', visibility: 'secret' },
			{ id: 'known', description: 'Harbor Watch: KNOWN_SCHEME', status: 'open', significance: 'moderate', closureReason: null, source: 'scheme', visibility: 'player_known' },
			{ id: 'deleted', description: 'Harbor Watch: DELETED_SCHEME', status: 'closed', significance: 'moderate', closureReason: '[player:deleted] Scheme removed by player.', source: 'scheme', visibility: 'player_known' },
			// An activated Director plot card becomes an open thread holding its plan.
			{ id: 'plot_thread_story_server_crown_1a2b', description: 'Crown the dragon: SECRET_PLOT_CARD\nGoal: crown Aegon\nIf ignored: the Golden Company lands', status: 'open', significance: 'major', closureReason: null, source: 'plot_card', visibility: 'gm' },
			// A row without provenance tags (an older projection) is never shown to the player.
			{ id: 't4', description: 'UNTAGGED_THREAD', status: 'open', significance: 'minor', closureReason: null },
			{ id: 't3', description: 'CLOSED_THREAD', status: 'closed', significance: 'minor', closureReason: 'resolved', source: 'story', visibility: 'player_known' },
		],
	} as unknown as CampaignProjection;
}

describe('World panel visibility', () => {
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
		story.campaignProjection = null;
		storyUi.reset();
	});

	it.each(PLAYER_TABS)('keeps GM-only text out of the Player %s tab', tab => {
		const { body } = render(WorldSheet, { props: { tab } });
		for (const marker of SECRET_MARKERS) expect(body).not.toContain(marker);
		expect(body).toContain('aria-label="Player sections"');
	});

	it('shows public character text, open threads and non-secret agreements to the player', () => {
		expect(render(WorldSheet, { props: { tab: 'people' } }).body).toContain('Harbor scout.');
		expect(render(WorldSheet, { props: { tab: 'character' } }).body).toContain('A sellsword from Dorne.');
		const journal = render(WorldSheet, { props: { tab: 'journal' } }).body;
		expect(journal).toContain('OPEN_THREAD');
		expect(journal).toContain('PUBLIC_PACT');
		expect(journal).toContain('KNOWN_SCHEME');
		expect(journal).not.toContain('CLOSED_THREAD');
		expect(journal).not.toContain('UNTAGGED_THREAD');
		// The public scheme is listed once, under Known schemes, not again as an open thread.
		expect(journal.split('KNOWN_SCHEME').length - 1).toBe(1);
	});

	it('lists player-visible characters, places, factions and items only', () => {
		const people = render(WorldSheet, { props: { tab: 'people' } }).body;
		expect(people).toContain('Mira');
		expect(people).toContain('Torren Sand');
		expect(render(WorldSheet, { props: { tab: 'places' } }).body).toContain('Dock');
		expect(render(WorldSheet, { props: { tab: 'factions' } }).body).toContain('Harbor Watch');
		expect(render(WorldSheet, { props: { tab: 'inventory' } }).body).toContain('Rope');
		const scene = render(WorldSheet, { props: { tab: 'scene' } }).body;
		expect(scene).toContain('In scene 1');
		expect(scene).toContain('Items 1');
		// The GM view still lists them.
		const cast = render(WorldDrawer, { props: { open: true, tab: 'cast' } }).body;
		expect(cast).toContain('GM_ONLY_NPC');
		expect(cast).toContain('SECRET_NPC');
	});

	it('shows each faction move with its motivation and first two consequences in the GM feed', () => {
		const world = render(WorldDrawer, { props: { open: true, tab: 'world' } }).body;
		expect(world).toContain('Doubles the night patrols.');
		expect(world).toContain('MOVE_MOTIVATION');
		expect(world).toContain('CONSEQUENCE_ONE; CONSEQUENCE_TWO');
		expect(world).not.toContain('CONSEQUENCE_THREE');
	});

	it('keeps the protagonist secret off the empty reader opening', () => {
		story.entries = [];
		const reader = render(StoryView).body;
		expect(reader).toContain('A sellsword from Dorne.');
		expect(reader).not.toContain('SECRET_AEGON');
	});

	it('falls back to Scene when the remembered tab is hidden or unknown', () => {
		story.items = [];
		const { body } = render(WorldSheet, { props: { tab: 'inventory' } });
		expect(body).toContain('Dock');
		expect(body).toContain('Day 3');
	});

	it('keeps campaign facts and raw character text in the GM view', () => {
		const brief = render(WorldDrawer, { props: { open: true, tab: 'brief' } }).body;
		expect(brief).toContain('CAMPAIGN_FACT_SECRET');
		expect(brief).toContain('GM view · includes secrets');
		const cast = render(WorldDrawer, { props: { open: true, tab: 'cast' } }).body;
		expect(cast).toContain('SECRET_NPC_NOTE');
		expect(cast).toContain('New character');
	});

	it.each(['plot', 'world', 'factions', 'diagnostics'])('renders the GM %s tab', tab => {
		const { body } = render(WorldDrawer, { props: { open: true, tab } });
		expect(body).toContain('aria-label="GM sections"');
		if (tab === 'world') expect(body.indexOf('World Chronicle')).toBeLessThan(body.indexOf('Living World'));
		if (tab === 'diagnostics') expect(body).toContain('Memory processing');
	});

	it('opens on the Player view and renders nothing while closed', () => {
		expect(render(WorldPanel).body).not.toContain('Player sections');
		storyUi.openWorld();
		const open = render(WorldPanel).body;
		expect(open).toContain('Player sections');
		expect(open).not.toContain('GM sections');
		expect(open).toContain('Includes hidden plot information');
	});
});
