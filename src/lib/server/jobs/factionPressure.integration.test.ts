import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '$lib/server/db/client';
import { backendJobs, factions, shelves, stories, storyEvents } from '$lib/server/db/schema';
import { enqueueBackendJob, enqueueFactionCadenceJob } from './outbox';
import { runBackendJobNow } from './processor';

const url = process.env.FACTION_PRESSURE_TEST_DATABASE_URL;
const integration = url ? describe : describe.skip;
afterAll(async () => { if (url) await closeDb(); });

integration('faction pressure in disposable PostgreSQL', () => {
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
