import { describe, expect, it } from 'vitest';
import { assertPovContinuation, isParallelPovEntry, latestNarrationForPov, OPEN_POV_CHARACTER, parseParallelPovCommand, renderParallelPovDirective } from './parallelPov';

describe('persisted parallel POV scope', () => {
	it('rejects a new viewpoint or absent scene before saving Continue', () => {
		const prior = '[Night | Harbor]\n### Parallel POV — Rina Vale\nA bell rings.';
		expect(() => assertPovContinuation(prior, '### Parallel POV — Orin\nA coin drops.')).toThrow(/viewpoint/i);
		expect(() => assertPovContinuation(prior, 'No heading')).toThrow(/viewpoint/i);
		expect(() => assertPovContinuation(undefined, prior)).toThrow(/no eligible/i);
		expect(() => assertPovContinuation(prior, '[Night | Harbor]\n### Parallel POV — Rina Vale  \nShe listens.')).not.toThrow();
	});
	it.each(['/pov In the courtyard', '/pov The city wakes'])('keeps scene direction out of the actor name: %s', input => {
		expect(parseParallelPovCommand(input)?.character).toBe(OPEN_POV_CHARACTER);
	});
	it('splits natural language focus from the character and leaves GM research out of POV', () => {
		expect(parseParallelPovCommand('/pov Daenerys asks Su Lan how they met')).toEqual({ character: 'Daenerys', direction: 'asks Su Lan how they met' });
		expect(parseParallelPovCommand('/pov Mei Lin doing whatever')).toEqual({ character: 'Mei Lin', direction: 'doing whatever' });
		expect(parseParallelPovCommand('/pov Gm research the necklace')).toBeNull();
	});
	it('resumes the primary scene after a secondary cutaway even when the command is filtered from dialogue', () => {
		const primary = { id: 'primary', type: 'narration', content: 'Volantis courtyard', metadata: {} };
		const command = { id: 'command', type: 'user_action', content: '/pov Mira', metadata: {} };
		const cutaway = { id: 'secondary', type: 'narration', parentId: command.id, content: 'Yin hall', metadata: {} };
		const sources = [primary, command, cutaway];
		expect(latestNarrationForPov([primary, cutaway], null, sources)?.id).toBe('primary');
		expect(latestNarrationForPov([primary, cutaway], { character: 'Mira', direction: null }, sources)?.id).toBe('secondary');
	});
	it.each([
		{ metadata: { actionType: 'pov' } },
		{ metadata: { narrativeMode: 'parallel_pov' } },
		{ metadata: { parallelPov: { character: 'Mira' } } },
		{ type: 'player', content: '/pov Mira | Meet the envoy' },
		{ type: 'player', content: 'parallel write for this character: Mira' },
	])('recognizes supported source evidence %j', entry => expect(isParallelPovEntry(entry)).toBe(true));
	it.each([
		{ type: 'narration', content: '### Parallel POV — Mira' },
		{ type: 'player', content: 'Mira mentions a parallel POV.' },
		{ metadata: null },
		{ metadata: { actionType: 'free' } },
	])('does not infer a mode switch from scene text %j', entry => expect(isParallelPovEntry(entry)).toBe(false));
});

describe('parallel POV name without a known verb', () => {
	it('takes the leading capitalized name as the character and the rest as the focus', () => {
		expect(parseParallelPovCommand('/pov Daenerys takes the cyclinder and reads it')).toEqual({ character: 'Daenerys', direction: 'takes the cyclinder and reads it' });
		expect(parseParallelPovCommand('/pov Daenerys , , John connington arrives back in astapor')).toEqual({ character: 'Daenerys', direction: 'John connington arrives back in astapor' });
		expect(parseParallelPovCommand('/pov Lady Olenna Tyrell has supper with the citadels envoy')).toEqual({ character: 'Lady Olenna Tyrell', direction: 'has supper with the citadels envoy' });
		expect(parseParallelPovCommand('/pov Irri')).toEqual({ character: 'Irri', direction: null });
	});
	it('reads the commands the Silver Tiger player actually typed', () => {
		expect(parseParallelPovCommand('/pov Tyrion with some dornish , arraine and some sand snakes , came to volantis to speak to again')?.character).toBe('Tyrion');
		expect(parseParallelPovCommand('/pov POV Tyrion watching the men burn')).toEqual({ character: 'Tyrion', direction: 'watching the men burn' });
		expect(parseParallelPovCommand('/pov Tyrion Lannister where ever he is at')).toEqual({ character: 'Tyrion Lannister', direction: 'where ever he is at' });
		expect(parseParallelPovCommand('/pov Rose the whore in kings landing')?.character).toBe('Rose');
		expect(parseParallelPovCommand('/pov Continue')).toEqual({ character: OPEN_POV_CHARACTER, direction: 'continue the latest parallel POV' });
		expect(parseParallelPovCommand('/pov Continue the scene')).toEqual({ character: OPEN_POV_CHARACTER, direction: 'continue the latest parallel POV: the scene' });
		expect(parseParallelPovCommand('/pov How has the past two years been , in kings landing and Westeros')).toEqual({ character: OPEN_POV_CHARACTER, direction: 'How has the past two years been , in kings landing and Westeros' });
		expect(parseParallelPovCommand('/pov Gods eye view of the political strife')?.character).toBe(OPEN_POV_CHARACTER);
		expect(renderParallelPovDirective('/pov Continue')).toContain('Requested POV character: none named.');
	});
	it('continues the latest cutaway when no character is named', () => {
		const command = { id: 'cmd', type: 'user_action', content: '/pov Tyrion at the docks', metadata: {} };
		const cutaway = { id: 'cut', type: 'narration', content: 'Tyrion on the mole', parentId: 'cmd', metadata: {} };
		const primary = { id: 'main', type: 'narration', content: 'Volantis plaza', metadata: {} };
		const entries = [command, cutaway, primary];
		expect(latestNarrationForPov(entries, parseParallelPovCommand('/pov Continue'))?.id).toBe('cut');
	});
});
