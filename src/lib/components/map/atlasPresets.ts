import { z } from 'zod';
import type { Location } from '$lib/types';

export const ASOIAF_PRESET_ID = 'asoiaf';
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const media = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}\.(?:svg|webp|png|jpe?g)$/);
const point = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const placeSchema = z.object({
	id: slug, name: z.string().trim().min(1).max(160), type: z.string().trim().min(1).max(60),
	aliases: z.array(z.string().min(1).max(160)).max(30).default([]), point: point.nullable(),
	icon: media.optional(), source: z.string().max(200).optional(), reason: z.string().max(250).optional(),
});
const presetSchema = z.object({
	version: z.literal(1), id: slug, title: z.string().min(1).max(160), subtitle: z.string().max(240),
	width: z.number().int().positive().max(16384), height: z.number().int().positive().max(16384),
	background: media, credits: z.string().min(1).max(1800), places: z.array(placeSchema).min(1).max(5000),
});

export type AtlasPlace = z.infer<typeof placeSchema> & { iconUrl?: string };
export type AtlasPreset = z.infer<typeof presetSchema> & { backgroundUrl: string; places: AtlasPlace[] };
/** A person as the map lists them; the roster in mapFramework.ts supplies the full shape. */
export type AtlasPerson = { id: string; name: string; portrait?: string | null; isPlayer?: boolean };
export type AtlasMatch<Person extends AtlasPerson = AtlasPerson> = { place: AtlasPlace; matchedLocations: Location[]; isCurrent: boolean; presentCharacters: Person[] };
type StoryPlace = { name: string; metadata?: Record<string, unknown> | null };
// The illustrated sample ships with the app. User-installed atlases stay in the ignored presets folder.
export const SALT_COAST_PRESET_ID = 'salt-coast';
const assetPath = (id: string) => id === SALT_COAST_PRESET_ID ? '/journal/salt-coast' : `/maps/presets/${slug.parse(id)}`;

export function storyAtlasId(metadata: unknown): string {
	const fields = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {};
	if (typeof fields.atlasPreset === 'string' && slug.safeParse(fields.atlasPreset).success) return fields.atlasPreset;
	return fields.sample === 'salt-lantern' ? SALT_COAST_PRESET_ID : ASOIAF_PRESET_ID;
}

export function parseAtlasPreset(input: unknown, id: string): AtlasPreset {
	const pack = presetSchema.parse(input);
	if (pack.id !== id || new Set(pack.places.map(place => place.id)).size !== pack.places.length) {
		throw new Error('Atlas preset has the wrong ID or duplicate place IDs.');
	}
	const root = assetPath(id);
	return { ...pack, backgroundUrl: `${root}/${pack.background}`,
		places: pack.places.map(place => ({ ...place, ...(place.icon && place.point ? { iconUrl: `${root}/${place.icon}` } : {}) })) };
}

export async function loadAtlasPreset(id: string, request: typeof fetch = fetch, signal?: AbortSignal): Promise<AtlasPreset> {
	const response = await request(`${assetPath(id)}/preset.json`, { signal });
	if (response.status === 404) throw new Error('This local atlas preset is not installed. Local Maps are still available.');
	if (!response.ok) throw new Error(`Could not load atlas preset (HTTP ${response.status}).`);
	try { return parseAtlasPreset(await response.json(), id); }
	catch { throw new Error('This atlas preset has an invalid manifest.'); }
}

export const normalizeAtlasName = (value: string) => value.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f’']/g, '').replace(/\s+/g, ' ');
const withoutArticle = (name: string) => name.replace(/^the /, '');
const bracketedName = /\(([^()]*)\)|\[([^\[\]]*)\]/g;
const genericPlaceNames = new Set([
	'bridge', 'camp', 'castle', 'city', 'fort', 'fortress', 'gate', 'harbor', 'inn', 'island', 'keep',
	'landmark', 'market', 'outpost', 'palace', 'port', 'ruin', 'ruins', 'settlement', 'tavern', 'temple', 'tower', 'town', 'village',
]);
type NameUse = 'search' | 'link';

function nameVariants(value: string, use: NameUse): string[] {
	const alternates = [...value.matchAll(bracketedName)].map(match => match[1] ?? match[2]);
	// Search can use generic terms, but a derived "inn" or "tower" isn't an identity.
	const derived = [value.replace(bracketedName, ' '), ...alternates].map(normalizeAtlasName)
		.filter(name => use === 'search' || !genericPlaceNames.has(withoutArticle(name)));
	const names = [normalizeAtlasName(value), ...derived];
	return [...new Set(names.flatMap(name => [name, withoutArticle(name)]).filter(Boolean))];
}

