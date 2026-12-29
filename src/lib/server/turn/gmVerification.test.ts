import { describe, expect, it, vi } from 'vitest';
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
import { readGmWorldUpdateArgs } from './gmLed';
import type { GmWorldUpdate } from './orchestrator';
import { parseStateExtractionResult } from './worldUpdate';
import { applyWorldVerification as apply, buildWorldVerificationCandidates as build } from './gmVerification';

function parsed(raw: unknown): GmWorldUpdate {
	const { update, dueEventFeedback, summary } = readGmWorldUpdateArgs(raw);
	return { ...parseStateExtractionResult(JSON.stringify({ update, dueEventFeedback })), summaries: summary ? [summary] : [] };
}

const oath = { action: 'create', category: 'oath', parties: ['Mara', 'Tomas'], terms: 'Mara swore allegiance to Tomas.' };
const delay = '“Give me three days to consider your offer.”';

describe('accepted GM update verification', () => {
	it('separates identically titled events by location, preserving Eastwatch', () => {
		const gm = parsed({ timeline_events: ['Eastwatch', 'Westwatch'].map(location_name =>
			({ title: 'Gate opened', status: 'committed', location_name })) });
		const text = 'The gate opens at Eastwatch. They say the gate opened at Westwatch.';
		const candidates = build(gm, text);
		expect(candidates).toHaveLength(1);
		const result = apply(gm, text, new Map([[candidates[0].id, 'intent']]), 'enforce');
		expect(result.gmWorldUpdate?.update.timeline_events).toEqual(gm.update.timeline_events.slice(0, 1));
		expect(candidates[0].evidence).toMatchObject({ proposal: { location_name: 'Westwatch' }, sentences: [{ number: 2 }] });
		expect(build(gm, 'They say the gate opened.')).toEqual([]);
		expect(build(gm, 'They say the gate opened at NewWestwatch.')).toEqual([]);
		expect(build(gm, 'Between Eastwatch and Westwatch they say the gate opened.')).toEqual([]);
		const both = build(gm, 'They say the gate opened at Eastwatch. They say the gate opened at Westwatch.');
		expect(new Set(both.map(c => c.id)).size).toBe(2);
	});

	it('abstains when events differ only in fields that cannot be shared', () => {
		const gm = parsed({ timeline_events: ['PRIVATE A', 'PRIVATE B'].map(secret =>
			({ title: 'Gate opened', status: 'committed', memory_impact: { secret } })) });
		expect(build(gm, 'They say the gate opened.')).toEqual([]);
	});

	it('includes confirmation for both the death event and character status', () => {
		const gm = parsed({ timeline_events: [{ title: 'Death of Tomas', type: 'death', status: 'committed' }],
			characters: [{ name: 'Tomas', status: 'deceased' }] });
		const text = 'They say Tomas died. The physician confirms that Tomas died.';
		const candidates = build(gm, text);
		expect(candidates).toHaveLength(2);
		for (const candidate of candidates) expect(candidate.evidence).toMatchObject({
			sentences: [{ number: 1 }, { number: 2, text: 'The physician confirms that Tomas died.' }] });
		expect(build(gm, `${text} Tomas lies still. Tomas is buried.`)).toEqual([]);
	});

	it('includes the outcome after the attempt for an unquoted event', () => {
		const gm = parsed({ timeline_events: [{ title: 'Gate opened', status: 'committed' }] });
		const [candidate] = build(gm, 'Mara tries to open the gate. The gate opens.');
		expect(candidate.evidence).toMatchObject({ sentences: [{ number: 1 }, { number: 2, text: 'The gate opens.' }] });
	});

	it.each(['update', 'fulfill', 'break'])('excludes inherited agreement visibility on %s', action => {
		const gm = parsed({ agreements: [{ ...oath, action, id: 'existing', terms: 'PRIVATE terms', reason: delay }] });
		expect(gm.update.agreements[0].secrecy).toBeUndefined();
		expect(build(gm, delay)).toEqual([]);
	});

	it('does not use an unrelated conditional as evidence for an unquoted oath', () => {
		const gm = parsed({ agreements: [oath] });
		expect(build(gm, 'Mara swears allegiance to Tomas. Lena says, ‘If it rains I will go home.’')).toEqual([]);
		expect(build(gm, delay)).toHaveLength(1);
	});

	it('withholds the deferred oath while preserving a separate handoff between its parties', () => {
		const quote = 'Mara hands Tomas the key.';
		const text = `${delay} ${quote}`;
		const gm = parsed({ agreements: [oath], effects: [
			{ op: 'item_transfer', target: 'Mara', to: 'Tomas', item: 'key', source: { quote } },
		] });
		const candidates = build(gm, text);
		expect(candidates).toHaveLength(1);
		expect(candidates[0].evidence).toMatchObject({ collection: 'agreements', sentences: [{ number: 1, text: delay }] });
		const result = apply(gm, text, new Map([[candidates[0].id, 'intent']]), 'enforce');
		expect(result.gmWorldUpdate).toEqual({ ...gm, operationCount: 1, update: { ...gm.update, agreements: [] } });
	});

	it('shadows an unaccepted oath by default; enforcing leaves a usable empty block', () => {
		const gm = parsed({ agreements: [oath] });
		const [candidate] = build(gm, delay);
		expect(candidate.id).toMatch(/^w_[a-z0-9_]+$/);
		expect(Object.keys(candidate.criteria).sort()).toEqual(['established', 'intent', 'uncertain', 'unsupported']);
		const choices = new Map([[candidate.id, 'intent']]);
		const shadow = apply(gm, delay, choices);
		expect(shadow.gmWorldUpdate).toBe(gm);
		expect(shadow.disagreements).toEqual([{ id: candidate.id, path: 'agreements[0]', choice: 'intent' }]);
		expect(apply(gm, delay, choices, 'enforce').gmWorldUpdate).toEqual(parsed({}));
		expect(gm.update.agreements).toHaveLength(1);
	});

	it.each(['Then Aegon changes his mind and accepts the ring from Su Lan.',
		'He waits. Then he takes it.', 'Aegon finally accepts the ring.'])('abstains on later acceptance: %s', outcome => {
		const quote = 'Su Lan offers Aegon the ring.';
		const passage = `${quote} Aegon refuses it.`;
		const gm = parsed({ effects: [{ op: 'item_transfer', target: 'Su Lan', to: 'Aegon', item: 'ring', source: { quote } }] });
		const [stale] = build(gm, passage);
		const final = `${passage} ${outcome}`;
		expect(build(gm, final)).toEqual([]);
		expect(apply(gm, final, new Map([[stale.id, 'unsupported']]), 'enforce').gmWorldUpdate).toEqual(gm);
	});

	it('binds only the refused transfer, not a valid handoff or the GM envelope', () => {
		const offer = 'Tomas offers Mara the ring.';
		const accept = 'Mara hands Tomas the key.';
		const narration = `${offer} She refuses it. ${accept}`;
		const gm = parsed({ summary: 'Only the key moved.', time_delta: '1 minute', effects: [
			{ op: 'item_transfer', target: 'Mara', to: 'Tomas', item: 'key', quantity: 2, source: { quote: accept } },
			{ op: 'item_transfer', target: 'Tomas', to: 'Mara', item: 'ring', source: { quote: offer }, note: 'PRIVATE' },
		] });
		gm.locallyNamedCharacters = ['Lena'];
		const candidates = build(gm, narration);
		expect(candidates).toHaveLength(1);
		expect(candidates[0].evidence).toEqual({ collection: 'effects', proposal: {
			op: 'item_transfer', target: 'Tomas', to: 'Mara', item: 'ring' },
			sentences: [{ number: 1, text: offer }, { number: 2, text: 'She refuses it.' }] });
		const result = apply(gm, narration, new Map([[candidates[0].id, 'unsupported']]), 'enforce');
		expect(result.gmWorldUpdate).toEqual({ ...gm, operationCount: 2, update: { ...gm.update, effects: gm.update.effects.slice(0, 1) } });
		expect(gm.update.effects).toHaveLength(2);
	});

	it.each([
		['Mara says, “If you free him, I will swear allegiance.”', { agreements: [oath] }],
		['Mara plans to attack the fort tomorrow.', { timeline_events: [{ title: 'Fort attacked', status: 'committed' }] }],
		['Tomas tries to open the gate.', { timeline_events: [{ title: 'Gate opened', status: 'committed' }] }],
		['Rumor has it that Tomas is dead.', { timeline_events: [{ title: 'Tomas is dead', type: 'death', status: 'committed' }] }],
		['They say Tomas died.', { characters: [{ name: 'Tomas', status: 'deceased', present: false, goals: ['PRIVATE'] }] }],
		['Mara attempts to stab Tomas.', { effects: [{ op: 'resource_delta', target: 'Tomas', resource: 'hp', delta: -5,
			source: { quote: 'Mara attempts to stab Tomas.' } }] }],
		['Rumour has it the fort fell.', { campaign_state: [{ key: 'fort', kind: 'current', statement: 'The fort fell.', evidence: 'Rumour has it the fort fell.' }] }],
	] as const)('checks a lasting claim: %s', (narration, raw) => {
		const gm = parsed(raw);
		const questions = build(gm, narration);
		expect(questions).toHaveLength(1);
		expect(JSON.stringify(questions)).not.toContain('PRIVATE');
		const { gmWorldUpdate: next } = apply(gm, narration, new Map([[questions[0].id, 'intent']]), 'enforce');
		if ('characters' in raw) {
			expect(next?.update.characters[0]).toMatchObject({ present: false, goals: ['PRIVATE'] });
			expect(next?.update.characters[0].status).toBeUndefined();
		} else expect(next?.operationCount).toBe(0);
	});

	it('ignores straightforward outcomes, unrelated dialogue and proposals already marked as such', () => {
		const text = 'Mara swears allegiance to Tomas. “I will consider the menu.” Rumors spread about the ship.';
		expect(build(parsed({ agreements: [oath], timeline_events: [
			{ title: 'Mara swore allegiance', status: 'committed' }, { title: 'Ship sunk', type: 'rumor', status: 'committed' },
			{ title: 'Ship leaves', status: 'scheduled' },
		] }), text)).toEqual([]);
		const attempt = 'Mara tries to grab the key.';
		expect(build(parsed({ effects: [{ op: 'item_acquire', item: 'key', target: 'Mara', modality: 'attempted', source: { quote: attempt } }] }), attempt)).toEqual([]);
	});

	it('distinguishes missing updates from explicit empty, and abstains on no usable decision', () => {
		for (const gm of [null, parsed({})]) {
			expect(build(gm, delay)).toEqual([]);
			expect(apply(gm, delay, new Map([['w_unknown', 'intent']]), 'enforce').gmWorldUpdate).toBe(gm);
		}
		const gm = parsed({ agreements: [oath] });
		const [candidate] = build(gm, delay);
		for (const choice of ['uncertain', 'established', 'drop', '']) {
			expect(apply(gm, delay, new Map([[candidate.id, choice]]), 'enforce')).toEqual({ gmWorldUpdate: gm, disagreements: [] });
		}
		const stale = new Map([[candidate.id, 'unsupported']]);
		expect(apply(gm, delay, stale, 'ENFORCE').gmWorldUpdate).toBe(gm);
		expect(apply(gm, 'I need time.', stale, 'enforce').gmWorldUpdate).toBe(gm);
		const changed = parsed({ agreements: [{ ...oath, terms: 'Other terms' }] });
		expect(apply(changed, delay, stale, 'enforce').gmWorldUpdate).toBe(changed);
	});

	it('sends only bounded public fields, deduplicates, and preserves overflow', () => {
		const text = 'PRIVATE bystander. Rumor has it Tomas died.';
		const death = { title: 'Tomas died', type: 'death', status: 'committed', memory_impact: { secret: 'PRIVATE' },
			actor_claims: [{ text: 'PRIVATE', known_by: ['Tomas'], evidence: 'PRIVATE evidence', kind: 'learned' }] };
		const gm = parsed({ characters: [{ name: 'Tomas', goals: ['PRIVATE'] }],
			conversations: [{ npcName: 'Tomas', topicSummary: 'PRIVATE', npcLearned: ['PRIVATE'] }],
			agreements: [{ ...oath, secrecy: 'secret', terms: 'PRIVATE' }, { ...oath, known_by: ['Tomas'], terms: 'PRIVATE' }],
			timeline_events: [{ ...death, visibility: 'secret', title: 'PRIVATE Tomas' }, { ...death, description: 'PRIVATE'.repeat(200) },
				death, death, ...Array.from({ length: 8 }, (_, i) => ({ ...death, title: `Tomas died #${i}` }))] });
		const candidates = build(gm, text);
		expect(candidates).toEqual(build(gm, text));
		expect(candidates).toHaveLength(6);
		expect(JSON.stringify(candidates)).not.toContain('PRIVATE');
		const choices = new Map(candidates.map(({ id }) => [id, 'unsupported']));
		const result = apply(gm, text, choices, 'enforce');
		expect(result.gmWorldUpdate?.update.timeline_events).toEqual([...gm.update.timeline_events.slice(0, 2), ...gm.update.timeline_events.slice(-3)]);
		expect(result.gmWorldUpdate?.update.agreements).toEqual(gm.update.agreements);
		expect(JSON.stringify(result.disagreements)).not.toMatch(/Tomas|PRIVATE/);
	});

	it('handles a multi-sentence transfer quote, excluding flavor fields', () => {
		const quote = 'Mara holds out a ring. Tomas pushes it away.';
		const gm = parsed({ effects: [{ op: 'item_acquire', target: 'Tomas', item: 'ring', description: 'PRIVATE', source: { quote } }] });
		const candidates = build(gm, quote);
		expect(candidates).toHaveLength(1);
		expect(JSON.stringify(candidates)).not.toContain('PRIVATE');
	});

	it('does not flag a completed event just because it happened at dawn or shares an actor with a plan', () => {
		const gm = parsed({ timeline_events: [{ title: 'Mara arrived', status: 'committed' }] });
		expect(build(gm, 'Mara arrived at dawn. Mara plans to buy a boat.')).toEqual([]);
	});

	it('distinguishes an actual oath from a separate request for time', () => {
		const gm = parsed({ agreements: [oath] });
		expect(build(gm, `Mara swore allegiance to Tomas. In another room, Lena said, ${delay}`)).toEqual([]);
	});

	it('checks a proposed binding relationship with direct evidence, preserving unrelated bonds', () => {
		const gm = parsed({ relationships: [
			{ type: 'serves', sourceName: 'Mara', targetName: 'Tomas', evidence: delay },
			{ type: 'member-of', sourceName: 'Al', targetName: 'Order' },
		] });
		const [candidate] = build(gm, delay);
		expect(candidate).toBeDefined();
		expect(apply(gm, delay, new Map([[candidate.id, 'intent']]), 'enforce').gmWorldUpdate?.update.relationships)
			.toEqual(gm.update.relationships.slice(1));
	});

	it('does not judge a separate valid transfer in a different clause of the same sentence', () => {
		const no = 'Mara refuses the ring';
		const yes = 'Tomas gives her the key';
		const text = `${no}, but ${yes}.`;
		const gm = parsed({ effects: [
			{ op: 'item_transfer', target: 'Tomas', to: 'Mara', item: 'ring', source: { quote: no } },
			{ op: 'item_transfer', target: 'Tomas', to: 'Mara', item: 'key', source: { quote: yes } },
		] });
		const candidates = build(gm, text);
		expect(candidates).toHaveLength(1);
		expect(candidates[0].evidence).toMatchObject({ proposal: { item: 'ring' } });
	});

	it('preserves the full quote when an attempted act subsequently succeeds', () => {
		const evidence = 'Mara attempts to unlock the gate. The gate opens.';
		const gm = parsed({ campaign_state: [{ key: 'gate', kind: 'current', statement: 'The gate stands open.', evidence }] });
		const [question] = build(gm, evidence);
		expect(question.evidence).toMatchObject({ sentences: [{ number: 1 }, { number: 2, text: 'The gate opens.' }] });
	});

	it('preserves a valid acceptance after an offer, and does not reject the refusal itself', () => {
		const quote = 'Tomas offers Mara the ring.';
		const gm = parsed({ effects: [{ op: 'item_transfer', target: 'Tomas', to: 'Mara', item: 'ring', source: { quote } }],
			timeline_events: [{ title: 'Mara refused a loan', status: 'committed' }] });
		expect(build(gm, `${quote} She accepts it. Mara refuses a loan.`)).toEqual([]);
	});

	it('assesses a deferral alongside a separate clear agreement, without inventing parties', () => {
		const other = { ...oath, parties: ['Lena', 'Kai'], terms: 'Lena swears to defend Kai.' };
		const gm = parsed({ agreements: [other, oath] });
		const text = `${delay} ${other.terms}`;
		const candidates = build(gm, text);
		expect(candidates).toHaveLength(1);
		expect(apply(gm, text, new Map([[candidates[0].id, 'intent']]), 'enforce').gmWorldUpdate?.update.agreements)
			.toEqual(gm.update.agreements.slice(0, 1));
	});

	it('does not send an unrelated anonymous conditional alongside an explicitly anchored oath', () => {
		const gm = parsed({ agreements: [{ ...oath, evidence: 'Mara swears fealty to Tomas.' }] });
		expect(build(gm, 'Mara swears fealty to Tomas. “If it rains I will go home.”')).toEqual([]);
	});
});
