/**
 * Dice Rolling Utility — Mtherios
 *
 * Full D&D dice notation parser and roller.
 * Supports: NdS+M, advantage/disadvantage, DC checks, critical hits.
 */

export interface DiceNotation {
	count: number;
	sides: number;
	modifier: number;
	advantage: boolean;
	disadvantage: boolean;
}

export interface DiceResult {
	notation: string;
	rolls: number[];
	natural: number;
	total: number;
	modifier: number;
	sides: number;
	advantage: boolean;
	disadvantage: boolean;
	discardedRoll?: number;
}

export interface RollCheckResult extends DiceResult {
	dc: number;
	success: boolean;
	ability: string;
	description: string;
	critical: 'success' | 'failure' | null;
}

/**
 * Parse dice notation string into structured form.
 * Supports: 1d20, 2d6+3, 1d20-2, 1d20 advantage, 1d20+5 dis
 */
function validateDice(dice: DiceNotation): DiceNotation {
	if (!Number.isSafeInteger(dice.count) || dice.count < 1 || dice.count > 1000
		|| !Number.isSafeInteger(dice.sides) || dice.sides < 1
		|| !Number.isSafeInteger(dice.modifier)
		|| !Number.isSafeInteger(dice.count * dice.sides + Math.abs(dice.modifier))) {
		throw new Error('Invalid dice notation: use 1–1000 dice with positive sides and safe integer totals.');
	}
	const advantage = Boolean(dice.advantage && !dice.disadvantage);
	const disadvantage = Boolean(dice.disadvantage && !dice.advantage);
	if ((advantage || disadvantage) && dice.count !== 1) throw new Error('Advantage and disadvantage require a single die.');
	return { ...dice, advantage, disadvantage };
}

export function parseDice(notation: string): DiceNotation {
	const cleaned = notation.trim().toLowerCase();
	const advantage = /\b(advantage|adv)\b/.test(cleaned);
	const disadvantage = /\b(disadvantage|dis)\b/.test(cleaned);
	const diceStr = cleaned.replace(/\b(advantage|adv|disadvantage|dis)\b/g, '').trim();

	const match = diceStr.match(/^(\d+)?d(\d+)([+-]\d+)?$/);
	if (!match) throw new Error(`Invalid dice notation: ${notation}`);

	return validateDice({
		count: parseInt(match[1] || '1'),
		sides: parseInt(match[2]),
		modifier: parseInt(match[3] || '0'),
		advantage,
		disadvantage,
	});
}

/**
 * Roll dice and return the result.
 */
export function rollDice(notation: string | DiceNotation): DiceResult {
	const dice = typeof notation === 'string' ? parseDice(notation) : validateDice(notation);
	const notationStr = typeof notation === 'string'
		? notation.trim()
		: `${dice.count}d${dice.sides}${dice.modifier ? (dice.modifier > 0 ? '+' : '') + dice.modifier : ''}`;

	if (dice.advantage || dice.disadvantage) {
		const roll1 = Math.floor(Math.random() * dice.sides) + 1;
		const roll2 = Math.floor(Math.random() * dice.sides) + 1;
		const natural = dice.advantage ? Math.max(roll1, roll2) : Math.min(roll1, roll2);
		const discarded = dice.advantage ? Math.min(roll1, roll2) : Math.max(roll1, roll2);

		return {
			notation: notationStr,
			rolls: [roll1, roll2],
			natural,
			total: natural + dice.modifier,
			modifier: dice.modifier,
			sides: dice.sides,
			advantage: dice.advantage,
			disadvantage: dice.disadvantage,
			discardedRoll: discarded,
		};
	}

	const rolls = Array.from({ length: dice.count }, () =>
		Math.floor(Math.random() * dice.sides) + 1
	);
	const natural = rolls.reduce((a, b) => a + b, 0);

	return {
		notation: notationStr,
		rolls,
		natural,
		total: natural + dice.modifier,
		modifier: dice.modifier,
		sides: dice.sides,
		advantage: false,
		disadvantage: false,
	};
}

