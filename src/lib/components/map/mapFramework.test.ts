import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { saltLanternBundle } from '$lib/components/library/saltLantern';
import { emptyLocationMap } from '$lib/contracts/locationMap';
import type { Character, Location } from '$lib/types';
import { storyAtlasId, loadAtlasPreset, matchStoryToAtlas, parseAtlasPreset, searchAtlasPlaces } from './atlasPresets';
import { buildMapRoster, characterPlaces, clampUnit, isObjectVisible, mapPlacesFor, peopleAt, regionCentroid, seedLocationPins, visibleLayerIds } from './mapFramework';

const fixture = {
	version: 1, id: 'fixture', title: 'Copper Isles', subtitle: 'Fictional atlas',
	width: 1024, height: 682, background: 'background.svg', credits: 'Test artwork',
	places: [
		{ id: 'keep', name: 'Álder’s Keep', type: 'Castle', aliases: ['Old Keep'], point: { x: 203 / 1024, y: 112 / 682 }, source: 'Fixture', icon: 'keep.webp' },
		{ id: 'ruin', name: 'Alder Ruin', type: 'Ruin', point: null },
		{ id: 'harbor', name: 'Copper Harbor', type: 'Town', point: { x: 1, y: 0 } },
	],
};

it('loads one named preset on demand and rejects invalid positions and external media', async () => {
	const calls: string[] = [];
	const atlas = await loadAtlasPreset('fixture', async url => { calls.push(String(url)); return Response.json(fixture); });
	expect(calls).toEqual(['/maps/presets/fixture/preset.json']);
	expect(atlas.backgroundUrl).toBe('/maps/presets/fixture/background.svg');
	expect(atlas.places[0].iconUrl).toBe('/maps/presets/fixture/keep.webp');
	expect(() => parseAtlasPreset({ ...fixture, background: '../other.svg' }, 'fixture')).toThrow();
	expect(() => parseAtlasPreset({ ...fixture, places: [{ ...fixture.places[0], point: { x: 1.01, y: 0 } }] }, 'fixture')).toThrow();
	await expect(loadAtlasPreset('fixture', async () => new Response(null, { status: 404 }))).rejects.toThrow('not installed');
});

it('searches accents, apostrophes and aliases, filters by type, and keeps unmapped results unpositioned', () => {
	const atlas = parseAtlasPreset(fixture, 'fixture');
	const matched = matchStoryToAtlas(atlas, []);
	expect(searchAtlasPlaces(matched, 'alders keep').map(row => row.place.id)).toEqual(['keep']);
	expect(searchAtlasPlaces(matched, 'Old Keep').map(row => row.place.id)).toEqual(['keep']);
	expect(searchAtlasPlaces(matched, 'alder').map(row => row.place.id)).toEqual(['ruin', 'keep']);
	const ruins = searchAtlasPlaces(matched, 'ÁLDER', { type: 'Ruin' });
	expect(ruins.map(row => [row.place.id, row.place.point])).toEqual([['ruin', null]]);
});

