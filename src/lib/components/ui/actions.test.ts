import { describe, expect, it } from 'vitest';
import { autoGrowHeight, computePlacement } from './actions';

const viewport = { width: 400, height: 800 };
const size = { width: 200, height: 160 };
const anchorAt = (top: number, left: number, width = 36, height = 36) => ({ top, left, right: left + width, bottom: top + height });

describe('computePlacement', () => {
	it('aligns the end edges below the anchor by default', () => {
		expect(computePlacement(anchorAt(100, 300), size, viewport)).toEqual({ top: 142, left: 136, placement: 'bottom-end' });
	});

	it('aligns the start edges for start placements', () => {
		expect(computePlacement(anchorAt(100, 20), size, viewport, 'bottom-start')).toEqual({ top: 142, left: 20, placement: 'bottom-start' });
	});

	it('flips above when there is no room below', () => {
		const result = computePlacement(anchorAt(700, 300), size, viewport);
		expect(result.placement).toBe('top-end');
		expect(result.top).toBe(700 - 6 - 160);
	});

	it('flips below when a top placement has no room above', () => {
		expect(computePlacement(anchorAt(20, 300), size, viewport, 'top-end').placement).toBe('bottom-end');
	});

	it('flips only toward the side with more room when neither side fits', () => {
		const tall = { width: 200, height: 780 };
		expect(computePlacement(anchorAt(500, 300), tall, viewport, 'bottom-end').placement).toBe('top-end');
		expect(computePlacement(anchorAt(200, 300), tall, viewport, 'bottom-end').placement).toBe('bottom-end');
	});

	it('shifts the box inside the viewport margin', () => {
		const left = computePlacement(anchorAt(100, 0, 20), size, viewport, 'bottom-end');
		expect(left.left).toBe(8);
		const right = computePlacement(anchorAt(100, 380, 20), size, viewport, 'bottom-start');
		expect(right.left).toBe(400 - 8 - 200);
		const wide = computePlacement(anchorAt(100, 100), { width: 600, height: 100 }, viewport, 'bottom-start');
		expect(wide.left).toBe(8);
	});
});

describe('autoGrowHeight', () => {
	const line = 24;
	const chrome = 16;

	it('grows with the content between minRows and maxRows', () => {
		expect(autoGrowHeight({ line, chrome, content: 20, minRows: 2, maxRows: 8 })).toEqual({ height: 64, scroll: false });
		expect(autoGrowHeight({ line, chrome, content: 112, minRows: 2, maxRows: 8 })).toEqual({ height: 112, scroll: false });
		expect(autoGrowHeight({ line, chrome, content: 400, minRows: 2, maxRows: 8 })).toEqual({ height: 208, scroll: true });
	});

	it('stops at the CSS max-height, so a phone keyboard cannot push Send off screen', () => {
		expect(autoGrowHeight({ line, chrome, content: 200, minRows: 2, maxRows: 8, cssMaxHeight: 92 })).toEqual({ height: 92, scroll: true });
		// Below one row of room it still never exceeds the CSS cap.
		expect(autoGrowHeight({ line, chrome, content: 20, minRows: 2, maxRows: 8, cssMaxHeight: 56 }).height).toBe(56);
	});

	it('ignores a missing or invalid CSS max-height', () => {
		expect(autoGrowHeight({ line, chrome, content: 400, maxRows: 8, cssMaxHeight: Number.NaN }).height).toBe(208);
		expect(autoGrowHeight({ line, chrome, content: 400, maxRows: 8, cssMaxHeight: null }).height).toBe(208);
	});
});
