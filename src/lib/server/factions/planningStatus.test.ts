import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('no database in this test'); } }));

import { buildPlanningStatus } from './planningStatus';

const usage = [
	{ operation: 'plot-gardener', calls: 9, failed: 1, inputTokens: 27_000, outputTokens: 5_400, costUsd: 0.0721, avgMs: 12_040 },
	{ operation: 'faction-planner', calls: 3, failed: 0, inputTokens: 8_000, outputTokens: 2_400, costUsd: 0.03, avgMs: 16_000 },
];
const call = { operation: 'plot-gardener', model: 'm', status: 'success', durationMs: 7_660, requestTokens: 3_000, responseTokens: 600, error: null, costUsd: 0.01, createdAt: '2026-11-21T20:54:56.000Z' };

describe('world planning status', () => {
	it('reports the forecaster, each faction and the request totals', () => {
		const status = buildPlanningStatus({
			currentTurn: 487, worldTime: 'Day 14', factionNames: { f_a: 'House A', f_b: 'House B' }, usage, calls: [call],
			workflow: {
				gardener: { status: 'reviewed', lastTurn: 485, nextReviewTurn: 493, reason: null },
				forecasts: [{ id: 'eggs', development: 'The eggs are watched.', if: 'heat builds', unless: 'they cool', earliest: 'Day 14', uncertainty: 'When.', evidence: ['x'] }],
				reviews: {
					f_a: { status: 'intended', lastTurn: 480, nextReviewTurn: 485, worldTime: 'Day 13', authority: { status: 'ok' } },
					f_b: { status: 'held', lastTurn: 477, nextReviewTurn: 482, authority: { status: 'held', reason: 'decision_authority_missing' } },
				},
				attempts: [
					{ factionId: 'f_a', turn: 470, status: 'intended', intention: { action: 'Old plan.' } },
					{ factionId: 'f_a', turn: 480, status: 'intended', intention: { action: 'Send grain.', motive: 'Gratitude.', manner: 'Openly.', family: 'aid', earliestWorldTime: null } },
					{ factionId: 'f_b', turn: 477, status: 'held', reason: 'decision_authority_missing', intention: null },
				],
			},
		});
		expect(status.forecaster).toMatchObject({ status: 'reviewed', lastTurn: 485, turnsUntilNext: 6, forecasts: [{ id: 'eggs', development: 'The eggs are watched.' }] });
		expect(status.factions).toMatchObject({ reviewed: 2, withIntention: 1, held: 1 });
		const rows = (status.factions as { rows: Array<Record<string, unknown>> }).rows;
		expect(rows[0]).toMatchObject({ name: 'House A', intention: { action: 'Send grain.', family: 'aid' }, reason: null });
		expect(rows[1]).toMatchObject({ name: 'House B', intention: null });
		expect(rows[1].reason).toMatch(/No leader/);
		expect(status.usage).toMatchObject({ calls: 12, failed: 1, inputTokens: 35_000, outputTokens: 7_800, costUsd: 0.1021, costIsPartial: false,
			byJob: [{ label: 'Thread forecaster', calls: 9, avgSeconds: 12 }, { label: 'Faction planner', calls: 3 }] });
		expect(status.recentCalls).toMatchObject([{ label: 'Thread forecaster', seconds: 7.7, status: 'success' }]);
	});

	it('describes a story the planners have never touched', () => {
		const status = buildPlanningStatus({ currentTurn: 3, worldTime: null, workflow: undefined, factionNames: {}, usage: [], calls: [{ ...call, costUsd: null }] });
		expect(status.forecaster).toMatchObject({ status: 'never_run', lastTurn: null, nextReviewTurn: null, turnsUntilNext: null, forecasts: [] });
		expect(status.factions).toMatchObject({ reviewed: 0, rows: [] });
		expect(status.usage).toMatchObject({ calls: 0, costUsd: 0, costIsPartial: true });
	});
});
