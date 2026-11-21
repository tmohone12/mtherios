/**
 * World planning status: a read-only account of what the World planning task (`strategicWorldBrain`) has been
 * doing for one story. Two background jobs share that task (workflow.ts): the faction planner, which proposes
 * what one faction means to do next, and the thread forecaster ("plot-gardener"), which writes conditional
 * forecasts for open threads. The World Chronicle uses the same task when the author advances the world.
 * Everything here is read from the saved workflow and the request log; nothing is asked of a model.
 */
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { apiCallLogs, factions, stories } from '$lib/server/db/schema';

type JsonRecord = Record<string, unknown>;

export const PLANNING_USAGE_DAYS = 7;
const RECENT_CALLS = 12;

const JOB_LABELS: Record<string, string> = {
	'faction-planner': 'Faction planner',
	'faction-planner.negotiation': 'Faction negotiation',
	'plot-gardener': 'Thread forecaster',
	'plotBrain.plan': 'Plot Director draft',
	'world.chronicle': 'World Chronicle',
};

const HELD_REASONS: Record<string, string> = {
	decision_authority_missing: 'No leader or decision owner is recorded for this faction, so nothing was asked.',
	unchanged_context: 'Nothing it knows has changed since the last review.',
	not_due: 'The last review still stands.',
	stale_snapshot: 'The story changed while the model was answering, so the answer was discarded.',
};

export interface PlanningCallRow {
	operation: string;
	model: string | null;
	status: string;
	durationMs: number;
	requestTokens: number | null;
	responseTokens: number | null;
	error: string | null;
	costUsd: number | null;
	createdAt: string;
}

export interface PlanningUsageRow {
	operation: string;
	calls: number;
	failed: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	avgMs: number;
}

