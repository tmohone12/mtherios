/**
 * Who the story reader may show a face for. Pure helpers shared by the "In this scene" strip (SceneCast),
 * the speaker portraits beside dialogue (PassageProse) and the World panel's Present list.
 *
 * The reader is a player-facing surface, so every list here passes the same rule as the World panel's Player
 * view (isPlayerVisible): a character whose canonical visibility is 'gm' or 'secret' contributes neither a
 * name nor a portrait. The protagonist always shows: the player plays them.
 */
import type { Character } from '$lib/types';
import { sameScenePlace } from '$lib/utils/scenePlace';
import { isPlayerVisible } from './world/playerVisibility';

export interface CastMember {
	id: string;
	name: string;
	portrait: string | null;
	isPlayer: boolean;
}

type Row = Record<string, unknown>;

function metadataOf(character: Pick<Character, 'metadata'>): Row {
	return character.metadata && typeof character.metadata === 'object' ? character.metadata as Row : {};
}

function isPlayerCharacter(character: Pick<Character, 'relationship'>): boolean {
	return character.relationship === 'self';
}

/** A record's name, trimmed; '' for a record that has none (a damaged or half-written row). */
function nameOf(character: Pick<Character, 'name'>): string {
	return typeof character.name === 'string' ? character.name.trim() : '';
}

function visibleToPlayer(character: Character, visibilityIndex: ReadonlyMap<string, string>): boolean {
	return isPlayerCharacter(character) || isPlayerVisible(character, visibilityIndex);
}

/** The current place: its record id and name, or just a name. */
export type ScenePlace = { id?: string | null; name: string } | string;

