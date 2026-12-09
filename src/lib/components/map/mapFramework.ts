import type { LocationMapBody } from '$lib/contracts/locationMap';
import { isLivePlace, placementIndex, readPlacementState, resolveCharacterPlacement } from '$lib/contracts/characterPlacement';
import { entityVisibilityIndex, isPlayerVisible } from '$lib/components/story/world/playerVisibility';
import type { Character, Location } from '$lib/types';
import { atlasPositionFor, type AtlasPreset } from './atlasPresets';

/** Persisted map object defaults (LocationMapBody requires 6-digit hex strings). */
export const MAP_DEFAULTS = {
	pinColor: '#c6a66c',
	tokenColor: '#85b18f',
	regionFill: '#c6a66c',
	regionStroke: '#85642a',
} as const;

export type MapObject =
	| LocationMapBody['regions'][number]
	| LocationMapBody['pins'][number]
	| LocationMapBody['tokens'][number];

export type MapMode = 'explore' | 'edit';
export type MapTool = 'select' | 'pin' | 'token' | 'region';

export function visibleLayerIds(map: LocationMapBody): Set<string> {
	return new Set(map.layers.filter((layer) => layer.visible).map((layer) => layer.id));
}

/**
 * Whether a map object is drawn. Explore is the player's view: only public objects, and not one linked to a
 * place the player may not know about (`hiddenLocationIds`, from mapPlacesFor), whose label would name it.
 */
export function isObjectVisible(
	object: Pick<MapObject, 'layerId' | 'visibility'> & { locationId?: string | null },
	layers: Set<string>,
	mode: MapMode,
	hiddenLocationIds?: ReadonlySet<string>,
): boolean {
	if (!layers.has(object.layerId)) return false;
	if (mode === 'explore' && object.visibility !== 'public') return false;
	if (mode === 'explore' && object.locationId && hiddenLocationIds?.has(object.locationId)) return false;
	return true;
}

/**
 * The places a map mode may list, search and match to the atlas. Explore is the player's view: the story's
 * current place and the places the player may know about (playerVisibility), the same test the World panel
 * uses. GM Edit lists every place. `hiddenIds` are the places Explore leaves out.
 */
export function mapPlacesFor(
	locations: readonly Location[],
	entities: readonly Record<string, unknown>[] | null | undefined,
	mode: MapMode,
): { places: Location[]; hiddenIds: Set<string> } {
	if (mode !== 'explore') return { places: [...locations], hiddenIds: new Set() };
	const visibility = entityVisibilityIndex(entities);
	const places = locations.filter(location => location.current || isPlayerVisible(location, visibility));
	const shown = new Set(places.map(location => location.id));
	return { places, hiddenIds: new Set(locations.filter(location => !shown.has(location.id)).map(location => location.id)) };
}

export function regionCentroid(points: Array<{ x: number; y: number }>): { x: number; y: number } {
	if (!points.length) return { x: 0.5, y: 0.5 };
	let sx = 0;
	let sy = 0;
	for (const pt of points) {
		sx += pt.x;
		sy += pt.y;
	}
	return { x: sx / points.length, y: sy / points.length };
}

/** Place atlas matches at verified preset coordinates; use a schematic layout only without a preset. */
export function seedLocationPins(
	locations: Array<{ id: string; name: string; metadata?: Record<string, unknown> | null }>,
	currentLocationId: string,
	layerId: string,
	startOrder: number,
	preset?: AtlasPreset,
): LocationMapBody['pins'] {
	const others = locations.filter(loc => loc.id !== currentLocationId)
		.map(loc => ({ loc, point: preset ? atlasPositionFor(preset, loc) : null }))
		.filter(entry => !preset || entry.point).slice(0, 24);
	return others.map(({ loc, point }, index) => {
		const angle = index * 2.399963229728653; // golden angle in radians
		const radius = 0.14 + 0.28 * Math.sqrt((index + 1) / Math.max(1, others.length));
		const x = Math.max(0.08, Math.min(0.92, 0.5 + Math.cos(angle) * radius));
		const y = Math.max(0.08, Math.min(0.92, 0.5 + Math.sin(angle) * radius));
		return {
			id: crypto.randomUUID(),
			kind: 'pin' as const,
			label: loc.name.slice(0, 160),
			layerId,
			order: startOrder + index,
			visibility: 'public' as const,
			point: { x: Number((point?.x ?? x).toFixed(4)), y: Number((point?.y ?? y).toFixed(4)) },
			color: MAP_DEFAULTS.pinColor,
			locationId: loc.id,
		};
	});
}

export function clampUnit(value: number): number {
	return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
}

/** One person as the map shows them. `note` and `lastPlace` are GM notes and stay null in the player view. */
export type MapPerson = {
	id: string;
	name: string;
	portrait: string | null;
	isPlayer: boolean;
	/** The words the record uses when they say more than the place's name, or the unresolved words of an unplaced person. */
	note: string | null;
	/** For an unplaced person: the place a recorded id still points at, which the words do not confirm. */
	lastPlace: string | null;
};