describe('common atlas place names', () => {
	it('follows projected parents only through visible places', () => {
		const atlas = parseAtlasPreset(fixture, 'fixture');
		const locations = [{ id: 'city', name: 'Copper Harbor' }, { id: 'room', name: 'Suite', current: true }] as Location[];
		const rows = [{ id: 'room', parentLocationId: 'city' }];
		expect(matchStoryToAtlas(atlas, locations, new Map(), rows).find(item => item.isCurrent)?.place.id).toBe('harbor');
		expect(matchStoryToAtlas(atlas, locations.slice(1), new Map(), rows).some(item => item.isCurrent)).toBe(false);
	});
	it('rolls legacy sublocations up to the city pin without duplicating people', () => {
		const atlas = parseAtlasPreset(fixture, 'fixture');
		const person = { id: 'p', name: 'Visitor' };
		const locations = [{ id: 'city', name: 'Copper Harbor' }, { id: 'room', name: 'Copper Harbor - The Tower - Suite', current: true }] as Location[];
		const matched = matchStoryToAtlas(atlas, locations, new Map([['room', [person]], ['city', [person]]]));
		expect(matched.find(entry => entry.place.id === 'harbor')).toMatchObject({ isCurrent: true, presentCharacters: [person], matchedLocations: locations });
	});
	const places = [
		{ id: 'steps', name: 'The Steps', type: 'Castle', point: { x: 0.2, y: 0.4 } },
		{ id: 'marsh', name: 'The Marsh (Saltmere)', type: 'Landmark', point: { x: 0.5, y: 0.7 } },
	];

	it('searches generic bracket-derived names without linking them or seeding a pin', () => {
		const atlas = parseAtlasPreset({ ...fixture, places: [
			{ id: 'inn', name: 'The Inn (Copper Lantern)', type: 'Other', point: { x: 0.2, y: 0.4 } },
			{ id: 'spire', name: 'Windwatch [The Tower]', type: 'Landmark', point: { x: 0.5, y: 0.7 } },
		] }, 'fixture');
		const story = [{ id: 'a', name: 'Inn' }, { id: 'b', name: 'The Inn' }, { id: 'c', name: 'Tower' },
			{ id: 'd', name: 'Copper Lantern' }] as Location[];
		const matched = matchStoryToAtlas(atlas, story);
		expect(matched.map(entry => entry.matchedLocations.map(loc => loc.id))).toEqual([['d'], []]);
		expect(searchAtlasPlaces(matched, 'The Inn').map(entry => entry.place.id)).toEqual(['inn']);
		expect(searchAtlasPlaces(matched, 'Tower').map(entry => entry.place.id)).toEqual(['spire']);
		expect(seedLocationPins(story, '', 'base', 0, atlas).map(pin => pin.locationId)).toEqual(['d']);
	});

	it('matches names with or without a leading article and uses parenthesized names as aliases', () => {
		const atlas = parseAtlasPreset({ ...fixture, places }, 'fixture');
		const locations = [{ id: 'a', name: 'Steps', current: true }, { id: 'b', name: 'Saltmere' }, { id: 'c', name: 'Marsh' }] as Location[];
		const matched = matchStoryToAtlas(atlas, locations);
		expect(matched.map(entry => entry.matchedLocations.map(loc => loc.id))).toEqual([['a'], ['b', 'c']]);
		expect(searchAtlasPlaces(matched, 'Saltmere', { storyOnly: true }).map(entry => entry.place.id)).toEqual(['marsh']);
		expect(seedLocationPins(locations, '', 'base', 0, atlas).map(pin => pin.point)).toEqual([
			{ x: 0.2, y: 0.4 }, { x: 0.5, y: 0.7 }, { x: 0.5, y: 0.7 },
		]);
	});

	it('does not link or seed a shared alias, and prefers an exact canonical name over a generated alias', () => {
		const shared = { id: 'crossing', name: 'The Crossing [Saltmere]', type: 'Town', point: { x: 0.8, y: 0.3 } };
		const locations = [{ id: 'a', name: 'Saltmere', current: true }] as Location[];
		const atlas = parseAtlasPreset({ ...fixture, places: [...places, shared] }, 'fixture');
		const matched = matchStoryToAtlas(atlas, locations);
		expect(searchAtlasPlaces(matched, 'Saltmere').map(entry => entry.place.id)).toEqual(['crossing', 'marsh']);
		expect(searchAtlasPlaces(matched, 'Saltmere', { storyOnly: true })).toEqual([]);
		expect(seedLocationPins(locations, '', 'base', 0, atlas)).toEqual([]);
		const canonical = { id: 'saltmere', name: 'Saltmere', type: 'Town', point: { x: 0.9, y: 0.6 } };
		const exactAtlas = parseAtlasPreset({ ...fixture, places: [...places, shared, canonical] }, 'fixture');
		expect(matchStoryToAtlas(exactAtlas, locations).filter(entry => entry.isCurrent).map(entry => entry.place.id)).toEqual(['saltmere']);
	});
});

