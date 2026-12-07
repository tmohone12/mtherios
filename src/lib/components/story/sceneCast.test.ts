import { afterEach, describe, expect, it } from 'vitest';
import type { Character } from '$lib/types';
import { entityVisibilityIndex } from './world/playerVisibility';
import { dropBrokenSpeakerPortrait, isCharacterPresent, portraitNudgeTarget, releaseSpeakerPortraitUrls, sceneCast, speakerPortraitLookup } from './sceneCast';

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: { canonicalVisibility: 'player_known' }, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

const player = character({ id: 'pc', name: 'Torren Sand', relationship: 'self' });
const noIndex = entityVisibilityIndex([]);

describe('isCharacterPresent', () => {
	it('trusts the engine presence flags over the last seen place', () => {
		expect(isCharacterPresent(character({ metadata: { isPresent: true } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { present: true, isPresent: false } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { isPresent: false, lastSeenLocation: 'Dock' } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { present: false, currentLocation: 'Dock' } }), 'Dock')).toBe(false);
	});

	it('falls back to the last seen place only for a record with no presence flag', () => {
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { currentLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Keep' } }), 'Dock')).toBe(false);
		// With no current place and no flag nothing says who is here: an empty strip, not the whole cast.
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Dock' } }), null)).toBe(false);
		expect(isCharacterPresent(character({ metadata: null }), 'Dock')).toBe(false);
	});
});

describe('sceneCast', () => {
	it('lists the player first, then the present characters, with their portraits', () => {
		const cast = sceneCast([
			character({ id: 'a', name: 'Mira', metadata: { canonicalVisibility: 'public', isPresent: true }, portrait: '/api/assets/mira.png' }),
			player,
			character({ id: 'b', name: 'Away', metadata: { canonicalVisibility: 'public', isPresent: false } }),
		], noIndex, 'Dock');
		expect(cast).toEqual([
			{ id: 'pc', name: 'Torren Sand', portrait: null, isPlayer: true },
			{ id: 'a', name: 'Mira', portrait: '/api/assets/mira.png', isPlayer: false },
		]);
	});

	it('is empty when nobody but the player is present', () => {
		expect(sceneCast([player, character({ metadata: { isPresent: false } })], noIndex, 'Dock')).toEqual([]);
		expect(sceneCast([player], noIndex, 'Dock')).toEqual([]);
		expect(sceneCast([], noIndex, null)).toEqual([]);
	});

	it('leaves out a present character the player may not know, by either visibility source', () => {
		const index = entityVisibilityIndex([{ id: 'indexed_secret', visibility: 'secret' }]);
		const cast = sceneCast([
			player,
			character({ id: 'gm', name: 'GM_ONLY_NPC', metadata: { canonicalVisibility: 'gm', isPresent: true }, portrait: '/api/assets/gm.png' }),
			character({ id: 'secret', name: 'SECRET_NPC', metadata: { canonicalVisibility: 'secret', isPresent: true } }),
			character({ id: 'indexed_secret', name: 'INDEXED_SECRET', metadata: { isPresent: true } }),
			character({ id: 'known', name: 'Mira', metadata: { canonicalVisibility: 'player_known', isPresent: true } }),
		], index, 'Dock');
		expect(cast.map(member => member.name)).toEqual(['Torren Sand', 'Mira']);
		// Only hidden characters present: the strip stays away rather than hinting that someone is there.
		expect(sceneCast([player, character({ id: 'gm', metadata: { canonicalVisibility: 'gm', isPresent: true } })], noIndex, 'Dock')).toEqual([]);
	});

	it('leaves out the dead and the inactive, and shows the player even when hidden in canon', () => {
		const cast = sceneCast([
			character({ id: 'pc', name: 'Torren Sand', relationship: 'self', metadata: { canonicalVisibility: 'secret' } }),
			character({ id: 'dead', name: 'Dead', status: 'deceased', metadata: { isPresent: true } }),
			character({ id: 'live', name: 'Mira', metadata: { isPresent: true } }),
		], noIndex, 'Dock');
		expect(cast.map(member => member.name)).toEqual(['Torren Sand', 'Mira']);
	});
});

describe('portraitNudgeTarget', () => {
	const cast = (portraits: Array<string | null>) => portraits.map((portrait, index) => ({ id: `c${index}`, name: `C${index}`, portrait, isPlayer: index === 0 }));

	it('offers the first present character without a portrait, other characters before the player', () => {
		expect(portraitNudgeTarget(cast([null, 'a.png', null]))?.id).toBe('c2');
		expect(portraitNudgeTarget(cast([null, 'a.png', 'b.png']))?.id).toBe('c0');
	});

	it('offers nothing when everyone has a portrait', () => {
		expect(portraitNudgeTarget(cast(['p.png', 'a.png']))).toBeNull();
		expect(portraitNudgeTarget([])).toBeNull();
	});
});

describe('speakerPortraitLookup', () => {
	afterEach(() => releaseSpeakerPortraitUrls());

	it('gives a portrait address, null for initials, and nothing for an unknown name', () => {
		const lookup = speakerPortraitLookup([
			player,
			character({ id: 'a', name: 'Mira', portrait: '/api/assets/mira.png' }),
		], noIndex);
		expect(lookup('Mira')).toBe('/api/assets/mira.png');
		expect(lookup('Torren Sand')).toBeNull();
		expect(lookup('Nobody')).toBeUndefined();
	});

	it('gives nothing for a character the player may not know', () => {
		const index = entityVisibilityIndex([{ id: 'indexed', visibility: 'gm' }]);
		const lookup = speakerPortraitLookup([
			character({ id: 'gm', name: 'GM_ONLY_NPC', metadata: { canonicalVisibility: 'gm' }, portrait: '/api/assets/gm.png' }),
			character({ id: 'indexed', name: 'Indexed', metadata: {}, portrait: '/api/assets/indexed.png' }),
		], index);
		expect(lookup('GM_ONLY_NPC')).toBeUndefined();
		expect(lookup('Indexed')).toBeUndefined();
	});

	it('gives nothing when a hidden character shares the name, so a face cannot settle who spoke', () => {
		const lookup = speakerPortraitLookup([
			character({ id: 'known', name: 'The Stranger', portrait: '/api/assets/known.png' }),
			character({ id: 'hidden', name: 'the stranger', metadata: { canonicalVisibility: 'secret' }, portrait: '/api/assets/hidden.png' }),
		], noIndex);
		expect(lookup('The Stranger')).toBeUndefined();
	});

	it('never hands an uploaded data: portrait to the passage HTML; it gives one short address per portrait', () => {
		const upload = `data:image/png;base64,${'QUJD'.repeat(2000)}`;
		const lookup = speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait: upload })], noIndex);
		const first = lookup('Mira');
		expect(first).toMatch(/^blob:/);
		expect(first!.length).toBeLessThan(200);
		expect(lookup('Mira')).toBe(first);
		// A rebuilt lookup (any character changed) reuses the address while the portrait is the same.
		expect(speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait: upload })], noIndex)('Mira')).toBe(first);
		const replaced = speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait: 'data:image/png;base64,QUJE' })], noIndex)('Mira');
		expect(replaced).toMatch(/^blob:/);
		expect(replaced).not.toBe(first);
	});

	it('falls back to initials for a data: portrait it cannot read', () => {
		const lookup = speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait: 'data:image/png;base64,***' })], noIndex);
		expect(lookup('Mira')).toBeNull();
	});
});

