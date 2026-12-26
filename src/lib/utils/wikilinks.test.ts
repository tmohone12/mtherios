import { describe, expect, it } from 'vitest';
import type { Entry } from '$lib/types';
import { toObsidianLinks } from './wikilinks';

const entries = [
	{ id: 'captain', name: 'Mira Vale', aliases: ['Finch'] },
	{ id: 'port', name: 'Haven', aliases: [] },
] as Entry[];

describe('toObsidianLinks', () => {
	it('uses canonical names for targets and preserves the matched alias spelling', () => {
		expect(toObsidianLinks('mira vale signs as FINCH.', entries)).toBe(
			'[[Mira Vale]] signs as [[Mira Vale|FINCH]].',
		);
	});

	it('excludes both the current entry name and its alias while linking other entries', () => {
		expect(toObsidianLinks('Mira Vale (Finch) left Haven.', entries, 'captain')).toBe(
			'Mira Vale (Finch) left [[Haven]].',
		);
	});

	it('leaves Markdown link labels and destinations intact but links adjacent prose', () => {
		expect(toObsidianLinks('[Finch](/Haven) near Haven', entries)).toBe(
			'[Finch](/Haven) near [[Haven]]',
		);
	});

	it('returns the original text for empty text or an empty entry list', () => {
		expect(toObsidianLinks('', entries)).toBe('');
		expect(toObsidianLinks('Finch', [])).toBe('Finch');
	});
});
