import { DEFAULT_GOLD_UNIT, formatQuantity, hasCountedHoldings, influenceTierLabel, type FactionHoldings } from '$lib/contracts/factionHoldings';

/**
 * Pure display helpers for the World panel faction card (world/FactionCard.svelte), shared by the Player and GM
 * views. Nothing here reads a store, and nothing here turns holdings into a single score: strength is shown as the
 * counted soldiers, ships, gold and influence only.
 */

export type FactionTone = 'neutral' | 'success' | 'danger';
export type StrengthTileKey = 'soldiers' | 'ships' | 'gold' | 'influence';
export type StrengthTile = { key: StrengthTileKey; label: string; value: string; unit: string; note: string };
export type ScoreTile = { key: string; label: string; value: string };
export type FactionPerson = { id: string; name: string; portrait?: string | null };

/** Standing at or past these marks reads as a friend or an enemy, toward the player or between two factions. */
const FRIENDLY_STANDING = 30;
const HOSTILE_STANDING = -30;
const MONOGRAM_SKIP = new Set(['house', 'the', 'of']);
const LEGACY_SCORE_LABELS: Array<[string, string]> = [['military', 'Military'], ['wealth', 'Wealth'], ['influence', 'Influence'], ['information', 'Espionage'], ['morale', 'Morale']];

function capitalise(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}

/** 'allied' -> 'Allied'. Blank when the faction has no recorded status. */
export function statusLabel(status: string | null | undefined): string {
	const value = typeof status === 'string' ? status.trim() : '';
	return value ? capitalise(value.replaceAll('_', ' ')) : '';
}

export function statusTone(status: string | null | undefined): FactionTone {
	const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
	return value === 'allied' ? 'success' : value === 'hostile' ? 'danger' : 'neutral';
}

/** A finite standing clamped to -100..100; anything else counts as 0. */
export function clampStanding(value: number | null | undefined): number {
	return typeof value === 'number' && Number.isFinite(value) ? Math.max(-100, Math.min(100, Math.round(value))) : 0;
}

export function standingTone(value: number | null | undefined): FactionTone {
	const standing = clampStanding(value);
	return standing >= FRIENDLY_STANDING ? 'success' : standing <= HOSTILE_STANDING ? 'danger' : 'neutral';
}

/** Where a -100..100 standing sits on a 0..100 percent track; 0 is the middle. */
export function standingPosition(value: number | null | undefined): number {
	return (clampStanding(value) + 100) / 2;
}

/** '+40', '0', '−25' (a true minus sign). */
export function signedStanding(value: number | null | undefined): string {
	const standing = clampStanding(value);
	return standing > 0 ? `+${standing}` : standing < 0 ? `−${Math.abs(standing)}` : '0';
}

/** How two factions stand toward each other: Allied from +30, Rival from -30, otherwise Neutral. */
export function relationLabel(standing: number | null | undefined): string {
	const tone = standingTone(standing);
	return tone === 'success' ? 'Allied' : tone === 'danger' ? 'Rival' : 'Neutral';
}

