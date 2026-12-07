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
