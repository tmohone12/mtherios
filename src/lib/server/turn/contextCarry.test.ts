import { describe, expect, it } from 'vitest';
import { carryDelta, carryPageDelta, carryPageOptions, contextCarryEnabled, renderContextCarry, replayWithContextCarry, sentCarryLines, TURN_CONTEXT_PREFIX, type ContextCarryRecord } from './contextCarry';

const card = (action: string) => [
	'Character canon blocks:',
	'Character entity_1 / Corvus',
	'[Appearance]: Tall and lean, weathered.',
	`[Key History]: present in the current scene; action: ${action}`,
	'Character entity_2 / Khai-Lian',
	'[Appearance]: Six feet six inches tall.',
	'[Personality]: .',
].join('\n');

const record = (key: string, lines: string[]): ContextCarryRecord => ({ v: 1, parts: [{ key, lines }] });

describe('context carry', () => {
	it('sends a page in full the first time', () => {
		expect(carryDelta(card('waiting'), undefined)).toEqual(card('waiting').split('\n'));
	});

	it('sends only the changed line afterwards, under its own heading and the page title', () => {
		const first = carryDelta(card('waiting'), undefined);
		const sent = sentCarryLines([record('characters', first)]);
		expect(carryDelta(card('drawing his sword'), sent.get('characters'))).toEqual([
			'Character canon blocks:',
			'Character entity_1 / Corvus',
			'[Key History]: present in the current scene; action: drawing his sword',
		]);
		expect(carryDelta(card('waiting'), sent.get('characters'))).toEqual([]);
	});

	it('tells the same line under two headings apart', () => {
		const text = 'Cards:\nCharacter a / One\n[Personality]: .\nCharacter b / Two\n[Personality]: .';
		const sent = sentCarryLines([record('characters', ['Cards:', 'Character a / One', '[Personality]: .'])]);
		expect(carryDelta(text, sent.get('characters'))).toEqual(['Cards:', 'Character b / Two', '[Personality]: .']);
	});

	it('does not resend a wiki card because its rank moved', () => {
		const sent = sentCarryLines([record('wiki', ['Terminal wiki context:', '## [2] Corvus', '[Appearance]: Tall and lean.'])]);
		expect(carryDelta('Terminal wiki context:\n## [1] Corvus\n[Appearance]: Tall and lean.', sent.get('wiki'))).toEqual([]);
	});

	it('adds up what several turns sent and ignores missing records', () => {
		const sent = sentCarryLines([record('memory', ['Retrieved memory:', '- one']), undefined, record('memory', ['Retrieved memory:', '- two'])]);
		expect(carryDelta('Retrieved memory:\n- one\n- two\n- three', sent.get('memory'))).toEqual(['Retrieved memory:', '- three']);
	});

	it('replays a turn with the exact block it sent, so the two requests share a prefix', () => {
		const carried = record('player', ['[Inventory]: a sword']);
		const block = renderContextCarry(carried);
		expect(block.startsWith('<reference_pages>\n')).toBe(true);
		const sentThen = `${TURN_CONTEXT_PREFIX}${block}\n\n<context_data>\n\nStory: x`;
		const replayed = replayWithContextCarry(carried, 'I draw my sword.');
		expect(replayed.startsWith(`${TURN_CONTEXT_PREFIX}${block}\n\n`)).toBe(true);
		expect(sentThen.startsWith(replayed.slice(0, replayed.indexOf('I draw')))).toBe(true);
		expect(replayWithContextCarry(undefined, 'I draw my sword.')).toBe('I draw my sword.');
		expect(renderContextCarry({ v: 1, parts: [] })).toBe('');
	});

	it('sends a value again when it comes back, and retires the one it replaced', () => {
		const sheet = (hp: number) => `[Health]: ${hp} of 10\n[Inventory]: a sword`;
		const state = carryPageOptions('player');
		const records: ContextCarryRecord[] = [];
		const turn = (hp: number) => {
			const delta = carryPageDelta(sheet(hp), sentCarryLines(records).get('player'), state);
			records.push({ v: 1, parts: [{ key: 'player', lines: delta.lines, ...(delta.retired.length ? { retired: delta.retired } : {}) }] });
			return delta;
		};
		expect(turn(10).lines).toEqual(['[Health]: 10 of 10', '[Inventory]: a sword']);
		expect(turn(8)).toEqual({ lines: ['[Health]: 8 of 10'], retired: [['', '[Health]: 10 of 10']] });
		expect(turn(10)).toEqual({ lines: ['[Health]: 10 of 10'], retired: [['', '[Health]: 8 of 10']] });
		expect(turn(10)).toEqual({ lines: [], retired: [] });
	});

	it('says so when a label leaves the sheet, once', () => {
		const state = carryPageOptions('player');
		const first: ContextCarryRecord = record('player', ['[Conditions]: poisoned', '[Inventory]: a sword']);
		const cured = carryPageDelta('[Inventory]: a sword', sentCarryLines([first]).get('player'), state);
		expect(cured).toEqual({ lines: ['(no longer listed: [Conditions])'], retired: [['', '[Conditions]: poisoned']] });
		const second: ContextCarryRecord = { v: 1, parts: [{ key: 'player', ...cured }] };
		expect(carryPageDelta('[Inventory]: a sword', sentCarryLines([first, second]).get('player'), state)).toEqual({ lines: [], retired: [] });
		// A sheet cut for room does not claim that what it left out is gone.
		expect(carryPageDelta('[Inventory]: a sword\n[Omitted for context budget: Conditions]', sentCarryLines([first]).get('player'), state).lines)
			.toEqual(['[Omitted for context budget: Conditions]']);
	});

	it('keeps a card that left the scene, and never retires lines of pages that rotate', () => {
		const sent = sentCarryLines([record('characters', card('waiting').split('\n'))]);
		const onlyCorvus = card('waiting').split('\n').slice(0, 4).join('\n');
		expect(carryPageDelta(onlyCorvus, sent.get('characters'), carryPageOptions('characters'))).toEqual({ lines: [], retired: [] });
		const wiki = sentCarryLines([record('wiki', ['Wiki:', '- one', '- two'])]);
		expect(carryPageDelta('Wiki:\n- two', wiki.get('wiki'), carryPageOptions('wiki'))).toEqual({ lines: [], retired: [] });
	});

	it('keeps each character belief packet apart', () => {
		const first = carryPageDelta('NPC belief packets:\n- Jorah [a]:\n  Current plan: not established', undefined).lines;
		const sent = sentCarryLines([record('beliefPackets', first)]);
		expect(carryPageDelta('NPC belief packets:\n- Jorah [a]:\n  Current plan: not established\n- Dany [b]:\n  Current plan: not established',
			sent.get('beliefPackets'), carryPageOptions('beliefPackets')).lines).toEqual(['NPC belief packets:', '- Dany [b]:', '  Current plan: not established']);
	});

	it('can be switched off', () => {
		expect(contextCarryEnabled({})).toBe(true);
		expect(contextCarryEnabled({ MTHERIOS_CONTEXT_CARRY: 'off' })).toBe(false);
	});
});
