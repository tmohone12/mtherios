import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '$lib/server/db/client';
import { backendJobs, factionResources, factions, shelves, stories, storyEvents, syncOps } from '$lib/server/db/schema';
import { getServerMemoryConfig } from '$lib/server/env';
import { initializeNegotiation } from '$lib/server/factions/workflow';
import type { NegotiationAdapters } from '$lib/server/factions/negotiationPrototype';
import { enqueueBackendJob, enqueueFactionCadenceJob, enqueuePlotBrainJob, nextBackendJobDueAt } from './outbox';
import { runBackendJobNow, runDueBackendJobs } from './processor';

const mocks = vi.hoisted(() => ({ beforeReview: vi.fn(), reviewArguments: vi.fn(), plan: vi.fn() }));
vi.mock('$lib/server/factions/workflow', async original => {
	const workflow = await original<typeof import('$lib/server/factions/workflow')>();
	const adapters: NegotiationAdapters = {
		plan: mocks.plan,
		decide: async input => ({ optionId: input.options.at(-1)!.id, confidence: 0.9, sourceIds: input.sourceIds, model: 'fixture', memoryId: null, usage: null }),
	};
	return {
		...workflow,
		reviewGardener: vi.fn(workflow.reviewGardener),
		advanceNegotiation: (storyId: string, stepId: string) => workflow.advanceNegotiation(storyId, stepId, adapters),
		reviewFactionIntentions: async (...args: Parameters<typeof workflow.reviewFactionIntentions>) => {
			mocks.reviewArguments(...args);
			await mocks.beforeReview();
			return workflow.reviewFactionIntentions(...args);
		},
	};
});
vi.mock('$lib/server/engine/llmSettings', async original => ({
	...await original<typeof import('$lib/server/engine/llmSettings')>(),
	resolveServiceGeneration: async () => { throw new Error('Fixture: model unavailable'); },
}));

const url = process.env.FACTION_JOB_DEFERRAL_TEST_DATABASE_URL;
const integration = url ? describe : describe.skip;

