import { describe, expect, it } from 'vitest';
import { applyAppearance, normalizeReaderSize, resolveTheme, THEME_STORAGE_KEY } from './appearance';

describe('resolveTheme', () => {
	it('keeps the mtherios theme dark whatever the OS prefers', () => {
		expect(resolveTheme('mtherios', true)).toBe('dark');
		expect(resolveTheme('mtherios', false)).toBe('dark');
	});

	it('honours an explicit light choice', () => {
		expect(resolveTheme('light', true)).toBe('light');
		expect(resolveTheme('light', false)).toBe('light');
	});

	it('follows the OS for system', () => {
		expect(resolveTheme('system', true)).toBe('dark');
		expect(resolveTheme('system', false)).toBe('light');
	});

	it('treats dark, unknown and missing values as dark', () => {
		expect(resolveTheme('dark', false)).toBe('dark');
		expect(resolveTheme('sepia', false)).toBe('dark');
		expect(resolveTheme('', false)).toBe('dark');
		expect(resolveTheme(undefined, false)).toBe('dark');
		expect(resolveTheme(null, false)).toBe('dark');
	});
});

describe('applyAppearance', () => {
	function target(options: { canvas?: string; storageThrows?: boolean } = {}) {
		const dataset: Record<string, string | undefined> = {};
		const meta: Record<string, string> = {};
		const stored: Record<string, string> = {};
		return {
			dataset, meta, stored,
			target: {
				root: { dataset },
				themeColorMeta: { setAttribute: (name: string, value: string) => { meta[name] = value; } },
				readCanvasColor: () => options.canvas ?? '',
				storage: { setItem: (key: string, value: string) => {
					if (options.storageThrows) throw new Error('blocked');
					stored[key] = value;
				} },
			},
		};
	}

	it('sets the theme and reader size, the theme colour and the saved theme', () => {
		const t = target({ canvas: '#f5f3ec' });
		applyAppearance({ theme: 'light', readerSize: 'large' }, t.target);
		expect(t.dataset.theme).toBe('light');
		expect(t.dataset.readerSize).toBe('large');
		expect(t.meta.content).toBe('#f5f3ec');
		expect(t.stored[THEME_STORAGE_KEY]).toBe('light');
	});

	it('falls back to medium, leaves the theme colour alone without a value and survives blocked storage', () => {
		const t = target({ storageThrows: true });
		expect(() => applyAppearance({ theme: 'dark', readerSize: 'huge' }, t.target)).not.toThrow();
		expect(t.dataset.theme).toBe('dark');
		expect(t.dataset.readerSize).toBe('medium');
		expect(t.meta.content).toBeUndefined();
	});

	it('does nothing without a document', () => {
		expect(() => applyAppearance({ theme: 'dark', readerSize: 'medium' }, null)).not.toThrow();
	});

	it('normalises reader sizes', () => {
		expect(normalizeReaderSize('small')).toBe('small');
		expect(normalizeReaderSize('medium')).toBe('medium');
		expect(normalizeReaderSize(undefined)).toBe('medium');
	});
});
