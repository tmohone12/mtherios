import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '$lib/server/db/client';
import { backendJobs, memoryNodes, shelves, stories } from '$lib/server/db/schema';
import { enqueueBackendJob } from './outbox';
import { runBackendJobNow } from './processor';

const { config, embed } = vi.hoisted(() => ({
	config: { provider: 'local-hash', model: 'fixture', dimensions: 2, batchSize: 2, apiKey: '', baseUrl: '', customUrl: '' },
	embed: vi.fn<typeof import('$lib/server/memory/embeddings').embedMemoryTexts>(),
}));
vi.mock('$lib/server/memory/embeddings', async original => ({
	...await original<typeof import('$lib/server/memory/embeddings')>(),
	memoryEmbeddingConfig: () => config, embedMemoryTexts: embed,
}));

const databaseUrl = process.env.SUMMARY_CHECKPOINT_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const vectors = (texts: string[]) => texts.map(() => [1, 0]);
beforeEach(() => { embed.mockReset().mockImplementation(async texts => vectors(texts)); });
afterAll(async () => { if (databaseUrl) await closeDb(); });

async function fixture(count: number, run: (storyId: string, ids: string[]) => Promise<void>) {
	if (!databaseUrl || !/summary_repair|test/i.test(new URL(databaseUrl).pathname)) throw new Error('Disposable summary test database required');
	const db = getDb();
	const [current] = await db.execute(sql`select current_database() as name`);
	if (current.name !== decodeURIComponent(new URL(databaseUrl).pathname.slice(1))) throw new Error('Database target differs from disposable test database');
	const storyId = `story_embed_${randomUUID()}`;
	const shelfId = `shelf_${storyId}`;
	const ids = Array.from({ length: count }, (_, i) => `${storyId}_${i}`);
	try {
		await db.insert(shelves).values({ id: shelfId, name: 'Disposable embedding test', slug: shelfId });
		await db.insert(stories).values({ id: storyId, shelfId, title: 'Disposable embedding test' });
		await db.insert(memoryNodes).values(ids.map(id => ({
			id, storyId, type: 'episodic', title: id, content: 'v1', keywords: ['one'], metadata: { keep: true },
		})));
		await run(storyId, ids);
	} finally {
		await db.delete(shelves).where(eq(shelves.id, shelfId));
	}
}

const jobs = (storyId: string) => getDb().select().from(backendJobs).where(eq(backendJobs.storyId, storyId));
const nodes = (storyId: string) => getDb().select().from(memoryNodes).where(eq(memoryNodes.storyId, storyId));
const explicit = (storyId: string, memoryNodeIds: string[], extra = {}) => enqueueBackendJob({
	storyId, type: 'embed_memory_nodes', payload: { serverVersion: 7, sourceJobId: 'source', memoryNodeIds, ...extra }, maxAttempts: 4,
});

