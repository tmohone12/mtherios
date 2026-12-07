import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Character } from '$lib/types';
import { formatNarrative } from '$lib/utils/narrativeHtml';
import { entityVisibilityIndex } from './world/playerVisibility';
import { castLongPress, dialogueSpeakerNames, dropBrokenSpeakerPortrait, isCharacterPresent, portraitNudgeTarget, releaseSpeakerPortraitUrls, sceneCast, speakerPortraitLookup, speakerPortraitOptions, usablePortrait } from './sceneCast';

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: { canonicalVisibility: 'player_known' }, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

const player = character({ id: 'pc', name: 'Torren Sand', relationship: 'self' });
const noIndex = entityVisibilityIndex([]);

describe('isCharacterPresent', () => {
	const dock = { id: 'loc_dock', name: 'Dock' };

	it('counts a present flag when the record names no place, or names the current one', () => {
		expect(isCharacterPresent(character({ metadata: { isPresent: true } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { present: true } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { isPresent: true, lastSeenLocation: 'dock' } }), dock)).toBe(true);
		// Extraction records a place as its id as often as its name.
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'loc_dock' } }), dock)).toBe(true);
	});

	it('does not let a stale present flag outweigh a record that places the character somewhere else', () => {
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'Keep' } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { present: true, lastSeenLocation: 'Keep' } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'loc_keep' } }), dock)).toBe(false);
		// The newest record of where they are wins over where they were last seen, in the server's order.
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'Keep', lastSeenLocation: 'Dock' } }), 'Dock')).toBe(false);
	});

	it('reads isPresent before present, as the server does', () => {
		expect(isCharacterPresent(character({ metadata: { present: true, isPresent: false } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { present: false, isPresent: true } }), 'Dock')).toBe(true);
	});

	it('counts an active character recorded at the current place whatever the flag says', () => {
		// Drafted and imported characters start with isPresent false.
		expect(isCharacterPresent(character({ metadata: { isPresent: false, lastSeenLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { present: false, currentLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ metadata: { currentLocation: 'loc_dock' } }), dock)).toBe(true);
		expect(isCharacterPresent(character({ metadata: { location: 'Dock' } }), 'Dock')).toBe(true);
		expect(isCharacterPresent(character({ status: 'inactive', metadata: { isPresent: false, currentLocation: 'Dock' } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Keep' } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: { isPresent: false } }), 'Dock')).toBe(false);
		expect(isCharacterPresent(character({ metadata: null }), 'Dock')).toBe(false);
	});

	it('matches a place the way the server does: a spot within the current place is the same place', () => {
		const stair = { id: 'loc_stair', name: 'The Palace of the Triarchs - The Triarchs\' Stair' };
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'The Palace of the Triarchs - The Triarchs\' Stair, the upper flight' } }), stair)).toBe(true);
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'The Palace of the Triarchs - The Hall of the Three Thrones' } }), stair)).toBe(false);
	});

	it('with no current place, only a present flag says who is here', () => {
		expect(isCharacterPresent(character({ metadata: { isPresent: true, currentLocation: 'Keep' } }), null)).toBe(true);
		// No flag and no current place: an empty strip, not the whole cast.
		expect(isCharacterPresent(character({ metadata: { lastSeenLocation: 'Dock' } }), null)).toBe(false);
		expect(isCharacterPresent(character({ metadata: { isPresent: false, lastSeenLocation: 'Dock' } }), undefined)).toBe(false);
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

	it('drops a flagged character the record places elsewhere and keeps an unflagged one recorded here', () => {
		const cast = sceneCast([
			player,
			character({ id: 'stale', name: 'Stale', metadata: { isPresent: true, currentLocation: 'Keep' } }),
			character({ id: 'draft', name: 'Draft', metadata: { isPresent: false, currentLocation: 'loc_dock' } }),
		], noIndex, { id: 'loc_dock', name: 'Dock' });
		expect(cast.map(member => member.name)).toEqual(['Torren Sand', 'Draft']);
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

	it('makes a blob: address only for a PNG, JPEG, WebP or GIF upload, never for SVG or another type', () => {
		const create = vi.spyOn(URL, 'createObjectURL');
		const svg = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')}`;
		const lookup = speakerPortraitLookup([
			character({ id: 'svg', name: 'Svg', portrait: svg }),
			character({ id: 'html', name: 'Html', portrait: 'data:text/html;base64,QUJD' }),
			character({ id: 'bmp', name: 'Bmp', portrait: 'data:image/bmp;base64,QUJD' }),
		], noIndex);
		expect(lookup('Svg')).toBeNull();
		expect(lookup('Html')).toBeNull();
		expect(lookup('Bmp')).toBeNull();
		expect(create).not.toHaveBeenCalled();
		for (const [index, type] of ['png', 'jpeg', 'webp', 'gif'].entries()) {
			// The data: prefix is matched whatever its case.
			const portrait = `${index % 2 ? 'DATA:IMAGE/' : 'data:image/'}${type};base64,QUJD`;
			expect(speakerPortraitLookup([character({ id: type, name: 'Mira', portrait })], noIndex)('Mira')).toMatch(/^blob:/);
		}
		create.mockRestore();
	});

	it('passes on only an address an image may load; anything else gives initials', () => {
		const src = (portrait: string) => speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait })], noIndex)('Mira');
		for (const address of ['/api/assets/mira.png', 'http://example.test/mira.png', 'https://example.test/mira.png', 'blob:http://localhost/1234']) expect(src(address)).toBe(address);
		for (const address of ['javascript:alert(1)', ' javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:x', 'file:///c:/secret.png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ', 'mira.png', 'Data:text/html,<script>alert(1)</script>']) expect(src(address)).toBeNull();
	});

	it('skips a record with no name instead of throwing', () => {
		const nameless = character({ id: 'nameless', portrait: '/api/assets/nameless.png' });
		(nameless as { name?: unknown }).name = undefined;
		const blank = character({ id: 'blank', name: '   ', portrait: '/api/assets/blank.png' });
		const records = [nameless, character({ id: 'a', name: 'Mira', portrait: '/api/assets/mira.png' }), blank];
		const lookup = speakerPortraitLookup(records, noIndex);
		expect(lookup('Mira')).toBe('/api/assets/mira.png');
		expect(lookup('')).toBeUndefined();
		expect(lookup('undefined')).toBeUndefined();
		// The strip and the speaker list skip it too.
		const present = records.map(record => ({ ...record, metadata: { isPresent: true } }));
		expect(sceneCast([player, ...present], noIndex, 'Dock').map(member => member.id)).toEqual(['pc', 'a']);
		expect(sceneCast([{ ...player, name: null as unknown as string }, ...present], noIndex, 'Dock').map(member => member.id)).toEqual(['a']);
	});
});

