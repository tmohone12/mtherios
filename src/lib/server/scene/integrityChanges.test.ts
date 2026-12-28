import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { feast } from '../evals/jadeCup';
import { parseStateExtractionResult } from '../turn/classifierExtraction';
import { checkCompactEvidence, readGmWorldUpdateArgs } from '../turn/gmLed';
import { guardSceneUpdate } from './integrity';
import { supportsActorEffect, supportsCondition, supportsRecipient } from './integrityMechanics';

const smile = 'Aruaria nods and smiles.';
const empty = worldStateUpdateSchema.parse({});
function check(narration: string, raw: unknown, gm = false) {
	const { ctx } = feast();
	const update = gm ? checkCompactEvidence(worldStateUpdateSchema.parse(readGmWorldUpdateArgs(raw).update), narration).update
		: parseStateExtractionResult(JSON.stringify({ update: raw, dueEventFeedback: [] }), { narration, dueEventCandidates: [] }).update;
	return guardSceneUpdate({ storyId: ctx.story.id, entities: ctx.entities, events: ctx.events, agreements: ctx.agreements,
		authoredByGm: gm, update, narration }).update;
}

describe('amendments require the change they propose', () => {
	it('separates actual receipt in either quote order from a promise, a denial and nearby speech', () => {
		const fact = 'two candles work';
		const claim = (evidence: string, text: string) => check(evidence, { timeline_events: [{
			type: 'marriage', title: text, status: 'committed', actor_names: ['Khiara IV'], target_names: ['Aruaria'],
			actor_claims: [{ kind: 'learned', known_by: ['Mhea'], text, evidence }],
		}] }).timeline_events;
		for (const evidence of ['“Two candles work,” Aureon tells Mhea.', 'Aureon tells Mhea, “Two candles work.”']) {
			expect(claim(evidence, 'Two candles work')).toMatchObject([{ type: 'reveal', title: 'Attributed disclosure',
				actor_names: [], target_names: [], actor_claims: [{ known_by: ['mhea'] }] }]);
		}
		for (const evidence of ['Aureon promises to tell Mhea that two candles work.',
			'Aruaria sings, “Aureon tells Mhea that two candles work.”', 'Mhea hears a rumor that two candles work.',
			'Mhea hears that two candles work unless the moon is full.']) expect(claim(evidence, fact), evidence).toEqual([]);
		for (const evidence of ['Mhea hears nothing about how the candles work.',
			'Mhea hears a bell while Aureon secretly tells Aruaria that two candles work.']) expect(claim(evidence, evidence)).toEqual([]);
	});
	it('applies the same branch, revision and disclosure boundaries to recipients and previous receipts', () => {
		const { ctx } = feast(true);
		const storyId = ctx.story.id;
		const narration = 'Aureon tells Mhea that two candles work.';
		const text = 'two candles work';
		const update = worldStateUpdateSchema.parse({ timeline_events: [{ type: 'reveal', title: 'Disclosure', status: 'committed',
			actor_claims: [{ kind: 'learned', known_by: ['Mhea'], text, evidence: narration }] }] });
		const args = { storyId, scope: { storyId, position: 711, revision: 34 }, narration, update, entities: ctx.entities };
		for (const metadata of [{ sealed: true }, { branchId: 'foreign' }, { audienceIds: ['aureon'] }, { revoked: true },
			{ effectiveFromPosition: 850 }, { effectiveToPosition: 711 }, { nonCanon: true }, { povCharacterId: 'aruaria' }]) {
			const entities = ctx.entities.map(row => row.id === 'mhea' ? { ...row, metadata } : row);
			expect(guardSceneUpdate({ ...args, entities }).update.timeline_events).toEqual([]);
			const prior = { storyId, status: 'committed', visibility: 'player_known',
				metadata: { ...metadata, actorClaims: [{ kind: 'learned', knownBy: ['mhea'], text }] } };
			expect(guardSceneUpdate({ ...args, events: [prior] }).update.timeline_events).toHaveLength(1);
		}
	});
	it('does not let a real but unrelated quote support a manufactured record', () => {
		expect(check(smile, {
			agreements: [{ action: 'fulfill', id: 'fire', evidence: smile }],
			campaign_state: [{ kind: 'current', key: 'spying', statement: 'Aureon watched Leng Ma using the candles.',
				evidence: smile, expected_source_entry_id: null }],
			characters: [{ name: 'Mhea', entityId: 'mhea', party_member: true, party_role: 'wife', currentGoal: 'Betray Aureon',
				currentPlan: 'Spying', goals: ['Kill Aruaria.'], presentation: 'Black silk.', currentLocation: 'Lys', present: true }],
			timeline_events: [{ type: 'marriage', title: 'Mhea and Aureon were married', description: smile,
				status: 'committed', actor_names: ['Aureon'], target_names: ['Mhea'] }],
			story_beats: [{ title: 'Aureon the spy', description: smile }],
			lorebook_entries: [{ type: 'concept', name: 'Glass candles', description: 'Acquired from a blood mage.' },
				{ type: 'faction', name: 'The Watch', description: 'A new army.', known_members: ['Mhea'], faction_strength: { soldiers: 500 } }],
			conversations: [{ npcName: 'Aruaria', topicSummary: smile, npcLearned: ['Aureon spies on Leng Ma.'] }],
			faction_standing: [{ faction: 'The Watch', delta: 1, quote: smile, reason: 'An alliance' }],
			player_reputation: 'Known throughout Leng as a spy.', player_ledger: 'Gained a dagger.', mood: 'betrayal', time_delta: '5 days',
			meter_changes: [{ name: 'Threat', initial: 3, delta: 2, max: 10, reason: 'unrelated' }],
		})).toEqual(empty);
	});
	it('keeps a genuinely witnessed marriage and refuses a guestbook or a planned wedding', () => {
		const marriage = 'Aureon married Aruaria by jade cup.';
		const record = { action: 'create', parties: ['Aureon', 'Aruaria'], category: 'marriage', terms: marriage };
		const event = { type: 'marriage', actor_names: ['Aureon'], target_names: ['Aruaria'], status: 'committed', title: 'Jade cup' };
		for (const evidence of ['Aruaria signs a guestbook.', 'Aureon and Aruaria sign a guestbook.', 'Aureon and Aruaria plan a wedding.']) {
			expect(check(evidence, { agreements: [{ ...record, evidence }], timeline_events: [{ ...event, description: evidence }] })).toEqual(empty);
		}
		const result = check(marriage, { agreements: [{ ...record, evidence: marriage }], timeline_events: [{ ...event, description: marriage }] });
		expect(result.agreements).toHaveLength(1);
		expect(result.timeline_events).toHaveLength(1);
	});
	it('ties the resolution action to this agreement and handles the GM reason field', () => {
		const evidence = 'Aureon and Aruaria complete the second wedding rite on Marahai.';
		const raw = { action: 'fulfill', id: 'fire' };
		expect(check(evidence, { agreements: [{ ...raw, evidence }] }).agreements).toHaveLength(1);
		expect(check(evidence, { agreements: [{ ...raw, reason: evidence }] }, true).agreements).toHaveLength(1);
		expect(check(evidence, { agreements: [{ ...raw, id: 'consort', evidence }, { ...raw, action: 'break', evidence },
			{ ...raw, id: 'foreign', evidence }] })).toEqual(empty);
		const unrelated = 'Aruaria completes a tour of the port on Marahai.';
		expect(check(unrelated, { agreements: [{ ...raw, evidence: unrelated }] })).toEqual(empty);
	});
	it('distinguishes third-party and player affinity and the actual subject of a feeling', () => {
		const change = { name: 'Aruaria', entityId: 'aruaria', affinity_delta: 2, affinity_reason: 'Gaining trust.' };
		for (const evidence of ['Aruaria now trusts Mhea more than ever.', 'Aruaria finds Mhea angry.', 'Aruaria no longer trusts Aureon.']) {
			expect(check(evidence, { characters: [{ ...change, emotionalState: 'angry', evidence }] })).toEqual(empty);
		}
		const evidence = 'Aruaria now trusts Aureon more after he returned the seal.';
		expect(check(evidence, { characters: [{ ...change, evidence }] }).characters[0]?.affinity_delta).toBe(2);
		const feeling = 'Aruaria is angry.';
		expect(check(feeling, { characters: [{ name: 'Aruaria', emotionalState: 'angry' }] }, true).characters[0]?.emotionalState).toBe('angry');
	});
	it('keeps uniquely supported GM clothing, location, intentions and party actions without a classifier quote', () => {
		const passage = 'Mhea dons black silk. Mhea enters the library. Mhea joins the party as guide. Mhea intends to find the map.';
		const result = check(passage, { characters: [{ name: 'Mhea', presentation: 'Black silk.', currentLocation: 'library',
			party_member: true, party_role: 'guide', currentPlan: 'Find the map.' }] }, true);
		expect(result.characters[0]).toMatchObject({ presentation: 'Black silk.', currentLocation: 'library',
			party_member: true, party_role: 'guide', currentPlan: 'Find the map.' });
		expect(check(smile, { characters: [{ name: 'Aruaria', evidence: smile, party_member: true, party_role: 'wife',
			goals: ['Smile at the guard.'], presentation: 'Scarlet gown', currentPlan: 'Betray Aureon' }] })).toEqual(empty);
	});
	it('matches the subject and the action and records an excerpt of a move once', () => {
		const action = 'orders the guards to close the doors';
		const evidence = 'Aruaria ' + action + '.';
		const move = { name: 'Aruaria', lastIndependentAction: action, independentActionEvidence: evidence };
		const result = check(evidence, { characters: [move], timeline_events: [
			{ type: 'scheme', status: 'committed', title: 'The hall is locked', description: evidence },
		] });
		expect(result.characters[0]?.lastIndependentAction).toBe(action);
		expect(result.timeline_events).toEqual([]);
		for (const [independentActionEvidence, lastIndependentAction] of [['Aruaria did not sink the foreign ship.', 'sink the foreign ship'],
			['As Aruaria watches, Mhea orders the guards to close the doors.', action],
			['Aruaria hears that Mhea orders the guards to close the doors.', action]]) {
			expect(check(independentActionEvidence, { characters: [{ ...move, lastIndependentAction, independentActionEvidence }] })).toEqual(empty);
		}
	});
	it('distinguishes a notable placed object from a bystander, retaining only sourced description', () => {
		const item = { name: 'candle', location: 'dais', description: 'A magical blood candle.' };
		expect(check('Khiara IV stands beside a candle on the dais.', { items: [item] })).toEqual(empty);
		expect(check('The brass candle stands on the dais.', { items: [item] }).items[0]).toMatchObject({ name: 'candle', location: 'dais', description: null });
	});
	it('keeps named evidenced GM faction changes and ordinary lore without importing unrelated members or numbers', () => {
		const quote = 'Mhea joins the Watch. The Watch now commands 40 soldiers. The North Gate is sealed by the Great Seal.';
		const result = check(quote, {
			factions: [{ name: 'The Watch', members_joined: ['Mhea', 'Aruaria'], strength: { soldiers: 40, ships: 80 } }],
			lorebook_entries: [{ name: 'North Gate', type: 'concept', description: 'The North Gate is sealed by the Great Seal.' }],
		}, true);
		expect(result.lorebook_entries).toHaveLength(2);
		const watch = result.lorebook_entries.find(row => row.name === 'The Watch');
		expect(watch?.known_members).toEqual(['Mhea']);
		expect(watch?.faction_strength?.soldiers).toBe(40);
		expect(watch?.faction_strength?.ships).toBeUndefined();
	});
	it('blocks an unrelated place, false faction enrollment and invented biography through GM introductions', () => {
		const entrance = 'Tala Venn, a courier, arrives bearing a sealed dispatch.';
		const observed = 'Aruaria watches Mhea join the Watch.';
		const result = check(entrance + ' ' + observed, {
			characters: [
				{ name: 'Tala Venn', description: 'A priestess of the black flame.', rank: 'Queen', traits: ['Fanatical'] },
				{ name: 'Aruaria', faction_tags: ['the Watch'], faction_evidence: [{ faction: 'the Watch', quote: observed }] },
			],
			locations: [{ name: 'A secret room', current: true }, { name: 'Hall of Ten Thousand Tigers, Leng Yi', current: true }],
		}, true);
		expect(result.locations).toEqual([]);
		expect(result.characters).toHaveLength(1);
		expect(result.characters[0]).toMatchObject({ name: 'Tala Venn', description: entrance, traits: [] });
		expect(result.characters[0].rank).toBeUndefined();
	});
	it('accepts a sourced established duration and explicit named resource debit, but never a conflicting number', () => {
		const result = check('Three riders arrive. 5 minutes pass. Public alarm falls by 2.', {
			time_delta: '5 minutes', meter_changes: [{ name: 'Public alarm', delta: -2 }, { name: 'Public alarm', delta: 3 }],
		});
		expect(result.time_delta).toBe('5 minutes');
		expect(result.meter_changes).toMatchObject([{ name: 'Public alarm', delta: -2, reason: 'Public alarm falls by 2.' }]);
	});
	it('binds a transfer and a cure to their own object and recipient', () => {
		const handoff = 'Aruaria hands Mhea the brass key while speaking to Aureon.';
		const passing = { op: 'item_transfer', item: 'brass key', source: { quote: handoff } };
		expect(supportsActorEffect(handoff, { name: 'Aruaria' }, passing)).toBe(true);
		expect(supportsRecipient({ name: 'Mhea' }, passing)).toBe(true);
		expect(supportsRecipient({ name: 'Aureon' }, passing)).toBe(false);
		const smile = 'Aruaria gives Mhea a smile while looking at the brass key.';
		expect(supportsActorEffect(smile, { name: 'Aruaria' }, { ...passing, source: { quote: smile } })).toBe(false);
		expect(supportsCondition('Aruaria removes her gloves to inspect her injured left eye.', 'Injured left eye')).toBe(false);
		expect(supportsCondition('Aruaria’s injured left eye is healed.', 'Injured left eye')).toBe(true);
	});
	it('accepts common object-first and character-first gameplay wording without guessing the patient', () => {
		for (const [quote, effect] of [
			['The merchant hands Mira a healing potion.', { op: 'item_acquire', item: 'healing potion' }],
			['A dart hits Mira for 3 damage.', { op: 'resource_delta', resource: 'hp', delta: -3 }],
			['Mira tosses two coils of rope to Bram.', { op: 'item_transfer', item: 'rope', quantity: 2 }],
			['Mira lands badly and her left arm snaps.', { op: 'condition_add', condition: 'broken left arm' }],
			['The poison leaves Mira’s blood.', { op: 'condition_remove', condition: 'poisoned' }],
		] as const) {
			const proposal = { ...effect, source: { quote } };
			expect(supportsActorEffect(quote, { name: 'Mira' }, proposal), quote).toBe(true);
			expect(supportsActorEffect(quote, { name: 'Bram' }, proposal), quote).toBe(false);
			if ('condition' in effect) expect(supportsCondition(quote, effect.condition)).toBe(true);
		}
	});
});
