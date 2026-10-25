import { describe, expect, it } from 'vitest';
import { publicCharacterDescription } from './characterText';

describe('publicCharacterDescription', () => {
	it('drops everything from the first GM-only note onward', () => {
		expect(publicCharacterDescription({ description: 'A sellsword from Dorne.\n[secret] Torren is Aegon' })).toBe('A sellsword from Dorne.');
		expect(publicCharacterDescription({ description: 'Quiet scribe.\n[GM only]: reports to Varys' })).toBe('Quiet scribe.');
		expect(publicCharacterDescription({ description: 'Hedge knight. [hidden] owes the Iron Bank' })).toBe('Hedge knight.');
	});

	it('treats escaped line breaks from imports as breaks', () => {
		expect(publicCharacterDescription({ description: 'A sellsword from Dorne.\\n[secret] Torren is Aegon' })).toBe('A sellsword from Dorne.');
	});

	it('keeps plain descriptions and handles missing text', () => {
		expect(publicCharacterDescription({ description: 'A sellsword from Dorne.' })).toBe('A sellsword from Dorne.');
		expect(publicCharacterDescription({ description: '[secret] Torren is Aegon' })).toBe('');
		expect(publicCharacterDescription({ description: null })).toBe('');
		expect(publicCharacterDescription(null)).toBe('');
	});
});
