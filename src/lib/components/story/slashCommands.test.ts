import { describe, expect, it } from 'vitest';
import { isNarrativeCommandInput, isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import { SLASH_COMMANDS, parseSlashCommand, slashSuggestions } from './slashCommands';

describe('slash command registry', () => {
	it('lists /roll, /continue and /improvise with usage and a one-line summary', () => {
		expect(SLASH_COMMANDS.map(command => command.name)).toEqual(['roll', 'continue', 'improvise']);
		for (const command of SLASH_COMMANDS) {
			expect(command.usage.startsWith(`/${command.name}`)).toBe(true);
			expect(command.summary.length).toBeGreaterThan(0);
			expect(command.summary.length).toBeLessThanOrEqual(60);
		}
		expect(SLASH_COMMANDS.find(command => command.name === 'roll')?.runs).toBe('local');
		expect(SLASH_COMMANDS.find(command => command.name === 'continue')?.runs).toBe('turn');
	});

	it('suggests commands while the first word is still being typed, and nothing once arguments start', () => {
		expect(slashSuggestions('/').map(command => command.name)).toEqual(['roll', 'continue', 'improvise']);
		expect(slashSuggestions('/c').map(command => command.name)).toEqual(['continue']);
		expect(slashSuggestions('/IM').map(command => command.name)).toEqual(['improvise']);
		expect(slashSuggestions('/roll 2d6')).toEqual([]);
		expect(slashSuggestions('I walk to /roll')).toEqual([]);
		expect(slashSuggestions('/zzz')).toEqual([]);
	});
});

describe('parsing', () => {
	it('returns null for ordinary moves and other slash text such as /pov', () => {
		expect(parseSlashCommand('I draw my sword.')).toBeNull();
		expect(parseSlashCommand('/pov Mira at the dock')).toBeNull();
		expect(parseSlashCommand('  ')).toBeNull();
	});

	it('parses /roll locally with its dice notation, and reports a missing or bad notation', () => {
		expect(parseSlashCommand('/roll 2d6+1')).toEqual({ ok: true, name: 'roll', notation: '2d6+1' });
		expect(parseSlashCommand('/ROLL d20')).toEqual({ ok: true, name: 'roll', notation: 'd20' });
		expect(parseSlashCommand('/roll')).toMatchObject({ ok: false, name: 'roll' });
		expect(parseSlashCommand('/roll lots')).toMatchObject({ ok: false, name: 'roll' });
	});

	it('keeps an optional label after the dice, so the log says what the roll was for', () => {
		expect(parseSlashCommand('/roll 2d6+1 persuade')).toEqual({ ok: true, name: 'roll', notation: '2d6+1', label: 'persuade' });
		expect(parseSlashCommand('/roll 1d20 advantage')).toEqual({ ok: true, name: 'roll', notation: '1d20 advantage' });
		expect(parseSlashCommand('/roll 1d20 advantage climb the wall')).toEqual({ ok: true, name: 'roll', notation: '1d20 advantage', label: 'climb the wall' });
	});

	it('turns /continue and /improvise into a Story-direction turn whose text still starts with the command', () => {
		const plain = parseSlashCommand('/continue');
		expect(plain).toMatchObject({ ok: true, name: 'continue', actionType: 'story' });
		const directed = parseSlashCommand('/continue  until the bells stop ');
		expect(directed).toMatchObject({ ok: true, name: 'continue' });
		const improvise = parseSlashCommand('/improvise a storm rolls in');
		expect(improvise).toMatchObject({ ok: true, name: 'improvise', actionType: 'story' });
		for (const parsed of [plain, directed, improvise]) {
			if (!parsed || !parsed.ok || parsed.name === 'roll') throw new Error('expected a turn command');
			// History drops command turns, so they never grow later prompts; and they are not out-of-character.
			expect(isNarrativeCommandInput(parsed.turnText)).toBe(true);
			expect(isNarrativeControlInput(parsed.turnText)).toBe(false);
		}
		if (directed?.ok && directed.name === 'continue') expect(directed.turnText).toContain('until the bells stop');
		if (improvise?.ok && improvise.name === 'improvise') expect(improvise.turnText).toContain('a storm rolls in');
	});

	it('gives the same bytes for the same command every time, so the request stays cache-friendly', () => {
		const a = parseSlashCommand('/continue');
		const b = parseSlashCommand('/Continue');
		expect(a).toEqual(b);
	});

	it('names an unknown slash command instead of sending it as a move', () => {
		expect(parseSlashCommand('/contnue')).toMatchObject({ ok: false, name: null, error: expect.stringContaining('/contnue') });
	});
});
