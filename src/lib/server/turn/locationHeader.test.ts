import { describe, expect, it } from 'vitest';
import { isUnnamedSpot, knownPlaceForHeader, newLocationNameForHeader, parseHeaderPlace, planScenePath } from './locationHeader';

it('plans against scoped local names even when other regions use the same names', () => {
	const places = [{ id: 'bay', name: 'Bay' }, { id: 'city', name: 'Port City' },
		{ id: 'other', name: 'Port City' }, { id: 'tower', name: 'Port City - Tower' }, { id: 'room', name: 'Suite' }];
	const parents = new Map([['city', 'bay'], ['other', 'valley'], ['tower', 'city'], ['room', 'tower']]);
	const plan = planScenePath('Bay - PORT  CITY - Tower - Suite', places, parents, new Set(parents.keys()));
	expect(plan).toMatchObject({ tiers: ['city', 'tower', 'room'].map(id => ({ known: { id } })) });
});

const seeded = [
	{ id: 'loc_palace', name: 'The Palace of the Triarchs' },
	{ id: 'loc_stair', name: "The Triarchs' Stair", region: 'The Palace of the Triarchs' },
	{ id: 'loc_hall', name: 'The Hall of the Three Thrones', region: 'The Palace of the Triarchs' },
	{ id: 'loc_volantis', name: 'Volantis' },
	{ id: 'loc_red_keep', name: "King's Landing - The Red Keep" },
];

describe('scene header places', () => {
	it('splits a header into region, place and spots', () => {
		expect(parseHeaderPlace("The Palace of the Triarchs - The Triarchs' Stair, the upper flight"))
			.toEqual({ region: 'The Palace of the Triarchs', place: "The Triarchs' Stair", spots: ['the upper flight'] });
		expect(parseHeaderPlace('Chaos Breaker, Sky Castle')).toEqual({ region: '', place: 'Chaos Breaker', spots: ['Sky Castle'] });
		expect(parseHeaderPlace('Volantis')).toEqual({ region: '', place: 'Volantis', spots: [] });
	});

	it('tells an unnamed spot from a named sub-place', () => {
		expect(isUnnamedSpot('the upper flight')).toBe(true);
		expect(isUnnamedSpot('the dais')).toBe(true);
		expect(isUnnamedSpot("the Slave's Landing")).toBe(false);
		expect(isUnnamedSpot('the Great Hall')).toBe(false);
		expect(isUnnamedSpot('before the Hall of the Three Thrones')).toBe(false);
	});

	it('resolves a region or an unnamed spot onto the known place', () => {
		expect(knownPlaceForHeader("The Palace of the Triarchs - The Triarchs' Stair", seeded)?.id).toBe('loc_stair');
		expect(knownPlaceForHeader("The Palace of the Triarchs - The Triarchs' Stair, the upper flight", seeded)?.id).toBe('loc_stair');
		expect(knownPlaceForHeader("The Palace of the Triarchs - The Triarchs' Stair, the last flight", seeded)?.id).toBe('loc_stair');
		expect(knownPlaceForHeader('The Palace of the Triarchs - The Hall of the Three Thrones, the dais', seeded)?.id).toBe('loc_hall');
		expect(knownPlaceForHeader("King's Landing - the Red Keep, the eastern wall walk", seeded)?.id).toBe('loc_red_keep');
	});

	it('keeps a named sub-place, a distinct room and an unknown place as their own records', () => {
		// A named spot is a place of its own.
		expect(knownPlaceForHeader("The Palace of the Triarchs - The Triarchs' Stair, the Slave's Landing", seeded)).toBeNull();
		expect(knownPlaceForHeader("King's Landing - the Red Keep, the Great Hall", seeded)).toBeNull();
		// A specific place is never folded into the city that contains it.
		expect(knownPlaceForHeader('The Lower Yard, Belaerys Manse, Volantis', seeded)).toBeNull();
		expect(knownPlaceForHeader('Volantis - The Long Bridge', seeded)).toBeNull();
		// The same room name in another region is another room.
		expect(knownPlaceForHeader('Dragonstone - The Red Keep, the yard', seeded)).toBeNull();
		// A plain name is left to the resolver's exact match.
		expect(knownPlaceForHeader('Volantis', seeded)).toBeNull();
		expect(knownPlaceForHeader('', seeded)).toBeNull();
	});

	it('does not guess between two base records unless the region settles it', () => {
		expect(knownPlaceForHeader('Meereen - Great Hall', [{ id: 'm', name: 'Meereen' }, { id: 'h', name: 'Great Hall' }])).toBeNull();
		expect(knownPlaceForHeader("Meereen - The Triarchs' Stair", seeded)).toBeNull();
		expect(knownPlaceForHeader("Meereen - The Triarchs' Stair", [...seeded.slice(0, 1), { ...seeded[1], region: 'Volantis' }, { id: 'm', name: 'Meereen' }])).toBeNull();
		const two = [...seeded, { id: 'loc_stair_2', name: "The Palace of the Triarchs - The Triarchs' Stair" }];
		expect(knownPlaceForHeader("The Palace of the Triarchs - The Triarchs' Stair, the upper flight", two)?.id).toBe('loc_stair_2');
		expect(knownPlaceForHeader("The Triarchs' Stair, the upper flight", two)?.id).toBe('loc_stair');
		// The old "Place, spot" variants are not base places and are never matched.
		const variants = [{ id: 'v1', name: 'The Palace of the Triarchs - The Upper Court, the fountain' }];
		expect(knownPlaceForHeader('The Palace of the Triarchs - The Upper Court, the steps', variants)).toBeNull();
	});

	it('names a new place without its unnamed spot so the next spot finds it', () => {
		expect(newLocationNameForHeader('The Palace of the Triarchs - The Upper Court, the fountain')).toBe('The Palace of the Triarchs - The Upper Court');
		expect(newLocationNameForHeader('Harbor, the east quay')).toBe('Harbor');
		expect(newLocationNameForHeader("The Palace of the Triarchs - The Triarchs' Stair, the Slave's Landing")).toBe("The Palace of the Triarchs - The Triarchs' Stair, the Slave's Landing");
		expect(newLocationNameForHeader('Chaos Breaker, Sky Castle')).toBe('Chaos Breaker, Sky Castle');
		expect(newLocationNameForHeader('The Lower Yard, Belaerys Manse, Volantis')).toBe('The Lower Yard, Belaerys Manse, Volantis');
	});
});