describe('the blob: address of an uploaded portrait', () => {
	const upload = `data:image/png;base64,${'QUJD'.repeat(200)}`;
	const mira = (portrait: string | null) => [character({ id: 'a', name: 'Mira', portrait })];
	let revoke: ReturnType<typeof vi.spyOn>;
	beforeEach(() => { revoke = vi.spyOn(URL, 'revokeObjectURL'); });
	afterEach(() => {
		releaseSpeakerPortraitUrls();
		revoke.mockRestore();
	});
	const made = () => {
		const address = speakerPortraitLookup(mira(upload), noIndex)('Mira');
		expect(address).toMatch(/^blob:/);
		expect(revoke).not.toHaveBeenCalled();
		return address;
	};

	it('is revoked when the upload is replaced by a URL, whether or not the character speaks again', () => {
		const address = made();
		const lookup = speakerPortraitLookup(mira('/api/assets/mira.png'), noIndex);
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
		expect(lookup('Mira')).toBe('/api/assets/mira.png');
		expect(revoke).toHaveBeenCalledTimes(1);
	});

	it('is revoked when the portrait is cleared', () => {
		const address = made();
		expect(speakerPortraitLookup(mira(null), noIndex)('Mira')).toBeNull();
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
	});

	it('is revoked when the upload is replaced by another upload', () => {
		const address = made();
		const next = speakerPortraitLookup(mira('data:image/png;base64,QUJE'), noIndex)('Mira');
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
		expect(next).toMatch(/^blob:/);
		expect(next).not.toBe(address);
	});

	it('is revoked when the character becomes hidden or goes', () => {
		const address = made();
		speakerPortraitLookup([character({ id: 'a', name: 'Mira', portrait: upload, metadata: { canonicalVisibility: 'secret' } })], noIndex);
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
		revoke.mockClear();
		const again = made();
		speakerPortraitLookup([], noIndex);
		expect(revoke).toHaveBeenCalledExactlyOnceWith(again);
	});

	it('is kept while the same upload stays, and revoked when the Portraits in the story preference is turned off', () => {
		const address = made();
		const on = speakerPortraitOptions(true, mira(upload), noIndex);
		expect(on.speakerPortrait?.('Mira')).toBe(address);
		expect(revoke).not.toHaveBeenCalled();
		expect(speakerPortraitOptions(false, mira(upload), noIndex)).toEqual({});
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
	});

	it('is revoked when the reader is destroyed', () => {
		const address = made();
		releaseSpeakerPortraitUrls();
		expect(revoke).toHaveBeenCalledExactlyOnceWith(address);
		releaseSpeakerPortraitUrls();
		expect(revoke).toHaveBeenCalledTimes(1);
	});

	it('compares a multi-megabyte upload once after a refresh, not once a speaker a passage', () => {
		// A projection refresh hands back the same portrait as a new string object. Buffer makes flat, separate copies.
		const big = Buffer.from(`data:image/png;base64,${'QUJD'.repeat(1_000_000)}`, 'latin1');
		const copy = () => big.toString('latin1');
		const first = speakerPortraitLookup(mira(copy()), noIndex)('Mira');
		// What one comparison of two separate copies costs on this machine.
		const left = copy(), right = copy();
		let equal = 0;
		const calibrationStart = performance.now();
		for (let index = 0; index < 5; index += 1) equal += Number(left === right);
		const oneCompare = (performance.now() - calibrationStart) / 5;
		expect(equal).toBe(5);

		const refreshed = mira(copy());
		const lookup = speakerPortraitLookup(refreshed, noIndex);
		const answers = new Set<string | null | undefined>();
		const start = performance.now();
		for (let index = 0; index < 500; index += 1) answers.add(lookup('Mira'));
		const elapsed = performance.now() - start;
		expect([...answers]).toEqual([first]);
		// 500 full comparisons before the fix; none after the rebuild adopted the new string.
		expect(elapsed).toBeLessThan(Math.max(5, oneCompare * 100));
		expect(revoke).not.toHaveBeenCalled();
	});
});