/** One or two initials for a faction emblem: 'House Stark' -> 'S', 'The Golden Company' -> 'GC'. */
export function monogram(name: string | null | undefined): string {
	const words = (name ?? '').split(/[^\p{L}\p{N}']+/u).filter(Boolean);
	const significant = words.filter(word => !MONOGRAM_SKIP.has(word.toLowerCase()));
	return (significant.length ? significant : words).slice(0, 2).map(word => word.charAt(0).toUpperCase()).join('') || '?';
}

/**
 * The counted strength tiles, in a fixed order, for the holdings a faction has recorded. A holding with no amount
 * reads 'Unknown'. A count of zero and "no influence" are left out: an empty tile says nothing. Gold names its coin
 * in `unit` when it is not the default.
 */
export function strengthTiles(holdings: FactionHoldings | null | undefined): StrengthTile[] {
	if (!holdings || !hasCountedHoldings(holdings)) return [];
	const amount = (value: number | null) => value === null || !Number.isFinite(value) ? 'Unknown' : formatQuantity(value);
	const tiles: StrengthTile[] = [];
	if (holdings.soldiers && holdings.soldiers.amount !== 0) tiles.push({ key: 'soldiers', label: 'Soldiers', value: amount(holdings.soldiers.amount), unit: '', note: holdings.soldiers.note ?? '' });
	if (holdings.ships && holdings.ships.amount !== 0) tiles.push({ key: 'ships', label: 'Ships', value: amount(holdings.ships.amount), unit: '', note: holdings.ships.note ?? '' });
	if (holdings.gold && holdings.gold.amount !== 0) {
		const unit = holdings.gold.unit?.trim() ?? '';
		tiles.push({ key: 'gold', label: 'Gold', value: amount(holdings.gold.amount), unit: unit && unit !== DEFAULT_GOLD_UNIT ? unit : '', note: holdings.gold.note ?? '' });
	}
	if (holdings.influence && holdings.influence.tier !== 0) tiles.push({ key: 'influence', label: 'Influence', value: influenceTierLabel(holdings.influence.tier), unit: '', note: holdings.influence.note ?? '' });
	return tiles;
}

/**
 * Older 0-100 scores, used only while a faction has no counted holdings. A server faction lists the scores it
 * really has in holdings.legacyScores; a browser-only faction has just the five-score `resources` object.
 */
export function legacyScoreTiles(holdings: FactionHoldings | null | undefined, resources: object | null | undefined): ScoreTile[] {
	if (holdings && hasCountedHoldings(holdings)) return [];
	const source: Record<string, unknown> = holdings ? holdings.legacyScores ?? {} : { ...(resources ?? {}) };
	return LEGACY_SCORE_LABELS.flatMap(([key, label]) => {
		const value = source[key];
		return typeof value === 'number' && Number.isFinite(value) ? [{ key, label, value: String(Math.round(value)) }] : [];
	});
}

/** Wording for a faction's 0-100 pressure, shared with the Lore faction sheet. */
export function pressureLabel(pressure: number): string {
	return pressure >= 75 ? 'Under heavy pressure' : pressure >= 45 ? 'Under pressure' : pressure >= 15 ? 'Stirring' : 'Quiet';
}

/** A 0-100 whole percent from a 0-100 value, or from a 0-1 fraction when `scale` is 'fraction'. Null when not a number. */
export function progressPercent(value: number | null | undefined, scale: 'percent' | 'fraction' = 'percent'): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value)) return null;
	return Math.max(0, Math.min(100, Math.round(scale === 'fraction' ? value * 100 : value)));
}

/** A raw record id (uuid, or a prefixed key such as faction_ab12cd) rather than a name someone would read. */
export function looksLikeRecordId(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value) || (!/\s/.test(value) && /_/.test(value) && value === value.toLowerCase());
}

/**
 * Member ids resolved to the characters handed in, in member order and without repeats. An id that matches no
 * character is kept under `fallbackName(id)` when that returns a name, and dropped otherwise, so a view that passes
 * only the characters it may show never lists anyone else.
 */
export function resolvePeople(
	memberIds: readonly string[] | null | undefined,
	characters: readonly FactionPerson[],
	fallbackName?: (id: string) => string | null | undefined,
): FactionPerson[] {
	const byId = new Map(characters.map(character => [character.id, character]));
	const byName = new Map(characters.map(character => [character.name.trim().toLowerCase(), character]));
	const seen = new Set<string>();
	const people: FactionPerson[] = [];
	for (const id of memberIds ?? []) {
		if (typeof id !== 'string' || !id.trim()) continue;
		const fallback = fallbackName?.(id)?.trim() ?? '';
		const character = byId.get(id) ?? byName.get(id.trim().toLowerCase()) ?? (fallback ? byName.get(fallback.toLowerCase()) : undefined);
		const person = character ? { id: character.id, name: character.name, portrait: character.portrait ?? null } : fallback ? { id, name: fallback, portrait: null } : null;
		if (!person || seen.has(person.id)) continue;
		seen.add(person.id);
		people.push(person);
	}
	return people;
}
