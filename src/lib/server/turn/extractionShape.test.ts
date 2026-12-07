import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db/client', () => ({ getDb: vi.fn() }));

import { EXTRACTION_SHAPE_INSTRUCTION, repairExtractionAliases } from './extractionShape';
import { parseStateExtractionResult } from './orchestrator';
import { buildStateExtractionPrompt } from './promptPacket';

const QUOTE = 'Vaeron names the four unwed women of his house on his fingers.';

// Each case is a slip taken from a logged Classifier answer that used to cost a second call.
describe('repairExtractionAliases', () => {
	it('gives a timeline event that holds only knowledge claims a title and marks it as having happened', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { timeline_events: [{
			actor_claims: [{ text: QUOTE, known_by: ['Aurion Maegyr'], kind: 'learned', evidence: QUOTE }],
		}] }, dueEventFeedback: [] }));
		expect(parsed.update.timeline_events[0]).toMatchObject({ title: QUOTE.replace(/\.$/, ''), status: 'committed' });
		expect(parsed.shapeFixes).toContain('timeline_events title taken from its content');
	});

	it('keeps a future event scheduled when it only lacks a title, and reads its other field names', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { timeline_events: [{
			event: 'An imperial pilot-junk will meet the fleet at the outer pearl-banks.', due: 'tomorrow noon', status: 'pending',
		}] } }));
		expect(parsed.update.timeline_events[0]).toMatchObject({
			title: 'An imperial pilot-junk will meet the fleet at the outer pearl-banks',
			description: 'An imperial pilot-junk will meet the fleet at the outer pearl-banks.',
			world_time: 'tomorrow noon', status: 'scheduled',
		});
	});

	it('reads a story beat written as a sentence or under other names', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { story_beats: [
			'Vhaegon rises from his ash-bed and lowers his neck before Aurion.',
			{ name: 'Riverrun relieved', text: 'The siege of Riverrun was lifted.' },
		] } }));
		expect(parsed.update.story_beats).toMatchObject([
			{ title: 'Vhaegon rises from his ash-bed and lowers his neck before Aurion', description: 'Vhaegon rises from his ash-bed and lowers his neck before Aurion.' },
			{ title: 'Riverrun relieved', description: 'The siege of Riverrun was lifted.' },
		]);
	});

	it('works out an agreement action from its status and id, and corrects category and secrecy', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { agreements: [
			{ parties: ['Mace Tyrell', 'Stannis Baratheon'], category: 'alliance proposal', terms: 'Tyrell declares for Stannis.', status: 'active', secrecy: 'confidential' },
			{ id: 'agreement_1', category: 'commercial', terms: 'Four hundred wrights for one ingot.', status: 'fulfilled', secrecy: 'public' },
			{ id: 'agreement_2', category: 'something else', terms: 'Unclear.' },
		] } }));
		expect(parsed.update.agreements).toMatchObject([
			{ action: 'create', category: 'alliance', secrecy: 'secret' },
			{ action: 'fulfill', category: 'contract', secrecy: 'public' },
			{ action: 'update' },
		]);
		expect(parsed.update.agreements[2].category).toBeUndefined();
	});

	it('renames due event feedback fields and drops extra ones', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: {}, dueEventFeedback: [
			{ id: 'event_timeline_a', status: 'realized', evidence: QUOTE },
			{ id: 'event_timeline_b', result: 'deferred', reason: 'not shown' },
			{ id: 'event_timeline_c', outcome: 'realized', supporting_quote: QUOTE, body: 'x' },
		] }));
		expect(parsed.dueEventFeedback).toEqual([
			{ id: 'event_timeline_a', outcome: 'realized', evidenceSpan: QUOTE },
			{ id: 'event_timeline_b', outcome: 'deferred', evidenceSpan: '' },
			{ id: 'event_timeline_c', outcome: 'realized', evidenceSpan: QUOTE },
		]);
	});

	it('reads a duration object and an event memory list', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: {
			time_delta: { hours: 4, minutes: 23 },
			characters: [{ name: 'Zhao Ming', status: 'missing', eventMemory: [{ did: 'gave Aurion the iron key' }, { kind: 'saw', text: 'the pyre on the Sea Tower' }] }],
		} }));
		expect(parsed.update.time_delta).toBe('4 hours 23 minutes');
		expect(parsed.update.characters[0].eventMemory).toMatchObject({ did: ['gave Aurion the iron key'], saw: ['the pyre on the Sea Tower'] });
		expect(parsed.update.characters[0].status).toBeUndefined();
	});

	it('leaves an affinity change without a reason for the Decisions model', () => {
		const raw = { update: { characters: [
			{ name: 'Shaera', affinity_delta: 2, affinity_reason: '' },
			{ name: 'Malaquo', affinity_delta: 3 },
		] } };
		expect(repairExtractionAliases(structuredClone(raw))).toContain('characters.affinity_reason blank read as missing');
		// Still invalid, so the extraction job asks the Decisions model for the sentence that shows it.
		expect(() => parseStateExtractionResult(JSON.stringify(raw))).toThrow();
	});

	it('coerces bare string character list fields like developments, goals and aliases into arrays', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { characters: [{
			name: 'Arianne Martell',
			developments: 'Swore to hold the passes with Dornish spears.',
			goals: 'Secure grain shipments from Volantis',
			aliases: 'Princess of Dorne',
			present: 'true',
			affinity_delta: '2',
			affinity_reason: 'Accepted the grain offer.',
		}] } }));
		expect(parsed.update.characters[0]).toMatchObject({
			name: 'Arianne Martell',
			developments: ['Swore to hold the passes with Dornish spears.'],
			goals: ['Secure grain shipments from Volantis'],
			aliases: ['Princess of Dorne'],
			present: true,
			affinity_delta: 2,
		});
		expect(parsed.shapeFixes).toContain('characters.developments string read as a list');
	});

	it('leaves a correct answer untouched and reports nothing', () => {
		const answer = { update: {
			story_beats: [{ title: 'A beat', description: 'It happened.', significance: 'minor' }],
			agreements: [{ action: 'break', id: 'agreement_1' }],
			time_delta: '20 minutes',
		}, dueEventFeedback: [{ id: 'event_timeline_a', outcome: 'deferred', evidenceSpan: '' }] };
		const copy = structuredClone(answer);
		expect(repairExtractionAliases(copy)).toEqual([]);
		expect(copy).toEqual(answer);
		expect(parseStateExtractionResult(JSON.stringify(answer)).shapeFixes).toBeUndefined();
	});

	it('still rejects an answer it cannot read', () => {
		expect(() => parseStateExtractionResult(JSON.stringify({ update: { items: [{ item: 'soaked jacket' }] } }))).toThrow(/items/);
	});
});

describe('extraction prompt', () => {
	it('states the exact shapes ahead of the turn text', () => {
		const prompt = buildStateExtractionPrompt('I wait.', 'Nothing happens at the ford.', {});
		expect(prompt).toContain(EXTRACTION_SHAPE_INSTRUCTION);
		expect(prompt.indexOf(EXTRACTION_SHAPE_INSTRUCTION)).toBeLessThan(prompt.indexOf('Player action:'));
	});
});
