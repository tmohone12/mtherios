import { z } from 'zod';

/**
 * Per-faction standing of the player character: how a faction's people currently treat the
 * player, as a five-step tier with the reason and source behind the latest change. Stored on
 * `factions.metadata.playerStanding` (the normalized faction row stays authoritative), changed by
 * the Game Master's `faction_standing` entries or by the author through
 * `world.faction.standing.save`. It is perception and policy, not objective truth, and it is
 * separate from the single fallible public reputation string on the story.
 */
export const FACTION_STANDING_TIERS = [-2, -1, 0, 1, 2] as const;
export type FactionStandingTier = (typeof FACTION_STANDING_TIERS)[number];

export const FACTION_STANDING_LABELS: Readonly<Record<FactionStandingTier, string>> = Object.freeze({
	[-2]: 'hostile',
	[-1]: 'wary',
	[0]: 'neutral',
	[1]: 'friendly',
	[2]: 'allied',
});

/** Keep the newest changes only; the story events and transcript remain the full record. */
export const FACTION_STANDING_HISTORY_LIMIT = 12;

export const factionStandingTierSchema = z.union([z.literal(-2), z.literal(-1), z.literal(0), z.literal(1), z.literal(2)]);

export const factionStandingChangeSchema = z.object({
	tier: factionStandingTierSchema,
	previousTier: factionStandingTierSchema.nullable().default(null),
	reason: z.string().trim().min(1).max(400),
	turn: z.number().int().min(0),
	at: z.string(),
	by: z.enum(['gm', 'classifier', 'author']),
	entryId: z.string().nullable().default(null),
}).strict();
export type FactionStandingChange = z.infer<typeof factionStandingChangeSchema>;

export const factionStandingSchema = z.object({
	tier: factionStandingTierSchema,
	reason: z.string().trim().max(400).default(''),
	updatedTurn: z.number().int().min(0).default(0),
	updatedAt: z.string().nullable().default(null),
	history: z.array(factionStandingChangeSchema).max(FACTION_STANDING_HISTORY_LIMIT).default([]),
}).strict();
export type FactionStanding = z.infer<typeof factionStandingSchema>;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function factionStandingLabel(tier: number): string {
	return FACTION_STANDING_LABELS[clampStandingTier(tier)];
}

export function clampStandingTier(value: number): FactionStandingTier {
	const tier = Math.max(-2, Math.min(2, Math.round(Number.isFinite(value) ? value : 0)));
	return tier as FactionStandingTier;
}

/** The faction's saved standing, or null when none has ever been recorded. Malformed data reads as none. */
export function readFactionStanding(metadata: unknown): FactionStanding | null {
	const parsed = factionStandingSchema.safeParse(asRecord(metadata).playerStanding);
	return parsed.success ? parsed.data : null;
}

/**
 * The next standing after a change. An automatic change moves one step from the current tier
 * (a missing standing counts as neutral); an author change sets the tier outright. Returns null
 * when nothing would change, so callers skip the write.
 */
export function shiftFactionStanding(current: FactionStanding | null, change: {
	delta?: number;
	tier?: number;
	reason: string;
	turn: number;
	at: string;
	by: 'gm' | 'classifier' | 'author';
	entryId?: string | null;
}): FactionStanding | null {
	const previousTier = current ? current.tier : null;
	const base = previousTier ?? 0;
	const nextTier = change.tier != null ? clampStandingTier(change.tier) : clampStandingTier(base + Math.sign(change.delta ?? 0));
	const reason = change.reason.replace(/\s+/g, ' ').trim().slice(0, 400);
	if (nextTier === previousTier && (!reason || reason === current?.reason)) return null;
	const entry: FactionStandingChange = { tier: nextTier, previousTier, reason, turn: change.turn, at: change.at, by: change.by, entryId: change.entryId ?? null };
	return {
		tier: nextTier,
		reason,
		updatedTurn: change.turn,
		updatedAt: change.at,
		history: [...(current?.history ?? []), entry].slice(-FACTION_STANDING_HISTORY_LIMIT),
	};
}

/** One line for prompts: `House Stark: wary (sheltered a deserter, turn 12)`. */
export function renderFactionStandingLine(name: string, standing: FactionStanding): string {
	const reason = standing.reason ? ` (${standing.reason}${standing.updatedTurn ? `, turn ${standing.updatedTurn}` : ''})` : '';
	return `${name}: ${factionStandingLabel(standing.tier)}${reason}`;
}
