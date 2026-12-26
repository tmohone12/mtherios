/** Pure helpers for the story reader's scroll behaviour (StoryView.svelte). */

/** Within this distance of the end, the reader follows new passages and the phone tab bar stays out. */
export const SCROLL_FOLLOW_THRESHOLD = 96;
/** Downward scrolling past this many pixels tucks the phone tab bar. */
export const TUCK_THRESHOLD = 24;
/**
 * Showing or hiding the phone tab bar changes the reader's height by the bar (56px) plus the safe-area padding that
 * moves between the bar and the composer (up to 12px). Tucking waits until the reader is this much further from the
 * end than SCROLL_FOLLOW_THRESHOLD, so the height change itself can never flip the bar back.
 */
export const TAB_BAR_ALLOWANCE = 96;

export interface TuckState {
	tucked: boolean;
	/** Downward scroll gathered toward TUCK_THRESHOLD. */
	distance: number;
}

/** The phone tab bar's next state after one scroll event of the reader. */
export function nextTuckState(state: TuckState, input: { delta: number; distanceFromBottom: number; suppressed: boolean }): TuckState {
	if (input.distanceFromBottom <= SCROLL_FOLLOW_THRESHOLD || input.delta < 0) return { tucked: false, distance: 0 };
	if (input.delta > 0 && !input.suppressed && input.distanceFromBottom > SCROLL_FOLLOW_THRESHOLD + TAB_BAR_ALLOWANCE) {
		const distance = state.distance + input.delta;
		return { tucked: state.tucked || distance > TUCK_THRESHOLD, distance };
	}
	return state;
}

export interface ReadingAnchor {
	id: string;
	/** The entry's top edge relative to the top of the reader viewport, in px (negative when it starts above). */
	offset: number;
}

/** The first entry still visible at the top of the reader viewport, which a prepend must keep in place. */
export function pickReadingAnchor(rows: Iterable<{ id: string; top: number; bottom: number }>, viewportTop: number): ReadingAnchor | null {
	for (const row of rows) {
		if (row.id && row.bottom > viewportTop) return { id: row.id, offset: row.top - viewportTop };
	}
	return null;
}

/** How far to scroll so the anchor entry sits where it was before the DOM changed (0 when it did not move). */
export function readingAnchorShift(anchor: ReadingAnchor, currentTop: number, viewportTop: number): number {
	const shift = currentTop - viewportTop - anchor.offset;
	return Math.abs(shift) < 0.5 ? 0 : shift;
}

/** Space left above a turn's first new line when it is brought to the top of the reader. */
export const ARRIVAL_TOP_MARGIN = 12;

/**
 * Where the reader scrolls when a turn's text arrives and it was following the end. Scrolling to the end of a
 * passage longer than the screen leaves the reader at its last line, hunting upward for the first: the first new
 * line (the player's move) goes to the top instead and the reader scrolls down as they read. Text that fits on
 * the screen is shown whole, at the end. `firstNewOffsetTop` is measured from the top of the scrolled content;
 * null when the new text cannot be found.
 */
export function arrivalScrollTop(input: { clientHeight: number; scrollHeight: number; firstNewOffsetTop: number | null }): number {
	const end = Math.max(0, input.scrollHeight - input.clientHeight);
	if (input.firstNewOffsetTop === null) return end;
	return Math.min(end, Math.max(0, input.firstNewOffsetTop - ARRIVAL_TOP_MARGIN));
}

/**
 * What the reader noted when a turn was sent from this page: the last entry that was there (`lastEntryId` null
 * when the story had none). The whole mark is null when this page did not see the turn being sent, as with a turn
 * recovered after a relaunch.
 */
export type TurnStartMark = { lastEntryId: string | null } | null;

/**
 * Whether a finished turn moves the reader. A streamed turn was already followed live. When this page started the
 * turn (`originStoryId` set) the reader must still be on that story; a turn recovered after a relaunch has no
 * origin on this page and still scrolls to its end or shows the latest pill.
 */
export function turnEndShouldScroll(input: { wasStreamed: boolean; originStoryId: string; currentStoryId: string | undefined }): boolean {
	if (input.wasStreamed) return false;
	if (!input.originStoryId) return true;
	return input.currentStoryId === input.originStoryId;
}

/**
 * The first entry a finished turn added, or null when it cannot be told. With no mark the answer is unknown, not
 * "the first loaded entry": the reader then goes to the end (`arrivalScrollTop` with a null offset) instead of to
 * the oldest loaded passage. Only a story that was empty at send time starts its turn at the first entry.
 */
export function firstNewEntryId(entryIds: readonly string[], mark: TurnStartMark): string | null {
	if (!mark) return null;
	if (mark.lastEntryId === null) return entryIds[0] ?? null;
	const index = entryIds.indexOf(mark.lastEntryId);
	return index >= 0 ? entryIds[index + 1] ?? null : null;
}
