import { describe, expect, it } from 'vitest';
import { ARRIVAL_TOP_MARGIN, SCROLL_FOLLOW_THRESHOLD, TAB_BAR_ALLOWANCE, arrivalScrollTop, firstNewEntryId, nextTuckState, pickReadingAnchor, readingAnchorShift, turnEndShouldScroll, type TuckState } from './readerScroll';

describe('nextTuckState', () => {
	const shown: TuckState = { tucked: false, distance: 0 };

	it('tucks after a downward scroll well away from the end', () => {
		let state = nextTuckState(shown, { delta: 20, distanceFromBottom: 600, suppressed: false });
		expect(state.tucked).toBe(false);
		state = nextTuckState(state, { delta: 20, distanceFromBottom: 580, suppressed: false });
		expect(state.tucked).toBe(true);
	});

	it('shows the bar on an upward scroll or near the end', () => {
		expect(nextTuckState({ tucked: true, distance: 80 }, { delta: -4, distanceFromBottom: 900, suppressed: false })).toEqual(shown);
		expect(nextTuckState({ tucked: true, distance: 80 }, { delta: 30, distanceFromBottom: SCROLL_FOLLOW_THRESHOLD, suppressed: false })).toEqual(shown);
	});

	it('does not tuck inside the hysteresis band, so the bar height change cannot flip it back', () => {
		// Scrolling down to the latest passage: the bar shows at 90px, the reader shrinks by the bar (~68px),
		// and the next downward scroll event lands about 106px from the end.
		const untucked = nextTuckState({ tucked: true, distance: 60 }, { delta: 40, distanceFromBottom: 90, suppressed: false });
		expect(untucked.tucked).toBe(false);
		const next = nextTuckState(untucked, { delta: 40, distanceFromBottom: 106, suppressed: false });
		expect(next.tucked).toBe(false);
		const edge = nextTuckState(untucked, { delta: 80, distanceFromBottom: SCROLL_FOLLOW_THRESHOLD + TAB_BAR_ALLOWANCE, suppressed: false });
		expect(edge.tucked).toBe(false);
	});

	it('ignores downward scroll while suppressed (a programmatic scroll or kept offset)', () => {
		expect(nextTuckState(shown, { delta: 400, distanceFromBottom: 900, suppressed: true })).toEqual(shown);
	});
});

describe('reading anchor', () => {
	const rows = [
		{ id: 'story-entry-a', top: -400, bottom: -20 },
		{ id: 'story-entry-b', top: -10, bottom: 300 },
		{ id: 'story-entry-c', top: 330, bottom: 600 },
	];

	it('picks the first entry still visible at the top of the viewport', () => {
		expect(pickReadingAnchor(rows, 0)).toEqual({ id: 'story-entry-b', offset: -10 });
		expect(pickReadingAnchor(rows.map(row => ({ ...row, top: row.top + 100, bottom: row.bottom + 100 })), 100)).toEqual({ id: 'story-entry-b', offset: -10 });
		expect(pickReadingAnchor([], 0)).toBeNull();
	});

	it('returns the scroll needed to keep the anchor in place after a prepend or a trim', () => {
		const anchor = { id: 'story-entry-b', offset: -10 };
		// 80 older passages added 5200px above it.
		expect(readingAnchorShift(anchor, 5190, 0)).toBe(5200);
		// Nothing moved (the browser's own scroll anchoring already kept it).
		expect(readingAnchorShift(anchor, -10, 0)).toBe(0);
		// The viewport is offset by the header.
		expect(readingAnchorShift(anchor, 70.2, 80)).toBe(0);
	});
});

describe('arrivalScrollTop', () => {
	// A phone reader 600px tall that was following the end of a 3000px transcript when a turn's text was added.
	const reader = { clientHeight: 600 };

	it('puts the start of a passage longer than the screen at the top, so it is read from its first line', () => {
		// The player's move starts at 3000 and the passage runs to 4400.
		expect(arrivalScrollTop({ ...reader, scrollHeight: 4400, firstNewOffsetTop: 3000 })).toBe(3000 - ARRIVAL_TOP_MARGIN);
	});

	it('shows new text that fits on the screen whole, at the end as before', () => {
		expect(arrivalScrollTop({ ...reader, scrollHeight: 3300, firstNewOffsetTop: 3000 })).toBe(2700);
	});

	it('falls back to the end when the new text cannot be found', () => {
		expect(arrivalScrollTop({ ...reader, scrollHeight: 4400, firstNewOffsetTop: null })).toBe(3800);
	});

	it('never scrolls outside the transcript', () => {
		expect(arrivalScrollTop({ clientHeight: 600, scrollHeight: 400, firstNewOffsetTop: 4 })).toBe(0);
		expect(arrivalScrollTop({ clientHeight: 600, scrollHeight: 4400, firstNewOffsetTop: -40 })).toBe(0);
	});
});

describe('turnEndShouldScroll', () => {
	it('scrolls to a turn recovered after a relaunch, which has no origin on this page', () => {
		expect(turnEndShouldScroll({ wasStreamed: false, originStoryId: '', currentStoryId: 'story-a' })).toBe(true);
	});

	it('scrolls when the same story that started the turn is still open', () => {
		expect(turnEndShouldScroll({ wasStreamed: false, originStoryId: 'story-a', currentStoryId: 'story-a' })).toBe(true);
	});

	it('does not move the reader of another story', () => {
		expect(turnEndShouldScroll({ wasStreamed: false, originStoryId: 'story-a', currentStoryId: 'story-b' })).toBe(false);
		expect(turnEndShouldScroll({ wasStreamed: false, originStoryId: 'story-a', currentStoryId: undefined })).toBe(false);
	});

	it('does not add a scroll after a streamed turn, which was already followed live', () => {
		expect(turnEndShouldScroll({ wasStreamed: true, originStoryId: 'story-a', currentStoryId: 'story-a' })).toBe(false);
		expect(turnEndShouldScroll({ wasStreamed: true, originStoryId: '', currentStoryId: 'story-a' })).toBe(false);
	});
});

describe('firstNewEntryId', () => {
	const loaded = ['e1', 'e2', 'e3', 'move', 'reply'];

	it('is the entry after the last one that was there when the turn was sent', () => {
		expect(firstNewEntryId(loaded, { lastEntryId: 'e3' })).toBe('move');
	});

	it('is the first entry when the story had none at send time', () => {
		expect(firstNewEntryId(['move', 'reply'], { lastEntryId: null })).toBe('move');
	});

	it('is unknown for a turn this page did not see being sent, so the reader goes to the end and not to the oldest loaded passage', () => {
		// After a relaunch a recovered turn finishes without a send on this page.
		expect(firstNewEntryId(loaded, null)).toBeNull();
		expect(arrivalScrollTop({ clientHeight: 600, scrollHeight: 4400, firstNewOffsetTop: null })).toBe(3800);
	});

	it('is unknown when the mark is no longer loaded or nothing came after it', () => {
		expect(firstNewEntryId(loaded, { lastEntryId: 'gone' })).toBeNull();
		expect(firstNewEntryId(loaded, { lastEntryId: 'reply' })).toBeNull();
		expect(firstNewEntryId([], { lastEntryId: null })).toBeNull();
	});
});