/**
 * Roll a check against a DC.
 */
export function rollCheck(notation: string, dc: number, ability = '', description = ''): RollCheckResult {
	if (!Number.isSafeInteger(dc) || dc < 0) throw new Error('Invalid check difficulty: use a nonnegative integer.');
	const result = rollDice(notation);
	const critical = result.sides === 20 && (result.rolls.length === 1 || result.advantage || result.disadvantage)
		? (result.natural === 20 ? 'success' : result.natural === 1 ? 'failure' : null)
		: null;

	return {
		...result,
		dc,
		success: critical === 'success' ? true : critical === 'failure' ? false : result.total >= dc,
		ability,
		description,
		critical,
	};
}

/**
 * Format a roll result as a human-readable string (for system entries / context).
 */
export function formatRollText(result: DiceResult): string {
	let str = `${result.notation} = ${result.total}`;
	if (result.modifier !== 0) {
		str += ` (${result.natural}${result.modifier > 0 ? '+' : ''}${result.modifier})`;
	}
	if (result.advantage) str += ' [ADV]';
	if (result.disadvantage) str += ' [DIS]';
	return str;
}

/**
 * Encode a check result as an inline marker for narrative embedding.
 * Format: {{dice:notation|natural|total|dc|success|ability|description|crit}}
 */
export function encodeDiceMarker(result: RollCheckResult): string {
	const crit = result.critical ? `|crit-${result.critical}` : '';
	return `{{dice:${result.notation}|${result.natural}|${result.total}|${result.dc}|${result.success ? 'pass' : 'fail'}|${result.ability}|${result.description}${crit}}}`;
}

/**
 * Parse AI roll request markers from narrative text.
 * AI format: {{roll:DICE:DC:ABILITY:DESCRIPTION}}
 * Returns the first marker found, splitting the text around it.
 */
export function parseRollMarker(text: string): {
	preText: string;
	marker: { notation: string; dc: number; ability: string; description: string } | null;
	postText: string;
} {
	const match = text.match(/\{\{roll:([^:]+):\s*(?:DC\s*)?(\d+)\s*:([^:]*):([^}]*)\}\}/i);
	if (!match) return { preText: text, marker: null, postText: '' };

	const idx = match.index!;
	return {
		preText: text.slice(0, idx).trimEnd(),
		marker: {
			notation: match[1].trim(),
			dc: parseInt(match[2]),
			ability: match[3].trim(),
			description: match[4].trim(),
		},
		postText: text.slice(idx + match[0].length).trimStart(),
	};
}

// ── Decision checks ─────────────────────────────────────────────────────────
// A skill check names what is attempted and how hard the scene makes it; the server weighs the
// odds of each outcome tier (with the Decisions model when configured) and draws one.

export const CHECK_TIERS = ['success', 'success_cost', 'failure', 'failure_complication'] as const;
export type CheckTier = typeof CHECK_TIERS[number];
export const CHECK_DIFFICULTIES = ['easy', 'moderate', 'hard', 'very hard'] as const;
export type CheckDifficulty = typeof CHECK_DIFFICULTIES[number];
export type CheckOdds = Record<CheckTier, number>;
export const CHECK_TIER_LABELS: Readonly<Record<CheckTier, string>> = Object.freeze({
	success: 'Success',
	success_cost: 'Success at a cost',
	failure: 'Failure',
	failure_complication: 'Failure with a complication',
});

/**
 * Parse a GM check request: {{check:ABILITY:DIFFICULTY:DESCRIPTION}}. An unknown or missing
 * difficulty reads as moderate. Returns the first marker found, splitting the text around it.
 */
