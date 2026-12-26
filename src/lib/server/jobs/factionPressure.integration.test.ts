import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '$lib/server/db/client';
import { backendJobs, factions, memoryNodes, shelves, stories, storyEvents } from '$lib/server/db/schema';
import { enqueueBackendJob, enqueueFactionCadenceJob } from './outbox';
import { runBackendJobNow } from './processor';

const url = process.env.FACTION_PRESSURE_TEST_DATABASE_URL;
const integration = url ? describe : describe.skip;
afterAll(async () => { if (url) await closeDb(); });

integration('event memory in disposable PostgreSQL', () => {
	it('counts only projected events, preserves identity on rebuild and never embeds filtered evidence', async () => {
		const database = url && new URL(url).pathname.slice(1);
		if (!database?.startsWith('mythengine_pressure_test_')) throw new Error('Disposable pressure database required');
		const db = getDb();
		const [connected] = await db.execute(sql`select current_database() as name`);
		expect(connected.name).toBe(database);
		const storyId = randomUUID(), shelfId = `s_${storyId}`, id = `event_${storyId}`, nodeId = `mem_event_${id}`;
		const excluded = [`removed_${id}`, `future_${id}`];
		const nodes = () => db.select().from(memoryNodes).where(eq(memoryNodes.storyId, storyId));
		const project = async (eventIds: string[], type: 'create_memory_nodes_from_events' | 'rebuild_retrieval_projection') => {
			const jobId = await enqueueBackendJob({ storyId, type, dedupeKey: randomUUID(), payload: { eventIds } });
			const run = await runBackendJobNow(jobId);
			expect(run.completed, run.error).toBe(true);
			return { jobId, result: run.result };
		};
		try {
			await db.insert(shelves).values({ id: shelfId, name: 'Test', slug: shelfId });
			await db.insert(stories).values({ id: storyId, shelfId, title: 'Projection' });
			await db.insert(storyEvents).values([
				{ storyId, id, title: 'Pact', body: 'Keep silence', status: 'committed', type: 'promise', visibility: 'secret' },
				{ storyId, id: excluded[0], title: 'Poisoned context', body: 'Removed', status: 'committed', type: 'correction' },
				{ storyId, id: excluded[1], title: 'Later', body: 'Wait', status: 'scheduled', type: 'promise', scheduledTurn: 8 },
			]);
			const empty = await project(excluded, 'create_memory_nodes_from_events');
			expect(empty.result).toMatchObject({ created: 0, materializedEventMemories: 0, memoryNodeIds: [], embeddingJobId: null });
			expect(await nodes()).toEqual([]);
			const first = await project([id, ...excluded], 'create_memory_nodes_from_events');
			const [original] = await nodes();
			expect(original).toMatchObject({ id: nodeId, type: 'plot_ledger', visibility: 'secret', importance: expect.closeTo(0.9) });
			await db.update(storyEvents).set({ type: 'faction_move', body: 'Harbor closed', createdAt: '2020-01-01T00:00:00Z', memoryImpact: { importance: 4, requiresReflection: false } }).where(eq(storyEvents.id, id));
			const replay = await project([id], 'rebuild_retrieval_projection');
			expect(await nodes()).toMatchObject([{ id: nodeId, createdAt: original.createdAt, content: 'Harbor closed', type: 'faction', importance: 1,
				visibility: 'secret', sourceEventIds: [id], metadata: { jobId: replay.jobId, requiresReflection: false, sourceType: 'event_projection' } }]);
			const jobs = (await db.select().from(backendJobs).where(eq(backendJobs.storyId, storyId))).filter(j => j.type === 'embed_memory_nodes');
			expect(jobs).toHaveLength(2);
			for (const { jobId, result } of [first, replay]) {
				expect(result).toMatchObject({ created: 1, materializedEventMemories: 1, memoryNodeIds: [nodeId] });
				expect(jobs.find(j => j.id === result?.embeddingJobId)?.payload).toMatchObject({ sourceJobId: jobId, memoryNodeIds: [nodeId] });
			}
		} finally { await db.delete(shelves).where(eq(shelves.id, shelfId)); }
	});
});