/** Where the record puts a character, read in the server's order (recordedLocationName in server/turn/sceneCast.ts). */
function recordedPlace(metadata: Row): string {
	for (const key of ['currentLocation', 'location', 'lastSeenLocation', 'currentLocationId']) {
		const value = metadata[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return '';
}

/**
 * Whether a character is in the current scene, by the rule the server uses to choose the narrator's scene cast
 * (promptPacket.ts `presentEntities`, sceneCast.ts `detectSceneCast`), as far as the browser's data allows:
 *
 * - A present flag (`isPresent`, else `present`, copied into metadata by the story store) counts only while the
 *   record names no place or names the current one. The flag is cleared only in passing and goes stale, so a
 *   record that places the character somewhere else outweighs it.
 * - Without a true flag, an active character whose record names the current place is present. Drafted and
 *   imported characters start with the flag false.
 *
 * A recorded place is a name or a location id; names are compared with the server's `sameScenePlace`.
 *
 * Where this differs from the server: the browser has no date for a character record, so it cannot require, as
 * the server does, that a record placing someone here was written during the current scene, nor let a record
 * older than the scene yield to the prose. It does not read the narration, so a character the prose names is not
 * added and an "alone with" scene does not drop the others. The place is the story's current location record,
 * not the latest narration header. With no current place only a true flag counts.
 */
export function isCharacterPresent(character: Pick<Character, 'metadata' | 'status'>, currentPlace: ScenePlace | null | undefined): boolean {
	const metadata = metadataOf(character);
	const flag = typeof metadata.isPresent === 'boolean' ? metadata.isPresent : typeof metadata.present === 'boolean' ? metadata.present : null;
	const place = typeof currentPlace === 'string' ? { id: null, name: currentPlace } : currentPlace ?? null;
	const recorded = recordedPlace(metadata);
	const here = Boolean(recorded && place?.name) && (recorded === place!.id || sameScenePlace(recorded, place!.name));
	if (flag === true) return here || !recorded || !place?.name;
	return here && character.status === 'active';
}

/**
 * The cast strip: the player first, then every active, player-visible character in the scene.
 * Empty when nobody but the player is there, so the strip never shows for a scene alone.
 */
export function sceneCast(
	characters: readonly Character[],
	visibilityIndex: ReadonlyMap<string, string>,
	currentPlace: ScenePlace | null | undefined,
): CastMember[] {
	const member = (character: Character, isPlayer: boolean): CastMember => ({ id: character.id, name: character.name, portrait: usablePortrait(character.portrait), isPlayer });
	// A record with no name has nothing to show or to open, and its missing name would break the strip.
	const named = characters.filter(character => nameOf(character));
	const others = named
		.filter(character => !isPlayerCharacter(character) && character.status === 'active' && isPlayerVisible(character, visibilityIndex) && isCharacterPresent(character, currentPlace))
		.map(character => member(character, false));
	if (others.length === 0) return [];
	const player = named.find(isPlayerCharacter);
	return [...(player ? [member(player, true)] : []), ...others];
}

/** The cast member the strip offers "Add portrait" for: the first without one, other characters before the player. */
export function portraitNudgeTarget(cast: readonly CastMember[]): CastMember | null {
	return cast.find(member => !member.portrait && !member.isPlayer) ?? cast.find(member => !member.portrait) ?? null;
}

// ── Long press on a cast member ──

export interface CastLongPress {
	/** True from the moment a press has lasted long enough until it is forgotten. */
	readonly long: boolean;
	/** A pointer went down. A mouse never makes a long press: it has hover for the name. */
	start(pointerType: string): void;
	/** The pointer came up or left. Answers whether the press was a long one. */
	release(): boolean;
	/** Not a press after all (scrolled, cancelled) or focus left: forget everything. */
	cancel(): void;
	/** A click arrived, with its `detail`. Answers whether it is the click that ends a long press and must not open anything. */
	swallowsClick(detail: number): boolean;
}

/**
 * The strip's long press: holding a portrait shows the name, and the click the browser sends when that press ends
 * must not also open the character. That one click is the only one swallowed. A long press that ends with no click
 * (some browsers send none) is forgotten after `graceMs`, on blur and on cancel, and a click with `detail` 0 (Enter,
 * Space, assistive technology) is never swallowed, so a stale long press cannot eat the next keyboard activation.
 */
export function castLongPress(options: { delayMs: number; graceMs: number; onLongPress: () => void }): CastLongPress {
	let long = false;
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	const forget = () => {
		clearTimeout(pressTimer);
		clearTimeout(graceTimer);
		long = false;
	};
	return {
		get long() { return long; },
		start(pointerType) {
			forget();
			if (pointerType === 'mouse') return;
			pressTimer = setTimeout(() => {
				long = true;
				options.onLongPress();
			}, options.delayMs);
		},
		release() {
			clearTimeout(pressTimer);
			if (!long) return false;
			clearTimeout(graceTimer);
			graceTimer = setTimeout(forget, options.graceMs);
			return true;
		},
		cancel: forget,
		swallowsClick(detail) {
			const swallow = long && detail !== 0;
			forget();
			return swallow;
		},
	};
}

/**
 * The names `formatNarrative` may attribute a quoted line to: the player's character, then every character the
 * player may know. A hidden character is left out. Attribution works on name parts, so with a hidden "Mara Voss"
 * in the list a line the prose gave only to "Mara" would carry that full name in its `title`.
 */
export function dialogueSpeakerNames(
	protagonistName: string | null | undefined,
	characters: readonly Character[],
	visibilityIndex: ReadonlyMap<string, string>,
): string[] {
	const names = new Set<string>();
	const protagonist = typeof protagonistName === 'string' ? protagonistName.trim() : '';
	if (protagonist) names.add(protagonist);
	for (const character of characters) {
		const name = nameOf(character);
		if (name && visibleToPlayer(character, visibilityIndex)) names.add(name);
	}
	return [...names];
}

// ── Portrait addresses ──

/** An uploaded portrait: the image types the app accepts elsewhere (visibleRollPortrait). SVG is left out: it can carry script. */
const DATA_IMAGE_PREFIX = /^data:(image\/(?:png|jpeg|webp|gif));base64,/i;
/** An ordinary address: a path on this server, a web address, or a blob: address made here. */
const PLAIN_ADDRESS = /^(?:\/|https?:\/\/|blob:)/i;

/**
 * The portrait as an address an image may load, or null to show initials. A portrait is whatever a record holds:
 * only an upload of an allowed image type or an ordinary address passes. A `javascript:` address, another data:
 * type, or the bare base64 of an old record does not reach `src`. The strip and the speaker portraits share it.
 */
export function usablePortrait(portrait: string | null | undefined): string | null {
	if (typeof portrait !== 'string' || !portrait) return null;
	return DATA_IMAGE_PREFIX.test(portrait) || PLAIN_ADDRESS.test(portrait) ? portrait : null;
}

// ── Speaker portraits ──

/**
 * One short blob: address per uploaded portrait, by character id. `source` is the upload the address was made
 * from: the one copy of that string kept here, always the same string object the character record holds.
 */
const speakerPortraitUrls = new Map<string, { source: string; url: string | null }>();

function dropSpeakerPortraitUrl(characterId: string): void {
	const cached = speakerPortraitUrls.get(characterId);
	if (cached?.url) URL.revokeObjectURL(cached.url);
	speakerPortraitUrls.delete(characterId);
}

/**
 * The cached address for this character if it was made from this very upload; otherwise the stale address is
 * revoked (the portrait was replaced by another upload or a URL, or cleared) and null is returned.
 *
 * A projection refresh hands back every portrait as a new string object with the same content, and comparing two
 * separate four-megabyte strings reads all of both. So on a match the cache takes the new object in place of the
 * old one: the next comparison is of a string with itself, which costs nothing, and the old copy can be freed.
 */
function cachedSpeakerPortraitUrl(characterId: string, portrait: string | null): { url: string | null } | null {
	const cached = speakerPortraitUrls.get(characterId);
	if (!cached) return null;
	if (portrait !== null && cached.source === portrait) {
		cached.source = portrait;
		return cached;
	}
	dropSpeakerPortraitUrl(characterId);
	return null;
}

function dataPortraitUrl(source: string): string | null {
	const prefix = DATA_IMAGE_PREFIX.exec(source);
	if (!prefix || typeof atob !== 'function' || typeof Blob !== 'function' || typeof URL.createObjectURL !== 'function') return null;
	try {
		const binary = atob(source.slice(prefix[0].length));
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
		return URL.createObjectURL(new Blob([bytes], { type: prefix[1].toLowerCase() }));
	} catch {
		return null;
	}
}

/**
 * The address a passage may carry for a portrait. Passage HTML is a string rebuilt per passage, and an uploaded
 * portrait is a data: URL of up to four megabytes: copying it into every passage a character speaks in would
 * cost that much memory each time. So an upload is turned once into a short blob: address and reused until the
 * portrait changes; an ordinary URL passes through. Null means "show initials".
 */
function speakerPortraitSrc(characterId: string, record: string | null): string | null {
	const portrait = usablePortrait(record);
	const cached = cachedSpeakerPortraitUrl(characterId, portrait);
	if (cached) return cached.url;
	if (!portrait || !DATA_IMAGE_PREFIX.test(portrait)) return portrait;
	const url = dataPortraitUrl(portrait);
	speakerPortraitUrls.set(characterId, { source: portrait, url });
	return url;
}

/** Frees every blob: address made for a speaker portrait: the reader is going away, or portraits were turned off. */
export function releaseSpeakerPortraitUrls(): void {
	for (const id of [...speakerPortraitUrls.keys()]) dropSpeakerPortraitUrl(id);
}

/**
 * Looks up a dialogue speaker by the display name formatNarrative attributed the line to. It answers with the
 * portrait address, null for a known character without a usable portrait (initials), or undefined for a name
 * the reader must not put a face to: an unknown name, a hidden character, or a name a hidden character shares.
 * The address is worked out on first use, so only characters who actually speak cost anything.
 */
export function speakerPortraitLookup(
	characters: readonly Character[],
	visibilityIndex: ReadonlyMap<string, string>,
): (speaker: string) => string | null | undefined {
	const byName = new Map<string, Character | null>();
	// Each rebuild settles the addresses already made against the records as they are now, so one is freed as soon
	// as its upload is replaced or cleared or its character is hidden or gone (another story, a deleted record),
	// not only if that character happens to speak again.
	const uploads = new Map<string, string | null>();
	for (const character of characters) if (visibleToPlayer(character, visibilityIndex)) uploads.set(character.id, usablePortrait(character.portrait));
	for (const id of [...speakerPortraitUrls.keys()]) cachedSpeakerPortraitUrl(id, uploads.get(id) ?? null);
	for (const character of characters) {
		const key = nameOf(character).toLowerCase();
		if (!key) continue;
		if (!visibleToPlayer(character, visibilityIndex)) byName.set(key, null);
		else if (!byName.has(key)) byName.set(key, character);
	}
	return (speaker: string) => {
		const character = byName.get(speaker.trim().toLowerCase());
		return character ? speakerPortraitSrc(character.id, character.portrait) : undefined;
	};
}

/**
 * The `formatNarrative` options for the reader: the speaker lookup while "Portraits in the story" is on. Turning
 * the preference off frees every address made so far, since no passage shows one any more.
 */
export function speakerPortraitOptions(
	enabled: boolean,
	characters: readonly Character[],
	visibilityIndex: ReadonlyMap<string, string>,
): { speakerPortrait?: (speaker: string) => string | null | undefined } {
	if (enabled) return { speakerPortrait: speakerPortraitLookup(characters, visibilityIndex) };
	releaseSpeakerPortraitUrls();
	return {};
}

/**
 * For the transcript's capturing `error` listener: a speaker portrait that fails to load is removed, leaving the
 * initials already underneath it and moving the name onto them. Nothing else in the passage is touched.
 */
export function dropBrokenSpeakerPortrait(event: Event): void {
	const image = event.target as (Element & { alt?: string }) | null;
	const box = image?.parentElement;
	if (!image || image.tagName !== 'IMG' || !box?.classList.contains('speaker-portrait')) return;
	box.setAttribute('role', 'img');
	box.setAttribute('aria-label', image.alt ?? '');
	image.remove();
}
