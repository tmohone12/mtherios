/**
 * Where a character is: the one rule every reader and writer shares.
 *
 * A character's place is kept in entity state as `currentLocation` (the words the story used) and
 * `currentLocationId` (the location record those words mean). The words are what a turn writes, so they
 * are the newer truth; the id is only as good as the write that set it. This module answers "which
 * location record is this character at?" and keeps the two in step on every write.
 *
 * It never guesses: a text resolves by exact id, then by exact name or alias (case, spacing and
 * apostrophe style ignored), then as a "Parent - Child" name whose whole string is a record name.
 * Part of a name, a similar name, or a name two records share resolves to nothing.
 */

import { isPlayerCharacterRecord } from './gameplayEffects';

export type PlacementLocation = { id: string; name: string; aliases?: readonly string[] | null };

export type PlacementIndex = {
	byId: ReadonlyMap<string, PlacementLocation>;
	names: ReadonlyMap<string, readonly string[]>;
	aliases: ReadonlyMap<string, readonly string[]>;
	compounds: ReadonlyMap<string, readonly string[]>;
};

export type LocationReference = {
	locationId: string | null;
	via: 'id' | 'name' | 'alias' | 'compound' | null;
	/** Set when the text names more than one record; nothing is chosen between them. */
	ambiguousIds: string[];
};

export type PlacementReason =
	/** The player character stands where the story's current location is. */
	| 'player-current-location'
	/** The recorded id is the place the text names. */
	| 'id-and-text-agree'
	/** The text names a record and there was no id, or a different one. */
	| 'text-resolved'
	/** No text; the recorded id is a location. */
	| 'id-only'
	/** The text is a description that names the recorded id's place ("the forge on the Street of Steel"). */
	| 'id-named-in-text'
	/** The text names more than one record. */
	| 'text-ambiguous'
	/** The text names no record, and does not name the recorded id's place either. */
	| 'text-unresolved'
	/** Nothing usable is recorded. */
	| 'no-place';

export type CharacterPlacement = {
	locationId: string | null;
	reason: PlacementReason;
	/** The recorded words, trimmed, or null. */
	text: string | null;
	/** The recorded id, whether or not it is still a location. */
	recordedId: string | null;
	recordedIdValid: boolean;
	ambiguousIds: string[];
};

export type PlacementContext = {
	/** True for the player character, whose place is the story's current location. */
	isPlayer?: boolean;
	storyLocationId?: string | null;
};

type State = Record<string, unknown>;