integration('faction pressure in disposable PostgreSQL', () => {
	it('matches once per faction, keeps seen evidence local and preserves scoring tiers and replay eligibility', async () => {
		const database = url && new URL(url).pathname.slice(1);
		if (!database?.startsWith('mythengine_pressure_test_')) throw new Error('Disposable pressure database required');
		const db = getDb();
		const [connected] = await db.execute(sql`select current_database() as name`);
		expect(connected.name).toBe(database);
		const storyId = randomUUID(), shelfId = `s_${storyId}`, a = `a_${storyId}`, b = `b_${storyId}`;
		const cases = [
			['betrayal', 'war and debt', 15], ['death', 'debt', 12], ['faction_move', 'secret', 9],
			['injury', 'quiet', 6], ['reveal', 'quiet', 5], ['agreement', 'quiet', 4], ['promise', 'quiet', 4],
			['relationship_shift', 'quiet', 4], ['clue_discovery', 'quiet', 3], ['correction', 'secret', 2],
			['correction', 'quiet', 0], ['worldbeat', 'quiet', 2],
		] as const;
		const events = cases.map(([type, body], i) => ({ id: `${storyId}_${i}`, storyId, type, status: 'committed', body,
			title: i % 3 === 0 ? 'Red  Guild' : 'Morning', factionIds: i % 3 === 1 || i === 0 ? [a] : [],
			actorEntityIds: i % 3 === 2 || i === 0 ? ['member'] : [], targetEntityIds: ['visitor'] }));
		const miss = { id: `miss_${storyId}`, storyId, type: 'worldbeat', title: 'Red Guildsman', body: 'RG', status: 'committed' };
		const run = async (dedupeKey: string) => runBackendJobNow(await enqueueBackendJob({ storyId, dedupeKey,
			type: 'update_faction_pressure', payload: { eventIds: [...events.map(e => e.id), miss.id], deferWorldTick: true } }));
		try {
			await db.insert(shelves).values({ id: shelfId, name: 'Test', slug: shelfId });
			await db.insert(stories).values({ id: storyId, shelfId, title: 'Scoring' });
			await db.insert(factions).values([
				{ id: a, storyId, name: 'Harbor', pressure: 0, memberEntityIds: ['member'], metadata: { aliases: ['Red Guild', 'RG'] }, sourceEventIds: [events[0].id] },
				{ id: b, storyId, name: 'Visitors', pressure: 0, memberEntityIds: ['visitor'] },
			]);
			await db.insert(storyEvents).values([...events, miss]);
			const first = await run('batch');
			expect(first.completed, first.error).toBe(true);
			for (const id of [a, b]) {
				const expected = cases.flatMap(([, , delta], i) => delta && (id !== a || i !== 0) ? [{ eventId: events[i].id, delta }] : []);
				const [row] = await db.select().from(factions).where(eq(factions.id, id));
				expect(row.pressure).toBe(expected.reduce((n, item) => n + item.delta, 0));
				expect(row.metadata.pressureReasons).toHaveLength(expected.length);
				expect(row.metadata.pressureReasons).toEqual(expect.arrayContaining(expected.map(item => expect.objectContaining(item))));
				expect(first.result?.changes).toContainEqual(expect.objectContaining({ factionId: id, pressure: row.pressure, eventIds: expect.arrayContaining(expected.map(item => item.eventId)) }));
			}
			expect((await run('seen')).result).toMatchObject({ reason: 'no_new_matching_events', changes: [] });
		} finally { await db.delete(shelves).where(eq(shelves.id, shelfId)); }
	});
	it.each([false, true])('writes pressure privately and once, preserving a curated node: %s', async existing => {
		const db = getDb();
		const database = url && new URL(url).pathname.slice(1);
		if (!database?.startsWith('mythengine_pressure_test_')) throw new Error('Disposable pressure database required');
		const [connected] = await db.execute(sql`select current_database() as name`);
		expect(connected.name).toBe(database);
		const storyId = `pressure_${randomUUID()}`, shelfId = `s_${storyId}`, factionId = `f_${storyId}`;
		const nodeId = `mem_faction_pressure_${factionId}`, eventId = `e_${storyId}`;
		const readNode = async () => (await db.select().from(memoryNodes).where(eq(memoryNodes.id, nodeId)))[0];
		const readFaction = async () => (await db.select().from(factions).where(eq(factions.id, factionId)))[0];
		const enqueue = (key: string) => enqueueBackendJob({ storyId, type: 'update_faction_pressure', dedupeKey: key,
			payload: { eventIds: [eventId], deferWorldTick: existing } });
		try {
			await db.insert(shelves).values({ id: shelfId, name: 'Test', slug: shelfId });
			await db.insert(stories).values({ id: storyId, shelfId, title: 'Test', currentTurn: 13 });
			await db.insert(factions).values({ id: factionId, storyId, name: 'Harbor', goals: ['Trade'], memberEntityIds: ['captain'],
				pressure: 100, sourceEntryIds: ['entry'], sourcePatchIds: ['patch'], metadata: { pressureTurn: 10, aliases: ['Red  Guild'] } });
			await db.insert(storyEvents).values({ id: eventId, storyId, title: 'Red Guild declares war', body: 'Debt.', type: 'faction_move', status: 'committed' });
			if (existing) {
				await db.insert(memoryNodes).values({ id: nodeId, storyId, type: 'plot_ledger', title: 'old', content: 'old',
					threadIds: ['keep'], locationId: 'dock', visibility: 'player_known', createdAt: '2020-01-01T00:00:00Z' });
				const before = await readFaction();
				await db.execute(sql`create function reject_pressure_write() returns trigger language plpgsql as $$ begin raise exception 'forced pressure rollback'; end $$`);
				try {
					await db.execute(sql`create trigger reject_pressure before update on memory_nodes for each row when (old.id = ${sql.raw(`'${nodeId}'`)}) execute function reject_pressure_write()`);
					expect((await runBackendJobNow(await enqueue('fault'))).completed).toBe(false);
					expect(await readFaction()).toEqual(before);
				} finally {
					await db.execute(sql`drop trigger if exists reject_pressure on memory_nodes`);
					await db.execute(sql`drop function reject_pressure_write()`);
				}
			}
			const jobId = await enqueue('match');
			const run = await runBackendJobNow(jobId);
			expect(run.completed, run.error).toBe(true);
			expect(run.result).toHaveProperty('factionProjectAudit');
			expect(run.result?.changes).toMatchObject([{ factionId, delta: 11, pressure: 72, eventIds: [eventId] }]);
			const faction = await readFaction(), node = await readNode();
			const content = 'Harbor pressure is 72/100.\n\nRecent drivers:\n- +11 Red Guild declares war (crisis language)';
			expect(node).toMatchObject({ storyId, title: 'Harbor pressure', content, summary: content.replace(/\s+/g, ' '),
				keywords: ['faction', 'pressure', 'terminal_pressure_job', 'faction_move'], visibility: 'secret', entityIds: ['captain'],
				factionIds: [factionId], sourceEventIds: [eventId], sourceEntryIds: ['entry'], sourcePatchIds: ['patch'], serverVersion: faction.serverVersion,
				metadata: { sourceType: 'terminal_faction_pressure_job', jobId, factionId, factionName: 'Harbor', pressure: 72 },
				type: existing ? 'plot_ledger' : 'faction', threadIds: existing ? ['keep'] : [], locationId: existing ? 'dock' : null });
			expect(node.importance).toBeCloseTo(0.55 + 72 / 220);
			expect(Date.parse(node.updatedAt)).toBe(Date.parse(String(faction.metadata.pressureUpdatedAt)));
			expect(Date.parse(node.createdAt)).toBe(Date.parse(existing ? '2020-01-01T00:00:00Z' : node.updatedAt));
			const replay = await runBackendJobNow(await enqueue('replay'));
			expect(replay.result).toHaveProperty('factionProjectAudit');
			expect(await readNode()).toEqual(node);
			expect(await readFaction()).toEqual(faction);
			const jobs = await db.select().from(backendJobs).where(eq(backendJobs.storyId, storyId));
			expect(jobs.filter(j => j.type === 'evaluate_world_sim_tick')).toHaveLength(existing ? 0 : 1);
		} finally { await db.delete(shelves).where(eq(shelves.id, shelfId)); }
	});

	it.each(['unrelated_event', 'quiet_cadence'] as const)('cools without a matching event: %s', async mode => {
		const database = url ? decodeURIComponent(new URL(url).pathname.slice(1)) : '';
		if (!database.startsWith('mythengine_pressure_test_')) throw new Error('Disposable faction pressure test database required.');
		const db = getDb();
		const [connected] = await db.execute(sql`select current_database() as name`);
		if (connected.name !== database) throw new Error('Database target differs from disposable test database.');
		const storyId = `story_pressure_${randomUUID()}`;
		const shelfId = `shelf_${storyId}`;
		const factionId = `faction_${storyId}`;
		const eventId = `event_${storyId}`;
		const turn = mode === 'quiet_cadence' ? 15 : 13;
		const expectedPressure = mode === 'quiet_cadence' ? 44 : 61;
		try {
			await db.insert(shelves).values({ id: shelfId, name: 'Disposable pressure test', slug: shelfId });
			await db.insert(stories).values({ id: storyId, shelfId, title: 'Pressure test', currentTurn: turn });
			await db.insert(factions).values({ id: factionId, storyId, name: 'Red Guild', goals: ['Control the harbor'], pressure: 100, metadata: { pressureTurn: 10 } });
			await db.insert(storyEvents).values(mode === 'quiet_cadence'
				? { id: eventId, storyId, title: 'Red Guild declares war', body: 'The Red Guild attacked the harbor.', type: 'faction_move', status: 'committed', factionIds: [factionId] }
				: { id: eventId, storyId, title: 'A quiet sunrise', body: 'Day broke over empty fields.', type: 'worldbeat', status: 'committed' });
			let jobId: string;
			if (mode === 'quiet_cadence') {
				await enqueueFactionCadenceJob({ storyId, currentTurn: turn });
				const jobs = await db.select().from(backendJobs).where(eq(backendJobs.storyId, storyId));
				const pressure = jobs.find(job => job.type === 'update_faction_pressure');
				expect(pressure).toBeDefined();
				jobId = pressure!.id;
			} else {
				jobId = await enqueueBackendJob({ storyId, type: 'update_faction_pressure', dedupeKey: 'unrelated', payload: { eventIds: [eventId] } });
			}
			const run = await runBackendJobNow(jobId);
			expect(run.completed).toBe(true);
			const [cooled] = await db.select().from(factions).where(eq(factions.id, factionId));
			expect(cooled).toMatchObject({ pressure: expectedPressure, sourceEventIds: [], metadata: { pressureTurn: turn } });
			const retryId = await enqueueBackendJob({ storyId, type: 'update_faction_pressure', dedupeKey: 'same-turn-repeat',
				payload: mode === 'quiet_cadence' ? { decayOnly: true } : { eventIds: [eventId] } });
			await runBackendJobNow(retryId);
			const [repeated] = await db.select().from(factions).where(eq(factions.id, factionId));
			expect(repeated.serverVersion).toBe(cooled.serverVersion);
		} finally {
			await db.delete(shelves).where(eq(shelves.id, shelfId));
		}
	});
});
