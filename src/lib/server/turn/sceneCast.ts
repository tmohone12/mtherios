import { containsSceneActorMention } from '$lib/services/ai/context/sceneActorMention';
import { characterAliases } from '$lib/utils/characterState';

/**
 * Who is in the current scene, for choosing whose character cards the narrator gets.
 *
 * The cast used to come only from a full name or alias found in the last few paragraphs of the latest narration.
 * Prose says "Malaquo" or "Lady Dustin", so most of a room never matched, and a character whose recorded location
 * was stored as a place id was dropped as "elsewhere". Turn-state extraction already records where each character
 * is and what they are doing; this reads that record, and also accepts a short name when it names one person.
 */

export interface SceneCastCharacter {
	id: string;
	name: string;
	status?: string | null;
	state: unknown;
	metadata: unknown;
	updatedAt?: string | Date | null;
}

export interface SceneCast {
	/** Named as acting in the latest narration, by full name, alias or a name part only they carry. */
	named: Set<string>;
	/** Recorded at the scene's place, by a record written during this scene. */
	colocated: Set<string>;
	/** Recorded somewhere else and not named: not part of this scene, whatever their party membership. */
	elsewhere: Set<string>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** Milliseconds for a Date, an ISO string or a database timestamp ("2026-11-15 16:36:27.594+00"); NaN when unreadable. */
function timestamp(value: string | Date | null | undefined): number {
	if (!value) return Number.NaN;
	if (value instanceof Date) return value.getTime();
	return new Date(value.trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime();
}

/** Words that open a name without identifying anyone. */
const NAME_TITLES = new Set(['lord', 'lady', 'ser', 'sir', 'king', 'queen', 'prince', 'princess', 'maester', 'archmaester', 'septon', 'septa',
	'magister', 'triarch', 'captain', 'commander', 'master', 'mistress', 'khal', 'khaleesi', 'brother', 'sister', 'father', 'mother', 'young',
	'old', 'house', 'high', 'grand', 'lord commander', 'the', 'of', 'and', 'from']);
/** Place words too common to tell two places apart. */
const PLACE_STOPWORDS = new Set(['the', 'and', 'below', 'above', 'before', 'behind', 'beside', 'near', 'over', 'under', 'with', 'from', 'into',
	'inside', 'outside', 'between', 'toward', 'towards', 'beyond', 'that', 'this', 'its', 'their']);

const placeTokens = (text: string): Set<string> => new Set(normalize(text).split(' ').filter(token => token.length >= 3 && !PLACE_STOPWORDS.has(token)));

function overlapShare(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	return shared / Math.min(a.size, b.size);
}

/** "Region - Place, spot": the region before the first " - ", and the place within it. A bare name is all place. */
function splitPlace(name: string): { region: string; place: string } {
	const index = name.search(/\s[-\u2013\u2014]\s/);
	return index < 0 ? { region: '', place: name } : { region: name.slice(0, index), place: name.slice(index).replace(/^\s[-\u2013\u2014]\s/, '') };
}

/**
 * Whether two place names are the same room or ground. Scene headers add a spot to a known place ("The Triarchs'
 * Stair, the upper flight"), so equal names are not required: the specific parts must share most of their words,
 * and when both name a region the regions must agree ("Winterfell - The Great Hall" is not "Dragonstone - The Great
 * Hall"). A bare region ("Dragonstone") is too coarse to place anyone in a particular room.
 */
export function sameScenePlace(left: string, right: string): boolean {
	const a = splitPlace(left), b = splitPlace(right);
	if (normalize(left) && normalize(left) === normalize(right)) return true;
	if (a.region && b.region && overlapShare(placeTokens(a.region), placeTokens(b.region)) < 0.6) return false;
	return overlapShare(placeTokens(a.place), placeTokens(b.place)) >= 0.6;
}

/** The place named by a narration's opening header ("[ … | 📍 Region - Place, spot | … ]"), or '' without one. */
export function headerPlace(narration: string): string {
	const header = /^\s*\[([^\]\r\n]+)\]/.exec(narration)?.[1] ?? '';
	const field = header.split('|').find(part => /(?:\u{1F4CD}|\bLocation\b)/iu.test(part)) ?? '';
	return field.replace(/^[^\p{L}\p{N}]+/u, '').replace(/^Location\b\s*:?\s*/i, '').trim();
}

/**
 * The narrations of the current scene, newest first, and when it began. A scene runs back from the latest
 * narration through the earlier ones whose header names the same place, so a record written since then is a record
 * of this scene.
 */
export function currentSceneRun<T extends { type: string; content: string; createdAt?: string | Date | null }>(
	entries: readonly T[], limit = 12,
): { place: string; narrations: T[]; startedAt: string | Date | null } {
	const narrations = entries.filter(entry => entry.type === 'narration');
	const latest = narrations.at(-1);
	if (!latest) return { place: '', narrations: [], startedAt: null };
	const place = headerPlace(latest.content);
	const run = [latest];
	for (let index = narrations.length - 2; index >= 0 && run.length < limit; index -= 1) {
		const earlier = headerPlace(narrations[index].content);
		// A narration without a header continues the scene it follows.
		if (earlier && place && !sameScenePlace(earlier, place)) break;
		run.push(narrations[index]);
	}
	return { place, narrations: run, startedAt: run.at(-1)?.createdAt ?? null };
}

/** A character's recorded location as a place name: an entity id is resolved through `locationNames`. */
export function recordedLocationName(character: Pick<SceneCastCharacter, 'state' | 'metadata'>, locationNames: ReadonlyMap<string, string>): string {
	const state = asRecord(character.state), metadata = asRecord(character.metadata);
	for (const source of [state, metadata]) {
		for (const key of ['currentLocation', 'location', 'lastSeenLocation', 'currentLocationId']) {
			const value = source[key];
			if (typeof value === 'string' && value.trim()) return locationNames.get(value.trim()) ?? value.trim();
		}
	}
	return '';
}

function isDeceased(character: SceneCastCharacter): boolean {
	const state = asRecord(character.state);
	return [character.status, state.lifeStatus, state.status].some(value => typeof value === 'string' && /\b(?:dead|deceased|killed|slain|executed)\b/i.test(value));
}

const nameParts = (name: string): string[] => name.split(/[^\p{L}'\u2019-]+/u).filter(part => part.length >= 4 && !NAME_TITLES.has(part.toLowerCase()));

/**
 * Parts of a character's own name carried by no other character in the story ("Malaquo", "Dustin"), by character
 * id. Aliases are matched whole, never by part: a descriptive alias ("the blind white dragon") would lend ordinary
 * words as names.
 */
export function distinctiveNameParts(characters: SceneCastCharacter[]): Map<string, string[]> {
	const owners = new Map<string, Set<string>>();
	const partsById = new Map<string, string[]>();
	for (const character of characters) {
		const parts = [...new Set(nameParts(character.name).map(part => part.toLowerCase()))];
		partsById.set(character.id, parts);
		for (const part of parts) owners.set(part, (owners.get(part) ?? new Set()).add(character.id));
	}
	return new Map([...partsById].map(([id, parts]) => [id, parts.filter(part => owners.get(part)?.size === 1)]));
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SENTENCE_START = /(?:^|[.!?\]:“"—*]|\n)\s*$/;

/**
 * Whether a single name part is used as this character's name in the text.
 * - A capitalised word in the middle of a sentence is a name; one that only ever opens a sentence counts unless the
 *   same word also appears in lower case, which marks it as an ordinary word ("Snow hisses" beside "the snow").
 * - A possessive ("Doran's letter") names something of theirs, not the person.
 * - A word joined to another capitalised word that is not part of this name belongs to a different proper noun
 *   ("White Harbor", "Black Walder"). A title before it ("Lady Dustin") is fine.
 */
export function namePartUsedAsName(text: string, part: string, ownParts: ReadonlySet<string> = new Set([part])): boolean {
	const word = escapeRegExp(part);
	const capitalised = new RegExp(`(?<![\\p{L}])${word.charAt(0).toUpperCase()}${word.slice(1)}(?![\\p{L}]|['’]s\\b)`, 'gu');
	let opensSentence = false;
	for (const match of text.matchAll(capitalised)) {
		const before = text.slice(0, match.index);
		const next = /^[ \t]+(\p{Lu}[\p{L}'’-]+)/u.exec(text.slice(match.index + match[0].length))?.[1];
		if (next && !ownParts.has(next.toLowerCase())) continue;
		const previous = /(\p{Lu}[\p{L}'’-]*)[ \t]+$/u.exec(before);
		if (previous && !NAME_TITLES.has(previous[1].toLowerCase()) && !ownParts.has(previous[1].toLowerCase())
			&& !SENTENCE_START.test(before.slice(0, previous.index))) continue;
		if (!SENTENCE_START.test(before)) return true;
		opensSentence = true;
	}
	if (!opensSentence) return false;
	return !new RegExp(`(?<![\\p{L}])${word}(?![\\p{L}])`, 'u').test(text);
}

const withoutPossessives = (text: string, part: string): string =>
	text.replace(new RegExp(`(?<![\\p{L}])${escapeRegExp(part)}['’]s\\b`, 'giu'), 'their');

/** Prose with letters, signs and inner voice removed: text set in asterisks reports or recalls, it does not place anyone. */
const withoutAsides = (text: string): string => text.replace(/\*[^*\n]{2,}\*/g, ' ');

export function detectSceneCast(input: {
	/** Every usable character except the player's. */
	characters: SceneCastCharacter[];
	/** Location id to name, for every location record of the story. */
	locationNames: ReadonlyMap<string, string>;
	/** The scene's place as named by the latest narration header, or by the story's current location. */
	scenePlace: string;
	/** The latest narration first, then the one before it when it is the same scene. */
	sceneTexts: string[];
	/** Records written at or after this moment belong to the current scene; null when unknown. */
	sceneStartedAt: string | Date | null;
}): SceneCast {
	const cast: SceneCast = { named: new Set(), colocated: new Set(), elsewhere: new Set() };
	const living = input.characters.filter(character => !isDeceased(character));
	const distinctive = distinctiveNameParts(input.characters);
	const text = withoutAsides(input.sceneTexts.filter(Boolean).join('\n\n'));
	const started = timestamp(input.sceneStartedAt);

	for (const character of living) {
		const place = recordedLocationName(character, input.locationNames);
		const here = Boolean(place && input.scenePlace) && sameScenePlace(place, input.scenePlace);
		const updated = timestamp(character.updatedAt);
		const writtenThisScene = Number.isFinite(started) && Number.isFinite(updated) && updated >= started;
		// A record written during this scene that places them somewhere else outranks a name in the prose: they are
		// being spoken of. An older record may simply be out of date, so there the prose decides.
		const recordedElsewhere = Boolean(place && input.scenePlace) && !here;
		if (recordedElsewhere && writtenThisScene) { cast.elsewhere.add(character.id); continue; }

		const fullNames = [character.name, ...characterAliases(character as never)].filter(name => normalize(name).length >= 4);
		const ownParts = new Set(nameParts(character.name).map(part => part.toLowerCase()));
		const named = Boolean(text) && (fullNames.some(name => containsSceneActorMention(text, name))
			|| (distinctive.get(character.id) ?? []).some(part => namePartUsedAsName(text, part, ownParts) && containsSceneActorMention(withoutPossessives(text, part), part)));
		if (named) { cast.named.add(character.id); continue; }

		if (recordedElsewhere) { cast.elsewhere.add(character.id); continue; }
		// The stored present flag is cleared only in passing and goes stale; the recorded place and its date decide.
		if (here && writtenThisScene) cast.colocated.add(character.id);
	}
	return cast;
}

