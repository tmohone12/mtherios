import { expect, test } from 'vitest';
import { buildLocationPicturePrompt } from './locationPrompt';

const harbor = {
	name: 'Storm Harbor', kind: 'district', containedIn: ['The Free Coast', 'Saltmere'],
	description: 'Black pilings stand above cold green water under copper lanterns.\n[gm-only] SECRET_SMUGGLER_TUNNEL runs under the fish market.',
	lore: [
		{ title: 'Skyline', statement: 'Slate roofs climb a steep hill to a white lighthouse.', category: 'geography' },
		{ title: 'City walls', statement: 'Saltmere is ringed by grey sea walls.', category: 'geography', inherited: true, from: 'Saltmere' },
		{ title: 'Hidden vault', statement: 'SECRET_VAULT lies beneath the customs house.', category: 'geography', visibility: 'secret' },
		{ title: 'GM note', statement: 'SECRET_GM_FACT about the harbormaster.', category: 'identity', visibility: 'gm' },
		{ title: 'Flagged', statement: 'SECRET_FLAGGED cellar door.', category: 'identity', secret: true },
		{ title: 'Marked', statement: 'Fishwives sell from red awnings. [secret] SECRET_MARKED_TAIL', category: 'custom', visibility: 'player_known' },
	],
};

test('builds the picture prompt from the place itself: name, kind, containing places, description and open lore', () => {
	const prompt = buildLocationPicturePrompt(harbor);
	for (const detail of ['Storm Harbor', 'district', 'Saltmere', 'The Free Coast', 'Black pilings stand above cold green water under copper lanterns.',
		'Slate roofs climb a steep hill to a white lighthouse.', 'Saltmere is ringed by grey sea walls.', 'Fishwives sell from red awnings.'])
		expect(prompt).toContain(detail);
	expect(prompt).toMatch(/landscape/i);
	expect(prompt).toMatch(/no text/i);
});

test('never sends secret, GM-only or marked lore to the image service', () => {
	const prompt = buildLocationPicturePrompt(harbor);
	for (const secret of ['SECRET_SMUGGLER_TUNNEL', 'SECRET_VAULT', 'SECRET_GM_FACT', 'SECRET_FLAGGED', 'SECRET_MARKED_TAIL', 'gm-only', '[secret]'])
		expect(prompt).not.toContain(secret);
});

test('puts the place before what it inherits and keeps the prompt bounded', () => {
	const prompt = buildLocationPicturePrompt({
		name: 'Lantern Room', kind: 'room', description: `${'A round room of glass and brass. '.repeat(80)}`,
		lore: [
			...Array.from({ length: 12 }, (_, index) => ({ title: `Law ${index}`, statement: `INHERITED_RULE_${index} applies across the whole city and its wards.`, category: 'law', inherited: true })),
			{ title: 'Lamp', statement: 'OWN_DETAIL a great oil lamp turns on a brass gimbal.', category: 'identity' },
		],
	});
	expect(prompt.length).toBeLessThanOrEqual(1700);
	expect(prompt.indexOf('OWN_DETAIL')).toBeGreaterThan(-1);
	expect(prompt.indexOf('OWN_DETAIL')).toBeLessThan(prompt.indexOf('INHERITED_RULE_'));
	expect(prompt.match(/INHERITED_RULE_/g)!.length).toBeLessThanOrEqual(5);
	// A long description is cut at a sentence end, not mid-word.
	expect(prompt).not.toMatch(/A round room of glass and bra(?!ss)/);
});

test('works for a bare place and does not repeat a detail', () => {
	const bare = buildLocationPicturePrompt({ name: 'Old Well', kind: 'other', description: null });
	expect(bare).toContain('Old Well');
	expect(bare).not.toContain('other');
	expect(bare).not.toContain('null');
	const repeated = buildLocationPicturePrompt({ name: 'Old Well', description: 'A mossy stone well.', lore: [{ title: 'Look', statement: 'A mossy stone well.' }] });
	expect(repeated.split('A mossy stone well.')).toHaveLength(2);
});