describe('dropBrokenSpeakerPortrait', () => {
	const fakeImage = (tagName: string, boxClass: string) => {
		const attributes: Record<string, string> = {};
		let removed = false;
		const box = { classList: { contains: (name: string) => name === boxClass }, setAttribute: (name: string, value: string) => { attributes[name] = value; } };
		const image = { tagName, alt: 'Mira', parentElement: box, remove: () => { removed = true; } };
		return { event: { target: image } as unknown as Event, attributes, wasRemoved: () => removed };
	};

	it('removes a speaker portrait that failed to load and names the initials left behind', () => {
		const broken = fakeImage('IMG', 'speaker-portrait');
		dropBrokenSpeakerPortrait(broken.event);
		expect(broken.wasRemoved()).toBe(true);
		expect(broken.attributes).toEqual({ role: 'img', 'aria-label': 'Mira' });
	});

	it('leaves every other failed image alone', () => {
		const sceneImage = fakeImage('IMG', 'scene-image');
		dropBrokenSpeakerPortrait(sceneImage.event);
		expect(sceneImage.wasRemoved()).toBe(false);
		const notImage = fakeImage('VIDEO', 'speaker-portrait');
		dropBrokenSpeakerPortrait(notImage.event);
		expect(notImage.wasRemoved()).toBe(false);
		expect(() => dropBrokenSpeakerPortrait({ target: null } as unknown as Event)).not.toThrow();
	});
});
