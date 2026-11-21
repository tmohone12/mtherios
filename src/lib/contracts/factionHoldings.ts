import { z } from 'zod';

/**
 * Faction holdings: what a power actually commands, counted rather than scored. Soldiers, ships and gold are
 * stated quantities; influence is how far the faction's word carries; assets are named things that matter on their
 * own (a dragon, an ancestral sword, a fortress). They live in `faction_resources` rows, so project costs,
 * reservations and the GM's commitment checks keep working: a holding row is `kind` soldiers|ships|gold|influence,
 * an asset row is `kind` asset, and both carry `metadata.holding = true`.
 *
 * The old model kept five 0-100 scores (military, wealth, influence, information, morale). Those rows are
 * "legacy scores": read only while a faction has no holdings, and retired when its holdings are first saved.
 */

export const FACTION_HOLDING_KINDS = ['soldiers', 'ships', 'gold', 'influence'] as const;
export type FactionHoldingKind = (typeof FACTION_HOLDING_KINDS)[number];
export const LEGACY_SCORE_KINDS = ['military', 'wealth', 'influence', 'information', 'morale'] as const;

/** How far a faction's word carries. Stored as the row amount so it sorts, labelled everywhere it is shown. */
export const INFLUENCE_TIERS = [
	{ tier: 0, key: 'none', label: 'None', hint: 'No one outside its own walls listens.' },
	{ tier: 1, key: 'local', label: 'Local', hint: 'A town, a valley, a guild hall.' },
	{ tier: 2, key: 'regional', label: 'Regional', hint: 'A region or a great city.' },
	{ tier: 3, key: 'realm', label: 'Realm', hint: 'Heard across a whole kingdom.' },
	{ tier: 4, key: 'continental', label: 'Continental', hint: 'Courts across a continent weigh its word.' },
	{ tier: 5, key: 'world', label: 'World', hint: 'Shapes events across the known world.' },
] as const;
export type InfluenceTierKey = (typeof INFLUENCE_TIERS)[number]['key'];
export const influenceTierKeySchema = z.enum(INFLUENCE_TIERS.map((tier) => tier.key) as [InfluenceTierKey, ...InfluenceTierKey[]]);

export const DEFAULT_GOLD_UNIT = 'gold';
const MAX_QUANTITY = 1e15;

const note = z.string().trim().max(300);
const quantity = z.number().finite().min(0).max(MAX_QUANTITY);
export const factionQuantityHoldingSchema = z.object({ amount: quantity.nullable(), note: note.optional().default('') }).strict();
export const factionGoldHoldingSchema = z.object({ amount: quantity.nullable(), unit: z.string().trim().max(40).optional().default(DEFAULT_GOLD_UNIT), note: note.optional().default('') }).strict();
export const factionInfluenceHoldingSchema = z.object({ tier: z.number().int().min(0).max(5).nullable(), note: note.optional().default('') }).strict();
export const factionAssetSchema = z.object({
	id: z.string().trim().min(1).max(200).optional(),
	name: z.string().trim().min(1).max(160),
	amount: quantity.nullable().optional().default(null),
	note: note.optional().default(''),
}).strict();

/**
 * `world.faction.holdings.save`. Omitted fields keep their saved value; `null` clears a holding; `assets` replaces
 * the asset list when present (`[]` clears it).
 */
export const factionHoldingsSaveArgsSchema = z.object({
	factionId: z.string().min(1).max(200),
	expectedVersion: z.number().int().positive(),
	soldiers: factionQuantityHoldingSchema.nullable().optional(),
	ships: factionQuantityHoldingSchema.nullable().optional(),
	gold: factionGoldHoldingSchema.nullable().optional(),
	influence: factionInfluenceHoldingSchema.nullable().optional(),
	assets: z.array(factionAssetSchema).max(40).optional(),
}).strict();
export type FactionHoldingsSaveArgs = z.infer<typeof factionHoldingsSaveArgsSchema>;

