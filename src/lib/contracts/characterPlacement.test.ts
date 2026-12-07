import { describe, expect, it } from 'vitest';
import {
	isLivePlace,
	placementIndex,
	playerCharacterId,
	placementWriteTouches,
	playerPlacementState,
	readPlacementState,
	resolveCharacterPlacement,
	resolveLocationReference,
	settleCharacterPlacement,
} from './characterPlacement';

// The shapes measured on story_belaerys_298ac (2026-12): seeded ids, turn-written text.
const locations = [
	{ id: 'loc_sword_court', name: 'The Sword Court' },
	{ id: 'loc_guards_quay', name: 'The Guard\'s Quay' },
	{ id: 'loc_counting_rooms', name: 'The Belaerys Counting Rooms', aliases: ['The Counting Rooms'] },
	{ id: 'loc_red_keep', name: 'The Red Keep' },
	{ id: 'loc_council', name: 'The Red Keep - The Small Council Chamber' },
	{ id: 'loc_river_court', name: 'Volantis - The Qhaedar River-Court' },
	{ id: 'loc_silver_yard', name: 'The Silver Yard' },
	{ id: 'loc_street_of_steel', name: 'The Street of Steel' },
	{ id: 'loc_illyrio', name: 'Magister Illyrio\'s Manse' },
	{ id: 'loc_harbor_a', name: 'The Harbor', aliases: ['Old Port'] },
	{ id: 'loc_harbor_b', name: 'the harbor' },
	{ id: 'loc_docks', name: 'The Docks', aliases: ['Old Port'] },
];
const index = placementIndex(locations);
const place = (state: Record<string, unknown>, context?: Parameters<typeof resolveCharacterPlacement>[2]) => resolveCharacterPlacement(state, index, context);

describe('resolveLocationReference', () => {
	it('resolves an exact id before any name', () => {
		expect(resolveLocationReference(index, 'loc_red_keep')).toMatchObject({ locationId: 'loc_red_keep', via: 'id' });
	});

	it('resolves a name regardless of case, spacing and apostrophe style', () => {
		expect(resolveLocationReference(index, '  the   red KEEP ').locationId).toBe('loc_red_keep');
		expect(resolveLocationReference(index, 'The Guard’s Quay').locationId).toBe('loc_guards_quay');
	});

	it('resolves an alias', () => {
		expect(resolveLocationReference(index, 'the counting rooms')).toMatchObject({ locationId: 'loc_counting_rooms', via: 'alias' });
	});

	it('resolves a parent and child name only when the whole string is a record name', () => {
		expect(resolveLocationReference(index, 'The Red Keep — The Small Council Chamber')).toMatchObject({ locationId: 'loc_council', via: 'compound' });
		expect(resolveLocationReference(index, 'The Red Keep: The Small Council Chamber').locationId).toBe('loc_council');
		expect(resolveLocationReference(index, 'The Red Keep - The Throne Room').locationId).toBeNull();
	});

	it('never guesses from part of a name', () => {
		expect(resolveLocationReference(index, 'The Qhaedar River-Court').locationId).toBeNull();
		expect(resolveLocationReference(index, 'Red Keep').locationId).toBeNull();
		expect(resolveLocationReference(index, 'the Red Keep, in Lord Renly\'s company').locationId).toBeNull();
	});

	it('returns nothing for a name or alias that two records share', () => {
		expect(resolveLocationReference(index, 'The Harbor')).toMatchObject({ locationId: null, ambiguousIds: ['loc_harbor_a', 'loc_harbor_b'] });
		expect(resolveLocationReference(index, 'old port')).toMatchObject({ locationId: null, ambiguousIds: ['loc_docks', 'loc_harbor_a'] });
	});

	it('returns nothing for empty text', () => {
		expect(resolveLocationReference(index, '   ').locationId).toBeNull();
		expect(resolveLocationReference(index, null).locationId).toBeNull();
	});
});

