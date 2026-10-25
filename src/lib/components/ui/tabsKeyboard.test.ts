import { describe, expect, it } from 'vitest';
import { isTabNavigationKey, nextTabId, nextTabIndex, rovingTabId } from './tabsKeyboard';

const tabs = [{ id: 'scene' }, { id: 'cast' }, { id: 'places' }, { id: 'notes' }];

describe('tabs keyboard', () => {
	it('moves right and left and wraps at both ends', () => {
		expect(nextTabIndex(tabs, 0, 'ArrowRight')).toBe(1);
		expect(nextTabIndex(tabs, 3, 'ArrowRight')).toBe(0);
		expect(nextTabIndex(tabs, 2, 'ArrowLeft')).toBe(1);
		expect(nextTabIndex(tabs, 0, 'ArrowLeft')).toBe(3);
	});

	it('jumps to the first and last tab with Home and End', () => {
		expect(nextTabIndex(tabs, 2, 'Home')).toBe(0);
		expect(nextTabIndex(tabs, 1, 'End')).toBe(3);
	});

	it('skips disabled and hidden tabs, including at the wrap point', () => {
		const mixed = [{ id: 'a', disabled: true }, { id: 'b' }, { id: 'c', hidden: true }, { id: 'd' }, { id: 'e', disabled: true }];
		expect(nextTabIndex(mixed, 1, 'ArrowRight')).toBe(3);
		expect(nextTabIndex(mixed, 3, 'ArrowRight')).toBe(1);
		expect(nextTabIndex(mixed, 1, 'ArrowLeft')).toBe(3);
		expect(nextTabIndex(mixed, 3, 'ArrowLeft')).toBe(1);
		expect(nextTabIndex(mixed, 3, 'Home')).toBe(1);
		expect(nextTabIndex(mixed, 1, 'End')).toBe(3);
	});

	it('starts from either end when the current tab is unknown', () => {
		expect(nextTabIndex(tabs, -1, 'ArrowRight')).toBe(0);
		expect(nextTabIndex(tabs, -1, 'ArrowLeft')).toBe(3);
		expect(nextTabIndex(tabs, 9, 'ArrowRight')).toBe(0);
	});

	it('ignores other keys and lists with no usable tab', () => {
		expect(nextTabIndex(tabs, 0, 'ArrowDown')).toBeNull();
		expect(nextTabIndex(tabs, 0, 'Enter')).toBeNull();
		expect(nextTabIndex([{ id: 'x', disabled: true }], 0, 'ArrowRight')).toBeNull();
		expect(nextTabIndex([], 0, 'Home')).toBeNull();
		expect(isTabNavigationKey('End')).toBe(true);
		expect(isTabNavigationKey('Tab')).toBe(false);
	});

	it('stays on a single usable tab', () => {
		const single = [{ id: 'a', disabled: true }, { id: 'b' }];
		expect(nextTabIndex(single, 1, 'ArrowRight')).toBe(1);
		expect(nextTabIndex(single, 1, 'ArrowLeft')).toBe(1);
	});

	it('works by id and picks the roving tab stop', () => {
		expect(nextTabId(tabs, 'notes', 'ArrowRight')).toBe('scene');
		expect(nextTabId(tabs, 'missing', 'ArrowLeft')).toBe('notes');
		const mixed = [{ id: 'a', disabled: true }, { id: 'b' }, { id: 'c' }];
		expect(rovingTabId(mixed, 'c')).toBe('c');
		expect(rovingTabId(mixed, 'a')).toBe('b');
		expect(rovingTabId(mixed, 'missing')).toBe('b');
		expect(rovingTabId([{ id: 'a', hidden: true }], 'a')).toBeNull();
	});
});