export type FactionQuantityHolding = { id: string; amount: number | null; note: string };
export type FactionHoldings = {
	soldiers: FactionQuantityHolding | null;
	ships: FactionQuantityHolding | null;
	gold: (FactionQuantityHolding & { unit: string }) | null;
	influence: { id: string; tier: number | null; note: string } | null;
	assets: Array<FactionQuantityHolding & { name: string }>;
	/** Old 0-100 scores, shown only while the faction has no holdings. */
	legacyScores: Partial<Record<(typeof LEGACY_SCORE_KINDS)[number], number>>;
};

export type FactionResourceLike = {
	id: string;
	kind: string;
	name: string;
	amount: number | null;
	status: string;
	visibility?: string;
	metadata?: unknown;
};

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** A seeded or extracted 0-100 capacity score rather than a counted holding. */
export function isLegacyScoreRow(row: FactionResourceLike): boolean {
	if (record(row.metadata).holding === true) return false;
	if (!(LEGACY_SCORE_KINDS as readonly string[]).includes(row.kind)) return false;
	const amount = finite(row.amount);
	return amount !== null && amount >= 0 && amount <= 100
		&& (record(row.metadata).scale !== undefined || row.name === row.kind || /capacity$/i.test(row.name));
}

export function holdingRowId(factionId: string, kind: FactionHoldingKind): string {
	return `${factionId}_holding_${kind}`;
}

export function influenceTierLabel(tier: number | null | undefined): string {
	return INFLUENCE_TIERS.find((entry) => entry.tier === tier)?.label ?? 'Unknown';
}

export function influenceTierFromKey(key: string | null | undefined): number | null {
	return INFLUENCE_TIERS.find((entry) => entry.key === key)?.tier ?? null;
}

/** Reads one faction's holdings from its resource rows; retired rows are history, not holdings. */
export function readFactionHoldings(rows: FactionResourceLike[]): FactionHoldings {
	const live = rows.filter((row) => row.status !== 'retired');
	const holdings: FactionHoldings = { soldiers: null, ships: null, gold: null, influence: null, assets: [], legacyScores: {} };
	for (const row of live) {
		const metadata = record(row.metadata);
		if (isLegacyScoreRow(row)) {
			holdings.legacyScores[row.kind as (typeof LEGACY_SCORE_KINDS)[number]] = finite(row.amount)!;
			continue;
		}
		const base = { id: row.id, amount: finite(row.amount), note: text(metadata.note) };
		if (row.kind === 'soldiers' && !holdings.soldiers) holdings.soldiers = base;
		else if (row.kind === 'ships' && !holdings.ships) holdings.ships = base;
		else if (row.kind === 'gold' && !holdings.gold) holdings.gold = { ...base, unit: text(metadata.unit) || DEFAULT_GOLD_UNIT };
		else if (row.kind === 'influence' && metadata.holding === true && !holdings.influence) holdings.influence = { id: row.id, tier: finite(row.amount), note: text(metadata.note) };
		else if (row.status === 'available' || row.kind === 'asset') holdings.assets.push({ ...base, name: row.name || row.kind });
	}
	holdings.assets.sort((left, right) => left.name.localeCompare(right.name));
	return holdings;
}

export function hasCountedHoldings(holdings: FactionHoldings): boolean {
	return Boolean(holdings.soldiers || holdings.ships || holdings.gold || holdings.influence);
}

/** 20000 -> "20,000"; 2500000 -> "2.5 million". Large round numbers read better in prose than in digits. */
export function formatQuantity(value: number): string {
	const abs = Math.abs(value);
	if (abs >= 1e9 && abs % 1e8 === 0) return `${trimZero(value / 1e9)} billion`;
	if (abs >= 1e6 && abs % 1e5 === 0) return `${trimZero(value / 1e6)} million`;
	return Math.round(value).toLocaleString('en-US');
}

/**
 * Reads what an author types for a count: "20000", "20,000", "20k", "2.5m", "2.5 million", "1 billion".
 * Blank is null (not recorded); anything else unreadable is NaN.
 */