describe('resolveCharacterPlacement', () => {
	it('keeps a valid id that agrees with the text', () => {
		expect(place({ currentLocation: 'the Red Keep', currentLocationId: 'loc_red_keep' })).toMatchObject({ locationId: 'loc_red_keep', reason: 'id-and-text-agree' });
	});

	it('lets the text win over a stale id when the text names a record', () => {
		expect(place({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_counting_rooms' })).toMatchObject({ locationId: 'loc_guards_quay', reason: 'text-resolved', recordedId: 'loc_counting_rooms' });
		expect(place({ currentLocation: 'The Red Keep - The Small Council Chamber', currentLocationId: 'loc_red_keep' }).locationId).toBe('loc_council');
	});

	it('resolves text that has no id at all', () => {
		expect(place({ currentLocation: 'Volantis - The Qhaedar River-Court' })).toMatchObject({ locationId: 'loc_river_court', reason: 'text-resolved', recordedId: null });
	});

	it('uses the id alone when there is no text', () => {
		expect(place({ currentLocationId: 'loc_silver_yard' })).toMatchObject({ locationId: 'loc_silver_yard', reason: 'id-only' });
	});

	it('keeps an id whose place the descriptive text names', () => {
		expect(place({ currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_street_of_steel' })).toMatchObject({ locationId: 'loc_street_of_steel', reason: 'id-named-in-text' });
		expect(place({ currentLocation: 'the Red Keep, in Lord Renly Baratheon\'s company', currentLocationId: 'loc_red_keep' }).locationId).toBe('loc_red_keep');
	});

	it('does not trust an id the text neither resolves to nor names', () => {
		expect(place({ currentLocation: 'The Qhaedar River-Court', currentLocationId: 'loc_silver_yard' })).toMatchObject({ locationId: null, reason: 'text-unresolved', recordedId: 'loc_silver_yard', recordedIdValid: true });
		expect(place({ currentLocation: 'Magister Illyrio Mopatis\'s manse in Pentos', currentLocationId: 'loc_illyrio' }).locationId).toBeNull();
	});

	it('does not keep an id whose place the new text only mentions in passing', () => {
		const mentions = placementIndex([
			{ id: 'loc_wall', name: 'The Wall' },
			{ id: 'loc_dorne', name: 'Dorne' },
			{ id: 'loc_hall', name: 'The Hall' },
			{ id: 'loc_keep', name: 'The Red Keep', aliases: ['Maegor', 'The Holdfast'] },
		]);
		const at = (currentLocation: string, currentLocationId: string) => resolveCharacterPlacement({ currentLocation, currentLocationId }, mentions);
		expect(at('Mole\'s Town, south of the Wall', 'loc_wall')).toMatchObject({ locationId: null, reason: 'text-unresolved' });
		expect(at('aboard a ship leaving Dorne', 'loc_dorne')).toMatchObject({ locationId: null, reason: 'text-unresolved' });
		expect(at('the great hall of Harrenhal', 'loc_hall')).toMatchObject({ locationId: null, reason: 'text-unresolved' });
		// An alias names the place only as the whole text, never as a word inside a description.
		expect(at('a cell beneath Maegor', 'loc_keep').locationId).toBeNull();
		expect(at('riding away from the Holdfast', 'loc_keep').locationId).toBeNull();
		// A one-word name still agrees when it is the whole text, and a name of several words inside a description.
		expect(at('the wall', 'loc_wall')).toMatchObject({ locationId: 'loc_wall', reason: 'id-and-text-agree' });
		expect(at('Maegor', 'loc_keep')).toMatchObject({ locationId: 'loc_keep', reason: 'id-and-text-agree' });
		expect(at('the Red Keep, in the queen\'s rooms', 'loc_keep')).toMatchObject({ locationId: 'loc_keep', reason: 'id-named-in-text' });
	});

	it('clears the id in a write whose new text only mentions the old place', () => {
		const mentions = placementIndex([{ id: 'loc_wall', name: 'The Wall' }, { id: 'loc_dorne', name: 'Dorne' }]);
		const previous = { currentLocation: 'The Wall', currentLocationId: 'loc_wall' };
		expect(settleCharacterPlacement(previous, { ...previous, currentLocation: 'Mole\'s Town, south of the Wall' }, mentions))
			.toEqual({ currentLocation: 'Mole\'s Town, south of the Wall', currentLocationId: null });
		// The player moved to Dorne keeps words that are only its name, and loses words that merely mention it.
		expect(playerPlacementState({ currentLocation: 'aboard a ship leaving Dorne' }, 'loc_dorne', mentions)).toEqual({ currentLocation: 'Dorne', currentLocationId: 'loc_dorne' });
	});

	it('does not pick a place from descriptive text when there is no id', () => {
		expect(place({ currentLocation: 'At sea aboard the Silence, in exile from the Red Keep' })).toMatchObject({ locationId: null, reason: 'text-unresolved' });
	});

	it('settles a name two records share only by an id that is one of them', () => {
		expect(place({ currentLocation: 'The Harbor', currentLocationId: 'loc_harbor_a' })).toMatchObject({ locationId: 'loc_harbor_a', reason: 'id-and-text-agree' });
		expect(place({ currentLocation: 'The Harbor', currentLocationId: 'loc_red_keep' })).toMatchObject({ locationId: null, reason: 'text-ambiguous', ambiguousIds: ['loc_harbor_a', 'loc_harbor_b'] });
		expect(place({ currentLocation: 'The Harbor' }).locationId).toBeNull();
	});

	it('returns nothing when nothing is recorded or the id points at no place', () => {
		expect(place({})).toMatchObject({ locationId: null, reason: 'no-place' });
		expect(place({ currentLocationId: 'loc_gone' })).toMatchObject({ locationId: null, reason: 'no-place', recordedId: 'loc_gone', recordedIdValid: false });
	});

	it('puts the player character at the story\'s current location', () => {
		const state = { currentLocation: 'The Sword Court', currentLocationId: 'loc_guards_quay' };
		expect(place(state, { isPlayer: true, storyLocationId: 'loc_sword_court' })).toMatchObject({ locationId: 'loc_sword_court', reason: 'player-current-location' });
		expect(place({}, { isPlayer: true, storyLocationId: 'loc_sword_court' }).locationId).toBe('loc_sword_court');
		// Without a usable story location the player falls back to the ordinary rule.
		expect(place(state, { isPlayer: true, storyLocationId: null }).locationId).toBe('loc_sword_court');
		expect(place(state, { isPlayer: false, storyLocationId: 'loc_red_keep' }).locationId).toBe('loc_sword_court');
	});
});

describe('settleCharacterPlacement', () => {
	const settle = (previous: Record<string, unknown>, patch: Record<string, unknown>) =>
		settleCharacterPlacement(previous, { ...previous, ...patch }, index, { text: Object.hasOwn(patch, 'currentLocation'), id: Object.hasOwn(patch, 'currentLocationId') });

	it('moves the id with the text in the same write', () => {
		const previous = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay', mood: 'calm' };
		expect(settle(previous, { currentLocation: 'The Sword Court' })).toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court', mood: 'calm' });
	});

	it('clears the id when the new text names no record, instead of keeping the previous place', () => {
		const previous = { currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' };
		expect(settle(previous, { currentLocation: 'At sea aboard the Silence' })).toEqual({ currentLocation: 'At sea aboard the Silence', currentLocationId: null });
		expect(settle(previous, { currentLocation: 'The Harbor' }).currentLocationId).toBeNull();
	});

	it('keeps the id when the new text still names its place', () => {
		const previous = { currentLocation: 'the Red Keep', currentLocationId: 'loc_red_keep' };
		expect(settle(previous, { currentLocation: 'the Red Keep, at the council table' }).currentLocationId).toBe('loc_red_keep');
	});

	it('repairs a stale id when the same text is written again', () => {
		const previous = { currentLocation: 'The Sword Court', currentLocationId: 'loc_guards_quay' };
		expect(settle(previous, { currentLocation: 'The Sword Court' }).currentLocationId).toBe('loc_sword_court');
	});

	it('sets an id for a first placement and for a new character', () => {
		expect(settle({}, { currentLocation: 'the silver yard' })).toEqual({ currentLocation: 'the silver yard', currentLocationId: 'loc_silver_yard' });
	});

	it('follows a written id by naming its place when the old text disagrees', () => {
		const previous = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay' };
		expect(settle(previous, { currentLocationId: 'loc_sword_court' })).toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' });
	});

	it('keeps descriptive text when a written id is the place it names', () => {
		const previous = { currentLocation: 'Tobho Mott\'s forge on the Street of Steel' };
		expect(settle(previous, { currentLocationId: 'loc_street_of_steel' })).toEqual({ currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_street_of_steel' });
	});

	it('lets the text decide when both are written and disagree', () => {
		const previous = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay' };
		expect(settle(previous, { currentLocation: 'The Sword Court', currentLocationId: 'loc_red_keep' }).currentLocationId).toBe('loc_sword_court');
	});

	it('drops a written id that is not a location', () => {
		const previous = { currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' };
		expect(settle(previous, { currentLocationId: 'loc_gone' }).currentLocationId).toBe('loc_sword_court');
		expect(settle({}, { currentLocationId: 'loc_gone' }).currentLocationId).toBeNull();
	});

	it('returns the same object when the write does not touch the place', () => {
		const next = { currentLocation: 'The Sword Court', currentLocationId: 'loc_guards_quay', mood: 'tense' };
		expect(settleCharacterPlacement({ ...next, mood: 'calm' }, next, index)).toBe(next);
	});

	it('detects a changed place from the two states when the caller does not say what was written', () => {
		const previous = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay' };
		expect(settleCharacterPlacement(previous, { ...previous, currentLocation: 'The Sword Court' }, index).currentLocationId).toBe('loc_sword_court');
		expect(settleCharacterPlacement(previous, { ...previous, currentLocationId: 'loc_sword_court' }, index).currentLocation).toBe('The Sword Court');
	});

	it('is stable when applied twice', () => {
		const once = settle({ currentLocation: 'x', currentLocationId: 'loc_red_keep' }, { currentLocation: 'The Sword Court' });
		expect(settleCharacterPlacement(once, once, index, { text: true, id: true })).toBe(once);
	});
});

describe('playerPlacementState', () => {
	it('writes both the name and the id of the story location', () => {
		const state = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay', isProtagonist: true };
		expect(playerPlacementState(state, 'loc_sword_court', index)).toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court', isProtagonist: true });
		expect(playerPlacementState({}, 'loc_sword_court', index)).toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' });
	});

	it('keeps words that already mean or name that place and repairs only the id', () => {
		expect(playerPlacementState({ currentLocation: 'The Sword Court', currentLocationId: 'loc_guards_quay' }, 'loc_sword_court', index))
			.toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' });
		expect(playerPlacementState({ currentLocation: 'the Sword Court, by the gate' }, 'loc_sword_court', index))
			.toEqual({ currentLocation: 'the Sword Court, by the gate', currentLocationId: 'loc_sword_court' });
	});

	it('returns the same object when the player is already recorded there or the id is no location', () => {
		const state = { currentLocation: 'the sword court', currentLocationId: 'loc_sword_court' };
		expect(playerPlacementState(state, 'loc_sword_court', index)).toBe(state);
		expect(playerPlacementState(state, 'loc_gone', index)).toBe(state);
	});
});

describe('isLivePlace', () => {
	it('leaves out a record that was merged away, retired or deleted', () => {
		expect(isLivePlace({ status: 'active', metadata: {} })).toBe(true);
		expect(isLivePlace({})).toBe(true);
		expect(isLivePlace({ status: null, metadata: null })).toBe(true);
		expect(isLivePlace({ status: 'inactive' })).toBe(false);
		expect(isLivePlace({ status: 'Archived' })).toBe(false);
		expect(isLivePlace({ status: 'deleted' })).toBe(false);
		expect(isLivePlace({ status: 'active', metadata: { mergedInto: 'loc_kept' } })).toBe(false);
		expect(isLivePlace({ status: 'active', deleted: true })).toBe(false);
	});

	it('keeps a merged duplicate from making the kept record\'s name ambiguous', () => {
		const rows = [
			{ id: 'loc_kept', name: 'The Sword Court', status: 'active', metadata: {} },
			{ id: 'loc_dupe', name: 'The Sword Court', status: 'inactive', metadata: { mergedInto: 'loc_kept' } },
		];
		expect(resolveLocationReference(placementIndex(rows), 'The Sword Court').locationId).toBeNull();
		const live = placementIndex(rows.filter(isLivePlace));
		expect(resolveLocationReference(live, 'The Sword Court').locationId).toBe('loc_kept');
		expect(resolveCharacterPlacement({ currentLocation: 'The Sword Court', currentLocationId: 'loc_dupe' }, live)).toMatchObject({ locationId: 'loc_kept', reason: 'text-resolved' });
	});
});

describe('playerCharacterId', () => {
	const row = (id: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, status: 'active', state, metadata: {}, ...extra });
	const aurion = row('pc_aurion', { isProtagonist: true });
	const prompted = row('npc_prompted', { playerPrompt: 'You are the envoy.' });
	const selfish = row('npc_self', { currentDisposition: 'self' });
	const imported = row('npc_imported', {}, { metadata: { originalMetadata: { relationship: 'self' } } });
	const npc = row('npc_mira', { relationship: { status: 'ally' } });

	it('prefers the record the story names as the player', () => {
		expect(playerCharacterId([aurion, prompted, selfish, imported, npc], 'pc_aurion')).toBe('pc_aurion');
		expect(playerCharacterId([aurion, npc], 'npc_mira')).toBe('npc_mira');
	});

	it('falls back to the markers only when exactly one live record carries them', () => {
		expect(playerCharacterId([aurion, npc])).toBe('pc_aurion');
		expect(playerCharacterId([aurion, npc], null)).toBe('pc_aurion');
		expect(playerCharacterId([aurion, prompted, npc])).toBeNull();
		expect(playerCharacterId([selfish, imported])).toBeNull();
		expect(playerCharacterId([npc])).toBeNull();
		expect(playerCharacterId([])).toBeNull();
	});

	it('ignores merged and retired records, and a configured id that names none of the records', () => {
		const mergedTwin = row('pc_old', { isProtagonist: true }, { status: 'inactive', metadata: { mergedInto: 'pc_aurion' } });
		expect(playerCharacterId([aurion, mergedTwin, npc])).toBe('pc_aurion');
		expect(playerCharacterId([aurion, mergedTwin], 'pc_old')).toBe('pc_aurion');
		expect(playerCharacterId([aurion, npc], 'pc_missing')).toBe('pc_aurion');
		expect(playerCharacterId([aurion, prompted], 'pc_missing')).toBeNull();
	});
});

describe('placementWriteTouches', () => {
	it('is false for a write that leaves the place alone and true once either field is written or changed', () => {
		const state = { currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' };
		expect(placementWriteTouches(state, { ...state, mood: 'calm' })).toBe(false);
		expect(placementWriteTouches(state, state, { text: true })).toBe(true);
		expect(placementWriteTouches(state, { ...state, currentLocationId: 'loc_red_keep' })).toBe(true);
		expect(placementWriteTouches(null, { currentLocation: 'The Sword Court' })).toBe(true);
	});
});

describe('readPlacementState', () => {
	it('reads the text and id from state and treats blanks as missing', () => {
		expect(readPlacementState({ currentLocation: '  The Sword Court ', currentLocationId: ' loc_sword_court ' })).toEqual({ text: 'The Sword Court', id: 'loc_sword_court' });
		expect(readPlacementState({ currentLocation: '', currentLocationId: null })).toEqual({ text: null, id: null });
		expect(readPlacementState(null)).toEqual({ text: null, id: null });
	});
});
