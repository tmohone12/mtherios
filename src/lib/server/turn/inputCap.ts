/**
 * The cap on what one narrator request sends, and the order in which a request over the cap is shortened.
 *
 * The cap is set in the provider's input tokens (what is billed). Providers count differently: on the same text
 * Claude models report about 2.6 characters per token and Gemini about 4 (The Black Walls, 2026-11-23), so the
 * cap is converted to characters with the ratio measured on the model's own recent narrator calls and every
 * budget below is in characters.
 *
 * What is never shortened: the narrator instructions, the canon timeline and settled campaign facts (the cached
 * prefix), the player's current state, the scene, the cards of the characters in it, due events, player
 * corrections and retrieved memory (at most 2,400 tokens; it is the only way an old passage reaches the narrator,
 * and the cap left it out of 127 of 300 turns of The Black Walls, 2026-12-01 to 12-03). When those alone pass the cap the request goes out over it and the receipt says by how much.
 *
 * What is shortened, in this order:
 *   1. The oldest dialogue of the chapter window, in steps of `CAP_DIALOGUE_STEP_EXCHANGES` exchanges and never
 *      below the last `CAP_DIALOGUE_FLOOR_EXCHANGES`. A step keeps the window's start fixed for several turns, so
 *      the provider's cache of the dialogue is rewritten once per step instead of on every turn.
 *   2. Whole optional blocks of the turn's own context, lowest `CONTEXT_DROP_ORDER` first.
 */

/**
 * 80,000 since 2026-12-08 (65,000 before). With reference pages sent once (contextCarry.ts) the dialogue also holds
 * the pages each turn carried, about 3,000 characters a turn, so a 20-turn chapter window ends near 70,000 tokens.
 * At 65,000 the cap cut old dialogue every few turns, and every cut is a full cache miss that costs more than the
 * tokens it saves: nine tenths of a request is now read from cache at about 6% of the input price.
 */
export const DEFAULT_TURN_INPUT_TOKEN_CAP = 80_000;
/**
 * For a narrator whose cache is automatic and cheap to read (Gemini: a cached token costs about 6% of a new one).
 * A 20-turn chapter window on The Dragon Behind the Black Walls grew from 47,000 to 77,000 tokens in eleven turns,
 * about 2,700 a turn, and the 80,000 cap then trimmed it twice in an hour, each trim a request paid in full
 * (2026-12-08). 110,000 lets a whole chapter window through; the chapter reset is then the only cut.
 */
export const CHEAP_CACHE_TURN_INPUT_TOKEN_CAP = 110_000;
export const CAP_DIALOGUE_STEP_EXCHANGES = 4;
export const CAP_DIALOGUE_FLOOR_EXCHANGES = 4;
/** The share of the room left after the fixed text that the turn's own context is promised before dialogue is cut. */
const CONTEXT_SHARE = 0.45;
const CONTEXT_SHARE_MIN_CHARS = 16_000;
const CONTEXT_SHARE_MAX_CHARS = 36_000;

/** Optional context blocks, first dropped first. A block that is not listed is never dropped. */
export const CONTEXT_DROP_ORDER = [
	'wiki',
	'factionCanon',
	'timelineBrief',
	'agreements',
	'presentEntities',
	'threads',
	'openCampaignThreads',
	'beliefLimits',
	'locationLore',
	'sceneContinuity',
] as const;
export type DroppableContextBlock = typeof CONTEXT_DROP_ORDER[number];

export interface TurnInputCapOptions {
	/** The cap in the provider's input tokens. */
	capTokens: number;
	/** Characters per provider token for the narrator model. */
	charsPerToken: number;
	/** Characters the request carries that the prompt builder does not see: the action message and the GM instruction. */
	reservedChars: number;
}

