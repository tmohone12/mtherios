/**
 * Theme and reader-size application. Pure apart from applyAppearance, which takes its
 * targets as an argument so it can be tested without a DOM. Imports no app store.
 */

export type ResolvedTheme = 'dark' | 'light';
export type ReaderSize = 'small' | 'medium' | 'large';

/** localStorage key read by the pre-paint script in src/app.html. */
export const THEME_STORAGE_KEY = 'mythengine.theme';

/** 'light' is light, 'system' follows the OS, and 'mtherios', 'dark' or anything unknown is dark. */
export function resolveTheme(pref: string | null | undefined, prefersDark: boolean): ResolvedTheme {
	if (pref === 'light') return 'light';
	if (pref === 'system') return prefersDark ? 'dark' : 'light';
	return 'dark';
}

/** The saved uiSettings.fontSize values; anything else reads as medium. */
export function normalizeReaderSize(size: string | null | undefined): ReaderSize {
	return size === 'small' || size === 'large' ? size : 'medium';
}

export interface AppearanceTarget {
	/** Usually document.documentElement. */
	root: { dataset: Record<string, string | undefined> };
	/** Usually meta[name=theme-color]. */
	themeColorMeta?: { setAttribute(name: string, value: string): void } | null;
	/** Returns the computed --bg-primary after the theme attribute changed. */
	readCanvasColor?: () => string;
	/** Usually localStorage; any failure is ignored. */
	storage?: { setItem(key: string, value: string): void } | null;
}

/** The live document's targets; null outside a browser. */
export function browserAppearanceTarget(): AppearanceTarget | null {
	if (typeof document === 'undefined') return null;
	const root = document.documentElement;
	let storage: AppearanceTarget['storage'] = null;
	try {
		storage = window.localStorage;
	} catch {
		storage = null;
	}
	return {
		root,
		themeColorMeta: document.querySelector('meta[name="theme-color"]'),
		readCanvasColor: () => getComputedStyle(root).getPropertyValue('--bg-primary').trim(),
		storage,
	};
}

/**
 * Sets <html data-theme> and data-reader-size, points meta[name=theme-color] at the computed canvas
 * colour, and mirrors the theme to localStorage for the pre-paint script.
 */
export function applyAppearance(
	prefs: { theme: ResolvedTheme; readerSize: string },
	target: AppearanceTarget | null = browserAppearanceTarget(),
): void {
	if (!target) return;
	const theme: ResolvedTheme = prefs.theme === 'light' ? 'light' : 'dark';
	target.root.dataset.theme = theme;
	target.root.dataset.readerSize = normalizeReaderSize(prefs.readerSize);
	const canvas = target.readCanvasColor?.();
	if (canvas && target.themeColorMeta) target.themeColorMeta.setAttribute('content', canvas);
	try {
		target.storage?.setItem(THEME_STORAGE_KEY, theme);
	} catch {
		// Private windows and blocked site data: the pre-paint script falls back to dark.
	}
}
