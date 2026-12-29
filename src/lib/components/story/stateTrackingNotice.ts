/**
 * A story-level warning when the world state has stopped being saved.
 *
 * Warn after two consecutive failures rather than a single missed update.
 */
export interface TurnStateStatus {
	stateExtractionStatus: 'skipped' | 'queued' | 'running' | 'succeeded' | 'failed';
	stateExtractionError?: string | null;
}

const CONSECUTIVE = 2;
const WINDOW = 12;
const ERROR_CHARS = 160;

/** The provider's own message when the error wraps one, without the JSON around it. */
function plainError(error: string | null | undefined): string {
	const text = (error ?? '').replace(/\s+/g, ' ').trim();
	if (!text) return '';
	const inner = [...text.matchAll(/\\*"message\\*":\s*\\*"((?:[^"\\]|\\(?!"))+)/g)].map(match => match[1]).filter(message => !/^provider returned error$/i.test(message)).at(-1);
	const message = (inner ?? text).replace(/\\+/g, '');
	return message.length > ERROR_CHARS ? `${message.slice(0, ERROR_CHARS - 1).trimEnd()}…` : message;
}

/**
 * `receipts` are the story's narration receipts in transcript order (null for a narration without one).
 * Turns that needed no state update, or are still being saved, neither count nor break the run.
 */
export function stateTrackingNotice(receipts: Array<TurnStateStatus | null | undefined>): { failedTurns: number; message: string } | null {
	let failedTurns = 0;
	let error = '';
	for (const receipt of receipts.slice(-WINDOW).reverse()) {
		if (!receipt || receipt.stateExtractionStatus === 'skipped' || receipt.stateExtractionStatus === 'queued' || receipt.stateExtractionStatus === 'running') continue;
		if (receipt.stateExtractionStatus !== 'failed') break;
		failedTurns += 1;
		error ||= plainError(receipt.stateExtractionError);
	}
	if (failedTurns < CONSECUTIVE) return null;
	return { failedTurns, message: [
		`World state has not been saved for the last ${failedTurns} turns${failedTurns >= WINDOW ? ' or more' : ''}.`,
		'The story text is kept, but what happened to characters, places and factions in those turns is not recorded.',
		error ? `State update failed: ${error}` : '',
		'Review the affected turns in Turn Details.',
	].filter(Boolean).join(' ') };
}
