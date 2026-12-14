import { normalizeEntityName } from '$lib/server/memory/entityResolver';

/**
 * Which known place a scene header stands in.
 *
 * Narration headers name the scene as "Region - Place, spot" ("The Palace of the Triarchs - The Triarchs' Stair, the
 * upper flight"). The whole string used to be the location's name and a place was reused only on an exact match, so
 * every new spot became a new, empty location record: seven in the first ten turns of one story, five of them
 * flights of one stair. The story's current location then pointed at a record with no lore and no containment, and
 * the authored description of the real place stopped reaching the narrator.
 *
 * A header resolves to the known place when what it adds is the region in front, or an unnamed spot behind ("the
 * upper flight", "the dais"). A spot with a name of its own ("the Slave's Landing", "the Great Hall") is a distinct
 * place and keeps its own record, as a room is never folded into its building.
 */

export interface KnownLocation { id: string; name: string; region?: string }

export interface HeaderPlace {
	/** Text before the first " - ", or '' when the header names no region. */
	region: string;
	/** The place itself: the first part after the region. */
	place: string;
	/** Further parts after the place, in order. */
	spots: string[];
}

export function parseHeaderPlace(name: string): HeaderPlace {
	const divider = /\s[-–—]\s/.exec(name);
	const region = divider ? name.slice(0, divider.index).trim() : '';
	const [place = '', ...spots] = (divider ? name.slice(divider.index + divider[0].length) : name).split(',').map(part => part.trim()).filter(Boolean);
	return { region, place, spots };
}

/** A spot with no name of its own: every word is lower case ("the upper flight", "the dais", "at the foot of the steps"). */
export function isUnnamedSpot(spot: string): boolean {
	return /\p{L}/u.test(spot) && !/\p{Lu}/u.test(spot);
}



/**
 * The existing location a header refers to, or null when the header names somewhere new (or the match is not
 * unique). Only a base place is matched: a record that is itself "Place, spot" is one of the old variants.
 */
export function knownPlaceForHeader<T extends KnownLocation>(header: string, locations: readonly T[]): T | null {
	const parsed = parseHeaderPlace(header);
	if (!parsed.place || !parsed.spots.every(isUnnamedSpot)) return null;
	// A plain name with nothing added is the resolver's exact-match case already.
	if (!parsed.region && !parsed.spots.length) return null;
	const placeKey = normalizeEntityName(parsed.place);
	if (!placeKey) return null;
	const matches = locations.filter(location => {
		const known = parseHeaderPlace(location.name);
		if (known.spots.length || normalizeEntityName(known.place) !== placeKey) return false;
		const region = known.region || location.region;
		if (!parsed.region) return true;
		return Boolean(region && normalizeEntityName(region) === normalizeEntityName(parsed.region));
	});
	if (matches.length === 1) return matches[0];
	// Two records of one place (a bare one and a "Region - Place" one): the header's own region decides.
	const sameRegion = matches.filter(location => normalizeEntityName(parseHeaderPlace(location.name).region) === normalizeEntityName(parsed.region));
	return sameRegion.length === 1 ? sameRegion[0] : null;
}

/** Keep unnamed positions off the persistent path. A named comma suffix
 * is not necessarily a child (some campaigns use reverse address order). */
export function scenePath(header: string) {
	const name = newLocationNameForHeader(header);
	const parts = name.split(/\s+[-–—]\s+/);
	const spots = parseHeaderPlace(header).spots;
	const transient = spots.every(isUnnamedSpot) ? spots : [];
	if (parts.length > 1 && isUnnamedSpot(parts.at(-1)!)) transient.unshift(parts.pop()!);
	// A named room atop a named building gives the inner tier first.
	const atop = parts.at(-1)?.match(/^(.+?) atop (.+)$/u);
	if (parts.length > 1 && atop && !isUnnamedSpot(atop[1]) && !isUnnamedSpot(atop[2])) {
		parts.splice(-1, 1, atop[2], atop[1]);
	}
	return { parts, name: parts.join(' - '), spot: transient.join(', ') || null };
}

// Same scope key as location_nodes; punctuation matters (unlike actor matching).
export const placeKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
export const localKey = (name: string) => placeKey(name.split(/\s+[-–—]\s+/).at(-1)!.split(' atop ')[0]);

/** Read-only reconciliation plan. A missing parent ID means a proposed new tier,
 * never permission to look for its children across all other parents. */
export function planScenePath<T extends KnownLocation>(header: string, places: T[], parents: Map<string, string>, history: Set<string>) {
	const { parts, name } = scenePath(header);
	const tiers: { name: string; known?: T; kind: string }[] = [];
	const root = places.filter(p => placeKey(p.name) === placeKey(parts[0]));
	if (parts.length < 2 || !root.length) return { name, tiers };
	if (root.length !== 1 || parts.length > 9) return 'ambiguous or excessive location path';
	const original = newLocationNameForHeader(header);
	const atop = original !== name && original.includes(' atop ');
	let parent: T | undefined = root[0];
	for (let i = 1; i < parts.length; i++) {
		const last = i === parts.length - 1;
		const prefix = parts.slice(0, i + 1).join(' - ');
		const candidates = places.filter(p => {
			if (parent && parents.get(p.id) === parent.id && localKey(p.name) === placeKey(parts[i])) return true;
			if (placeKey(p.name) === placeKey(prefix) || (last && placeKey(p.name) === placeKey(original))) return true;
			return i === 1 && !history.has(p.id) && placeKey(p.region ?? '') === placeKey(parts[0]) && placeKey(p.name) === placeKey(parts[i]);
		});
		if (candidates.length > 1) return 'ambiguous scoped location';
		const known = candidates[0];
		if (known && history.has(known.id) && (!parent || parents.get(known.id) !== parent.id)) return 'closed or conflicting location history';
		if (known && (known.id === root[0].id || tiers.some(t => t.known?.id === known.id))) return 'ambiguous repeated location';
		const kind = atop && last ? 'room' : atop && i === parts.length - 2 ? 'building' : 'site';
		tiers.push({ name: prefix, known, kind });
		parent = known;
	}
	return { name, root: root[0], tiers };
}

export function newLocationNameForHeader(header: string): string {
	const parsed = parseHeaderPlace(header);
	if (!parsed.place || !parsed.spots.length || !parsed.spots.every(isUnnamedSpot)) return header.trim();
	return parsed.region ? `${parsed.region} - ${parsed.place}` : parsed.place;
}
