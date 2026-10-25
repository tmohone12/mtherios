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