describe('dialogueSpeakerNames', () => {
	it('lists the player and the characters the player may know, and no hidden character', () => {
		const index = entityVisibilityIndex([{ id: 'indexed', visibility: 'gm' }]);
		const nameless = character({ id: 'nameless' });
		(nameless as { name?: unknown }).name = undefined;
		expect(dialogueSpeakerNames(' Torren Sand ', [
			character({ id: 'voss', name: 'Mara Voss', metadata: { canonicalVisibility: 'secret' } }),
			character({ id: 'pc', name: 'Torren Sand', relationship: 'self', metadata: { canonicalVisibility: 'secret' } }),
			character({ id: 'venn', name: 'Mara Venn' }),
			character({ id: 'indexed', name: 'Indexed', metadata: {} }),
			character({ id: 'gm', name: 'GM_ONLY_NPC', metadata: { canonicalVisibility: 'gm' } }),
			nameless,
			character({ id: 'dup', name: 'Mara Venn' }),
		], index)).toEqual(['Torren Sand', 'Mara Venn']);
		expect(dialogueSpeakerNames(null, [], noIndex)).toEqual([]);
	});

	it('keeps a hidden full name out of the title of a line that used only a shared first name', () => {
		const characters = [
			character({ id: 'voss', name: 'Mara Voss', metadata: { canonicalVisibility: 'secret' } }),
			character({ id: 'venn', name: 'Mara Venn' }),
		];
		// With every record as a speaker, the hidden one listed first claims "Mara": this is the leak.
		expect(formatNarrative('"Run," Mara said.', characters.map(row => row.name))).toContain('title="Mara Voss"');
		const html = formatNarrative('"Run," Mara said.', dialogueSpeakerNames(null, characters, noIndex));
		expect(html).not.toContain('Voss');
		expect(html).toContain('data-speaker="Mara Venn" title="Mara Venn"');
	});
});

