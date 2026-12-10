import { describe, expect, it } from 'vitest';
import {
	CAP_DIALOGUE_FLOOR_EXCHANGES,
	CAP_DIALOGUE_STEP_EXCHANGES,
	CONTEXT_DROP_ORDER,
	DEFAULT_TURN_INPUT_TOKEN_CAP,
	capDialogue,
	contextBlocksToDrop,
	defaultCharsPerToken,
	dialogueBudgetChars,
	turnInputTokenCap,
} from './inputCap';

type Message = { role: 'user' | 'assistant'; content: string; id: string };

/** A window of `count` exchanges, 100 characters of action and 900 of narration each. */
function dialogueWindow(count: number): Message[] {
	return Array.from({ length: count }, (_, index) => [
		{ role: 'user' as const, content: 'a'.repeat(100), id: `u${index}` },
		{ role: 'assistant' as const, content: 'n'.repeat(900), id: `n${index}` },
	]).flat();
}

describe('turnInputTokenCap', () => {
	it('defaults to 80,000, reads the environment, and lets 0 turn the cap off', () => {
		expect(turnInputTokenCap({})).toBe(DEFAULT_TURN_INPUT_TOKEN_CAP);
		expect(DEFAULT_TURN_INPUT_TOKEN_CAP).toBe(80_000);
		expect(turnInputTokenCap({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '80000' })).toBe(80_000);
		expect(turnInputTokenCap({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '0' })).toBe(0);
		// A narrator with a cheap automatic cache gets room for a whole chapter window; a set value still wins.
		expect(turnInputTokenCap({}, 'google/gemini-4-argon')).toBe(110_000);
		expect(turnInputTokenCap({}, 'claude-opus-5-5')).toBe(80_000);
		expect(turnInputTokenCap({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '60000' }, 'google/gemini-4-argon')).toBe(60_000);
		expect(turnInputTokenCap({ MTHERIOS_TURN_INPUT_TOKEN_CAP: 'lots' })).toBe(DEFAULT_TURN_INPUT_TOKEN_CAP);
		expect(turnInputTokenCap({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '-5' })).toBe(DEFAULT_TURN_INPUT_TOKEN_CAP);
	});

	it('assumes fewer characters per token for Claude models than for others', () => {
		expect(defaultCharsPerToken('claude-opus-5-5')).toBeLessThan(defaultCharsPerToken('google/gemini-4-neon'));
		expect(defaultCharsPerToken(null)).toBe(defaultCharsPerToken('google/gemini-4-neon'));
	});
});

describe('dialogueBudgetChars', () => {
	it('keeps a share of the room for the turn context, between its floor and its ceiling', () => {
		expect(dialogueBudgetChars(100_000)).toBe(100_000 - 36_000);
		expect(dialogueBudgetChars(50_000)).toBe(50_000 - 22_500);
		expect(dialogueBudgetChars(20_000)).toBe(20_000 - 16_000);
		expect(dialogueBudgetChars(5_000)).toBeLessThan(0);
	});
});

describe('capDialogue', () => {
	it('sends the whole window when it fits', () => {
		const messages = dialogueWindow(12);
		expect(capDialogue(messages, 12_000)).toEqual({ messages, exchangesDropped: 0 });
	});

	it('drops the oldest exchanges in whole steps and starts on a player message', () => {
		const result = capDialogue(dialogueWindow(12), 7_500);
		expect(result.exchangesDropped).toBe(8);
		expect(result.exchangesDropped % CAP_DIALOGUE_STEP_EXCHANGES).toBe(0);
		expect(result.messages[0]).toMatchObject({ role: 'user', id: 'u8' });
		expect(result.messages.at(-1)).toMatchObject({ id: 'n11' });
	});

	it('keeps the start still while the window grows, so one turn is a prefix of the next', () => {
		const budget = 9_500;
		const starts = [10, 11, 12, 13, 14, 15, 16, 17].map(count => capDialogue(dialogueWindow(count), budget).messages[0].id);
		// Nine exchanges fit; the start moves once every four turns, never on consecutive turns.
		expect(starts).toEqual(['u4', 'u4', 'u4', 'u4', 'u8', 'u8', 'u8', 'u8']);
	});

	it('never goes below the floor, even when the floor is over the budget', () => {
		for (const count of [5, 8, 9, 13, 20]) {
			const result = capDialogue(dialogueWindow(count), 0);
			const kept = result.messages.filter(message => message.role === 'user').length;
			expect(kept).toBeGreaterThanOrEqual(Math.min(count, CAP_DIALOGUE_FLOOR_EXCHANGES));
			expect(kept).toBeLessThan(CAP_DIALOGUE_FLOOR_EXCHANGES + CAP_DIALOGUE_STEP_EXCHANGES);
			expect(result.exchangesDropped + kept).toBe(count);
		}
	});

	it('leaves a window of at most the floor alone', () => {
		const messages = dialogueWindow(CAP_DIALOGUE_FLOOR_EXCHANGES);
		expect(capDialogue(messages, 10)).toEqual({ messages, exchangesDropped: 0 });
	});

	it('keeps narration that precedes the first player message with the exchanges it drops or keeps', () => {
		const opening: Message = { role: 'assistant', content: 'o'.repeat(900), id: 'opening' };
		const kept = capDialogue([opening, ...dialogueWindow(3)], 100_000);
		expect(kept.messages[0].id).toBe('opening');
		const cut = capDialogue([opening, ...dialogueWindow(12)], 7_500);
		expect(cut.messages[0]).toMatchObject({ role: 'user', id: 'u8' });
	});
});

describe('contextBlocksToDrop', () => {
	const blocks = [
		{ id: 'timelineBrief' as const, chars: 3_000 },
		{ id: 'wiki' as const, chars: 2_000 },
		{ id: 'factionCanon' as const, chars: 3_000 },
		{ id: 'sceneContinuity' as const, chars: 4_000 },
		{ id: 'agreements' as const, chars: 0 },
	];

	it('drops nothing when the context fits', () => {
		expect(contextBlocksToDrop(blocks, 20_000, 20_000)).toEqual([]);
	});

	it('drops in the listed order, wiki first and scene continuity last, and stops as soon as it fits', () => {
		expect(contextBlocksToDrop(blocks, 20_000, 19_000)).toEqual(['wiki']);
		expect(contextBlocksToDrop(blocks, 20_000, 14_000)).toEqual(['wiki', 'factionCanon', 'timelineBrief']);
		expect(contextBlocksToDrop(blocks, 20_000, 0)).toEqual(['wiki', 'factionCanon', 'timelineBrief', 'sceneContinuity']);
	});

	it('never lists retrieved memory as droppable', () => {
		expect(CONTEXT_DROP_ORDER).not.toContain('retrievedMemory');
	});

	it('skips a block that is empty this turn', () => {
		expect(contextBlocksToDrop(blocks, 20_000, 0)).not.toContain('agreements');
	});
});