integration('embedding writes in disposable PostgreSQL', () => {
	it('guards all text inputs, counts deletes as misses and merges live metadata', async () => {
		await fixture(7, async (storyId, ids) => {
			const db = getDb();
			const edits = [{ content: 'v2' }, { title: 'new' }, { summary: 'new' }, { keywords: ['two'] },
				{ metadata: { keep: true, playerDeleted: true } }];
			// Match by title because PostgreSQL can return explicit IDs in any order.
			embed.mockImplementation(async texts => {
				for (const text of texts) {
					const i = ids.indexOf(text.split(' ')[0]);
					if (i === 5) await db.delete(memoryNodes).where(eq(memoryNodes.id, ids[i]));
					else if (edits[i]) await db.update(memoryNodes).set(edits[i]).where(eq(memoryNodes.id, ids[i]));
				}
				return vectors(texts);
			});
			const id = await explicit(storyId, ids.slice(0, 6));
			expect(await runBackendJobNow(id)).toMatchObject({ completed: true, result: { embedded: 1, changed: 5 } });
			const rows = await nodes(storyId);
			expect(rows.filter(row => row.embedding).map(row => row.id)).toEqual([ids[4]]);
			expect(rows.find(row => row.id === ids[4])?.metadata).toEqual({ keep: true, playerDeleted: true,
				embedding: { provider: config.provider, model: config.model, dimensions: 2, jobId: id, updatedAt: expect.any(String) } });
			const retries = (await jobs(storyId)).filter(row => row.id !== id);
			expect(retries).toMatchObject([{ type: 'embed_memory_nodes', maxAttempts: 4,
				payload: { changedFrom: id, serverVersion: 7, sourceJobId: 'source' } }]);
			expect((retries[0].payload.memoryNodeIds as string[]).sort()).toEqual([...ids.slice(0, 4), ids[5]]);
			embed.mockImplementation(async texts => {
				await db.update(memoryNodes).set({ content: 'v3' }).where(eq(memoryNodes.id, ids[0]));
				return vectors(texts);
			});
			expect(await runBackendJobNow(retries[0].id)).toMatchObject({ completed: true, result: { embedded: 3, changed: 1 } });
			expect(await jobs(storyId)).toHaveLength(2);
		});
	});

	it('continues only the distinct explicit tail in the memory lane, even for already embedded nodes', async () => {
		await fixture(20, async (storyId, ids) => {
			await getDb().update(memoryNodes).set({ embedding: [0, 1], metadata: { embedding: { model: config.model } } })
				.where(eq(memoryNodes.id, ids[17]));
			const id = await explicit(storyId, [...ids.slice(0, 19), ids[0]]);
			expect(await runBackendJobNow(id)).toMatchObject({ completed: true, result: { embedded: 16, remaining: 3 } });
			const tail = (await jobs(storyId)).filter(row => row.id !== id);
			expect(tail).toMatchObject([{ type: 'embed_memory_nodes', maxAttempts: 4,
				payload: { memoryNodeIds: ids.slice(16, 19), serverVersion: 7, sourceJobId: 'source' } }]);
			expect(await runBackendJobNow(tail[0].id)).toMatchObject({ completed: true, result: { embedded: 3, remaining: 0 } });
			expect(await jobs(storyId)).toHaveLength(2);
			expect(embed).toHaveBeenCalledTimes(10);
			for (const [texts, actual, signal, priority] of embed.mock.calls) {
				expect([actual, signal, priority]).toEqual([config, undefined, 'background']);
				expect(texts.length).toBeLessThanOrEqual(2);
			}
			expect(embed.mock.calls.flatMap(([texts]) => texts).sort()).toEqual(ids.slice(0, 19).map(id => `${id} Keywords: one v1`).sort());
			expect((await nodes(storyId)).filter(row => !row.embedding).map(row => row.id)).toEqual([ids[19]]);
		});
	});

	it('advances past a missing page without spending the changed retry twice', async () => {
		await fixture(1, async (storyId, [id]) => {
			const missing = Array.from({ length: 16 }, (_, i) => `${id}_missing_${i}`);
			const job = await explicit(storyId, [...missing, id], { changedFrom: 'parent' });
			expect(await runBackendJobNow(job)).toMatchObject({ completed: true, result: { embedded: 0, remaining: 1 } });
			expect(embed).not.toHaveBeenCalled();
			const [tail] = (await jobs(storyId)).filter(row => row.id !== job);
			expect(tail.payload).toMatchObject({ changedFrom: 'parent', memoryNodeIds: [id] });
			embed.mockImplementationOnce(async texts => {
				await getDb().update(memoryNodes).set({ content: 'v2' }).where(eq(memoryNodes.id, id));
				return vectors(texts);
			});
			expect(await runBackendJobNow(tail.id)).toMatchObject({ completed: true, result: { changed: 1 } });
			expect(await jobs(storyId)).toHaveLength(2);
		});
	});

	it.each(['changedFrom', 'overflowFrom'])('never promotes an empty %s follow-up to a whole-story job', async marker => {
		await fixture(1, async (storyId, [id]) => {
			await getDb().update(memoryNodes).set({ embedding: [0, 1] }).where(eq(memoryNodes.id, id));
			expect(await runBackendJobNow(await explicit(storyId, [], { [marker]: 'parent' }))).toMatchObject({ completed: true });
			expect(embed).not.toHaveBeenCalled();
			expect((await nodes(storyId))[0].embedding).toEqual([0, 1]);
			expect(await jobs(storyId)).toHaveLength(1);
		});
	});

	it('tries each story row once and stops after one continuation without progress', async () => {
		await fixture(2, async (storyId, [a, b]) => {
			embed.mockImplementation(async texts => {
				if (embed.mock.calls.length > 3) throw new Error('Repeated paid call');
				await getDb().update(memoryNodes).set({ content: sql`${memoryNodes.content} || '!'` }).where(eq(memoryNodes.id, a));
				return vectors(texts);
			});
			const first = await enqueueBackendJob({ storyId, type: 'backfill_memory_embeddings',
				dedupeKey: `embed-continue-${storyId}-1`, payload: { serverVersion: 7 }, maxAttempts: 3 });
			for (const [index, embedded] of [1, 0, 0].entries()) {
				const pending = (await jobs(storyId)).filter(row => row.status === 'queued');
				expect(pending).toHaveLength(1);
				if (index) expect(pending[0]).toMatchObject({ type: 'backfill_memory_embeddings', maxAttempts: 3,
					payload: { serverVersion: 7, changedRetry: index === 2 } });
				else expect(pending[0].id).toBe(first);
				expect(await runBackendJobNow(pending[0].id)).toMatchObject({ completed: true, result: { embedded, changed: 1, remaining: 1 } });
				expect(embed).toHaveBeenCalledTimes(index + 1);
			}
			expect((await jobs(storyId)).map(row => row.status)).toEqual(['complete', 'complete', 'complete']);
			expect((await nodes(storyId)).filter(row => row.embedding).map(row => row.id)).toEqual([b]);
		});
	});

	it('does not buy the same vector again if a concurrent writer clears it between batches', async () => {
		await fixture(3, async storyId => {
			embed.mockImplementationOnce(async texts => vectors(texts)).mockImplementationOnce(async texts => {
				const id = embed.mock.calls[0][0][0].split(' ')[0];
				await getDb().update(memoryNodes).set({ embedding: null }).where(eq(memoryNodes.id, id));
				return vectors(texts);
			});
			const job = await enqueueBackendJob({ storyId, type: 'backfill_memory_embeddings' });
			expect(await runBackendJobNow(job)).toMatchObject({ completed: true, result: {
				embedded: 3, changed: 0, remaining: 1, continuedJobId: expect.any(String),
			} });
			expect(embed).toHaveBeenCalledTimes(2);
		});
	});

	it('rejects the entire wrong-width batch and counts only the rest of pass two', async () => {
		await fixture(21, async (storyId, [id]) => {
			await getDb().update(memoryNodes).set({ embedding: [1] }).where(eq(memoryNodes.id, id));
			embed.mockImplementation(async texts => embed.mock.calls.length === 10 ? [[1, 0], [1]] : vectors(texts));
			const job = await enqueueBackendJob({ storyId, type: 'backfill_memory_embeddings' });
			expect(await runBackendJobNow(job)).toMatchObject({ completed: true, result: {
				embedded: 18, skipped: 3, cleared: 1, remaining: null, expectedDimensions: 2, dimensions: 2,
				model: config.model, provider: config.provider, reason: expect.stringContaining('dimensions'),
			} });
			expect((await nodes(storyId)).filter(row => row.embedding)).toHaveLength(18);
			expect(embed).toHaveBeenCalledTimes(10);
		});
	});

	it.each(['short', 'non-numeric'])('retries a %s result without partial writes', async kind => {
		await fixture(2, async (storyId, ids) => {
			embed.mockResolvedValueOnce(kind === 'short' ? [[1, 0]] : [[1, 0], [NaN, 1]]);
			expect(await runBackendJobNow(await explicit(storyId, ids))).toMatchObject({ completed: false });
			expect(await jobs(storyId)).toMatchObject([{ status: 'retry', attemptCount: 1, maxAttempts: 4 }]);
			expect((await nodes(storyId)).map(row => row.embedding)).toEqual([null, null]);
		});
	});
});
