/**
 * Player-facing wording for a failure. Machine codes stay out of the sentence.
 * The next step is always one plain action.
 */

export type PlayerProblem = {
	sentence: string;
	next: string;
};

const KNOWN: Record<string, PlayerProblem> = {
	context_budget_exhausted: {
		sentence: 'This turn stopped because the story was too long for the narrator to hold at once.',
		next: 'Try a shorter action. If it happens again, ask the person running the game.',
	},
};

const CODE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;

/** Returns plain wording when the raw text contains a machine code. Otherwise null. */
export function playerProblem(raw: string | null | undefined): PlayerProblem | null {
	const text = (raw ?? '').trim();
	if (!text) return null;
	const code = text.match(CODE)?.[0];
	if (!code) return null;
	return KNOWN[code] ?? {
		sentence: 'Something went wrong, and the story could not continue.',
		next: 'Try again. If it happens again, ask the person running the game.',
	};
}

/** One line a player can read: the sentence, then the next step. */
export function playerProblemLine(raw: string | null | undefined): string {
	const problem = playerProblem(raw);
	if (!problem) return (raw ?? '').trim();
	return `${problem.sentence} ${problem.next}`;
}