export function parseCheckMarker(text: string): {
	preText: string;
	marker: { ability: string; difficulty: CheckDifficulty; description: string } | null;
	postText: string;
} {
	const match = text.match(/\{\{check:([^:}]*):([^:}]*):([^}]*)\}\}/i);
	if (!match) return { preText: text, marker: null, postText: '' };
	const difficulty = match[2].trim().toLowerCase().replace(/[\s_-]+/g, ' ');
	const idx = match.index!;
	return {
		preText: text.slice(0, idx).trimEnd(),
		marker: {
			ability: match[1].trim(),
			difficulty: (CHECK_DIFFICULTIES as readonly string[]).includes(difficulty) ? difficulty as CheckDifficulty : 'moderate',
			description: match[3].trim(),
		},
		postText: text.slice(idx + match[0].length).trimStart(),
	};
}

/** Odds normalized to sum to 1, with every tier kept possible; null when the input carries no usable weight. */
export function normalizeCheckOdds(weights: Partial<Record<CheckTier, number>>, floor = 0.03): CheckOdds | null {
	const raw = CHECK_TIERS.map(tier => { const value = weights[tier]; return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0; });
	const total = raw.reduce((sum, value) => sum + value, 0);
	if (total <= 0) return null;
	const floored = raw.map(value => Math.max(floor, value / total));
	const flooredTotal = floored.reduce((sum, value) => sum + value, 0);
	return Object.fromEntries(CHECK_TIERS.map((tier, index) => [tier, floored[index] / flooredTotal])) as CheckOdds;
}

/** Draw a tier from the odds; `random` is a number in [0, 1). */
export function drawCheckTier(odds: CheckOdds, random = Math.random()): CheckTier {
	let cumulative = 0;
	for (const tier of CHECK_TIERS) {
		cumulative += odds[tier];
		if (random < cumulative) return tier;
	}
	return CHECK_TIERS[CHECK_TIERS.length - 1];
}

const FALLBACK_DC: Readonly<Record<CheckDifficulty, number>> = Object.freeze({ easy: 8, moderate: 12, hard: 16, 'very hard': 20 });
/**
 * The tier a d20 check gives when no Decisions model weighs the odds: meeting the difficulty
 * succeeds, missing by up to 3 succeeds at a cost, a natural 1 or missing by more than 8 fails
 * with a complication.
 */
export function checkTierFromRoll(result: Pick<DiceResult, 'natural' | 'total' | 'sides'>, difficulty: CheckDifficulty): { tier: CheckTier; dc: number } {
	const dc = FALLBACK_DC[difficulty];
	const natural20 = result.sides === 20 && result.natural === 20;
	const natural1 = result.sides === 20 && result.natural === 1;
	const tier: CheckTier = natural20 || (!natural1 && result.total >= dc) ? 'success'
		: !natural1 && result.total >= dc - 3 ? 'success_cost'
			: natural1 || result.total < dc - 8 ? 'failure_complication' : 'failure';
	return { tier, dc };
}

/**
 * Encode a check outcome as an inline narrative marker.
 * Format: {{odds:ability|description|tier|success,cost,failure,complication percentages|source}}
 * where source is "decisions" (weighed odds) or "d20:<natural>+<modifier>=<total> vs <dc>" (fallback).
 */
export function encodeOddsMarker(input: { ability: string; description: string; tier: CheckTier; odds: CheckOdds | null; source: string }): string {
	const clean = (value: string) => value.replace(/[|{}]/g, ' ').replace(/\s+/g, ' ').trim();
	const percentages = input.odds ? CHECK_TIERS.map(tier => Math.round(input.odds![tier] * 100)).join(',') : '';
	return `{{odds:${clean(input.ability)}|${clean(input.description)}|${input.tier}|${percentages}|${clean(input.source)}}}`;
}

export const ODDS_MARKER_PATTERN = /\{\{odds:([^|}]*)\|([^|}]*)\|(success|success_cost|failure|failure_complication)\|([\d,]*)\|([^|}]*)\}\}/;

/**
 * Parse a player /roll command.
 * Supports: /roll 1d20, /roll 2d6+3, /roll 1d20 advantage
 */
export function parseRollCommand(input: string): DiceNotation | null {
	const match = input.match(/^\/roll\s+(.+)$/i);
	if (!match) return null;
	try {
		return parseDice(match[1]);
	} catch {
		return null;
	}
}