integration('faction and Director jobs in disposable PostgreSQL', () => {
	beforeAll(async () => {
		const expected = new URL(url!);
		if (expected.hostname !== '127.0.0.1' || expected.pathname !== '/mythengine_faction_job_deferral_test'
			|| getServerMemoryConfig().databaseUrl !== expected.href) throw new Error('Explicit isolated faction job test database required.');
		const [row] = await getDb().execute(sql`select current_database() as name`);
		if (row.name !== 'mythengine_faction_job_deferral_test') throw new Error('Wrong test database.');
	});
	afterAll(() => closeDb());
	beforeEach(() => {
		mocks.beforeReview.mockReset();
		mocks.reviewArguments.mockReset();
		mocks.plan.mockReset();
	});

	it('dispatches legacy and current Director jobs by trigger alone', async () => {
		const { reviewGardener } = await import('$lib/server/factions/workflow');
		await fixture(async storyId => {
			for (const payload of [
				{ trigger: 'scheduled_refresh', execute: true, skipIfPlanned: true, scheduledForTurn: 3 },
				{ trigger: 'faction_shock' },
				{ trigger: 'faction_shock', execute: true, skipIfPlanned: false },
			]) {
				vi.mocked(reviewGardener).mockClear();
				const id = await enqueueBackendJob({ storyId, type: 'plan_plot_brain', payload });
				await runBackendJobNow(id);
				expect(reviewGardener).toHaveBeenCalledExactlyOnceWith(storyId, { material: payload.trigger === 'faction_shock' });
			}
		});
	});

	it('refunds a busy cadence claim, does not spin or renew on duplicate enqueue, and runs the same job once unblocked', async () => {
		await fixture(async storyId => {
			const jobId = (await enqueueFactionCadenceJob({ storyId, currentTurn: 10 }))!;
			const before = await loadJob(jobId);
			const result = await getDb().transaction(async tx => {
				await tx.execute(sql`select pg_advisory_xact_lock(5174, 7301)`);
				return runWorldJobs(storyId);
			});
			expect(result).toMatchObject({ claimed: 1, completed: 0, failed: [] });
			await expectDeferred(before);
			expect(mocks.reviewArguments).not.toHaveBeenCalled();
			expect(await runWorldJobs(storyId)).toMatchObject({ claimed: 0 });
			const deferred = await loadJob(jobId);
			expect(await enqueueFactionCadenceJob({ storyId, currentTurn: 10 })).toBe(jobId);
			expect(await loadJob(jobId)).toEqual(deferred);
			await makeDue(jobId);
			expect(await runWorldJobs(storyId)).toMatchObject({ claimed: 1, completed: 1, failed: [] });
			expect(await loadJob(jobId)).toMatchObject({ status: 'complete', attemptCount: 1 });
		});
	});

	it('defers a Director faction-shock wake for a live turn, then completes a legitimate model hold', async () => {
		await fixture(async storyId => {
			const jobId = await enqueuePlotBrainJob({ storyId, trigger: 'faction_shock', scopeId: 'event-evidence' });
			const before = await loadJob(jobId);
			await holdTurn(storyId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: false, result: { status: 'held', reason: 'interactive_turn_has_priority' } });
			await expectDeferred(before);
			await releaseTurn(storyId);
			await makeDue(jobId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: true, result: { status: 'held', reason: 'Fixture: model unavailable' } });
			expect(await loadJob(jobId)).toMatchObject({ status: 'complete', attemptCount: 1 });
		});
	});

	it('keeps refunding claims beyond six deferrals, then fails when ten minutes of contention elapse', async () => {
		await fixture(async storyId => {
			const jobId = await enqueuePlotBrainJob({ storyId, trigger: 'faction_shock', scopeId: 'permanent-contention' });
			await getDb().update(backendJobs).set({ metadata: { receipt: 'preserve me' } }).where(eq(backendJobs.id, jobId));
			await holdTurn(storyId);
			for (let count = 1; count <= 7; count++) {
				expect(await runWorldJobs(storyId)).toMatchObject({ claimed: 1, completed: 0, failed: [] });
				expect(await loadJob(jobId)).toMatchObject({ status: 'retry', attemptCount: 0,
					metadata: { contentionDeferrals: count, receipt: 'preserve me' } });
				await makeDue(jobId);
			}
			const first = (await loadJob(jobId)).metadata as Record<string, unknown>;
			expect(first.contentionStartedAt).toEqual(expect.any(String));
			await getDb().update(backendJobs).set({ metadata: { ...first, contentionStartedAt: new Date(Date.now() - 11 * 60_000).toISOString() } })
				.where(eq(backendJobs.id, jobId));
			const error = 'Contention deferral window expired after 10 minutes (interactive_turn_has_priority).';
			expect(await runWorldJobs(storyId)).toMatchObject({ claimed: 1, completed: 0, failed: [{ jobId, error }] });
			expect(await loadJob(jobId)).toMatchObject({ status: 'failed', lastError: error, lockedAt: null, lockedBy: null,
				metadata: { contentionDeferrals: 7, receipt: 'preserve me' } });
			expect(await runWorldJobs(storyId)).toMatchObject({ claimed: 0 });

		});
	});

	it('waits for due and running local scene checkpoints, not another story, future retries or exhausted jobs', async () => {
		await fixture(async storyId => fixture(async otherStoryId => {
			const other = await enqueueBackendJob({ storyId: otherStoryId, type: 'refresh_scene_checkpoint' });
			const future = await enqueueBackendJob({ storyId, type: 'refresh_scene_checkpoint', runAfter: new Date(Date.now() + 120_000).toISOString() });
			await getDb().update(backendJobs).set({ status: 'retry', attemptCount: 1 }).where(eq(backendJobs.id, future));
			const exhausted = await enqueueBackendJob({ storyId, type: 'refresh_scene_checkpoint', maxAttempts: 1 });
			await getDb().update(backendJobs).set({ status: 'retry', attemptCount: 1 }).where(eq(backendJobs.id, exhausted));
			const ready = await enqueueBackendJob({ storyId, type: 'refresh_scene_checkpoint' });
			const jobId = await enqueuePlotBrainJob({ storyId, trigger: 'faction_shock', scopeId: 'event-evidence' });
			const before = await loadJob(jobId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: false, result: { reason: 'extraction_has_priority' } });
			await expectDeferred(before);
			await getDb().update(backendJobs).set({ status: 'running', runAfter: new Date(Date.now() + 120_000).toISOString() }).where(eq(backendJobs.id, ready));
			await makeDue(jobId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: false, result: { reason: 'extraction_has_priority' } });
			await getDb().update(backendJobs).set({ status: 'complete' }).where(eq(backendJobs.id, ready));
			await makeDue(jobId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: true });
			expect(await loadJob(jobId)).toMatchObject({ status: 'complete', attemptCount: 1 });
			expect(await loadJob(other)).toMatchObject({ status: 'queued' });
		}));
	});

	it('keeps the material wake and replays an already-committed settlement instead of advancing it twice', async () => {
		await fixture(async storyId => {
			const supplierId = `${storyId}_supplier`;
			await seedNegotiation(storyId, supplierId);
			mocks.plan.mockImplementation(async ({ actorPacket }) => [{ kind: 'offer', terms: { grain: 40, tollDays: 20 }, sourceIds: [actorPacket.actor.id] }]);
			mocks.beforeReview.mockImplementationOnce(() => holdTurn(storyId));
			const jobId = await enqueueBackendJob({ storyId, type: 'evaluate_world_sim_tick', dedupeKey: 'material-proof',
				payload: { materialFactionIds: [supplierId], planAfterTick: true }, requeueExisting: false, maxAttempts: 2, metadata: { source: 'material-proof' } });
			// The claim reaches maxAttempts, but contention must refund only this claim.
			await getDb().update(backendJobs).set({ attemptCount: 1, lastError: 'previous failure' }).where(eq(backendJobs.id, jobId));
			const before = await loadJob(jobId);
			const held = await runBackendJobNow(jobId);
			expect(held).toMatchObject({ completed: false, result: { reason: 'interactive_turn_has_priority', settlement: { status: 'offer' } } });
			await expectDeferred(before);
			const wakes = () => getDb().select().from(syncOps).where(and(eq(syncOps.storyId, storyId), eq(syncOps.type, 'faction_relief_wake')));
			const settled = await wakes();
			expect(settled).toMatchObject([{ status: 'applied', payload: { result: { status: 'offer' } } }]);
			const director = () => getDb().select().from(backendJobs).where(and(eq(backendJobs.storyId, storyId), eq(backendJobs.type, 'plan_plot_brain')));
			expect(await director()).toEqual([]);
			await releaseTurn(storyId);
			await makeDue(jobId);
			expect(await runBackendJobNow(jobId)).toMatchObject({ completed: true, result: { settlement: { status: 'offer', repeated: true } } });
			expect(await wakes()).toEqual(settled);
			expect(mocks.plan).toHaveBeenCalledTimes(1);
			expect(mocks.reviewArguments.mock.calls).toEqual([[storyId, jobId, [supplierId]], [storyId, jobId, [supplierId]]]);
			expect(await director()).toMatchObject([{ status: 'queued', payload: { trigger: 'scheduled_refresh' } }]);
			expect(await loadJob(jobId)).toMatchObject({ status: 'complete', attemptCount: 2 });
			const nextJob = await enqueueBackendJob({ storyId, type: 'evaluate_world_sim_tick', dedupeKey: 'next-material-proof' });
			const next = await runBackendJobNow(nextJob);
			expect(next.completed).toBe(true);
			expect(next.result?.settlement).not.toMatchObject({ repeated: true });
			expect(await wakes()).toHaveLength(2);
		});
	});
});

