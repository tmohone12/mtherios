import { describe, expect, it } from 'vitest';
import { emptyLocationMap } from '$lib/contracts/locationMap';
import type { Character, Location } from '$lib/types';
import { loadAtlasPreset, matchStoryToAtlas, parseAtlasPreset, searchAtlasPlaces } from './atlasPresets';
import { clampUnit, isObjectVisible, regionCentroid, seedLocationPins, visibleLayerIds } from './mapFramework';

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
	const matched = matchStoryToAtlas(atlas, [], []);
	expect(searchAtlasPlaces(matched, 'alders keep').map(row => row.place.id)).toEqual(['keep']);
	expect(searchAtlasPlaces(matched, 'Old Keep').map(row => row.place.id)).toEqual(['keep']);
	expect(searchAtlasPlaces(matched, 'alder').map(row => row.place.id)).toEqual(['ruin', 'keep']);
	const ruins = searchAtlasPlaces(matched, 'ÁLDER', { type: 'Ruin' });
	expect(ruins.map(row => [row.place.id, row.place.point])).toEqual([['ruin', null]]);
});

describe('common atlas place names', () => {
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
		const matched = matchStoryToAtlas(atlas, story, []);
		expect(matched.map(entry => entry.matchedLocations.map(loc => loc.id))).toEqual([['d'], []]);
		expect(searchAtlasPlaces(matched, 'The Inn').map(entry => entry.place.id)).toEqual(['inn']);
		expect(searchAtlasPlaces(matched, 'Tower').map(entry => entry.place.id)).toEqual(['spire']);
		expect(seedLocationPins(story, '', 'base', 0, atlas).map(pin => pin.locationId)).toEqual(['d']);
	});

	it('matches names with or without a leading article and uses parenthesized names as aliases', () => {
		const atlas = parseAtlasPreset({ ...fixture, places }, 'fixture');
		const locations = [{ id: 'a', name: 'Steps', current: true }, { id: 'b', name: 'Saltmere' }, { id: 'c', name: 'Marsh' }] as Location[];
		const matched = matchStoryToAtlas(atlas, locations, []);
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
		const matched = matchStoryToAtlas(atlas, locations, []);
		expect(searchAtlasPlaces(matched, 'Saltmere').map(entry => entry.place.id)).toEqual(['crossing', 'marsh']);
		expect(searchAtlasPlaces(matched, 'Saltmere', { storyOnly: true })).toEqual([]);
		expect(seedLocationPins(locations, '', 'base', 0, atlas)).toEqual([]);
		const canonical = { id: 'saltmere', name: 'Saltmere', type: 'Town', point: { x: 0.9, y: 0.6 } };
		const exactAtlas = parseAtlasPreset({ ...fixture, places: [...places, shared, canonical] }, 'fixture');
		expect(matchStoryToAtlas(exactAtlas, locations, []).filter(entry => entry.isCurrent).map(entry => entry.place.id)).toEqual(['saltmere']);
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
		const matched = matchStoryToAtlas(
			atlas, storyLocations,
			[
				{ id: 'ch_1', name: 'Tamsin', status: 'active', metadata: { lastSeenLocation: 'Alders Keep' } } as unknown as Character,
			],
		);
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
