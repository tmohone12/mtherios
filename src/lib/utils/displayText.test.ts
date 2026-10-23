import { describe, expect, it } from 'vitest';
import { displayText } from './displayText';

describe('displayText', () => {
	it('turns escaped CR, LF and CRLF into real line breaks', () => {
		expect(displayText('one\\ntwo')).toBe('one\ntwo');
		expect(displayText('one\\r\\ntwo')).toBe('one\ntwo');
		expect(displayText('one\\rtwo')).toBe('one\ntwo');
		expect(displayText('a\\nb\\r\\nc\\rd')).toBe('a\nb\nc\nd');
	});

	it('normalises real CR, LF and CRLF line breaks to LF', () => {
		expect(displayText('one\ntwo')).toBe('one\ntwo');
		expect(displayText('one\r\ntwo')).toBe('one\ntwo');
		expect(displayText('one\rtwo')).toBe('one\ntwo');
		expect(displayText('mixed\\nescaped\r\nreal')).toBe('mixed\nescaped\nreal');
	});

	it('leaves plain text alone and returns an empty string for missing values', () => {
		expect(displayText('no breaks')).toBe('no breaks');
		expect(displayText(null)).toBe('');
		expect(displayText(undefined)).toBe('');
		expect(displayText(42)).toBe('');
	});
});