async function fixture(run: (storyId: string) => Promise<void>) {
	const storyId = `faction_test_${randomUUID()}`;
	const db = getDb();
	await db.insert(shelves).values({ id: storyId, name: 'Faction job test', slug: storyId });
	try {
		await db.insert(stories).values({ id: storyId, shelfId: storyId, title: 'Faction job test', currentTurn: 10, currentWorldTime: 'Day 0' });
		await run(storyId);
	} finally {
		await db.delete(shelves).where(eq(shelves.id, storyId));
	}
}

async function loadJob(id: string) {
	const [job] = await getDb().select().from(backendJobs).where(eq(backendJobs.id, id));
	return job;
}

async function expectDeferred(before: typeof backendJobs.$inferSelect) {
	const deferred = await loadJob(before.id);
	expect(deferred).toMatchObject({ id: before.id, status: 'retry', attemptCount: before.attemptCount, maxAttempts: before.maxAttempts,
		payload: before.payload, metadata: { ...before.metadata, contentionDeferrals: expect.any(Number) }, lastError: before.lastError, lockedAt: null, lockedBy: null });
	const due = Date.parse(deferred.runAfter);
	expect(due - Date.now()).toBeGreaterThan(0);
	expect(due - Date.now()).toBeLessThanOrEqual(30_000);
	expect(await nextBackendJobDueAt({ storyId: before.storyId! }, [before.type as 'evaluate_world_sim_tick' | 'plan_plot_brain'])).toBe(due);
}

