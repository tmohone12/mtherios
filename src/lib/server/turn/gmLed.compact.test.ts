import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { checkCompactEvidence, COMPACT_GM_TURN_REMINDER, GM_WORLD_UPDATE_FIELDS, gmLedInstruction, recoverGmUpdateObject } from './gmLed';
import { localRuleIds, selectSituationalRules } from './situationalRules';
import { countTokens } from '$lib/utils/tokens';
import { renderNarrationSpecialistContext, type NarrationSpecialists } from './turnDecisions';

describe('situational GM contract', () => {
	const instruction = (compactScene: string, tools: string[] = []) => gmLedInstruction({ compactScene, tools });
	it('retains all update shapes and validation reminders even on a quiet turn', () => {
		const quiet = instruction('I sit quietly.');
		for (const [name, full] of GM_WORLD_UPDATE_FIELDS) {
			const shape = full.match(/^(\[\{.*\}\]) /)?.[1] ?? '';
			expect(quiet).toContain('- ' + name + ': ' + shape);
		}
		expect(quiet).toContain('<update_world>{}</update_world>');
		expect(quiet).toContain('verbatim');
		expect(quiet).not.toContain('campaign.entriesAround');
		expect(instruction('I need the exact words.', ['recall'])).toContain('campaign.entriesAround');
		expect(countTokens(quiet)).toBeLessThan(countTokens(gmLedInstruction({ tools: [] })) * 0.6);
	});

	it.each([undefined, 'I watch the gate.'])('respects an upstream player check while keeping GM dice (%s)', compactScene => {
		const decided = gmLedInstruction({ compactScene, tools: ['gmRollDice'], playerCheckDecided: true });
		expect(decided).toContain('<action_check>');
		expect(decided).toContain('gmRollDice');
		expect(decided).toContain('<update_world>');
		expect(decided).not.toMatch(/No other model|askPlayerToRoll|\{\{check:/);
	});

	it.each([undefined, 'I watch the gate.'])('leaves an unusable check to GM judgment when dice are unavailable (%s)', compactScene => {
		const specialists = { gmToolObservations: [], actorDecisions: [], actionCheckUnavailable: true } as unknown as NarrationSpecialists;
		const prompt = gmLedInstruction({ compactScene, tools: [] }) + renderNarrationSpecialistContext(specialists);
		expect(prompt).toContain('Judge the attempt yourself. Decide the outcome on plain sense.');
		expect(prompt).not.toMatch(/gmRollDice|askPlayerToRoll|attempt is (?:settled|routine)/);
	});

	it('distinguishes handing something over from mentioning or refusing it', () => {
		const transfer = instruction('I hand Mara the Sealed Letter.');
		expect(transfer).toContain('"op":"item_transfer","target":"giver"');
		expect(transfer).toContain('A refused offer changes nothing.');
		expect(instruction('I study the seal.')).not.toContain('"target":"giver"');
		expect(COMPACT_GM_TURN_REMINDER).toContain('A mention, offer or refusal alone cannot transfer it.');
		expect(COMPACT_GM_TURN_REMINDER).not.toContain('Do not duplicate or transfer items');
	});

	it('repairs one stray array closer while preserving quoted brackets and escapes', () => {
		const intended = { effects: [{ source: { quote: 'Mara says "now ]" by [the gate].' } }],
			characters: [{ name: 'Mara', currentAction: 'watch' }] };
		const raw = JSON.stringify(intended);
		expect(recoverGmUpdateObject(raw.replace('"Mara",', '"Mara"],'))).toEqual(intended);
		for (const invalid of [raw, raw.slice(0, -1), '{"x":1],"y":2],"z":3}', '{"x":1],"y":}',
			'[{"x":1],"y":2}]', '{"x": ["Mara", "Ilan"}', '{"x":"a],\\"b", "y":1}']) {
			expect(recoverGmUpdateObject(invalid)).toBeNull();
		}
	});

	it('requires evidence for personal changes without losing unrelated character updates', () => {
		const passage = 'Mara swears loyalty to Ilan. Toma walks out. Aeron accepts the truce.';
		const update = worldStateUpdateSchema.parse({ characters: [
			{ name: 'Mara', relationship: 'ally', affinity_delta: 3, affinity_reason: 'New confidence',
				goals: ['Protect Ilan'], developments: ['Mara swore loyalty.'], evidence: 'Mara swears loyalty to Ilan.' },
			{ name: 'Toma', present: false, relationship: 'friend', affinity_delta: 5, affinity_reason: 'A promise was kept',
				goals: ['Return at noon'], developments: ['Trust was restored.'], evidence: 'Toma now trusts Ilan.' },
			{ name: 'Aeron', affinity_delta: 2, affinity_reason: 'Aeron accepts the truce.' },
		], relationships: [
			{ sourceName: 'Mara', targetName: 'Ilan', type: 'serves', evidence: 'Mara swears loyalty to Ilan.' },
			{ sourceName: 'Toma', targetName: 'Ilan', type: 'related-to' },
		] });
		const checked = checkCompactEvidence(update, passage);
		expect(checked.update.characters[0]).toEqual(update.characters[0]);
		expect(checked.update.characters[2].affinity_delta).toBe(2);
		expect(checked.update.characters[1]).toMatchObject({ present: false, relationship: null, goals: [] });
		expect(checked.update.characters[1].affinity_delta).toBeUndefined();
		expect(checked.update.characters[1].developments).toBeUndefined();
		expect(checked.update.relationships.map(row => row.type)).toEqual(['serves']);
		expect(checked.warnings).toHaveLength(2);
		expect(update.characters[1].affinity_delta).toBe(5);
		expect(instruction('I introduce a new friend.')).toContain('evidence field quoting');
		expect(instruction('I sit down.')).toContain('evidence field quoting');
	});

	it('keeps active promises until this passage supports a change', () => {
		const evidence = 'She returns the silver, discharging the debt.';
		const update = worldStateUpdateSchema.parse({ time_delta: 'a minute', agreements: [
			{ action: 'fulfill', id: 'seal' }, { action: 'break', id: 'oath', reason: 'He will break it later.' },
			{ action: 'fulfill', id: 'silver', reason: evidence }, { action: 'create', parties: ['A', 'B'], category: 'promise', terms: 'Return.' },
		] });
		const checked = checkCompactEvidence(update, 'A new promise. ' + evidence);
		expect(checked.update.agreements.map(row => row.action)).toEqual(['fulfill', 'create']);
		expect(checked.update.agreements[0].id).toBe('silver');
		expect(checked.warnings).toHaveLength(2);
		expect(update.agreements).toHaveLength(4);
		expect(checked.update.time_delta).toBe('a minute');
		expect(instruction('We negotiate a treaty.')).toContain('include reason quoting');
		expect(instruction('I check the letter.')).toContain('include reason quoting');
	});

	it.each([
		['I parry the blade.', 'effects'], ['I pay seven crowns.', 'effects'],
		['We travel over the pass.', 'locations'], ['I negotiate a truce with the council.', 'factions'],
		['I search for a clue.', 'timeline_events'], ['I introduce a new companion.', 'characters'],
	])('supplies relevant detail for %s', (scene, key) => {
		const detail = GM_WORLD_UPDATE_FIELDS.find(([id]) => id === key)![1];
		expect(instruction(scene)).toContain(detail);
		expect(instruction('I stand still.')).not.toContain(detail);
	});

	it('defers to explicit decisions, retaining ambiguous author rules on local fallback', () => {
		const rules = ['During combat', 'During trade', 'Outside combat', 'When the ash moon rises', 'During combat or mourning', 'During travel']
			.map((trigger, i) => ({ id: String(i), trigger, label: trigger, text: trigger }));
		expect(localRuleIds(rules, 'We draw swords and fight.')).toEqual(['0', '2', '3', '4']);
		expect(localRuleIds(rules, 'We pay the fare to sail.')).toEqual(['1', '2', '3', '4', '5']);
		expect(selectSituationalRules(rules, [])).toEqual([]);
		expect(selectSituationalRules(rules, null)).toEqual(rules);
	});
});
