import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { guardSceneUpdate } from './integrity';
import { sceneEffectRefusal } from './integrityEvidence';

const storyId = 'feast';
const person = (name: string, state: Record<string, unknown> = {}) =>
	({ id: 'actor_' + name, storyId, type: 'character', name, state });
const actors = ['Aureon', 'Aruaria', 'Mhea', 'Khiara IV', 'Vaeraerion'].map(name => person(name, name === 'Aureon' ? { isProtagonist: true } : {}));
const text = 'two glass candles work';
const disclosure = 'Aureon tells Aruaria and Mhea that two glass candles work.';
const claim = { text, evidence: disclosure, kind: 'learned', known_by: ['Aruaria', 'Mhea'] };
const reveal = { title: 'A disclosure', status: 'committed', type: 'reveal', actor_claims: [claim] };
const check = (raw: unknown, narration = disclosure, changes: Partial<Parameters<typeof guardSceneUpdate>[0]> = {}) =>
	guardSceneUpdate({ storyId, narration, entities: actors, update: worldStateUpdateSchema.parse(raw), ...changes });

describe('scene knowledge applied under the story lock', () => {
	it('keeps a directly attributed receipt even without a stated speaker', () => {
		const evidence = 'Mhea heard that two glass candles work.';
		const result = check({ timeline_events: [{ ...reveal, actor_claims: [{ ...claim, evidence }] }] }, evidence);
		expect(result.update.timeline_events[0].actor_claims?.[0].known_by).toEqual(['actor_Mhea']);
	});
	it('preserves a quoted uncertainty or correction without allowing its qualification to be clipped', () => {
		const changes = ['a third candle might work', 'the first candle does not work'];
		for (const correction of changes) {
			const evidence = 'Aureon tells Mhea that ' + correction + '.';
			const result = check({ timeline_events: [{ ...reveal, actor_claims: [
				{ ...claim, text: correction, known_by: ['Mhea'], evidence },
			] }] }, evidence);
			expect(result.update.timeline_events[0]?.actor_claims?.[0].text).toEqual(correction);
		}
		const evidence = 'Aureon tells Mhea that two glass candles work only in dreams.';
		const clipped = { ...claim, evidence: evidence.split(' only')[0], known_by: ['Mhea'] };
		expect(check({ timeline_events: [{ ...reveal, actor_claims: [clipped] }] }, evidence).update.timeline_events).toEqual([]);
	});

	it('does not infer multiple named audiences from one quotation mentioning separate conversations', () => {
		const evidence = 'Aureon tells Aruaria the price, then tells Mhea that two glass candles work.';
		expect(check({ timeline_events: [{ ...reveal, actor_claims: [{ ...claim, evidence }] }] }, evidence)
			.update.timeline_events.flatMap(event => event.actor_claims?.flatMap(row => row.known_by) ?? [])).not.toContain('actor_Aruaria');
	});

	it('keeps an asking as a directed act without storing an answer', () => {
		const question = 'Mhea asks Aureon, “Have you been watching Leng Ma?”';
		const event = { title: 'Aureon has been watching', status: 'committed', type: 'reveal', description: question };
		const result = check({ timeline_events: [event] }, question);
		expect(result.update.timeline_events[0]?.description).toBe(question);
		expect(result.update.timeline_events[0]?.title).not.toBe(event.title);
	});

	it('does not use hidden, inactive, proposed or cross-campaign character names as authority', () => {
		for (const changes of [{ visibility: 'secret' }, { status: 'inactive' }, { status: 'deleted' }, { storyId: 'foreign' }]) {
			const entities = actors.map(row => row.name === 'Mhea' ? { ...row, ...changes } : row);
			const result = check({ timeline_events: [reveal] }, disclosure, { entities });
			expect(result.update.timeline_events[0].actor_claims?.[0].known_by).toEqual(['actor_Aruaria']);
		}
	});
	it('omits a repeated fact from all knowledge channels, without manufacturing a changed character or timeline event', () => {
		const entities = actors.map(actor => ['Aruaria', 'Mhea'].includes(actor.name)
			? person(actor.name, { knownFacts: ['Two   glass candles work.'] }) : actor);
		const result = check({
			timeline_events: [reveal],
			characters: [{ name: 'Aruaria', evidence: disclosure, eventMemory: { knows: [text] } }],
			conversations: [{ npcName: 'Mhea', topicSummary: disclosure, npcLearned: [text] }],
		}, disclosure, { entities });
		expect(result.update).toEqual(worldStateUpdateSchema.parse({}));
		expect(result.duplicates).toBeGreaterThanOrEqual(2);
	});

	it('keeps the two named recipients, never a spectator or guard named elsewhere in the same excerpt', () => {
		const narration = disclosure + ' Khiara IV sees a reaction. Vaeraerion guards the stairs.';
		const result = check({ timeline_events: [{ ...reveal, actor_claims: [
			{ ...claim, known_by: [...claim.known_by, 'Khiara IV', 'Vaeraerion'] },
			{ ...claim, known_by: ['Khiara IV', 'Vaeraerion'], evidence: narration },
		] }] }, narration);
		expect(result.update.timeline_events[0].actor_claims).toEqual([{ ...claim, known_by: ['actor_Aruaria', 'actor_Mhea'] }]);
		expect(result.warnings.length).toBeGreaterThan(0);
	});

	it('does not let a nearby name, a reaction to a reaction or an unaddressed question grant receipt', () => {
		for (const evidence of [
			'Khiara IV sees Mhea hear that two glass candles work.',
			'Did the king tell Khiara IV that two glass candles work?',
			'Aureon tells Mhea that two glass candles work as Khiara IV watches.',
			'Khiara IV never heard that two glass candles work.',
			'Aureon will tell Khiara IV that two glass candles work.',
			'Mhea says Aureon told Khiara IV that two glass candles work.',
		]) {
			const result = check({ timeline_events: [{ ...reveal, actor_claims: [{ ...claim, evidence, known_by: ['Khiara IV'] }] }] }, evidence);
			expect(result.update.timeline_events, evidence).toEqual([]);
		}
		const whole = 'Khiara IV sees Mhea hear that two glass candles work.';
		expect(check({ characters: [{ name: 'Khiara IV', evidence: whole, eventMemory: { saw: [whole] } }] }, whole).update.characters).toEqual([]);
	});

	it('recognizes only an evidenced alias or ID and admits later explicit disclosure to a new audience', () => {
		const evidence = 'Aureon whispers to the Empress that two glass candles work.';
		const alias = { storyId, entityId: 'actor_Khiara IV', alias: 'the Empress' };
		const raw = { timeline_events: [{ ...reveal, actor_claims: [{ ...claim, evidence, known_by: [alias.entityId] }] }] };
		expect(check(raw, evidence, { aliases: [alias] }).update.timeline_events[0].actor_claims?.[0].known_by).toEqual([alias.entityId]);
		expect(check(raw, evidence, { aliases: [{ ...alias, storyId: 'another' }] }).update.timeline_events).toEqual([]);
		expect(check(raw, evidence, { aliases: [alias, { ...alias, entityId: 'actor_Mhea' }] }).update.timeline_events).toEqual([]);
	});

	it('uses holder, proposition, visibility and modality in committed and within-turn deduplication', () => {
		const event = { storyId, status: 'committed', visibility: 'player_known', metadata: {
			actorClaims: [{ kind: 'learned', text: 'Two glass candles work!', knownBy: ['actor_Aruaria'] }],
		} };
		const raw = { timeline_events: [reveal, reveal] };
		const result = check(raw, disclosure, { events: [event] });
		expect(result.update.timeline_events).toHaveLength(1);
		expect(result.update.timeline_events[0].actor_claims?.[0].known_by).toEqual(['actor_Mhea']);
		expect(result.duplicates).toEqual(3);
		for (const previous of [{ ...event, storyId: 'other' }, { ...event, status: 'superseded' },
			{ ...event, visibility: 'secret' }, { ...event, metadata: { actorClaims: [{ kind: 'witnessed', text, knownBy: ['actor_Aruaria'] }] } },
			{ ...event, metadata: { actorClaims: [{ kind: 'learned', text: 'possibly ' + text, knownBy: ['actor_Aruaria'] }] } }]) {
			expect(check(raw, disclosure, { events: [previous] }).update.timeline_events[0].actor_claims?.[0].known_by).toHaveLength(2);
		}
	});
	it('does not duplicate a shared receipt into personal eventMemory or beliefs on the same or a later turn', () => {
		const raw = {
			characters: [{ name: 'Aruaria', evidence: disclosure, eventMemory: { knows: [text] } }],
			conversations: [{ npcName: 'Mhea', topicSummary: disclosure, npcLearned: [text] }],
		};
		const first = check({ ...raw, timeline_events: [{ ...reveal, actor_claims: [{ ...claim, kind: 'shared' }] }] });
		expect(first.update.timeline_events).toHaveLength(1);
		expect(first.update.characters).toEqual([]);
		expect(first.update.conversations).toEqual([]);
		const beliefs = [{ storyId, believerEntityId: 'actor_Mhea', belief: 'A report\nNPC learned: Two glass candles work.' }];
		const events = [{ storyId, status: 'committed', visibility: 'player_known', metadata: {
			actorClaims: [{ kind: 'shared', text, knownBy: ['actor_Aruaria'] }],
		} }];
		expect(check(raw, disclosure, { beliefs, events }).update).toEqual(worldStateUpdateSchema.parse({}));
		expect(check(raw, disclosure, { beliefs: [{ ...beliefs[0], storyId: 'other' }] }).update.conversations).toHaveLength(1);
	});

	it('keeps all recipients when the same disclosure is split across event rows', () => {
		const result = check({ timeline_events: claim.known_by.map(name => ({
			...reveal, actor_claims: [{ ...claim, known_by: [name] }],
		})) });
		expect(result.update.timeline_events).toHaveLength(1);
		expect(result.update.timeline_events[0].actor_claims).toEqual([{ ...claim, known_by: ['actor_Aruaria', 'actor_Mhea'] }]);
	});

	it('cannot clip the proposition from reported speech to assert the act as settled canon', () => {
		const premise = 'Aureon watched Leng Ma';
		const passage = 'Mhea says that ' + premise + '.';
		const result = check({
			campaign_state: [{ key: 'spying', statement: premise, evidence: passage, kind: 'current', expected_source_entry_id: null }],
			timeline_events: [{ type: 'reveal', status: 'committed', description: premise, title: 'A secret confirmed' }],
			story_beats: [{ title: premise, description: premise }],
			characters: [{ name: 'Aureon', evidence: premise, eventMemory: { did: [premise] } }],
		}, passage);
		expect(result.update).toEqual(worldStateUpdateSchema.parse({}));
	});

	it('rejects an unasked-for fact clipped from a question including through campaign, memory and belief fields', () => {
		const question = 'Mhea asks whether Aureon watched Leng Ma.';
		const premise = 'Aureon watched Leng Ma';
		const result = check({
			campaign_state: [{ key: 'spying', statement: premise, evidence: premise, kind: 'current', expected_source_entry_id: null }],
			characters: [{ name: 'Mhea', evidence: question, eventMemory: { knows: [premise] } }],
			conversations: [{ npcName: 'Mhea', topicSummary: question, npcLearned: [premise] }],
			timeline_events: [{ type: 'reveal', status: 'committed', description: premise, title: 'A secret confirmed' }],
			story_beats: [{ title: premise, description: premise }],
		}, question);
		expect(result.update).toEqual(worldStateUpdateSchema.parse({}));
	});
});

