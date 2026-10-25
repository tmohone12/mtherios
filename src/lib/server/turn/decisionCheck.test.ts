import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('$env/dynamic/private', () => ({ env: process.env }));
const mocks = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock('$lib/server/engine/llmSettings', () => ({ resolveServiceGeneration: vi.fn() }));
vi.mock('./jev', async original => ({ ...await original<typeof import('./jev')>(), askJevChoices: mocks.ask }));
import { checkActorRecord, resolveNarrationCheck } from './decisionCheck';
import { resolveTurnCheck } from './orchestrator';
import { stateExtractionNarration } from './promptPacket';
import { checkTierFromRoll, drawCheckTier, encodeOddsMarker, normalizeCheckOdds, parseCheckMarker } from '$lib/utils/dice';
import { formatNarrative } from '$lib/utils/narrativeHtml';

const service = { profile: { providerType: 'openrouter', apiKey: 'test' } as any, model: 'typesafe/jev-1.13' };
const actor = () => ({ name: 'Aurion', record: 'A prodigy with the sword.', modifier: 2 });
const narration = 'The guard steps in, blade low.\n\n{{check:Swordplay:hard:Disarm the guard}}';

beforeEach(() => { mocks.ask.mockReset(); });

describe('check markers and odds', () => {
	it('parses a check and reads an unknown difficulty as moderate', () => {
		expect(parseCheckMarker(narration)).toMatchObject({ preText: 'The guard steps in, blade low.', marker: { ability: 'Swordplay', difficulty: 'hard', description: 'Disarm the guard' } });
		expect(parseCheckMarker('{{check:CHA:brutal:Bluff}}').marker?.difficulty).toBe('moderate');
		expect(parseCheckMarker('{{roll:1d20:15:CHA:Bluff}}').marker).toBeNull();
	});

	it('normalizes odds, keeps every tier possible, and draws by cumulative weight', () => {
		const odds = normalizeCheckOdds({ success: 0.9, success_cost: 0.1 })!;
		expect(Object.values(odds).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
		expect(odds.failure_complication).toBeGreaterThan(0);
		expect(normalizeCheckOdds({})).toBeNull();
		expect(drawCheckTier(odds, 0)).toBe('success');
		expect(drawCheckTier(odds, 0.9999)).toBe('failure_complication');
	});

	it('maps a d20 fallback to tiers by margin', () => {
		expect(checkTierFromRoll({ natural: 15, total: 17, sides: 20 }, 'hard').tier).toBe('success');
		expect(checkTierFromRoll({ natural: 12, total: 14, sides: 20 }, 'hard').tier).toBe('success_cost');
		expect(checkTierFromRoll({ natural: 1, total: 20, sides: 20 }, 'easy').tier).toBe('failure_complication');
		expect(checkTierFromRoll({ natural: 20, total: 20, sides: 20 }, 'very hard').tier).toBe('success');
	});

	it('keeps GM-only record sections out of check evidence', () => {
		expect(checkActorRecord('Swordsman.\n\n[GM-ONLY HIDDEN — secret]:\nHe is Aegon.')).toBe('Swordsman.');
	});
});

describe('resolveNarrationCheck', () => {
	it('draws from the Decisions model odds and tells the narrator the tier', async () => {
		mocks.ask.mockResolvedValue({ outcome: { choice: 'success', confidence: 0.6, probabilities: { success: 0.6, success_cost: 0.25, failure: 0.1, failure_complication: 0.05 } } });
		const check = await resolveNarrationCheck(narration, { service, actor, playerText: 'I try to disarm him.', random: () => 0.7 });
		expect(check).toMatchObject({ tier: 'success_cost', source: 'decisions', difficulty: 'hard', preText: 'The guard steps in, blade low.' });
		expect(check!.summary).toContain('SUCCESS AT A COST');
		expect(check!.marker).toMatch(/^\{\{odds:Swordplay\|Disarm the guard\|success_cost\|\d+,\d+,\d+,\d+\|decisions\}\}$/);
		expect(mocks.ask.mock.calls[0][0].state.actor).toMatchObject({ name: 'Aurion', sheetModifier: 2 });
	});

	it('falls back to a d20 against the stated difficulty when the Decisions model fails or is off', async () => {
		mocks.ask.mockRejectedValue(new Error('Jev decision request failed (HTTP 429).'));
		const failed = await resolveNarrationCheck(narration, { service, actor, playerText: '' });
		expect(failed).toMatchObject({ source: 'd20', odds: null });
		expect(failed!.marker).toMatch(/\|d20:\d+\+2=\d+ vs 16\}\}$/);
		const off = await resolveNarrationCheck(narration, { service: null, actor, playerText: '' });
		expect(off?.source).toBe('d20'); expect(mocks.ask).toHaveBeenCalledTimes(1);
	});
});

describe('turn wiring and display', () => {
	it('resolves a check or a legacy roll and renders both readably', async () => {
		mocks.ask.mockResolvedValue({ outcome: { choice: 'failure', confidence: 0.9, probabilities: { failure: 1 } } });
		const check = await resolveTurnCheck(narration, { ctx: { entities: [] }, playerText: '', storyId: 's', resolveService: async () => service });
		expect(check?.metadata).toMatchObject({ check: 'Swordplay', tier: expect.any(String), source: 'decisions' });
		const legacy = await resolveTurnCheck('Locked.\n\n{{roll:1d20+2:15:DEX:Pick the lock}}', { ctx: { entities: [] }, playerText: '', storyId: 's', resolveService: async () => service });
		expect(legacy?.metadata).toMatchObject({ dc: 15 }); expect(legacy?.diceMarker).toMatch(/^\{\{dice:/);
		expect(await resolveTurnCheck('No check here.', { ctx: { entities: [] }, playerText: '', storyId: 's' })).toBeNull();

		const marker = encodeOddsMarker({ ability: 'Swordplay', description: 'Disarm the guard', tier: 'success_cost', odds: normalizeCheckOdds({ success: 0.5, success_cost: 0.3, failure: 0.15, failure_complication: 0.05 }), source: 'decisions' });
		const html = formatNarrative(`Before.\n\n${marker}\n\nAfter.`);
		expect(html).toContain('Swordplay check'); expect(html).toContain('Success at a cost'); expect(html).toContain('%');
		expect(stateExtractionNarration(`Before. ${marker}`)).toBe('Before. [Check: Swordplay (Disarm the guard): success at a cost]');
	});
});