export type MapRoster = {
	/** Who is at each location id, the player first, then by name. */
	byLocation: Map<string, MapPerson[]>;
	/** People whose record names no place. Filled in GM Edit mode only. */
	unknown: MapPerson[];
	/** Where the player character stands: the story's current location. */
	playerLocationId: string | null;
};

type ProjectedRow = Record<string, unknown>;

function rowRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function rowStrings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function byPlayerThenName(left: MapPerson, right: MapPerson): number {
	return Number(right.isPlayer) - Number(left.isPlayer) || left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }) || left.id.localeCompare(right.id);
}

/**
 * Who is where, for the Map tab. Placement comes from the shared rule (contracts/characterPlacement) and
 * nothing else: the stored state of each projected character row, or the character's own metadata in a
 * browser-only story. Explore is the player's view: only people and places the player may know about
 * (playerVisibility), names only, and no unknown group. GM Edit shows everyone.
 */
export function buildMapRoster(input: {
	characters: readonly Character[];
	locations: readonly Location[];
	/** campaignProjection.entities: stored state and canonical visibility per record. */
	entities?: readonly ProjectedRow[] | null;
	mode: MapMode;
}): MapRoster {
	const rows = new Map((input.entities ?? []).flatMap(row => typeof row.id === 'string' ? [[row.id, row] as const] : []));
	const visibility = entityVisibilityIndex(input.entities);
	const playerView = input.mode === 'explore';
	// A merged, retired or deleted duplicate keeps its name; it must not make that name ambiguous or hold anyone.
	const livePlaces = input.locations.filter(location => isLivePlace(location) && isLivePlace(rows.get(location.id) ?? {}));
	const index = placementIndex(livePlaces.map(location => ({
		id: location.id, name: location.name,
		aliases: [...rowStrings(location.metadata?.aliases), ...rowStrings(rowRecord(rows.get(location.id)?.state).aliases)],
	})));
	const locationById = new Map(input.locations.map(location => [location.id, location]));
	const playerLocationId = input.locations.find(location => location.current)?.id ?? null;
	const byLocation = new Map<string, MapPerson[]>();
	const unknown: MapPerson[] = [];
	for (const character of input.characters) {
		if (character.status !== 'active' || character.deleted) continue;
		const isPlayer = character.relationship === 'self';
		if (playerView && !isPlayer && !isPlayerVisible(character, visibility)) continue;
		const row = rows.get(character.id);
		const state = row && row.state && typeof row.state === 'object'
			? row.state
			: { currentLocation: character.metadata?.currentLocation, currentLocationId: character.metadata?.currentLocationId };
		const placement = resolveCharacterPlacement(state, index, { isPlayer, storyLocationId: playerLocationId });
		const location = placement.locationId ? locationById.get(placement.locationId) : undefined;
		const person: MapPerson = { id: character.id, name: character.name, portrait: character.portrait ?? null, isPlayer, note: null, lastPlace: null };
		if (!location) {
			if (playerView) continue;
			const recorded = placement.recordedIdValid && placement.recordedId ? locationById.get(placement.recordedId)?.name ?? null : null;
			unknown.push({ ...person, note: placement.text, lastPlace: recorded });
			continue;
		}
		if (playerView && !location.current && !isPlayerVisible(location, visibility)) continue;
		const words = readPlacementState(state).text;
		const sameWords = !words || words.trim().toLocaleLowerCase() === location.name.trim().toLocaleLowerCase();
		const people = byLocation.get(location.id) ?? [];
		people.push({ ...person, note: playerView || sameWords || placement.reason === 'player-current-location' ? null : words });
		byLocation.set(location.id, people);
	}
	for (const people of byLocation.values()) people.sort(byPlayerThenName);
	unknown.sort(byPlayerThenName);
	return { byLocation, unknown, playerLocationId };
}

export type CharacterPlace = { locationId: string | null; name: string | null; note: string | null };

/**
 * One place per rostered character, for every panel that names where someone is (cast list, presence, dossier).
 * It reads the same roster the map draws, so no panel can disagree with the map. `note` is the recorded words
 * when they name no place. Characters the roster leaves out (inactive, or hidden from this view) are absent.
 */
export function characterPlaces(roster: MapRoster, locations: readonly Pick<Location, 'id' | 'name'>[]): Map<string, CharacterPlace> {
	const names = new Map(locations.map(location => [location.id, location.name]));
	const places = new Map<string, CharacterPlace>();
	for (const [locationId, people] of roster.byLocation) {
		for (const person of people) places.set(person.id, { locationId, name: names.get(locationId) ?? null, note: null });
	}
	for (const person of roster.unknown) places.set(person.id, { locationId: null, name: null, note: person.note });
	return places;
}

const NOBODY: MapPerson[] = [];

export function peopleAt(roster: MapRoster, locationId: string | null | undefined): MapPerson[] {
	return locationId ? roster.byLocation.get(locationId) ?? NOBODY : NOBODY;
}