describe('scene changes and identity', () => {
	it('keeps a conditional commitment with its actual terms, never an offer, denied agreement or inferred wedding', () => {
		const terms = 'return the bell if the storm passes';
		const agreement = { action: 'create', parties: ['Aruaria', 'Mhea'], category: 'promise', known_by: ['Mhea'], terms };
		const offer = 'Aruaria and Mhea might agree to return the bell.';
		const refusal = 'Aruaria and Mhea never agreed to return the bell.';
		const touch = 'Aruaria and Mhea exchange a smile.';
		const accepted = 'Aruaria and Mhea agree to ' + terms + '.';
		const raw = { agreements: [
			{ ...agreement, evidence: offer }, { ...agreement, evidence: refusal },
			{ ...agreement, evidence: touch, category: 'marriage' },
			{ ...agreement, evidence: accepted, terms: 'return the bell' },
			{ ...agreement, evidence: accepted },
		] };
		const result = check(raw, [offer, refusal, touch, accepted].join(' '));
		expect(result.update.agreements).toMatchObject([{ terms, known_by: ['actor_Mhea'] }]);
	});

	it('blocks guessed death, social links and faction membership while allowing named changes', () => {
		const gesture = 'Aruaria looks across at The Watch.';
		const joining = 'Mhea joins The Watch.';
		const death = 'Aruaria dies in the battle.';
		const entities = [...actors, { ...person('The Watch'), type: 'faction' }];
		const result = check({
			characters: [
				{ name: 'Aruaria', status: 'deceased', evidence: gesture, faction_tags: ['The Watch'], faction_evidence: [{ faction: 'The Watch', quote: gesture }] },
			{ name: 'Mhea', evidence: joining, eventMemory: { did: [joining] },
				faction_tags: ['The Watch'], faction_evidence: [{ faction: 'The Watch', quote: joining }] },
			],
			relationships: [
				{ type: 'knows-about', sourceName: 'The Watch', targetName: 'Aruaria', evidence: gesture },
				{ type: 'member-of', sourceName: 'The Watch', targetName: 'Mhea', evidence: joining },
			],
		}, [gesture, joining].join(' '), { entities });
		expect(result.update.characters).toMatchObject([{ name: 'Mhea', faction_tags: ['The Watch'], eventMemory: { did: [joining] } }]);
		expect(result.update.relationships).toEqual([]);
		expect(check({ characters: [{ name: 'Aruaria', status: 'deceased', evidence: death }] }, death).update.characters[0].status).toEqual('deceased');
		for (const evidence of ['Aruaria sees Mhea die.', 'Aruaria will die tomorrow.', 'Aruaria is not dead.']) {
			expect(check({ characters: [{ name: 'Aruaria', status: 'deceased', evidence }] }, evidence).update.characters, evidence).toEqual([]);
		}
	});

	it('requires compatible hall IDs, local aliases and region qualifiers', () => {
		const local = 'Hall of Ten Thousand Tigers';
		const halls = ['Leng Ma', 'Leng Yi'].map(region => ({ storyId, type: 'location', id: region, name: local + ', ' + region,
			state: { aliases: [local], region } }));
		const result = check({ locations: [
			{ name: local }, { name: local, entityId: 'Leng Ma', region: 'Leng Yi' }, { name: local, region: 'Leng Ma' },
		] }, 'Aruaria enters the Hall of Ten Thousand Tigers, Leng Ma.', { entities: halls });
		expect(result.update.locations).toMatchObject([{ entityId: 'Leng Ma', name: halls[0].name }]);
	});
	it('keeps explicit deals, corrections and traceable affiliation of a real new actor, without widening who knows', () => {
		const meeting = 'Tala Venn, a courier sworn to The Watch, delivers the sealed dispatch.';
		const accepted = 'Aruaria and Mhea agree to return the bell at dawn.';
		const returned = 'Mhea returns the silver bell and releases Aureon from the vow.';
		const baseline = 'The royal betrothal was annulled.';
		const result = check({
			characters: [{ name: 'Tala Venn', creation_evidence: meeting, description: 'A courier delivering a dispatch.',
				faction_tags: ['The Watch', 'Trade Guild'], faction_evidence: [{ faction: 'The Watch', quote: meeting }] }],
			agreements: [
				{ action: 'create', category: 'promise', parties: ['Aruaria', 'Mhea'], terms: 'Return the bell at dawn.',
					evidence: accepted, known_by: ['Aruaria', 'Mhea', 'actor_Khiara IV'] },
				{ action: 'fulfill', id: 'bell', evidence: returned },
			],
			campaign_state: [{ key: 'betrothal', kind: 'current', statement: baseline, evidence: baseline, expected_source_entry_id: 'previous_entry' }],
		}, [meeting, accepted, returned, baseline].join(' '), { agreements: [
			{ id: 'bell', storyId, status: 'active', category: 'promise', parties: ['Aureon', 'Mhea'], terms: 'Return the silver bell.' },
		] });
		expect(result.update.characters[0]).toMatchObject({ name: 'Tala Venn', creation_evidence: meeting, faction_tags: ['The Watch'] });
		expect(result.update.agreements.map(row => row.action)).toEqual(['create', 'fulfill']);
		expect(result.update.agreements[0].known_by).toEqual(['actor_Aruaria', 'actor_Mhea']);
		expect(result.update.campaign_state?.[0].expected_source_entry_id).toBe('previous_entry');
	});

	it('refuses unsupported relationship changes and incentives while retaining sourced changes', () => {
		const look = 'Aruaria looks at Mhea.';
		const joined = 'Aruaria joins the Watch.';
		const defer = 'Mhea stands to gain if the fleet sails.';
		const promise = 'Mhea will attend council tomorrow.';
		const result = check({ relationships: [
			{ type: 'allied-with', sourceName: 'Aruaria', targetName: 'Mhea', evidence: look },
			{ type: 'member-of', sourceName: 'Aruaria', targetName: 'Watch', evidence: joined, known_by: ['Aruaria', 'Mhea'] },
		], timeline_events: [
			{ type: 'betrayal', title: 'Betrayal', description: defer, status: 'scheduled', delay_turns: 1 },
			{ type: 'promise', title: 'Attend council', description: promise, status: 'scheduled', delay_turns: 1 },
		] }, [look, joined, defer, promise].join(' '), { entities: [...actors, { ...person('Watch'), type: 'faction' }] });
		expect(result.update.relationships.map(row => row.type)).toEqual(['member-of']);
		expect(result.update.relationships[0].known_by).toEqual(['actor_Aruaria']);
		expect(result.update.timeline_events.map(row => row.title)).toEqual(['Attend council']);
	});

	it('does not create another identity from duplicate records in one extraction, even beyond the resolver limit', () => {
		const meeting = 'Tala Venn enters the chamber carrying the message.';
		const newcomer = { name: 'Tala Venn', creation_evidence: meeting, description: 'A courier.' };
		expect(check({ characters: [newcomer, { ...newcomer }] }, meeting).update.characters).toHaveLength(1);
		const other = 'Tala Ven enters with a second message.';
		const collision = check({ characters: [newcomer, { name: 'Tala Ven', creation_evidence: other }] }, meeting + ' ' + other);
		expect(collision.update.characters).toHaveLength(1);
		expect(collision.reviews.map(row => row.name)).toContain('Tala Ven');
	});

	it('retains effects with direct evidence and currently placed objects, never quantity or owner changes through items', () => {
		const action = 'Aruaria hands Mhea the brass key.';
		const item = 'A second key lies on the sill.';
		const heal = 'His left eye heals.';
		const effect = { op: 'item_transfer', item: 'brass key', target: 'Aruaria', to: 'Mhea', source: { quote: action } };
		const result = check({ effects: [effect], items: [{ name: 'second key', location: 'sill', quantity: 5, equipped: true }] }, action + ' ' + item);
		expect(result.update.effects[0]).toMatchObject(effect);
		expect(result.update.items).toEqual([{ name: 'second key', location: 'sill', description: null }]);
		expect(sceneEffectRefusal(action, effect, action)).toBeNull();
		expect(sceneEffectRefusal(heal, { op: 'condition_remove', condition: 'injured left eye' }, heal)).toBeNull();
	});
	it('keeps explicit actions and witnessed events with their actor, preserves intentional nulls, avoids double-recording an independent move', () => {
		const action = 'Aruaria signs the charter.';
		const witness = 'Mhea watches Aruaria sign the charter.';
		const result = check({ characters: [
			{ name: 'Aruaria', evidence: action, lastIndependentAction: action, independentActionEvidence: action,
				eventMemory: { did: [action] }, currentPlan: null },
			{ name: 'Mhea', evidence: witness, eventMemory: { saw: [witness] } },
		], timeline_events: [{ title: 'Charter signed', status: 'committed', type: 'agreement', description: action }] }, action + ' ' + witness);
		expect(result.update.characters[0]).toMatchObject({ entityId: 'actor_Aruaria', eventMemory: { did: [action] }, currentPlan: null });
		expect(result.update.characters[1]).toMatchObject({ entityId: 'actor_Mhea', eventMemory: { saw: [witness] } });
		expect(result.update.timeline_events).toEqual([]);
	});

	it('blocks typo creation, impostor aliases, and identity updates from reaching canon, including alternate lore writes', () => {
		const prose = 'Aruria enters the room in a red dress. Aruaria raises her cup.';
		const result = check({ characters: [
			{ name: 'Aruria', description: 'A new bride.', creation_evidence: prose },
			{ name: 'Aruaria', aliases: ['Aruria'], background: 'She has converted.', rank: 'Queen' },
		], lorebook_entries: [{ type: 'character', name: 'Aruaria', description: 'a bride', state_overrides: { knownFacts: ['Aureon watches Leng.'] } }] },
		prose, { authoredByGm: true });
		expect(result.update).toEqual(worldStateUpdateSchema.parse({}));
		expect(result.reviews.map(row => row.name)).toEqual(expect.arrayContaining(['Aruria', 'Aruaria']));
	});

	it('resolves a known actor outside a 2,000-row candidate cut, and distinguishes explicit hall IDs', () => {
		const halls = ['ma', 'yi'].map(id => ({ id, storyId, type: 'location', name: 'Hall of Tigers' }));
		const entities = [...Array.from({ length: 2100 }, (_, i) => person('Test' + i)), ...actors, ...halls];
		const result = check({ characters: [{ name: 'Khiara IV', present: true }],
			locations: [{ name: 'Hall of Tigers' }, { name: 'Hall of Tigers', entityId: 'ma' }],
		}, 'Khiara IV enters the Hall of Tigers.', { entities });
		expect(result.update.characters[0]?.entityId).toBe('actor_Khiara IV');
		expect(result.update.locations.map(row => row.entityId)).toEqual(['ma']);
		expect(result.reviews).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'location' })]));
	});

	it('keeps affinity changes with material evidence, not reassurances, kinship or an implied faith', () => {
		const gesture = 'Aruaria touches his hand.';
		const shift = 'Aruaria trusts Aureon more after he returned the stolen seal.';
		const relation = { type: 'related-to', sourceName: 'Aruaria', targetName: 'Aureon', label: 'wife', evidence: gesture };
		const delta = { name: 'Aruaria', affinity_delta: 3, affinity_reason: 'Deepening trust.' };
		expect(check({ characters: [{ ...delta, evidence: gesture, relationship: 'wife', emotionalState: 'Devout' }], relationships: [relation] },
			gesture, { authoredByGm: true }).update).toEqual(worldStateUpdateSchema.parse({}));
		expect(check({ characters: [{ ...delta, evidence: shift }] }, shift).update.characters[0].affinity_delta).toBe(3);
		for (const evidence of ['Aruaria trusts him.', 'Aruaria trusts him more.', 'Mhea trusts him more as Aruaria hands her the seal.', 'Mhea says that Aruaria trusts him more.']) {
			expect(check({ characters: [{ ...delta, evidence }] }, evidence).update.characters, evidence).toEqual([]);
		}
	});

	it('no item or cure arises from a reference to an old wound or a wardrobe description', () => {
		const observation = 'Aruaria sees his injured left eye and wears a dagger.';
		const result = check({ items: [{ name: 'dagger', quantity: 1 }, { name: 'glass candle', location: 'inventory' }] }, observation);
		expect(result.update.items).toEqual([]);
		expect(check({ items: [{ name: 'dagger', location: 'table' }] }, 'Does the dagger lie on the table?').update.items).toEqual([]);
		expect(sceneEffectRefusal(observation, { op: 'item_acquire', item: 'dagger' }, observation)).toBeTruthy();
		expect(sceneEffectRefusal(observation, { op: 'condition_remove' }, observation)).toBeTruthy();
		const exchange = 'Aruaria takes the dagger.';
		expect(sceneEffectRefusal(exchange, { op: 'item_acquire', item: 'dagger' }, exchange)).toBeNull();
		expect(sceneEffectRefusal(exchange, { op: 'item_acquire', item: 'dagger' }, exchange.toLowerCase())).toBeTruthy();
		for (const evidence of ['Aruaria takes a breath and inspects the dagger.', 'Mhea says Aruaria takes the dagger.',
			'Aruaria remembers when she took the dagger.', 'Aruaria will take the dagger tomorrow.']) {
			expect(sceneEffectRefusal(evidence, { op: 'item_acquire', item: 'dagger' }, evidence), evidence).toBeTruthy();
		}
		expect(sceneEffectRefusal(observation, { op: 'item_transfer', item: 'dagger' }, observation)).toBeTruthy();
		expect(sceneEffectRefusal(observation, { op: 'condition_add', condition: 'injured left eye' }, observation)).toBeTruthy();
	});
});
