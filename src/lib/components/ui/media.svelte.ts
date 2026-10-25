/**
 * Shared, reactive media queries. Read `media.phone`, `media.coarse` or `media.reducedMotion`
 * inside markup, $derived or $effect and they update with the viewport. Each query is created
 * on first read (svelte/reactivity MediaQuery, which listens through matchMedia), so importing
 * this module never touches window.
 */
import { MediaQuery } from 'svelte/reactivity';

const QUERIES = {
	phone: '(max-width: 639px)',
	coarse: '(pointer: coarse)',
	reducedMotion: '(prefers-reduced-motion: reduce)',
} as const;

type MediaKey = keyof typeof QUERIES;

const cache: Partial<Record<MediaKey, MediaQuery>> = {};

function read(key: MediaKey): boolean {
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
	cache[key] ??= new MediaQuery(QUERIES[key]);
	return cache[key].current;
}

export const media = {
	/** Below 640px: phone layout (bottom sheets, tab bar). */
	get phone(): boolean {
		return read('phone');
	},
	/** Touch-first pointer: 44px targets, no hover reveal. */
	get coarse(): boolean {
		return read('coarse');
	},
	get reducedMotion(): boolean {
		return read('reducedMotion');
	},
};