function record(value: unknown): JsonRecord {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;
const int = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;

export function planningJobLabel(operation: string): string {
	return JOB_LABELS[operation] ?? operation;
}

function reasonText(reason: string | null): string | null {
	return reason ? HELD_REASONS[reason] ?? reason : null;
}

export function buildPlanningStatus(input: {
	currentTurn: number;
	worldTime: string | null;
	workflow: unknown;
	factionNames: Record<string, string>;
	usage: PlanningUsageRow[];
	calls: PlanningCallRow[];
}): JsonRecord {
	const workflow = record(input.workflow);
	const gardener = record(workflow.gardener);
	const nextForecastTurn = int(gardener.nextReviewTurn);
	const forecasts = (Array.isArray(workflow.forecasts) ? workflow.forecasts : []).map(record).map(row => ({
		id: text(row.id), development: text(row.development), if: text(row.if), unless: text(row.unless),
		earliest: text(row.earliest), uncertainty: text(row.uncertainty),
	})).filter(row => row.development);

	// The newest attempt per faction carries the intention the faction settled on, when it settled on one.
	const attempts = (Array.isArray(workflow.attempts) ? workflow.attempts : []).map(record);
	const latestAttempt = new Map<string, JsonRecord>();
	for (const attempt of attempts) {
		const id = text(attempt.factionId);
		if (!id) continue;
		const prior = latestAttempt.get(id);
		if (!prior || (int(attempt.turn) ?? 0) >= (int(prior.turn) ?? 0)) latestAttempt.set(id, attempt);
	}
	const reviews = record(workflow.reviews);
	const factionRows = Object.entries(reviews).map(([factionId, raw]) => {
		const review = record(raw);
		const attempt = latestAttempt.get(factionId);
		const intention = attempt && attempt.status === 'intended' ? record(attempt.intention) : null;
		const status = text(review.status) ?? 'unknown';
		const reason = text(record(review.authority).status === 'held' ? record(review.authority).reason : null) ?? text(attempt?.reason);
		return {
			factionId,
			name: input.factionNames[factionId] ?? text(attempt?.factionName) ?? factionId,
			status,
			reason: status === 'intended' ? null : reasonText(reason),
			lastTurn: int(review.lastTurn),
			nextReviewTurn: int(review.nextReviewTurn),
			worldTime: text(review.worldTime),
			intention: intention && text(intention.action) ? {
				action: text(intention.action), motive: text(intention.motive), manner: text(intention.manner),
				family: text(intention.family), earliestWorldTime: text(intention.earliestWorldTime),
			} : null,
		};
	}).sort((a, b) => (b.lastTurn ?? 0) - (a.lastTurn ?? 0) || a.name.localeCompare(b.name));

	const totals = input.usage.reduce((sum, row) => ({
		calls: sum.calls + row.calls, failed: sum.failed + row.failed, inputTokens: sum.inputTokens + row.inputTokens,
		outputTokens: sum.outputTokens + row.outputTokens, costUsd: sum.costUsd + row.costUsd,
	}), { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });

	return {
		story: { currentTurn: input.currentTurn, worldTime: input.worldTime },
		forecaster: {
			status: text(gardener.status) ?? 'never_run',
			reason: reasonText(text(gardener.reason)),
			lastTurn: int(gardener.lastTurn),
			nextReviewTurn: nextForecastTurn,
			turnsUntilNext: nextForecastTurn === null ? null : Math.max(0, nextForecastTurn - input.currentTurn),
			forecasts,
		},
		factions: {
			reviewed: factionRows.length,
			withIntention: factionRows.filter(row => row.intention).length,
			held: factionRows.filter(row => row.status === 'held').length,
			rows: factionRows,
		},
		usage: {
			days: PLANNING_USAGE_DAYS,
			...totals,
			costUsd: Math.round(totals.costUsd * 10_000) / 10_000,
			// Providers that report no price leave the cost at zero; say so instead of implying it was free.
			costIsPartial: input.calls.some(call => call.costUsd === null),
			byJob: [...input.usage].sort((a, b) => b.calls - a.calls).map(row => ({
				job: row.operation, label: planningJobLabel(row.operation), calls: row.calls, failed: row.failed,
				inputTokens: row.inputTokens, outputTokens: row.outputTokens,
				avgSeconds: Math.round(row.avgMs / 100) / 10, costUsd: Math.round(row.costUsd * 10_000) / 10_000,
			})),
		},
		recentCalls: input.calls.slice(0, RECENT_CALLS).map(call => ({
			at: call.createdAt, job: call.operation, label: planningJobLabel(call.operation), model: call.model,
			status: call.status, inputTokens: call.requestTokens, outputTokens: call.responseTokens,
			seconds: Math.round(call.durationMs / 100) / 10, error: call.error ? call.error.slice(0, 200) : null,
		})),
	};
}

export async function getPlanningStatus(storyId: string): Promise<JsonRecord> {
	const db = getDb();
	const since = new Date(Date.now() - PLANNING_USAGE_DAYS * 86_400_000).toISOString();
	const scope = and(eq(apiCallLogs.storyId, storyId), eq(apiCallLogs.serviceId, 'strategicWorldBrain'));
	const cost = sql<number>`coalesce((${apiCallLogs.metadata}->>'providerCostUsd')::float8, 0)`;
	const [[story], factionRows, usage, calls] = await Promise.all([
		db.select({ currentTurn: stories.currentTurn, worldTime: stories.currentWorldTime, metadata: stories.metadata })
			.from(stories).where(eq(stories.id, storyId)).limit(1),
		db.select({ id: factions.id, name: factions.name }).from(factions).where(eq(factions.storyId, storyId)),
		db.select({
			operation: apiCallLogs.operation,
			calls: sql<number>`count(*)::int`,
			failed: sql<number>`sum((${apiCallLogs.status} <> 'success')::int)::int`,
			inputTokens: sql<number>`coalesce(sum(${apiCallLogs.requestTokens}), 0)::int`,
			outputTokens: sql<number>`coalesce(sum(${apiCallLogs.responseTokens}), 0)::int`,
			costUsd: sql<number>`coalesce(sum(${cost}), 0)::float8`,
			avgMs: sql<number>`coalesce(avg(${apiCallLogs.durationMs}), 0)::float8`,
		}).from(apiCallLogs).where(and(scope, gte(apiCallLogs.createdAt, since))).groupBy(apiCallLogs.operation),
		db.select({
			operation: apiCallLogs.operation, model: apiCallLogs.model, status: apiCallLogs.status, durationMs: apiCallLogs.durationMs,
			requestTokens: apiCallLogs.requestTokens, responseTokens: apiCallLogs.responseTokens, error: apiCallLogs.error,
			costUsd: sql<number | null>`(${apiCallLogs.metadata}->>'providerCostUsd')::float8`, createdAt: apiCallLogs.createdAt,
		}).from(apiCallLogs).where(scope).orderBy(desc(apiCallLogs.createdAt)).limit(RECENT_CALLS),
	]);
	if (!story) throw new Error('Story not found.');
	return buildPlanningStatus({
		currentTurn: story.currentTurn,
		worldTime: story.worldTime,
		workflow: record(story.metadata).factionWorkflow,
		factionNames: Object.fromEntries(factionRows.map(row => [row.id, row.name])),
		usage, calls,
	});
}