describe('castLongPress', () => {
	let shown = 0;
	const press = () => castLongPress({ delayMs: 450, graceMs: 350, onLongPress: () => { shown += 1; } });
	beforeEach(() => {
		shown = 0;
		vi.useFakeTimers();
	});
	afterEach(() => { vi.useRealTimers(); });

	it('lets a short tap through', () => {
		const tap = press();
		tap.start('touch');
		vi.advanceTimersByTime(200);
		expect(tap.release()).toBe(false);
		expect(tap.swallowsClick(1)).toBe(false);
		vi.advanceTimersByTime(1000);
		expect(shown).toBe(0);
	});

	it('shows the name on a long press and swallows the click that ends it, once', () => {
		const hold = press();
		hold.start('touch');
		vi.advanceTimersByTime(450);
		expect(shown).toBe(1);
		expect(hold.long).toBe(true);
		expect(hold.release()).toBe(true);
		expect(hold.swallowsClick(1)).toBe(true);
		expect(hold.swallowsClick(1)).toBe(false);
	});

	it('does not swallow the next keyboard activation after a long press that ended without a click', () => {
		const hold = press();
		hold.start('touch');
		vi.advanceTimersByTime(500);
		expect(hold.release()).toBe(true);
		// No click followed. Enter or Space arrives as a click with detail 0 and no pointer events before it.
		expect(hold.swallowsClick(0)).toBe(false);
	});

	it('forgets a long press shortly after it ends, so a later click made without a pointer is not swallowed', () => {
		const hold = press();
		hold.start('touch');
		vi.advanceTimersByTime(500);
		hold.release();
		vi.advanceTimersByTime(349);
		expect(hold.long).toBe(true);
		vi.advanceTimersByTime(1);
		expect(hold.long).toBe(false);
		expect(hold.swallowsClick(1)).toBe(false);
	});

	it('forgets a long press on blur or cancel, and never treats a mouse press as long', () => {
		const hold = press();
		hold.start('pen');
		vi.advanceTimersByTime(500);
		hold.cancel();
		expect(hold.long).toBe(false);
		expect(hold.swallowsClick(1)).toBe(false);
		hold.start('touch');
		hold.cancel();
		vi.advanceTimersByTime(1000);
		expect(shown).toBe(1);
		hold.start('mouse');
		vi.advanceTimersByTime(1000);
		expect(shown).toBe(1);
		expect(hold.release()).toBe(false);
		expect(hold.swallowsClick(1)).toBe(false);
	});
});

describe('usablePortrait', () => {
	it('keeps an upload of an allowed image type and an ordinary address, and refuses the rest', () => {
		expect(usablePortrait('data:image/png;base64,QUJD')).toBe('data:image/png;base64,QUJD');
		expect(usablePortrait('DATA:image/JPEG;base64,QUJD')).toBe('DATA:image/JPEG;base64,QUJD');
		expect(usablePortrait('/api/assets/mira.png')).toBe('/api/assets/mira.png');
		expect(usablePortrait('data:image/svg+xml;base64,QUJD')).toBeNull();
		expect(usablePortrait('data:image/png,QUJD')).toBeNull();
		expect(usablePortrait('javascript:alert(1)')).toBeNull();
		expect(usablePortrait('iVBORw0KGgoAAAANSUhEUg')).toBeNull();
		expect(usablePortrait('')).toBeNull();
		expect(usablePortrait(null)).toBeNull();
		expect(usablePortrait(42 as unknown as string)).toBeNull();
	});

	it('is the rule for the strip too: an unusable portrait shows initials and is offered a new one', () => {
		const cast = sceneCast([
			player,
			character({ id: 'js', name: 'Js', metadata: { isPresent: true }, portrait: 'javascript:alert(1)' }),
			character({ id: 'svg', name: 'Svg', metadata: { isPresent: true }, portrait: 'data:image/svg+xml;base64,QUJD' }),
			character({ id: 'raw', name: 'Raw', metadata: { isPresent: true }, portrait: 'iVBORw0KGgoAAAANSUhEUg' }),
			character({ id: 'ok', name: 'Ok', metadata: { isPresent: true }, portrait: 'data:image/webp;base64,QUJD' }),
		], noIndex, 'Dock');
		expect(cast.map(member => member.portrait)).toEqual([null, null, null, null, 'data:image/webp;base64,QUJD']);
		expect(portraitNudgeTarget(cast)?.id).toBe('js');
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