function nameKey(value: string): string {
	return value.normalize('NFKC').replace(/[\u2018\u2019\u02bc`]/g, '\'').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** "Parent - Child", "Parent: Child", "Parent, Child" and "Parent / Child" compare as one form. */
function compoundKey(value: string): string {
	return nameKey(value).replace(/\s+[-\u2013\u2014]+\s+|\s*[:>\u203a/|]\s*|,\s+/g, ' - ');
}

function wordKey(value: string): string {
	return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
}

function add(map: Map<string, string[]>, key: string, id: string): void {
	if (!key) return;
	const ids = map.get(key);
	if (!ids) map.set(key, [id]);
	else if (!ids.includes(id)) ids.push(id);
}

function namesOf(location: PlacementLocation): string[] {
	return [location.name, ...(location.aliases ?? [])].filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
}

const DEAD_PLACE_STATUSES = new Set(['inactive', 'archived', 'deleted']);

/**
 * Whether a location record may be the answer to "where is this character": not merged into another record
 * (metadata.mergedInto), not inactive, archived or deleted. Every index is built from live places only, so a
 * merged duplicate that still carries the name neither makes that name ambiguous nor takes a character with it.
 */
export function isLivePlace(row: { status?: unknown; metadata?: unknown; deleted?: unknown }): boolean {
	if (row.deleted === true) return false;
	if (typeof row.status === 'string' && DEAD_PLACE_STATUSES.has(row.status.trim().toLowerCase())) return false;
	const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata as State : {};
	return !(typeof metadata.mergedInto === 'string' && metadata.mergedInto);
}

/**
 * The one record that is the player character, or null. The record the story names (settings.playerEntityId)
 * wins when it is one of the rows and was not merged away. Otherwise the marker set (isPlayerCharacterRecord)
 * decides, and only when exactly one live record carries a marker: imports and older saves left markers such
 * as a playerPrompt on other records, and a write that follows the story's location must never move two people.
 */
export function playerCharacterId(rows: Iterable<{ id: string; status?: unknown; state?: unknown; metadata?: unknown }>, configuredId?: unknown): string | null {
	const list = [...rows];
	if (typeof configuredId === 'string' && configuredId) {
		const configured = list.find(row => row.id === configuredId);
		if (configured && isLivePlace({ metadata: configured.metadata })) return configured.id;
	}
	const marked = list.filter(row => isLivePlace(row) && isPlayerCharacterRecord(row));
	return marked.length === 1 ? marked[0].id : null;
}

export function placementIndex(locations: Iterable<PlacementLocation>): PlacementIndex {
	const byId = new Map<string, PlacementLocation>();
	const names = new Map<string, string[]>();
	const aliases = new Map<string, string[]>();
	const compounds = new Map<string, string[]>();
	for (const location of locations) {
		if (!location?.id || typeof location.name !== 'string' || byId.has(location.id)) continue;
		byId.set(location.id, location);
		add(names, nameKey(location.name), location.id);
		for (const alias of location.aliases ?? []) if (typeof alias === 'string') add(aliases, nameKey(alias), location.id);
		for (const name of namesOf(location)) add(compounds, compoundKey(name), location.id);
	}
	return { byId, names, aliases, compounds };
}

const UNRESOLVED: LocationReference = { locationId: null, via: null, ambiguousIds: [] };

/** The location record a piece of text means, or nothing. See the module comment for the order. */
export function resolveLocationReference(index: PlacementIndex, value: unknown): LocationReference {
	if (typeof value !== 'string' || !value.trim()) return UNRESOLVED;
	const exactId = value.trim();
	if (index.byId.has(exactId)) return { locationId: exactId, via: 'id', ambiguousIds: [] };
	const steps: Array<[LocationReference['via'], readonly string[] | undefined]> = [
		['name', index.names.get(nameKey(value))],
		['alias', index.aliases.get(nameKey(value))],
		['compound', index.compounds.get(compoundKey(value))],
	];
	for (const [via, ids] of steps) {
		if (!ids?.length) continue;
		return ids.length === 1 ? { locationId: ids[0], via, ambiguousIds: [] } : { locationId: null, via: null, ambiguousIds: [...ids].sort() };
	}
	return UNRESOLVED;
}

/**
 * Whether descriptive text names this place: a check on a recorded id, never a search. Only a record name of
 * two or more words (after a leading article) counts inside a longer text ("the forge on the Street of Steel").
 * A one-word name ("The Wall", "Dorne") or an alias inside a description is a mention, not a place: "Mole's
 * Town, south of the Wall" is not at the Wall. Those agree only as the whole text, which resolves by name.
 */
function textNamesLocation(text: string, location: PlacementLocation): boolean {
	if (typeof location.name !== 'string') return false;
	const name = wordKey(location.name);
	const words = wordKey(text);
	if (!name) return false;
	return name === words || (name.includes(' ') && ` ${words} `.includes(` ${name} `));
}

export function readPlacementState(state: unknown): { text: string | null; id: string | null } {
	const record = state && typeof state === 'object' && !Array.isArray(state) ? state as State : {};
	const clean = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
	return { text: clean(record.currentLocation), id: clean(record.currentLocationId) };
}

/** Which location record a character is at, or null when the record does not say. */
export function resolveCharacterPlacement(state: unknown, index: PlacementIndex, context: PlacementContext = {}): CharacterPlacement {
	const { text, id: recordedId } = readPlacementState(state);
	const recorded = recordedId ? index.byId.get(recordedId) ?? null : null;
	const base = { text, recordedId, recordedIdValid: Boolean(recorded), ambiguousIds: [] as string[] };
	if (context.isPlayer && context.storyLocationId && index.byId.has(context.storyLocationId)) {
		return { ...base, locationId: context.storyLocationId, reason: 'player-current-location' };
	}
	if (!text) return recorded ? { ...base, locationId: recorded.id, reason: 'id-only' } : { ...base, locationId: null, reason: 'no-place' };
	const reference = resolveLocationReference(index, text);
	if (reference.locationId) {
		return { ...base, locationId: reference.locationId, reason: recorded?.id === reference.locationId ? 'id-and-text-agree' : 'text-resolved' };
	}
	// A name two records share is settled only by an id that is one of them.
	if (reference.ambiguousIds.length) {
		return recorded && reference.ambiguousIds.includes(recorded.id)
			? { ...base, locationId: recorded.id, reason: 'id-and-text-agree' }
			: { ...base, locationId: null, reason: 'text-ambiguous', ambiguousIds: reference.ambiguousIds };
	}
	if (recorded && textNamesLocation(text, recorded)) return { ...base, locationId: recorded.id, reason: 'id-named-in-text' };
	return { ...base, locationId: null, reason: 'text-unresolved' };
}

/** Which of the two fields a write supplied. A field left out counts as written when its value changed. */
export type PlacementWrite = { text?: boolean; id?: boolean };

function placementWrite(previous: unknown, next: unknown, written: PlacementWrite) {
	const before = readPlacementState(previous);
	const after = readPlacementState(next);
	const textChanged = nameKey(before.text ?? '') !== nameKey(after.text ?? '');
	const idChanged = before.id !== after.id;
	return { textChanged, idChanged, textWritten: written.text ?? textChanged, idWritten: written.id ?? idChanged };
}

/** Whether a write touches a character's place at all, so callers can skip loading the story's locations. */
export function placementWriteTouches(previous: unknown, next: unknown, written: PlacementWrite = {}): boolean {
	const write = placementWrite(previous, next, written);
	return write.textWritten || write.idWritten;
}

function textAgreesWith(text: string, location: PlacementLocation, index: PlacementIndex): boolean {
	return resolveLocationReference(index, text).locationId === location.id || textNamesLocation(text, location);
}

/**
 * The state to save after a write that may have touched a character's place. `previous` is the stored
 * state and `next` the merged state about to be stored; `written` says which of the two fields the write
 * supplied (when omitted, a field counts as written if its value changed).
 *
 * After it, the stored id is what resolveCharacterPlacement reads: the place the text names, the id the
 * text still describes, or null. It never keeps pointing at the previous place. A write of the id alone
 * to a real location is taken at its word and the text follows it.
 */
export function settleCharacterPlacement<T extends State>(previous: unknown, next: T, index: PlacementIndex, written: PlacementWrite = {}): T {
	const { textChanged, idChanged, textWritten, idWritten } = placementWrite(previous, next, written);
	if (!textWritten && !idWritten) return next;
	const after = readPlacementState(next);
	const target = after.id ? index.byId.get(after.id) : undefined;
	if (idWritten && idChanged && !textChanged && target) {
		return after.text && textAgreesWith(after.text, target, index) ? next : { ...next, currentLocation: target.name };
	}
	const locationId = resolveCharacterPlacement(next, index).locationId;
	const stored = (next as State).currentLocationId;
	if (locationId === (stored ?? null)) return next;
	return { ...next, currentLocationId: locationId };
}

/**
 * The player character's state once the story's current location is `locationId`. Words that already
 * mean or name that place are kept ("the Sword Court, by the gate"); anything else is replaced by its name.
 */
export function playerPlacementState<T extends State>(state: T, locationId: string, index: PlacementIndex): T {
	const location = index.byId.get(locationId);
	if (!location) return state;
	const current = readPlacementState(state);
	const textFits = Boolean(current.text) && textAgreesWith(current.text!, location, index);
	if (current.id === location.id && textFits) return state;
	return { ...state, currentLocation: textFits ? current.text : location.name, currentLocationId: location.id };
}
