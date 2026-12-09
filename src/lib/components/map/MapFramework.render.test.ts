import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import type { CampaignProjection } from '$lib/contracts/engine';
import type { Character, Location, Story } from '$lib/types';
import MapFramework from './MapFramework.svelte';
import MapPeople from './MapPeople.svelte';

// Server render of the first paint (no effects run, so no map is fetched). It checks who the Local Maps view
// lists where, and that the Explore (player) view never shows a GM-only person, place or note.
const GM_MARKERS = ['GM_ONLY_SPY', 'GM_ONLY_UNPLACED', 'GM_NOTE_FORGE', 'Whereabouts unknown', 'Record still points at', 'GM_ONLY_VAULT', 'SECRET_CRYPT'];

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story_local', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: { canonicalVisibility: 'player_known' }, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;
const location = (id: string, name: string, current = false): Location =>
	({ id, storyId: 'story_local', name, description: null, visited: true, current, connections: [], metadata: null, branchId: null }) as Location;

function seedStory() {
	story.currentStory = { id: 'story_local', serverStoryId: 'story_server', title: 'Test story', mode: 'adventure', createdAt: 1, updatedAt: 1 } as unknown as Story;
	story.locations = [
		location('loc_court', 'The Sword Court', true), location('loc_quay', 'The Guards Quay'), location('loc_steel', 'The Street of Steel'),
		// Places the player may not know about: one marked on the projected row, one on the record itself.
		{ ...location('loc_vault', 'GM_ONLY_VAULT'), description: 'GM_ONLY_VAULT_DESC' },
		{ ...location('loc_crypt', 'SECRET_CRYPT'), metadata: { canonicalVisibility: 'secret' } },
	];
	story.characters = [
		character({ id: 'pc', name: 'Aurion Belaerys', relationship: 'self' }),
		character({ id: 'ally', name: 'Marro Namerin', portrait: 'data:image/png;base64,AAAA' }),
		character({ id: 'nyraea', name: 'Nyraea Belaerys' }),
		character({ id: 'spy', name: 'GM_ONLY_SPY', metadata: { canonicalVisibility: 'gm' } }),
		character({ id: 'lost', name: 'GM_ONLY_UNPLACED' }),
		character({ id: 'smith', name: 'Gendry Waters' }),
	];
	story.campaignProjection = {
		entities: [
			// The damage this view must read through: the text is newer than the id.
			{ id: 'pc', type: 'character', visibility: 'player_known', state: { isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_quay' } },
			{ id: 'ally', type: 'character', visibility: 'player_known', state: { currentLocation: 'the sword court', currentLocationId: 'loc_quay' } },
			{ id: 'nyraea', type: 'character', visibility: 'player_known', state: { currentLocation: 'The Guards Quay', currentLocationId: 'loc_court' } },
			{ id: 'spy', type: 'character', visibility: 'gm', state: { currentLocation: 'The Sword Court' } },
			{ id: 'lost', type: 'character', visibility: 'player_known', state: { currentLocation: 'Somewhere on the Rhoyne', currentLocationId: 'loc_quay' } },
			{ id: 'smith', type: 'character', visibility: 'player_known', state: { currentLocation: 'GM_NOTE_FORGE on the Street of Steel', currentLocationId: 'loc_steel' } },
			{ id: 'loc_vault', type: 'location', visibility: 'gm', state: {} },
		],
	} as unknown as CampaignProjection;
}

/** The markup of one sidebar place row, by place name. */
function placeRow(body: string, name: string): string {
	const start = body.indexOf(`<span class="place-name`, body.indexOf('aria-label="Local map navigation"'));
	const rows = body.slice(start).split('<li').filter(row => row.includes('place-name'));
	return rows.find(row => row.includes(`>${name}</span>`)) ?? '';
}

describe('Map tab people', () => {
	beforeEach(seedStory);
	afterEach(() => { story.currentStory = null; story.characters = []; story.locations = []; story.campaignProjection = null; });

	it('shows the player view who is at the current place, with the player marked and nobody the player may not know', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } });
		expect(body).toContain('You are here');
		const bar = body.slice(body.indexOf('people-bar'), body.indexOf('aria-label="Interactive local map viewport"'));
		expect(bar).toContain('Aurion Belaerys');
		expect(bar).toContain('Marro Namerin');
		expect(bar).not.toContain('Nyraea Belaerys');
		expect(bar.indexOf('Aurion Belaerys')).toBeLessThan(bar.indexOf('Marro Namerin'));
		expect(bar).toContain('>You<');
		for (const marker of GM_MARKERS) expect(body, marker).not.toContain(marker);
	});

	it('shows a portrait where there is one and initials where there is not', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } });
		expect(body).toContain('src="data:image/png;base64,AAAA"');
		expect(body).toContain('aria-label="View Marro Namerin\'s portrait"');
		expect(body).toMatch(/avatar-initials[^>]*>AB</);
	});

	it('counts the people at each place and marks the place the player is in', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } });
		expect(placeRow(body, 'The Sword Court')).toContain('>2 people here</span>');
		expect(placeRow(body, 'The Sword Court')).toContain('>You<');
		expect(placeRow(body, 'The Guards Quay')).toContain('>1 person here</span>');
		expect(placeRow(body, 'The Guards Quay')).not.toContain('>You<');
	});

	it('shows the GM everyone, and lists people with no resolvable place once under Whereabouts unknown', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'edit' } });
		const bar = body.slice(body.indexOf('people-bar'), body.indexOf('aria-label="Interactive local map viewport"'));
		expect(bar).toContain('GM_ONLY_SPY');
		expect(placeRow(body, 'The Sword Court')).toContain('>3 people here</span>');
		const unknown = body.slice(body.indexOf('Whereabouts unknown'), body.indexOf('aria-label="Interactive local map canvas"'));
		expect(unknown).toContain('GM_ONLY_UNPLACED');
		expect(unknown).toContain('Recorded as “Somewhere on the Rhoyne”');
		expect(unknown).toContain('Record still points at The Guards Quay');
		// Once as a list entry (the avatar's label aside), and in no place's list.
		expect(body.match(/>GM_ONLY_UNPLACED</g)).toHaveLength(1);
		expect(unknown).not.toContain('Aurion Belaerys');
	});

	it('lists a hidden place in GM Edit and never in the Explore place rows, count or page', () => {
		const explore = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } }).body;
		expect(placeRow(explore, 'The Guards Quay')).not.toBe('');
		expect(placeRow(explore, 'GM_ONLY_VAULT')).toBe('');
		expect(placeRow(explore, 'SECRET_CRYPT')).toBe('');
		expect(explore).not.toContain('GM_ONLY_VAULT');
		expect(explore).not.toContain('SECRET_CRYPT');
		expect(explore).toMatch(/sidebar-count[^>]*>3</);

		const edit = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'edit' } }).body;
		expect(placeRow(edit, 'GM_ONLY_VAULT')).not.toBe('');
		expect(placeRow(edit, 'SECRET_CRYPT')).not.toBe('');
		expect(edit).toMatch(/sidebar-count[^>]*>5</);
	});

	it('offers a Centre on me control beside zoom whenever the player has a place, and none otherwise', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } });
		const controls = body.slice(body.indexOf('zoom-controls'));
		expect(controls).toContain('aria-label="Centre on me"');
		story.locations = story.locations.map(loc => ({ ...loc, current: false }));
		const none = render(MapFramework, { props: { gameId: 'story_server', view: 'local', mode: 'explore' } }).body;
		expect(none).not.toContain('aria-label="Centre on me"');
	});

	it('opens on the atlas by default without listing anyone before the atlas loads', () => {
		const { body } = render(MapFramework, { props: { gameId: 'story_server' } });
		expect(body).toContain('Loading atlas preset');
		for (const marker of GM_MARKERS) expect(body, marker).not.toContain(marker);
	});
});

describe('MapPeople', () => {
	const person = { id: 'a', name: 'Ana Storm', portrait: null, isPlayer: false, note: null, lastPlace: null };

	it('renders a labelled list with notes only when given', () => {
		const { body } = render(MapPeople, { props: { label: 'People at the Dock', people: [person, { ...person, id: 'b', name: 'Bo', note: 'By the crane' }] } });
		expect(body).toContain('aria-label="People at the Dock"');
		expect(body).toContain('By the crane');
		expect(body).not.toContain('>You<');
		expect(body).not.toContain('No place recorded');
	});

	it('says what an unplaced record holds', () => {
		const { body } = render(MapPeople, { props: { label: 'Whereabouts unknown', unplaced: true, people: [person, { ...person, id: 'b', name: 'Bo', note: 'At sea', lastPlace: 'Dock' }] } });
		expect(body).toContain('No place recorded');
		expect(body).toContain('Recorded as “At sea”');
		expect(body).toContain('Record still points at Dock');
	});
});