describe('MapFramework helpers', () => {
	it('hides GM-only objects in explore mode while showing them in edit mode', () => {
		const map = emptyLocationMap();
		const layers = visibleLayerIds(map);
		expect(isObjectVisible({ layerId: 'base', visibility: 'public' }, layers, 'explore')).toBe(true);
		expect(isObjectVisible({ layerId: 'base', visibility: 'gm' }, layers, 'explore')).toBe(false);
		expect(isObjectVisible({ layerId: 'base', visibility: 'gm' }, layers, 'edit')).toBe(true);
	});

	it('hides a public object linked to a place the player may not know about, in explore mode only', () => {
		const layers = visibleLayerIds(emptyLocationMap());
		const hidden = new Set(['loc_vault']);
		const pin = { layerId: 'base', visibility: 'public' as const, locationId: 'loc_vault' };
		expect(isObjectVisible(pin, layers, 'explore', hidden)).toBe(false);
		expect(isObjectVisible(pin, layers, 'edit', hidden)).toBe(true);
		expect(isObjectVisible({ ...pin, locationId: 'loc_court' }, layers, 'explore', hidden)).toBe(true);
		expect(isObjectVisible({ ...pin, locationId: null }, layers, 'explore', hidden)).toBe(true);
		expect(isObjectVisible(pin, layers, 'explore')).toBe(true);
	});

	it('respects layer visibility toggles', () => {
		const map = emptyLocationMap();
		map.layers[0].visible = false;
		const layers = visibleLayerIds(map);
		expect(isObjectVisible({ layerId: 'base', visibility: 'public' }, layers, 'edit')).toBe(false);
	});

	it('computes region centroid and clamps coordinates to [0, 1]', () => {
		const center = regionCentroid([{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.5, y: 0.8 }]);
		expect(center.x).toBeCloseTo(0.5, 6);
		expect(center.y).toBeCloseTo(0.4, 6);
		expect(clampUnit(-0.5)).toBe(0);
		expect(clampUnit(1.5)).toBe(1);
		expect(clampUnit(Number.NaN)).toBe(0.5);
	});

	it('seeds deterministic bounded pins from other story locations', () => {
		const pins = seedLocationPins(
			[
				{ id: 'loc_1', name: 'Harbor' },
				{ id: 'loc_2', name: 'Citadel' },
				{ id: 'loc_3', name: 'Market' },
			],
			'loc_1',
			'base',
			0,
		);
		expect(pins).toHaveLength(2);
		expect(pins.map((p) => p.locationId)).toEqual(['loc_2', 'loc_3']);
		for (const pin of pins) {
			expect(pin.point.x).toBeGreaterThanOrEqual(0.08);
			expect(pin.point.x).toBeLessThanOrEqual(0.92);
			expect(pin.point.y).toBeGreaterThanOrEqual(0.08);
			expect(pin.point.y).toBeLessThanOrEqual(0.92);
		}
	});

	it('matches canonical places by name or alias and seeds only known atlas placements when a preset is selected', () => {
		const atlas = parseAtlasPreset(fixture, 'fixture');
		const storyLocations = [
			{ id: 'keep-loc', name: 'Old Keep', current: true } as Location,
			{ id: 'ruin-loc', name: 'Alder Ruin' } as Location,
			{ id: 'false-match', name: 'Market', description: 'A trader once visited Alder’s Keep.' } as Location,
		];
		// People reach an atlas place only through the story location the shared placement rule puts them at.
		const roster = buildMapRoster({
			locations: storyLocations, mode: 'edit',
			characters: [
				{ id: 'ch_1', name: 'Tamsin', status: 'active', metadata: { currentLocation: 'old keep' } } as unknown as Character,
				{ id: 'ch_2', name: 'Bren', status: 'active', metadata: { currentLocation: 'Alders Keep', lastSeenLocation: 'Old Keep' } } as unknown as Character,
			],
		});
		const matched = matchStoryToAtlas(atlas, storyLocations, roster.byLocation);
		expect(matched[0].isCurrent).toBe(true);
		expect(matched[0].matchedLocations.map(loc => loc.id)).toEqual(['keep-loc']);
		expect(matched[0].presentCharacters.map(ch => ch.name)).toEqual(['Tamsin']);
		expect(matched[1].matchedLocations.map(loc => loc.id)).toEqual(['ruin-loc']);
		const pins = seedLocationPins(storyLocations, '', 'base', 0, atlas);
		expect(pins.map(({ locationId, point }) => ({ locationId, point }))).toEqual([
			{ locationId: 'keep-loc', point: { x: 0.1982, y: 0.1642 } },
		]);
	});
});

