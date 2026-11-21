import { describe, expect, it } from 'vitest';
import { promptPresetDocumentSchema, PROMPT_SITUATIONAL_SECTIONS_MAX } from '$lib/contracts/promptPresets';
import { BUILT_IN_NARRATIVE_PRESET, compileNarrativePreset, type NarrativePresetStory } from './narrativePreset';
import { interpretSituationalRules, renderSituationalRules, renderSituationalRulesBlock, selectSituationalRules, situationalRuleQuestions, situationalRulesReceipt, type SituationalRule } from './situationalRules';

const story: NarrativePresetStory = { headerPrompt: null, metadata: {}, settings: {}, genre: null, title: 'Test' };
const choice = (value: string, confidence = 0.9, others: Record<string, number> = {}) => ({ choice: value, confidence, probabilities: { [value]: confidence, ...others } });
const rules: SituationalRule[] = [
	{ id: 'war', label: 'War', trigger: 'When a battle or a duel is fought.', text: 'Battles cost men.' },
	{ id: 'coin', label: 'Coin', trigger: 'When money changes hands', text: 'A dragon is 210 stags.' },
	{ id: 'intrigue', label: 'Intrigue', trigger: 'When someone schemes or lies', text: 'Schemers want something.' },
];

function withSituational(count = 1) {
	return promptPresetDocumentSchema.safeParse({ schemaVersion: 1, sections: [
		...BUILT_IN_NARRATIVE_PRESET.sections,
		...Array.from({ length: count }, (_, index) => ({ kind: 'text', id: `rule-${index}`, label: `Rule ${index}`, template: `Rule text ${index} for {{story.title}}.`, trigger: 'When a battle or a duel is fought' })),
	] });
}

describe('situational preset sections', () => {
	it('leave the standing instructions and are returned on their own', () => {
		const parsed = withSituational();
		expect(parsed.success).toBe(true);
		const compiled = compileNarrativePreset(parsed.data!, story);
		expect(compiled.system).toBe(compileNarrativePreset(BUILT_IN_NARRATIVE_PRESET, story).system);
		expect(compiled.situationalRules).toEqual([{ id: 'rule-0', label: 'Rule 0', trigger: 'When a battle or a duel is fought', text: 'Rule text 0 for Test.' }]);
		expect(compiled.sections.find(section => section.id === 'rule-0')).toMatchObject({ included: true, trigger: 'When a battle or a duel is fought' });
		expect(compiled.sections.find(section => section.id === 'prose')?.trigger).toBeNull();
	});

	it('a disabled situational section is not sent, and a preset without triggers has none', () => {
		const document = withSituational().data!;
		document.sections[document.sections.length - 1].enabled = false;
		expect(compileNarrativePreset(document, story).situationalRules).toEqual([]);
		expect(compileNarrativePreset(BUILT_IN_NARRATIVE_PRESET, story).situationalRules).toEqual([]);
	});

	it('are limited in number and need a real trigger', () => {
		expect(withSituational(PROMPT_SITUATIONAL_SECTIONS_MAX).success).toBe(true);
		expect(withSituational(PROMPT_SITUATIONAL_SECTIONS_MAX + 1).success).toBe(false);
		expect(promptPresetDocumentSchema.safeParse({ schemaVersion: 1, sections: [...BUILT_IN_NARRATIVE_PRESET.sections,
			{ kind: 'text', id: 'short', label: 'Short', template: 'x', trigger: 'war' }] }).success).toBe(false);
	});
});

describe('choosing the rules for a turn', () => {
	it('asks one question per rule, worded from its trigger', () => {
		const questions = situationalRuleQuestions(rules) as Record<string, { type: string; criteria: Record<string, string> }>;
		expect(Object.keys(questions)).toEqual(['rule_0', 'rule_1', 'rule_2']);
		expect(questions.rule_0.type).toBe('choice');
		expect(questions.rule_0.criteria.applies.startsWith('When a battle or a duel is fought: ')).toBe(true);
		expect(Object.keys(questions.rule_1.criteria)).toEqual(['applies', 'not_now']);
		expect(situationalRuleQuestions([])).toEqual({});
	});

	it('keeps the rules that apply, the ones in real doubt and the ones with no answer', () => {
		expect(interpretSituationalRules(rules, { rule_0: choice('applies'), rule_1: choice('not_now'), rule_2: choice('not_now', 0.6, { applies: 0.4 }) })).toEqual(['war', 'intrigue']);
		expect(interpretSituationalRules(rules, { rule_0: choice('not_now'), rule_1: choice('not_now') })).toEqual(['intrigue']);
		expect(interpretSituationalRules(rules, { rule_0: choice('not_now'), rule_1: choice('something else'), rule_2: choice('not_now') })).toEqual(['coin']);
	});

	it('sends every rule when nothing was decided and only the chosen ones otherwise', () => {
		expect(selectSituationalRules(rules, null)).toEqual(rules);
		expect(selectSituationalRules(rules, ['coin'])).toEqual([rules[1]]);
		expect(selectSituationalRules(rules, [])).toEqual([]);
	});

	it('renders each rule under its label', () => {
		const text = renderSituationalRules([rules[0], rules[1]]);
		expect(text).toContain('## War\nBattles cost men.');
		expect(text).toContain('## Coin\nA dragon is 210 stags.');
		expect(text).not.toContain('Intrigue');
		expect(renderSituationalRulesBlock([rules[0]])).toBe(`<situational_rules>\n${renderSituationalRules([rules[0]])}\n</situational_rules>`);
		expect(renderSituationalRulesBlock([])).toBe('');
		expect(renderSituationalRulesBlock(undefined)).toBe('');
	});

	it('records what was sent and held for the turn receipt', () => {
		expect(situationalRulesReceipt(rules, [rules[2], rules[0]], true)).toEqual({ decided: true, sent: ['war', 'intrigue'], held: ['coin'] });
		expect(situationalRulesReceipt(rules, rules, false)).toEqual({ decided: false, sent: ['war', 'coin', 'intrigue'], held: [] });
		expect(situationalRulesReceipt([], [], false)).toBeNull();
	});
});
