import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
const mocks = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock('$lib/server/engine/llmSettings', () => ({ resolveServiceGeneration: vi.fn() }));
vi.mock('./jev', async original => ({ ...await original<typeof import('./jev')>(), askJevChoices: mocks.ask }));
import { decideExtractionJudgments, narrationSentences, verifyExtractedChanges } from './classifierDecisions';
import { parseStateExtractionResult } from './orchestrator';

const service = { profile: { providerType: 'openrouter', apiKey: 'test' } as any, model: 'typesafe/jev-1.13' };
const narration = 'Mace Tyrell laughs and claps the king on the shoulder, plainly delighted. "Braavos it is," he says. Ser Loras hands Mace the royal seal.';
const characters = [{ id: 'mace', name: 'Mace Tyrell' }, { id: 'loras', name: 'Loras Tyrell' }];
const sure = (choice: string) => ({ choice, confidence: 0.95, probabilities: { [choice]: 0.95 } });

beforeEach(() => { mocks.ask.mockReset(); });

describe('decision judgments for invalid classifier fields', () => {
	it('fills affinity evidence and an item recipient from confident choices', async () => {
		mocks.ask.mockImplementation(async ({ questions }) => ({
			affinity_0: sure('s0'), recipient_0: sure(Object.entries(questions.recipient_0.criteria).find(([, name]) => name === 'Mace Tyrell')![0]),
		}));
		const text = JSON.stringify({ update: { characters: [{ name: 'Mace Tyrell', affinity_delta: 2 }],
			effects: [{ op: 'item_transfer', target: 'Loras Tyrell', item: 'royal seal', source: { quote: 'Ser Loras hands Mace the royal seal.' } }] }, dueEventFeedback: [] });
		expect(() => parseStateExtractionResult(text)).toThrow();
		const result = await decideExtractionJudgments({ service, text, narration, characters, storyId: 's' });
		expect(result?.parsed.update.characters[0].affinity_reason).toBe(narrationSentences(narration)[0]);
		expect(result?.parsed.update.effects[0]).toMatchObject({ op: 'item_transfer', to: 'Mace Tyrell' });
		expect(result?.decided).toEqual(['affinity_reason:Mace Tyrell', 'item_recipient:royal seal']);
	});

	it('drops a field the decision model will not support', async () => {
		mocks.ask.mockResolvedValue({ action_0: { choice: 's0', confidence: 0.5, probabilities: { s0: 0.5 } } });
		const text = JSON.stringify({ update: { characters: [{ name: 'Mace Tyrell', lastIndependentAction: 'sails for Braavos', affinity_delta: 1, affinity_reason: 'Pleased.' }] }, dueEventFeedback: [] });
		const result = await decideExtractionJudgments({ service, text, narration, characters, storyId: 's' });
		expect(result?.parsed.update.characters[0]).not.toHaveProperty('lastIndependentAction');
		expect(result?.decided).toEqual(['independent_action_dropped:Mace Tyrell']);
	});

	it('keeps the existing repair path when the decision request fails', async () => {
		mocks.ask.mockRejectedValue(new Error('Jev decision request failed (HTTP 429).'));
		const text = JSON.stringify({ update: { characters: [{ name: 'Mace Tyrell', affinity_delta: 2 }] }, dueEventFeedback: [] });
		expect(await decideExtractionJudgments({ service, text, narration, characters, storyId: 's' })).toBeNull();
	});
});

describe('decision verification of extracted changes', () => {
	const parsed = () => parseStateExtractionResult(JSON.stringify({ update: {
		timeline_events: [{ title: 'Mace accepts the Braavos embassy', description: 'Mace agrees to sail to Braavos.' }, { title: 'Iron Bank debt settled', description: 'The Crown settles its debt.' }],
		characters: [{ name: 'Loras Tyrell', status: 'deceased' }],
	}, dueEventFeedback: [] }));

	it('drops changes confidently judged as intent or unsupported and keeps abstentions', async () => {
		mocks.ask.mockResolvedValue({ change_0: sure('established'), change_1: sure('intent'), change_2: sure('unsupported') });
		const result = await verifyExtractedChanges({ service, parsed: parsed(), playerText: 'I ask Mace to sail to Braavos.', narration, storyId: 's' });
		expect(result.dropped).toEqual(['timeline_events[1]', 'character_status[0]']);
		expect(result.parsed.update.timeline_events.map(event => event.title)).toEqual(['Mace accepts the Braavos embassy']);
		expect(result.parsed.update.characters[0]).not.toHaveProperty('status');
		expect(result.parsed.operationCount).toBeLessThan(parsed().operationCount);
	});

	it('keeps everything when the decision model abstains or fails', async () => {
		mocks.ask.mockResolvedValue({ change_1: { choice: 'unsupported', confidence: 0.6, probabilities: { unsupported: 0.6 } } });
		expect((await verifyExtractedChanges({ service, parsed: parsed(), playerText: '', narration, storyId: 's' })).dropped).toEqual([]);
		mocks.ask.mockRejectedValue(new Error('timeout'));
		expect((await verifyExtractedChanges({ service, parsed: parsed(), playerText: '', narration, storyId: 's' })).dropped).toEqual([]);
	});
});
