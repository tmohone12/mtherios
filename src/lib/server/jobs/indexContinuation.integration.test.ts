import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getDb, closeDb } from '$lib/server/db/client';
import { backendJobs, shelves, stories } from '$lib/server/db/schema';
import { enqueueBackendJob } from './outbox';
import { runBackendJobNow } from './processor';

const index = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/engine/canonicalSearch', async original => ({
	...await original<typeof import('$lib/server/engine/canonicalSearch')>(), indexCanonicalRecords: index,
}));
const url = process.env.SUMMARY_CHECKPOINT_TEST_DATABASE_URL;
afterAll(async () => { if (url) await closeDb(); });

describe.runIf(!!url)('canonical index continuation', () => {
	it('replays one pending hop, advances to a distinct hop and permits a later manual rebuild', async () => {
		if (!url || !/summary_repair|test/i.test(new URL(url).pathname)) throw new Error('Disposable database required');
		const db = getDb();
		const [current] = await db.execute(sql`select current_database() as name`);
		expect(current.name).toBe(decodeURIComponent(new URL(url).pathname.slice(1)));
		const storyId = `index_${randomUUID()}`;
		const shelfId = `shelf_${storyId}`;
		const scope = { recordTypes: ['threads'], maxRecords: 2 };
		const start = () => enqueueBackendJob({ storyId, type: 'index_canonical_records', dedupeKey: 'manual', payload: { ...scope, recreate: true } });
		const queued = async () => (await db.select().from(backendJobs).where(eq(backendJobs.storyId, storyId))).filter(row => row.status === 'queued');
		index.mockResolvedValue({ partial: true, failed: 0 });
		try {
			await db.insert(shelves).values({ id: shelfId, name: shelfId, slug: shelfId });
			await db.insert(stories).values({ id: storyId, shelfId, title: storyId });
			const root = await start();
			await runBackendJobNow(root);
			const [child] = await queued();
			expect(child.payload).toMatchObject({ ...scope, recreate: false, continuedFromJobId: root });
			await runBackendJobNow(await start());
			expect((await queued()).map(row => row.id)).toEqual([child.id]);
			await runBackendJobNow(child.id);
			expect(index).toHaveBeenLastCalledWith({ ...scope, storyId, recordId: null, recreate: false });
			const [next] = await queued();
			expect(next.payload).toMatchObject({ continuedFromJobId: child.id });
			index.mockResolvedValueOnce({ partial: false, failed: 0 });
			await runBackendJobNow(next.id);
			expect(await queued()).toEqual([]);
			await runBackendJobNow(await start());
			expect((await queued()).map(row => row.id)).toEqual([child.id]);
		} finally {
			await db.delete(shelves).where(eq(shelves.id, shelfId));
		}
	});
});