const namesOf = (place: AtlasPlace, use: NameUse) => [place.name, ...place.aliases].flatMap(name => nameVariants(name, use));
const storyNames = (location: StoryPlace) => [location.name, ...(
	Array.isArray(location.metadata?.aliases) ? location.metadata.aliases.filter((value): value is string => typeof value === 'string') : []
)];
const storyNamesOf = (location: StoryPlace, use: NameUse) => storyNames(location).flatMap(name => nameVariants(name, use));

/** Prefer an exact canonical name; don't assign coordinates when the match is ambiguous. */
function findStoryPlace(preset: AtlasPreset, location: StoryPlace): AtlasPlace | undefined {
	const exact = preset.places.filter(place => normalizeAtlasName(place.name) === normalizeAtlasName(location.name));
	if (exact.length) return exact.length === 1 ? exact[0] : undefined;
	const names = storyNamesOf(location, 'link');
	const aliases = preset.places.filter(place => namesOf(place, 'link').some(name => names.includes(name)));
	return aliases.length === 1 ? aliases[0] : undefined;
}

export function atlasPositionFor(preset: AtlasPreset, location: StoryPlace): AtlasPlace['point'] {
	return findStoryPlace(preset, location)?.point ?? null;
}

/**
 * Story locations and the people at them, by atlas place. `peopleByLocation` is the Map roster's placement
 * (the shared rule in contracts/characterPlacement); the atlas does no placing of its own.
 */
export function matchStoryToAtlas<Person extends AtlasPerson = AtlasPerson>(
	preset: AtlasPreset, locations: Location[], peopleByLocation: ReadonlyMap<string, readonly Person[]> = new Map(),
	entities: readonly Record<string, unknown>[] = [],
): AtlasMatch<Person>[] {
	const visible = new Map(locations.map(location => [location.id, location]));
	const parents = new Map(entities.flatMap(row => typeof row.id === 'string' && typeof row.parentLocationId === 'string'
		? [[row.id, row.parentLocationId] as const] : []));
	const places = new Map<string, AtlasMatch<Person>>(preset.places.map(place => [place.id, { place, matchedLocations: [], isCurrent: false, presentCharacters: [] }]));
	for (const location of locations) {
		// Old scene records carry their path in the name. Roll up only on the
		// roster, never seed a second physical pin at the city's coordinates.
		let place = findStoryPlace(preset, location);
		let current = location;
		const seen = new Set<string>();
		while (!place && parents.has(current.id) && !seen.has(current.id)) {
			seen.add(current.id);
			const parent = visible.get(parents.get(current.id)!);
			if (!parent) break;
			current = parent;
			place = findStoryPlace(preset, current);
		}
		const path = parents.has(location.id) ? [] : location.name.split(/\s+[-–—]\s+/);
		while (!place && path.length > 1) {
			path.pop();
			place = findStoryPlace(preset, { name: path.join(' - ') });
		}
		const match = places.get(place?.id ?? '');
		if (!match) continue;
		match.matchedLocations.push(location);
		match.isCurrent ||= location.current;
		for (const person of peopleByLocation.get(location.id) ?? []) {
			if (!match.presentCharacters.some(known => known.id === person.id)) match.presentCharacters.push(person);
		}
	}
	return [...places.values()];
}

export function searchAtlasPlaces<Person extends AtlasPerson = AtlasPerson>(matches: AtlasMatch<Person>[], text: string, { type = '', storyOnly = false }: { type?: string; storyOnly?: boolean } = {}): AtlasMatch<Person>[] {
	const query = withoutArticle(normalizeAtlasName(text));
	const prefix = (place: AtlasPlace) => query && withoutArticle(normalizeAtlasName(place.name)).startsWith(query) ? 1 : 0;
	return matches.filter(({ place, matchedLocations, presentCharacters }) =>
		(!type || type === place.type) && (!storyOnly || matchedLocations.length > 0 || presentCharacters.length > 0)
		&& (!query || [...namesOf(place, 'search'), ...matchedLocations.flatMap(location => storyNamesOf(location, 'search'))].some(name => name.includes(query)))
	).sort((a, b) => prefix(b.place) - prefix(a.place)
		|| a.place.name.localeCompare(b.place.name, undefined, { sensitivity: 'base' }) || a.place.id.localeCompare(b.place.id));
}
