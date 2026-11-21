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

export interface KnownLocation { id: string; name: string }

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

const tokens = (text: string): Set<string> => new Set(normalizeEntityName(text).split(' ').filter(token => token.length >= 3));
function regionsAgree(left: string, right: string): boolean {
	if (!left || !right) return true;
	const a = tokens(left), b = tokens(right);
	if (!a.size || !b.size) return true;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	return shared / Math.min(a.size, b.size) >= 0.6;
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
		return !known.spots.length && normalizeEntityName(known.place) === placeKey && regionsAgree(known.region, parsed.region);
	});
	if (matches.length === 1) return matches[0];
	// Two records of one place (a bare one and a "Region - Place" one): the header's own region decides.
	const sameRegion = matches.filter(location => normalizeEntityName(parseHeaderPlace(location.name).region) === normalizeEntityName(parsed.region));
	return sameRegion.length === 1 ? sameRegion[0] : null;
}

/**
 * The name for a new location made from a header: the place without its unnamed spots, so the next spot in the same
 * place finds it. A header with a named spot, or with nothing to drop, keeps its full text.
 */
export function newLocationNameForHeader(header: string): string {
	const parsed = parseHeaderPlace(header);
	if (!parsed.place || !parsed.spots.length || !parsed.spots.every(isUnnamedSpot)) return header.trim();
	return parsed.region ? `${parsed.region} - ${parsed.place}` : parsed.place;
}
