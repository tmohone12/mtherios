import { describe, expect, it } from 'vitest';
import { playerProblem, playerProblemLine } from './playerProblem';

describe('playerProblem', () => {
	it('turns a known machine code into one sentence and one next step', () => {
		expect(playerProblem('context_budget_exhausted')).toEqual({
			sentence: 'This turn stopped because the story was too long for the narrator to hold at once.',
			next: 'Try a shorter action. If it happens again, ask the person running the game.',
		});
	});

	it('hides an unknown machine code behind plain wording', () => {
		const problem = playerProblem('provider_timeout');
		expect(problem?.sentence).toBe('Something went wrong, and the story could not continue.');
		expect(problem?.next).toContain('Try again');
		expect(playerProblemLine('provider_timeout')).not.toContain('provider_timeout');
	});

	it('leaves an ordinary sentence alone', () => {
		expect(playerProblem('The sample could not be opened.')).toBeNull();
		expect(playerProblemLine('The sample could not be opened.')).toBe('The sample could not be opened.');
	});
});
