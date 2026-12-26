import { describe, expect, it } from 'vitest';
import { gmLedInstruction } from '$lib/server/turn/gmLed';
import { givenName, nameRuleProblem, oneLetterApart, takenNames } from './generatedNames';

const taken = takenNames([
	{ type: 'character', name: 'Aegon Targaryen', aliases: ['Aurion Maegyr', 'the Silver Tiger'] },
	{ type: 'character', name: 'Ser Dalton Hollard' },
	{ type: 'character', name: 'Queen Daenerys Targaryen', aliases: null },
	{ type: 'location', name: 'The Long Bridge' },
	{ type: 'faction', name: 'House Maegyr' },
]);

describe('naming rules', () => {
	it('reads the given name past titles', () => {
		expect(givenName('Ser Dalton Hollard')).toBe('dalton');
		expect(givenName('Queen Daenerys Targaryen')).toBe('daenerys');
		expect(givenName('Rhaénys')).toBe('rhaenys');
		expect(givenName('The Lord')).toBe('');
	});

	it('collects record names, aliases and the given names people carry', () => {
		expect(taken.full.has('the long bridge')).toBe(true);
		expect(taken.full.has('aurion maegyr')).toBe(true);
		expect([...taken.given].sort()).toEqual(['aegon', 'aurion', 'daenerys', 'dalton', 'silver']);
	});

	it('knows when two names are one letter apart', () => {
		expect(oneLetterApart('aegon', 'aegor')).toBe(true);
		expect(oneLetterApart('daenerys', 'daenery')).toBe(true);
		expect(oneLetterApart('rhaenys', 'rhaenyra')).toBe(false);
		expect(oneLetterApart('maelor', 'vaelor')).toBe(true);
		expect(oneLetterApart('maelor', 'vaelon')).toBe(false);
	});

	it('refuses a name the story already uses and a given name someone already carries', () => {
		expect(nameRuleProblem('Aegon Blackfyre', 'character', taken)).toBe('someone in the story is already called aegon');
		expect(nameRuleProblem('Lord Aegor Velaryon', 'character', taken)).toBe('one letter from aegon, whom the story already has');
		expect(nameRuleProblem('the long bridge', 'place', taken)).toBe('a record already carries this name');
		expect(nameRuleProblem('House Maegyr', 'organization', taken)).toBe('a record already carries this name');
		expect(nameRuleProblem('Ser', 'character', taken)).toBe('only a title');
		expect(nameRuleProblem('Vaelarys Qoheros', 'character', taken)).toBeNull();
		expect(nameRuleProblem('Aegon\'s Rest', 'place', taken)).toBeNull();
	});

	it('keeps the shared collision and alias rules for deterministic naming', () => {
		expect(nameRuleProblem('Vaelor', 'character', taken, ['Vaegon'])).toBe('starts like another candidate');
		expect(nameRuleProblem('Maelarys', 'character', taken, ['Jaelarys'])).toBe('ends like another candidate');
		expect(nameRuleProblem('Jaelarys Vance', 'character', taken, ['Jaelarys Nohtis'])).toBe('repeats another candidate');
		expect(nameRuleProblem('Vaelarys Qoheros', 'character', taken)).toBeNull();
	});

	it('gives the GameMaster the naming rules and describes local naming only when enabled', () => {
		const withNaming = gmLedInstruction({ tools: ['gmRollDice'], npcNaming: true });
		const without = gmLedInstruction({ tools: ['gmRollDice'] });
		expect(withNaming).toContain('[[npc:1]]');
		expect(withNaming).toContain('ghiscari');
		expect(without).not.toContain('[[npc:1]]');
		expect(without).toContain('never the given name of anyone in your context');
	});
});