describe('mapPlacesFor', () => {
	const location = (id: string, name: string, extra: Partial<Location> = {}) => ({ id, storyId: 's', name, description: null, visited: true, current: false, connections: [], metadata: null, branchId: null, ...extra }) as Location;
	const locations = [
		location('loc_court', 'The Sword Court'),
		location('loc_vault', 'GM_ONLY_VAULT', { description: 'GM_ONLY_VAULT_DESC' }),
		location('loc_crypt', 'SECRET_CRYPT', { metadata: { canonicalVisibility: 'secret' } }),
		location('loc_cell', 'The Hidden Cell', { current: true }),
		location('loc_local', 'A Browser-Only Place'),
	];
	const entities = [
		{ id: 'loc_court', type: 'location', visibility: 'player_known' },
		{ id: 'loc_vault', type: 'location', visibility: 'gm' },
		{ id: 'loc_cell', type: 'location', visibility: 'gm' },
	];

	it('lists only the current place and places the player may know about in Explore', () => {
		const explore = mapPlacesFor(locations, entities, 'explore');
		expect(explore.places.map(place => place.id)).toEqual(['loc_court', 'loc_cell', 'loc_local']);
		expect([...explore.hiddenIds].sort()).toEqual(['loc_crypt', 'loc_vault']);
		expect(JSON.stringify(explore.places)).not.toContain('GM_ONLY_VAULT');
	});

	it('lists every place in GM Edit', () => {
		const edit = mapPlacesFor(locations, entities, 'edit');
		expect(edit.places).toEqual(locations);
		expect(edit.hiddenIds.size).toBe(0);
	});

	it('keeps hidden places out of the atlas match and its search in Explore', () => {
		const atlas = parseAtlasPreset({ ...fixture, places: [{ id: 'vault', name: 'GM_ONLY_VAULT', type: 'Ruin', point: { x: 0.5, y: 0.5 } }, { id: 'court', name: 'The Sword Court', type: 'Castle', point: { x: 0.2, y: 0.2 } }] }, 'fixture');
		const matches = matchStoryToAtlas(atlas, mapPlacesFor(locations, entities, 'explore').places);
		expect(matches.find(entry => entry.place.id === 'vault')?.matchedLocations).toEqual([]);
		expect(matches.find(entry => entry.place.id === 'court')?.matchedLocations.map(place => place.id)).toEqual(['loc_court']);
		expect(searchAtlasPlaces(matches, '', { storyOnly: true }).map(entry => entry.place.id)).toEqual(['court']);
		expect(matchStoryToAtlas(atlas, mapPlacesFor(locations, entities, 'edit').places).find(entry => entry.place.id === 'vault')?.matchedLocations).toHaveLength(1);
	});
});