export interface TurnInputCapReport {
	capTokens: number;
	charsPerToken: number;
	capChars: number;
	/** Instructions, timeline and settled facts. */
	fixedChars: number;
	reservedChars: number;
	dialogueChars: number;
	contextChars: number;
	totalChars: number;
	/** Exchanges of this chapter window left out of the dialogue. */
	dialogueExchangesDropped: number;
	/** Optional context blocks left out, in the order they were dropped. */
	contextBlocksDropped: DroppableContextBlock[];
	/** Above zero when the text that is never shortened did not fit under the cap. */
	overCapChars: number;
}

/** `MTHERIOS_TURN_INPUT_TOKEN_CAP` sets the cap; `0` turns it off. Unset or unreadable means the default. */
export function turnInputTokenCap(env: Record<string, string | undefined> = process.env, model?: string | null): number {
	const fallback = /gemini/i.test(model ?? '') ? CHEAP_CACHE_TURN_INPUT_TOKEN_CAP : DEFAULT_TURN_INPUT_TOKEN_CAP;
	const raw = env.MTHERIOS_TURN_INPUT_TOKEN_CAP?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) return fallback;
	return Math.trunc(value);
}

/** Characters per provider token when the model has no logged narrator calls yet. */
export function defaultCharsPerToken(model: string | null | undefined): number {
	return /claude|anthropic/i.test(model ?? '') ? 2.6 : 3.8;
}

/** What the dialogue may take: the room after the fixed text, less the share promised to the turn's context. */
export function dialogueBudgetChars(roomChars: number): number {
	const contextShare = Math.min(CONTEXT_SHARE_MAX_CHARS, Math.max(CONTEXT_SHARE_MIN_CHARS, Math.round(roomChars * CONTEXT_SHARE)));
	return roomChars - contextShare;
}

/**
 * Keeps the newest dialogue that fits `budgetChars`. The kept part starts at an exchange whose index in the window
 * is a multiple of the step, so the start holds still while the window grows by a few turns. An exchange begins at
 * a player message; narration ahead of the first player message belongs to the exchange before it.
 */
export function capDialogue<T extends { role: 'user' | 'assistant'; content: string }>(messages: T[], budgetChars: number): { messages: T[]; exchangesDropped: number } {
	const size = (list: T[]) => list.reduce((sum, message) => sum + message.content.length, 0);
	if (size(messages) <= budgetChars) return { messages, exchangesDropped: 0 };
	const starts = messages.flatMap((message, index) => message.role === 'user' ? [index] : []);
	if (starts.length <= CAP_DIALOGUE_FLOOR_EXCHANGES) return { messages, exchangesDropped: 0 };
	// The floor is also taken at a step, so a window that cannot fit keeps between the floor and one step more.
	const lastAllowed = Math.floor((starts.length - CAP_DIALOGUE_FLOOR_EXCHANGES) / CAP_DIALOGUE_STEP_EXCHANGES) * CAP_DIALOGUE_STEP_EXCHANGES;
	if (lastAllowed <= 0) return { messages, exchangesDropped: 0 };
	let chosen = lastAllowed;
	for (let exchange = CAP_DIALOGUE_STEP_EXCHANGES; exchange < lastAllowed; exchange += CAP_DIALOGUE_STEP_EXCHANGES) {
		if (size(messages.slice(starts[exchange])) <= budgetChars) { chosen = exchange; break; }
	}
	return { messages: messages.slice(starts[chosen]), exchangesDropped: chosen };
}

/** Drops optional blocks, lowest drop order first, until the context fits. Returns the ids dropped, in order. */
export function contextBlocksToDrop(blocks: Array<{ id: DroppableContextBlock; chars: number }>, contextChars: number, budgetChars: number): DroppableContextBlock[] {
	const dropped: DroppableContextBlock[] = [];
	let remaining = contextChars;
	for (const id of CONTEXT_DROP_ORDER) {
		if (remaining <= budgetChars) break;
		const block = blocks.find(candidate => candidate.id === id);
		if (!block || block.chars <= 0) continue;
		dropped.push(id);
		// Blocks are joined by a blank line.
		remaining -= block.chars + 2;
	}
	return dropped;
}
