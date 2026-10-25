/** Roving-focus keyboard logic for ui/Tabs. Pure so it can be unit-tested without a DOM. */

export interface TabKeyItem {
	id: string;
	disabled?: boolean;
	hidden?: boolean;
}

export type TabNavigationKey = 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End';

const NAVIGATION_KEYS = new Set<string>(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

export function isTabNavigationKey(key: string): key is TabNavigationKey {
	return NAVIGATION_KEYS.has(key);
}

function usable(item: TabKeyItem | undefined): boolean {
	return Boolean(item && !item.disabled && !item.hidden);
}

/**
 * The index of the tab a key moves to, or null when the key is not a tab key or no tab can take focus.
 * ArrowLeft/ArrowRight wrap around; Home and End go to the first and last usable tab.
 * Disabled and hidden tabs are skipped. `current` may point at a disabled or missing tab.
 */
export function nextTabIndex(items: ReadonlyArray<TabKeyItem>, current: number, key: string): number | null {
	if (!isTabNavigationKey(key)) return null;
	const count = items.length;
	if (!items.some(usable)) return null;

	if (key === 'Home') return items.findIndex(usable);
	if (key === 'End') {
		for (let index = count - 1; index >= 0; index -= 1) if (usable(items[index])) return index;
		return null;
	}

	const step = key === 'ArrowRight' ? 1 : -1;
	const start = current >= 0 && current < count ? current : step > 0 ? -1 : count;
	for (let offset = 1; offset <= count; offset += 1) {
		const index = (((start + step * offset) % count) + count) % count;
		if (usable(items[index])) return index;
	}
	return null;
}

/** Same as nextTabIndex, by id. Returns the id of the tab to focus and select, or null. */
export function nextTabId(items: ReadonlyArray<TabKeyItem>, currentId: string, key: string): string | null {
	const index = nextTabIndex(items, items.findIndex(item => item.id === currentId), key);
	return index === null ? null : items[index].id;
}

/** The tab that holds tabindex=0: the selected one when usable, otherwise the first usable tab. */
export function rovingTabId(items: ReadonlyArray<TabKeyItem>, selectedId: string): string | null {
	const selected = items.find(item => item.id === selectedId);
	if (usable(selected)) return selectedId;
	return items.find(usable)?.id ?? null;
}