export function parseQuantity(input: string): number | null {
	const value = input.trim().toLowerCase().replace(/[,_\s]+(?=\d)/g, '').replace(/,/g, '');
	if (!value) return null;
	const match = value.match(/^(\d+(?:\.\d+)?)\s*(k|thousand|m|mil|million|b|bn|billion)?$/);
	if (!match) return Number.NaN;
	const scale = { k: 1e3, thousand: 1e3, m: 1e6, mil: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }[match[2] ?? ''] ?? 1;
	const parsed = Math.round(Number(match[1]) * scale);
	return Number.isFinite(parsed) && parsed <= MAX_QUANTITY ? parsed : Number.NaN;
}

function trimZero(value: number): string {
	return value.toFixed(1).replace(/\.0$/, '');
}

function withNote(value: string, holdingNote: string): string {
	return holdingNote ? `${value} (${holdingNote})` : value;
}

/** One line for prompts and lists: "20,000 soldiers; 140 ships; 2 million gold dragons; influence realm; assets: …". */
export function formatFactionHoldings(holdings: FactionHoldings, options: { notes?: boolean; assetLimit?: number } = {}): string {
	const notes = options.notes ?? true;
	const parts: string[] = [];
	const quantity = (holding: FactionQuantityHolding | null, noun: string) => {
		if (!holding) return;
		const value = holding.amount === null ? `${noun} unknown` : `${formatQuantity(holding.amount)} ${noun}`;
		parts.push(notes ? withNote(value, holding.note) : value);
	};
	quantity(holdings.soldiers, 'soldiers');
	quantity(holdings.ships, 'ships');
	if (holdings.gold) quantity(holdings.gold, holdings.gold.unit || DEFAULT_GOLD_UNIT);
	if (holdings.influence) {
		const value = holdings.influence.tier === 0 ? 'no influence' : `influence ${influenceTierLabel(holdings.influence.tier).toLowerCase()}`;
		parts.push(notes ? withNote(value, holdings.influence.note) : value);
	}
	const assets = holdings.assets.slice(0, options.assetLimit ?? 8).map((asset) => {
		const value = asset.amount !== null && asset.amount !== 1 ? `${formatQuantity(asset.amount)} ${asset.name}` : asset.name;
		return notes ? withNote(value, asset.note) : value;
	});
	if (assets.length) parts.push(`assets: ${assets.join(', ')}`);
	return parts.join('; ');
}

/**
 * A 0-100 figure for sorting factions by strength only. Counts are log-scaled (100,000 soldiers, 1,000 ships,
 * 10 million gold and World influence each reach the top); it is never shown or sent as a rating.
 */
export function holdingStrengthScore(holdings: FactionHoldings): number {
	const scaled = (value: number | null | undefined, top: number) => value && value > 0 ? Math.min(1, Math.log10(value + 1) / Math.log10(top + 1)) : 0;
	const parts = [
		scaled(holdings.soldiers?.amount, 100_000),
		scaled(holdings.ships?.amount, 1_000),
		scaled(holdings.gold?.amount, 10_000_000),
		(holdings.influence?.tier ?? 0) / 5,
	];
	return Math.round(parts.reduce((sum, value) => sum + value, 0) / parts.length * 100);
}

/** Short list-row summary: "20,000 soldiers · 140 ships · Realm influence". */
export function summarizeFactionHoldings(holdings: FactionHoldings): string {
	const parts: string[] = [];
	if (holdings.soldiers?.amount != null) parts.push(`${formatQuantity(holdings.soldiers.amount)} soldiers`);
	if (holdings.ships?.amount != null) parts.push(`${formatQuantity(holdings.ships.amount)} ships`);
	if (holdings.gold?.amount != null) parts.push(`${formatQuantity(holdings.gold.amount)} ${holdings.gold.unit}`);
	if (holdings.influence?.tier != null) parts.push(holdings.influence.tier === 0 ? 'No influence' : `${influenceTierLabel(holdings.influence.tier)} influence`);
	return parts.join(' · ');
}