const makeDue = (id: string) => getDb().update(backendJobs).set({ runAfter: new Date(0).toISOString() }).where(eq(backendJobs.id, id));
const runWorldJobs = (storyId: string) => runDueBackendJobs('deferral-test', 5, storyId, ['evaluate_world_sim_tick', 'plan_plot_brain']);
const holdTurn = (storyId: string) => getDb().insert(syncOps).values({ id: `${storyId}_turn`, storyId, type: 'turn_command', status: 'running' });
const releaseTurn = (storyId: string) => getDb().update(syncOps).set({ status: 'applied' }).where(eq(syncOps.id, `${storyId}_turn`));

async function seedNegotiation(storyId: string, supplierId: string) {
	const db = getDb();
	const recipientId = `${storyId}_recipient`, supplierResourceId = `${storyId}_grain_a`, recipientResourceId = `${storyId}_grain_b`;
	const authoritySourceId = `${storyId}_authority`, routeSourceId = `${storyId}_route`, locationId = `${storyId}_location`;
	await db.insert(factions).values([{ id: supplierId, storyId, name: 'Supplier' }, { id: recipientId, storyId, name: 'Recipient' }]);
	await db.insert(factionResources).values([
		{ id: supplierResourceId, storyId, factionId: supplierId, kind: 'grain', name: 'Grain', amount: 100 },
		{ id: recipientResourceId, storyId, factionId: recipientId, kind: 'grain', name: 'Grain', amount: 10 },
	]);
	await db.insert(storyEvents).values([
		{ id: authoritySourceId, storyId, type: 'reveal', title: 'Mandate', body: 'The council issued a mandate.', metadata: { tollAuthority: { factionId: recipientId, maxDays: 20 } } },
		{ id: routeSourceId, storyId, type: 'reveal', title: 'Road', body: 'The road is clear.', metadata: { deliveryRoute: { locationId, blocked: false } } },
	]);
	await initializeNegotiation(storyId, { supplierId, recipientId, supplierResourceId, recipientResourceId, locationId,
		maxTollDays: 20, deliveryDays: 2, authoritySourceId, routeSourceId, blocked: false });
}