describe('buildMapRoster', () => {
	const location = (id: string, name: string, extra: Partial<Location> = {}) => ({ id, storyId: 's', name, description: null, visited: true, current: false, connections: [], metadata: null, branchId: null, ...extra }) as Location;
	const person = (id: string, name: string, extra: Partial<Character> = {}) => ({ id, storyId: 's', name, description: null, relationship: 'ally', traits: [], visualDescriptors: {}, portrait: null, status: 'active', metadata: { canonicalVisibility: 'player_known' }, branchId: null, ...extra }) as Character;
	const locations = [
		location('loc_court', 'The Sword Court', { current: true }),
		location('loc_quay', 'The Guard\'s Quay'),
		location('loc_steel', 'The Street of Steel', { metadata: { aliases: ['Steel Street'] } }),
		location('loc_vault', 'The Hidden Vault'),
	];
	// Projected entity rows: the state the server stores, and each record's canonical visibility.
	const entities = [
		{ id: 'pc', type: 'character', visibility: 'player_known', state: { isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_quay' } },
		{ id: 'nyraea', type: 'character', visibility: 'player_known', state: { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_court' } },
		{ id: 'gendry', type: 'character', visibility: 'player_known', state: { currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_steel' } },
		{ id: 'spy', type: 'character', visibility: 'gm', state: { currentLocation: 'the sword court' } },
		{ id: 'marro', type: 'character', visibility: 'player_known', state: { currentLocation: 'The Qhaedar River-Court', currentLocationId: 'loc_quay' } },
		{ id: 'jon', type: 'character', visibility: 'player_known', state: {} },
		{ id: 'keeper', type: 'character', visibility: 'player_known', state: { currentLocationId: 'loc_vault' } },
		{ id: 'dead', type: 'character', visibility: 'player_known', state: { currentLocation: 'The Sword Court' } },
		{ id: 'loc_vault', type: 'location', visibility: 'gm', state: {} },
		{ id: 'loc_steel', type: 'location', visibility: 'player_known', state: { aliases: ['The Smiths\' Row'] } },
	];
	const characters = [
		person('nyraea', 'Nyraea', { portrait: 'data:image/png;base64,AAAA' }),
		person('pc', 'Aurion', { relationship: 'self' }),
		person('gendry', 'Gendry'),
		person('spy', 'GM_ONLY_SPY', { metadata: { canonicalVisibility: 'gm' } }),
		person('marro', 'Marro'),
		person('jon', 'Jon Arryn'),
		person('keeper', 'Vault Keeper'),
		person('dead', 'Dead Man', { status: 'deceased' }),
	];
	const names = (people: Array<{ name: string }>) => people.map(entry => entry.name);

	it('places everyone by the shared rule in GM Edit mode, the player first', () => {
		const roster = buildMapRoster({ characters, locations, entities, mode: 'edit' });
		expect(roster.playerLocationId).toBe('loc_court');
		// The player's stale id (the quay) and Nyraea's stale id (the court) are both ignored: the text is newer.
		expect(names(peopleAt(roster, 'loc_court'))).toEqual(['Aurion', 'GM_ONLY_SPY']);
		expect(peopleAt(roster, 'loc_court')[0]).toMatchObject({ id: 'pc', isPlayer: true });
		expect(names(peopleAt(roster, 'loc_quay'))).toEqual(['Nyraea']);
		expect(peopleAt(roster, 'loc_quay')[0]).toMatchObject({ portrait: 'data:image/png;base64,AAAA', isPlayer: false });
		expect(peopleAt(roster, 'loc_steel')).toEqual([expect.objectContaining({ name: 'Gendry', note: 'Tobho Mott\'s forge on the Street of Steel' })]);
		expect(names(peopleAt(roster, 'loc_vault'))).toEqual(['Vault Keeper']);
		expect(peopleAt(roster, 'loc_nowhere')).toEqual([]);
	});

	it('lists characters with no resolvable place once, under unknown, in GM Edit mode only', () => {
		const roster = buildMapRoster({ characters, locations, entities, mode: 'edit' });
		expect(roster.unknown).toEqual([
			expect.objectContaining({ name: 'Jon Arryn', note: null, lastPlace: null }),
			expect.objectContaining({ name: 'Marro', note: 'The Qhaedar River-Court', lastPlace: 'The Guard\'s Quay' }),
		]);
		const placed = [...roster.byLocation.values()].flat().map(entry => entry.id);
		expect(placed.filter(id => roster.unknown.some(entry => entry.id === id))).toEqual([]);
		expect(new Set(placed).size).toBe(placed.length);
		expect(buildMapRoster({ characters, locations, entities, mode: 'explore' }).unknown).toEqual([]);
	});

	it('leaves out people who are dead or gone', () => {
		const roster = buildMapRoster({ characters, locations, entities, mode: 'edit' });
		expect(JSON.stringify([...roster.byLocation.values(), roster.unknown])).not.toContain('Dead Man');
	});

	it('shows the player view only the people and places the player may know about', () => {
		const roster = buildMapRoster({ characters, locations, entities, mode: 'explore' });
		expect(names(peopleAt(roster, 'loc_court'))).toEqual(['Aurion']);
		expect(names(peopleAt(roster, 'loc_quay'))).toEqual(['Nyraea']);
		// A known person standing in a GM-only place is not placed for the player.
		expect(peopleAt(roster, 'loc_vault')).toEqual([]);
		expect(JSON.stringify([...roster.byLocation])).not.toContain('GM_ONLY_SPY');
		// The words a turn recorded are GM notes; the player view gets names only.
		expect(peopleAt(roster, 'loc_steel')).toEqual([expect.objectContaining({ name: 'Gendry', note: null })]);
	});

	it('always shows the player their own character, even when the record is marked GM-only', () => {
		const hidden = characters.map(entry => entry.id === 'pc' ? { ...entry, metadata: { canonicalVisibility: 'gm' } } : entry);
		expect(names(peopleAt(buildMapRoster({ characters: hidden, locations, entities, mode: 'explore' }), 'loc_court'))).toEqual(['Aurion']);
	});

	it('places people past a merged, retired or deleted duplicate that still carries the name', () => {
		const dupes = [
			...locations,
			location('loc_court_dupe', 'The Sword Court'),
			location('loc_quay_dupe', 'The Guard\'s Quay', { metadata: { mergedInto: 'loc_quay' } }),
			location('loc_steel_dupe', 'The Street of Steel', { deleted: true }),
		];
		const rows = [...entities, { id: 'loc_court_dupe', type: 'location', visibility: 'player_known', status: 'inactive', metadata: { mergedInto: 'loc_court' }, state: {} }];
		const roster = buildMapRoster({
			characters: [person('a', 'Ana', { metadata: { currentLocation: 'The Sword Court', currentLocationId: 'loc_court_dupe' } }), person('b', 'Bo', { metadata: { currentLocation: 'the guard\'s quay' } }), person('c', 'Cy', { metadata: { currentLocation: 'The Street of Steel' } })],
			locations: dupes, entities: rows.filter(row => row.type === 'location'), mode: 'edit',
		});
		expect(names(peopleAt(roster, 'loc_court'))).toEqual(['Ana']);
		expect(names(peopleAt(roster, 'loc_quay'))).toEqual(['Bo']);
		expect(names(peopleAt(roster, 'loc_steel'))).toEqual(['Cy']);
		expect(roster.unknown).toEqual([]);
	});

	it('reads the place from character metadata when there is no projected row, and aliases from both sources', () => {
		const roster = buildMapRoster({
			characters: [person('a', 'Ana', { metadata: { currentLocation: 'steel street' } }), person('b', 'Bo', { metadata: { currentLocation: 'the smiths\' row', currentLocationId: 'loc_quay' } })],
			locations, entities: entities.filter(row => row.type === 'location'), mode: 'edit',
		});
		expect(names(peopleAt(roster, 'loc_steel'))).toEqual(['Ana', 'Bo']);
		expect(names(peopleAt(buildMapRoster({ characters: [person('a', 'Ana', { metadata: { currentLocation: 'steel street' } })], locations, mode: 'edit' }), 'loc_steel'))).toEqual(['Ana']);
	});
});

describe('characterPlaces', () => {
	it('gives every rostered character one place name from the shared placement rule, never from lastSeenLocation', () => {
		const locations = [
			{ id: 'loc_keep', name: 'Alders Keep', current: true } as Location,
			{ id: 'loc_dock', name: 'The Dock' } as Location,
		];
		const roster = buildMapRoster({
			locations, mode: 'edit',
			characters: [
				{ id: 'pc', name: 'Tamsin', status: 'active', relationship: 'self', metadata: {} } as unknown as Character,
				{ id: 'bren', name: 'Bren', status: 'active', metadata: { currentLocation: 'the dock', lastSeenLocation: 'Alders Keep' } } as unknown as Character,
				{ id: 'ash', name: 'Ash', status: 'active', metadata: { currentLocation: 'Somewhere at sea', lastSeenLocation: 'The Dock' } } as unknown as Character,
				{ id: 'old', name: 'Old', status: 'active', metadata: { lastSeenLocation: 'The Dock' } } as unknown as Character,
			],
		});
		const places = characterPlaces(roster, locations);
		expect(places.get('pc')).toEqual({ locationId: 'loc_keep', name: 'Alders Keep', note: null });
		expect(places.get('bren')).toEqual({ locationId: 'loc_dock', name: 'The Dock', note: null });
		expect(places.get('ash')).toEqual({ locationId: null, name: null, note: 'Somewhere at sea' });
		expect(places.get('old')).toEqual({ locationId: null, name: null, note: null });
	});
});

it('connects the illustrated chart to actual sample locations and confines preset paths', () => {
	const { story, entities } = saltLanternBundle.worldDatabase;
	const id = storyAtlasId(story.metadata);
	expect(storyAtlasId({ sample: 'salt-lantern' })).toBe(id);
	expect(storyAtlasId({ atlasPreset: '../anything' })).toBe('asoiaf');
	const preset = parseAtlasPreset(JSON.parse(readFileSync('static/journal/salt-coast/preset.json', 'utf8')), id);
	expect(preset.backgroundUrl).toBe('/journal/salt-coast/harbor.webp');
	const locations = entities.filter(item => item.type === 'location')
		.map(item => ({ id: item.id, name: item.name, current: item.id === story.currentLocationId })) as Location[];
	const matches = matchStoryToAtlas(preset, locations);
	expect(matches).toHaveLength(locations.length);
	expect(matches.every(place => place.matchedLocations.length === 1 && place.place.point)).toBe(true);
	expect(matches.find(place => place.isCurrent)?.place.name).toBe('Lantern Quay');
});
