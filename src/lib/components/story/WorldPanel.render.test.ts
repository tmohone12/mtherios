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

	it('shows a thumbnail for a visited place that has a picture, and none for a place the player may not see', () => {
		const dockPicture = '/api/assets/11111111-2222-4333-8444-555555555555?projectId=shelf&gameId=story_server';
		story.locations = [
			{ ...story.locations[0], picture: dockPicture },
			{ ...story.locations[1], picture: 'https://example.test/GM_PLACE_PICTURE.jpg' },
			{ id: 'loc_plain', storyId: 'story_local', name: 'Market', description: null, visited: true, current: false, connections: [], metadata: null, branchId: null } as Location,
		];
		const places = render(WorldSheet, { props: { tab: 'places' } }).body;
		expect(places).toContain(`src="${dockPicture.replaceAll('&', '&amp;')}"`);
		expect(places.match(/<img[^>]*class="place-thumb/g)).toHaveLength(1);
		expect(places).toContain('Market');
		expect(places).not.toContain('GM_PLACE_PICTURE');
		// The scene the player stands in is listed even when canon hides it, but its picture stays in the GM view.
		story.locations = [{ ...story.locations[0], current: false }, { ...story.locations[1], current: true }];
		const hiddenCurrent = render(WorldSheet, { props: { tab: 'places' } }).body;
		expect(hiddenCurrent).toContain('Current location');
		expect(hiddenCurrent).not.toContain('GM_PLACE_PICTURE');
		expect(hiddenCurrent).toContain(`src="${dockPicture.replaceAll('&', '&amp;')}"`);
		for (const tab of PLAYER_TABS) expect(render(WorldSheet, { props: { tab } }).body).not.toContain('GM_PLACE_PICTURE');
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

	it.each(['plot', 'world', 'factions', 'art', 'diagnostics'])('renders the GM %s tab', tab => {
		const { body } = render(WorldDrawer, { props: { open: true, tab } });
		expect(body).toContain('aria-label="GM sections"');
		if (tab === 'art') {
			expect(body).toContain('Dreamina');
			expect(body).not.toContain('SECRET_NPC_NOTE');
		}
		if (tab === 'world') expect(body.indexOf('World Chronicle')).toBeLessThan(body.indexOf('Living World'));
		if (tab === 'diagnostics') expect(body).toContain('Memory processing');
	});

	it('offers the full-size portrait on the Character tab only when the character has one', () => {
		const without = render(WorldSheet, { props: { tab: 'character' } }).body;
		expect(without).not.toContain('portrait-button');
		expect(without).not.toMatch(/aria-label="View [^"]*portrait"/);
		// The menu that sets a portrait is there either way.
		expect(without).toMatch(/aria-label="Change Torren Sand(?:'|&#39;|&apos;)s portrait"/);
		expect(without).toMatch(/--avatar-size:\s*128px/);

		story.characters = story.characters.map(row => row.id === 'pc' ? { ...row, portrait: '/api/assets/portraits/torren.png' } : row);
		const withPortrait = render(WorldSheet, { props: { tab: 'character' } }).body;
		expect(withPortrait).toMatch(/<button type="button" class="portrait-button[^>]*aria-label="View Torren Sand(?:'|&#39;|&apos;)s portrait"/);
		expect(withPortrait).toContain('src="/api/assets/portraits/torren.png"');
		expect(withPortrait).toMatch(/--avatar-size:\s*128px/);
		// The viewer dialog is closed on first paint.
		expect(withPortrait).not.toContain('Portrait of Torren Sand');
	});

	it('shows the GM cast list and presence block the same place the map uses, not a stale lastSeenLocation', () => {
		story.locations = [...story.locations, { id: 'loc_market', storyId: 'story_local', name: 'Night Market', description: null, visited: true, current: false, connections: [], metadata: null, branchId: null } as Location];
		story.campaignProjection = { ...story.campaignProjection!, entities: [...(story.campaignProjection!.entities ?? []),
			{ id: 'npc', type: 'character', name: 'Mira', visibility: 'player_known', state: { currentLocation: 'Night Market', currentLocationId: 'loc_market', lastSeenLocation: 'Dock' } }] } as CampaignProjection;
		const cast = render(WorldDrawer, { props: { open: true, tab: 'cast' } }).body;
		const miraRow = cast.slice(cast.indexOf('Edit Mira'), cast.indexOf('Edit Mira') + 600);
		expect(miraRow).toContain('Night Market');
		expect(miraRow).not.toContain('Dock');
		const presence = cast.slice(cast.indexOf('Presence by location'));
		expect(presence).toMatch(/Night Market[\s\S]*Mira/);
	});

	it('keeps prose dispositions out of the People badge so names are not squished at phone width', () => {
		const prose = 'Wary but quietly grateful after the ambush at the ford; she still suspects Torren of carrying the stolen seal and watches every exchange with House Belaerys envoys for proof of it.';
		story.characters = [...story.characters, character({ id: 'khai', name: 'Khai-Mora', relationship: prose, metadata: { canonicalVisibility: 'player_known', currentDisposition: prose } })];
		const body = render(WorldSheet, { props: { tab: 'people' } }).body;
		const row = body.slice(body.indexOf('Open Khai-Mora'));
		const nextRow = row.indexOf('class="list-row ', 1);
		const rowMarkup = nextRow > 0 ? row.slice(0, nextRow) : row;
		// No badge pill holds the prose; the prose sits in the clamped body under the name instead.
		expect(rowMarkup).not.toMatch(/ui-pill[^>]*>[^<]*Wary but quietly/);
		expect(rowMarkup).toMatch(/line-clamp-2[^>]*>Wary but quietly grateful/);
	});

	it('keeps list portraits non-interactive in People and Party', () => {
		story.characters = story.characters.map(row => row.id === 'npc' ? { ...row, portrait: 'data:image/png;base64,MIRA' } : row);
		for (const tab of ['people', 'party']) {
			const body = render(WorldSheet, { props: { tab } }).body;
			expect(body).toContain('src="data:image/png;base64,MIRA"');
			expect(body).toMatch(/avatar--portrait[^>]*--avatar-size:\s*56px/);
			expect(body).not.toContain('portrait-button');
		}
	});

	it('shows large portraits in the GM cast list and a full-size one in the character editor', () => {
		story.characters = story.characters.map(row => row.id === 'npc_secret' ? { ...row, portrait: '/api/assets/portraits/secret.png' } : row);
		const cast = render(WorldDrawer, { props: { open: true, tab: 'cast' } }).body;
		expect(cast).toContain('src="/api/assets/portraits/secret.png"');
		expect(cast).toMatch(/avatar--portrait[^>]*--avatar-size:\s*72px/);
		expect(cast).not.toContain('portrait-button');

		// "Edit in GM view" opens the editor: the GM can view and set the portrait of a secret character.
		const editor = render(WorldDrawer, { props: { open: true, tab: 'cast', focus: { characterId: 'npc_secret' } } }).body;
		expect(editor).toMatch(/aria-label="View SECRET_NPC(?:'|&#39;|&apos;)s portrait"/);
		expect(editor).toMatch(/aria-label="Change SECRET_NPC(?:'|&#39;|&apos;)s portrait"/);
		expect(editor).toMatch(/--avatar-size:\s*128px/);
		const bare = render(WorldDrawer, { props: { open: true, tab: 'cast', focus: { characterId: 'npc_gm' } } }).body;
		expect(bare).not.toContain('portrait-button');
		expect(bare).toMatch(/aria-label="Change GM_ONLY_NPC(?:'|&#39;|&apos;)s portrait"/);
	});

	it('renders a sparse faction as a clean card in both views', () => {
		const player = render(WorldSheet, { props: { tab: 'factions' } }).body;
		expect(player).toMatch(/<article class="faction-card[^>]*aria-label="Harbor Watch"/);
		expect(player).toContain('Harbor Watch');
		expect(player).toContain('Latest move');
		expect(player).toContain('Doubles the night patrols.');
		for (const marker of SECRET_MARKERS) expect(player).not.toContain(marker);
		const gm = render(WorldDrawer, { props: { open: true, tab: 'factions' } }).body;
		expect(gm).toMatch(/<article class="faction-card[^>]*aria-label="Harbor Watch"/);
		for (const body of [player, gm]) {
			expect(body).not.toContain('undefined');
			expect(body).not.toContain('NaN');
			expect(body).not.toContain('null');
		}
		// No status, standing, pressure or holdings: no strength tiles and no bars.
		expect(player).not.toContain('Strength');
		expect(player).not.toContain('role="meter"');
		expect(player).not.toContain('Standing with the player');
		expect(gm.split('SECRET_FACTION')[0]).not.toContain('role="meter"');
	});

	it('shows strength tiles, the standing bar and GM-only extras for a faction with holdings', () => {
		const holdings = {
			soldiers: { id: 'h1', amount: 20000, note: 'HOLDING_NOTE_GM' },
			ships: { id: 'h2', amount: 140, note: '' },
			gold: { id: 'h3', amount: 2_500_000, note: '', unit: 'gold dragons' },
			influence: { id: 'h4', tier: 3, note: '' },
			assets: [{ id: 'a1', name: 'ASSET_NAME_GM', amount: 3, note: 'ASSET_NOTE_GM' }],
			legacyScores: {},
		};
		story.lorebookEntries = [...story.lorebookEntries, {
			id: 'faction_company', storyId: 'story_local', name: 'The Golden Company', type: 'faction', description: '', deleted: false,
			state: {
				type: 'faction', operational: true, status: 'allied', disposition: 'scheming', playerStanding: 40, pressure: 55, leaderName: 'Mira', leaderEntityId: 'npc',
				territory: ['loc', 'loc_gm'], knownMembers: ['npc', 'npc_gm'], unresolvedKnownMembers: ['UNRESOLVED_GHOST'], holdings,
				goals: [{ description: 'Take the harbor.', priority: 8, progress: 40, type: 'military' }],
				projects: [{ id: 'p1', project: 'Hire river pilots.', progress: 0.65, status: 'active' }],
			},
		} as unknown as Entry];

		const gm = render(WorldDrawer, { props: { open: true, tab: 'factions' } }).body;
		for (const text of ['The Golden Company', 'Allied', 'Scheming', 'Soldiers', '20,000', 'Ships', '140', 'Gold', 'gold dragons', '2.5 million', 'Influence', 'Realm']) expect(gm).toContain(text);
		expect(gm).toMatch(/role="meter" aria-label="Standing with the player" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="40"/);
		expect(gm).toContain('+40');
		expect(gm).toMatch(/left:\s*50%;\s*width:\s*20%/);
		expect(gm).toContain('Take the harbor.');
		expect(gm).toMatch(/aria-label="Goal progress" aria-valuenow="40"/);
		// A project's progress is stored as a 0 to 1 fraction.
		expect(gm).toMatch(/aria-label="Project progress" aria-valuenow="65"/);
		expect(gm).toContain('Under pressure');
		expect(gm).toMatch(/Led by<\/span>\s*Mira/);
		expect(gm).toContain('GM_ONLY_NPC');
		expect(gm).toContain('Unresolved members: UNRESOLVED_GHOST');
		expect(gm).toContain('HOLDING_NOTE_GM');
		expect(gm).toContain('ASSET_NAME_GM');
		expect(gm).toContain('ASSET_NOTE_GM');
		expect(gm).toContain('GM_ONLY_PLACE');
		expect(gm).not.toContain('undefined');
		expect(gm).not.toContain('NaN');

		// The Player view shows the same card without the GM-only parts.
		const player = render(WorldSheet, { props: { tab: 'factions' } }).body;
		for (const text of ['The Golden Company', 'Soldiers', '20,000', 'Standing with the player', 'Take the harbor.', 'Hire river pilots.', 'World pressure']) expect(player).toContain(text);
		expect(player).toMatch(/Led by<\/span>\s*Mira/);
		expect(player).toMatch(/Holds<\/span>\s*Dock</);
		for (const hidden of [...SECRET_MARKERS, 'UNRESOLVED_GHOST', 'Unresolved members', 'HOLDING_NOTE_GM', 'ASSET_NAME_GM', 'ASSET_NOTE_GM', 'Goal progress', 'undefined', 'NaN']) expect(player).not.toContain(hidden);
	});

	it('names a faction leader to the player only when that character is known to be player-visible', () => {
		const led = (leaderEntityId: string, leaderName: string) => {
			story.lorebookEntries = story.lorebookEntries.map(entry => entry.name === 'Harbor Watch'
				? { ...entry, state: { ...entry.state, leaderEntityId, leaderName } } as unknown as Entry
				: entry);
			return render(WorldSheet, { props: { tab: 'factions' } }).body;
		};
		expect(led('npc', 'Mira')).toMatch(/Led by<\/span>\s*Mira/);
		// A loaded character whose canonical visibility is 'gm'.
		expect(led('npc_gm', 'GM_ONLY_NPC')).not.toContain('Led by');
		// A leader the browser never loaded: its visibility is unknown, so the name stays out.
		const unloaded = led('char_not_loaded', 'UNLOADED_LEADER');
		expect(unloaded).not.toContain('UNLOADED_LEADER');
		expect(unloaded).not.toContain('Led by');
		// The GM view still names them.
		expect(render(WorldDrawer, { props: { open: true, tab: 'factions' } }).body).toMatch(/Led by<\/span>\s*UNLOADED_LEADER/);
	});

	it('shows the standing between two factions as a pill and a centred bar', () => {
		story.lorebookEntries = story.lorebookEntries.map(entry => entry.name === 'Harbor Watch'
			? { ...entry, state: { ...entry.state, interFactionRelations: { SECRET_FACTION: -60 } } } as unknown as Entry
			: entry);
		const gm = render(WorldDrawer, { props: { open: true, tab: 'factions' } }).body;
		expect(gm).toContain('Alliances');
		expect(gm).toContain('Rival');
		expect(gm).toMatch(/role="meter" aria-label="Standing between them" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="-60"/);
		expect(gm).toMatch(/left:\s*20%;\s*width:\s*30%/);
	});

	it('opens on the Player view and renders nothing while closed', () => {
		expect(render(WorldPanel).body).not.toContain('Player sections');
		storyUi.openWorld();
		const open = render(WorldPanel).body;
		expect(open).toContain('Player sections');
		expect(open).not.toContain('GM sections');
		expect(open).not.toContain('Includes hidden plot information');
		expect(open).not.toContain('GM view');
	});
});
