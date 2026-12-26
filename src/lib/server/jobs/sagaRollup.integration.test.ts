import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { closeDb, getDb } from '$lib/server/db/client';
import { arcs, backendJobs, chapters, entities, memoryNodes, patchProposals, sagas, shelves, stories, storyEntries, storyEvents } from '$lib/server/db/schema';
import { applyChapterScribeCharacterContextProposals } from '$lib/server/engine/canonRepair';
import { deleteBackendArc, deleteBackendChapter, upsertBackendArcFromLocal, upsertBackendChapterFromLocal } from '$lib/server/memory/canonical';
import { rewriteChapterSummary } from './chapterRewrite';
import { CHAPTER_PROJECTION_COMPILER, createChapterCharacterContextWindow, storedChapterMemoryDigest } from './processor';
import type { SagaSource } from './summaryGeneration';

const mocks = vi.hoisted(() => ({ generateSaga: vi.fn(), provider: vi.fn(() => { throw new Error('Provider calls forbidden in saga rollup tests'); }) }));
vi.mock('./summaryGeneration', async original => ({
	...await original<typeof import('./summaryGeneration')>(), generateSagaMemory: mocks.generateSaga,
}));
vi.mock('$lib/server/turn/provider', async original => ({
	...await original<typeof import('$lib/server/turn/provider')>(), generateServerTextWithMetrics: mocks.provider,
}));
import { runBackendJobNow, upsertRollupMemoryNode } from './processor';
import { enqueueBackendJob } from './outbox';

const databaseUrl = process.env.SUMMARY_CHECKPOINT_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

beforeEach(() => vi.clearAllMocks());
afterAll(async () => { if (databaseUrl) await closeDb(); });

async function fixture(run: (storyId: string) => Promise<void>) {
	if (!databaseUrl || !/summary_repair|test/i.test(new URL(databaseUrl).pathname)) throw new Error('Disposable summary test database required');
	const db = getDb();
	const [current] = await db.execute(sql`select current_database() as name`);
	if (current.name !== decodeURIComponent(new URL(databaseUrl).pathname.slice(1))) throw new Error('Database target differs from disposable test database');
	const storyId = `story_saga_rollup_${randomUUID()}`;
	const shelfId = `shelf_${storyId}`;
	try {
		await db.insert(shelves).values({ id: shelfId, name: 'Disposable saga test', slug: shelfId });
		await db.insert(stories).values({ id: storyId, shelfId, title: 'Disposable saga test' });
		await run(storyId);
		expect(mocks.provider).not.toHaveBeenCalled();
	} finally {
		await db.delete(shelves).where(eq(shelves.id, shelfId));
	}
}

integration('manual memory recall', () => {
	async function node(id: string) {
		const [row] = await getDb().select().from(memoryNodes).where(eq(memoryNodes.id, id));
		return row;
	}

	async function seed(storyId: string) {
		const chapterId = `${storyId}_chapter`;
		await upsertBackendChapterFromLocal(storyId, { id: chapterId, summary: 'Arrival.' });
		const arc = { id: `${storyId}_arc`, title: 'Arrival', summary: 'Obsidian.', chapterIds: [chapterId], openThreadIds: ['old'] };
		const { serverVersion } = await upsertBackendArcFromLocal(storyId, arc);
		await upsertRollupMemoryNode({
			...arc, storyId, arcId: arc.id, branchIds: ['branch'], sourceEntryIds: ['entry'], sourceEventIds: ['event'],
			entityIds: ['entity'], serverVersion, now: new Date().toISOString(), jobId: 'seed', sourceFingerprint: 'original',
			sourceStart: 0, sourceEnd: 1,
		});
		const nodeId = `mem_arc_${arc.id}`;
		await getDb().update(memoryNodes).set({ embedding: [1, 0] }).where(eq(memoryNodes.id, nodeId));
		return { arc, nodeId, before: await node(nodeId) };
	}

	it('refreshes lexical recall, clears the vector and retains rollup provenance', async () => {
		await fixture(async storyId => {
			const db = getDb();
			const { arc, nodeId, before } = await seed(storyId);
			const matches = (word: string) => db.select({ id: memoryNodes.id }).from(memoryNodes)
				.where(and(eq(memoryNodes.storyId, storyId), sql`memory_search_vector @@ plainto_tsquery('english', ${word})`));
			expect(await matches('obsidian')).toEqual([{ id: nodeId }]);
			const edit = { ...arc, title: 'Departure', summary: 'Quartz.', chapterIds: [], openThreadIds: ['new'] };
			const { serverVersion, arc: saved } = await upsertBackendArcFromLocal(storyId, edit);
			expect(await node(nodeId)).toEqual({
				...before, title: edit.title, content: edit.summary, summary: edit.summary, threadIds: ['new'],
				embedding: null, serverVersion, updatedAt: saved.updatedAt,
				metadata: { ...before.metadata, chapterIds: [], manualEdit: { at: expect.any(String), serverVersion, by: 'arc-command' } },
			});
			expect(await matches('obsidian')).toEqual([]);
			expect(await matches('quartz')).toEqual([{ id: nodeId }]);
			expect(await db.select().from(memoryNodes).where(eq(memoryNodes.storyId, storyId))).toHaveLength(2);
			const jobs = await db.select().from(backendJobs).where(eq(backendJobs.storyId, storyId));
			expect(jobs.every(job => job.type === 'sync_story_vault')).toBe(true);
		});
	});

	it('keeps the vector when only chapter and thread links change', async () => {
		await fixture(async storyId => {
			const { arc, nodeId } = await seed(storyId);
			await upsertBackendArcFromLocal(storyId, { ...arc, chapterIds: [], openThreadIds: [] });
			expect(await node(nodeId)).toMatchObject({ embedding: [1, 0], threadIds: [], metadata: { chapterIds: [] } });
		});
	});

	it('leaves manual-only arcs without a node on creation and edit', async () => {
		await fixture(async storyId => {
			for (const summary of ['Arrival.', 'Departure.']) {
				await upsertBackendArcFromLocal(storyId, { id: `${storyId}_arc`, title: 'Journey', summary });
				expect(await getDb().select().from(memoryNodes).where(eq(memoryNodes.storyId, storyId))).toEqual([]);
			}
		});
	});

	it.each([{ keywords: [] }, { title: 'Return' }, { summary: 'Away.' }])('keeps an unchanged chapter vector until saved with %j', async change => {
		await fixture(async storyId => {
			const chapter = { id: `${storyId}_c`, title: 'Arrival', summary: 'Home.', keywords: ['gate'] };
			const id = `mem_chapter_${chapter.id}`;
			await upsertBackendChapterFromLocal(storyId, chapter);
			await getDb().update(memoryNodes).set({ embedding: [1, 0] }).where(eq(memoryNodes.id, id));
			await upsertBackendChapterFromLocal(storyId, chapter);
			expect((await node(id)).embedding).toEqual([1, 0]);
			await upsertBackendChapterFromLocal(storyId, { ...chapter, ...change });
			expect((await node(id)).embedding).toBeNull();
		});
	});

	it('rejects a foreign arc ID and skips a foreign node even without an arc conflict', async () => {
		await fixture(async owner => fixture(async other => {
			const db = getDb();
			const { arc, nodeId, before } = await seed(owner);
			const readArc = () => db.select().from(arcs).where(eq(arcs.id, arc.id));
			const original = await readArc();
			const edit = { id: arc.id, title: 'Other', summary: 'Other.' };
			await expect(upsertBackendArcFromLocal(other, edit)).rejects.toThrow('another story');
			expect(await readArc()).toEqual(original);
			expect(await node(nodeId)).toEqual(before);
			await db.delete(arcs).where(eq(arcs.id, arc.id));
			await upsertBackendArcFromLocal(other, edit);
			expect(await node(nodeId)).toEqual(before);
		}));
	});

	it('rolls back the arc, node and version on an after-update fault', async () => {
		await fixture(async storyId => {
			const db = getDb();
			const { arc, nodeId, before } = await seed(storyId);
			const readArc = () => db.select().from(arcs).where(eq(arcs.id, arc.id));
			const original = await readArc();
			const name = `fault_${randomUUID().replaceAll('-', '')}`;
			try {
				await db.execute(sql.raw(`create function ${name}() returns trigger language plpgsql as $$
					begin raise exception 'manual recall fault'; end; $$`));
				await db.execute(sql.raw(`create trigger ${name} after update on memory_nodes for each row
					when (new.story_id = '${storyId}' and new.id = '${nodeId}') execute function ${name}()`));
				await expect(upsertBackendArcFromLocal(storyId, { ...arc, summary: 'Changed.' })).rejects.toSatisfy((error: Error) =>
					[error, error.cause].some(e => e instanceof Error && e.message.includes('manual recall fault')));
			} finally {
				await db.execute(sql.raw(`drop trigger if exists ${name} on memory_nodes`));
				await db.execute(sql.raw(`drop function if exists ${name}()`));
			}
			expect(await readArc()).toEqual(original);
			expect(await node(nodeId)).toEqual(before);
			const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
			expect(story.serverVersion).toBe(before.serverVersion);
		});
	});
});

integration('manual arc transactions', () => {
	async function seed(storyId: string) {
		const c = `${storyId}_c`, d = `${storyId}_d`;
		await upsertBackendChapterFromLocal(storyId, { id: c, number: 1, summary: 'Arrival.' });
		const { serverVersion } = await upsertBackendChapterFromLocal(storyId, { id: d, number: 2, summary: 'Departure.' });
		return { c, d, serverVersion };
	}

	async function snapshot(storyId: string) {
		const db = getDb();
		const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
		return {
			version: story.serverVersion,
			chapters: await db.select().from(chapters).where(eq(chapters.storyId, storyId)).orderBy(chapters.id),
			arcs: await db.select().from(arcs).where(eq(arcs.storyId, storyId)).orderBy(arcs.id),
			nodes: await db.select().from(memoryNodes).where(eq(memoryNodes.storyId, storyId)).orderBy(memoryNodes.id),
			jobs: await db.select().from(backendJobs).where(and(eq(backendJobs.storyId, storyId), eq(backendJobs.type, 'sync_story_vault'))).orderBy(backendJobs.id),
		};
	}

	it.each(['chapter-delete', 'arc-delete', 'arc-upsert'])('rolls back %s and commits once on retry', async reason => {
		await fixture(async storyId => {
			const db = getDb();
			const { c, d } = await seed(storyId);
			const a = `${storyId}_a`, b = `${storyId}_b`;
			await upsertBackendArcFromLocal(storyId, { id: a, title: 'Arrival', summary: 'Home.', chapterIds: [c] });
			if (reason === 'arc-delete') {
				await upsertRollupMemoryNode({ storyId, arcId: a, chapterIds: [c], branchIds: [], title: 'Arrival', summary: 'Home.',
					sourceEntryIds: [], sourceEventIds: [], openThreadIds: [], entityIds: [], serverVersion: 1,
					now: new Date().toISOString(), jobId: 'seed', sourceFingerprint: 'seed', sourceStart: 0, sourceEnd: 1 });
			}
			const write = () => reason === 'chapter-delete' ? deleteBackendChapter(storyId, c)
				: reason === 'arc-delete' ? deleteBackendArc(storyId, a)
				: upsertBackendArcFromLocal(storyId, { id: b, number: 2, title: 'Departure', summary: 'Away.', chapterIds: [d] });
			const before = await snapshot(storyId);
			expect(before.nodes.map(node => node.id)).toContain(`mem_chapter_${c}`);
			const name = `fault_${randomUUID().replaceAll('-', '')}`;
			const [event, table, row, target] = reason === 'chapter-delete' ? ['update', 'arcs', 'new', a]
				: reason === 'arc-delete' ? ['delete', 'memory_nodes', 'old', `mem_arc_${a}`]
				: ['insert', 'arcs', 'new', b];
			// Only constants and fixture-generated UUIDs enter this DDL.
			try {
				await db.execute(sql.raw(`create function ${name}() returns trigger language plpgsql as $$
					begin raise exception 'manual arc fault'; end; $$`));
				await db.execute(sql.raw(`create trigger ${name} before ${event} on ${table} for each row
					when (${row}.story_id = '${storyId}' and ${row}.id = '${target}') execute function ${name}();`));
				await expect(write()).rejects.toSatisfy((error: Error) =>
					[error, error.cause].some(e => e instanceof Error && e.message.includes('manual arc fault')));
			} finally {
				await db.execute(sql.raw(`drop trigger if exists ${name} on ${table}`));
				await db.execute(sql.raw(`drop function if exists ${name}()`));
			}
			expect(await snapshot(storyId)).toEqual(before);

			const version = before.version + 1;
			await expect(write()).resolves.toMatchObject({ serverVersion: version });
			const after = await snapshot(storyId);
			expect(after.version).toBe(version);
			expect(after.jobs.filter(job => !before.jobs.some(old => old.id === job.id)))
				.toMatchObject([{ payload: { reason, serverVersion: version } }]);
			if (reason === 'chapter-delete') {
				expect(after.chapters.map(ch => ch.id)).toEqual([d]);
				expect(after.nodes.map(node => node.id)).not.toContain(`mem_chapter_${c}`);
				expect(after.arcs).toMatchObject([{ id: a, chapterIds: [], serverVersion: version }]);
			} else if (reason === 'arc-delete') {
				expect(after.arcs).toEqual([]);
				expect(after.nodes.map(node => node.id)).not.toContain(`mem_arc_${a}`);
			} else {
				expect(after.arcs).toMatchObject([{ id: a }, { id: b, chapterIds: [d], serverVersion: version }]);
				expect(after.nodes).toEqual(before.nodes);
			}
		});
	});

	it.each(['overlap', 'deleted', 'disjoint'])('checks coverage after the story lock clears (%s)', async change => {
		await fixture(async storyId => {
			const db = getDb();
			const { c, d, serverVersion } = await seed(storyId);
			const id = `${storyId}_manual`;
			let writer!: ReturnType<typeof upsertBackendArcFromLocal>;
			let settled: Promise<unknown> | undefined;
			try {
				await db.transaction(async tx => {
					await tx.select().from(stories).where(eq(stories.id, storyId)).for('update');
					if (change === 'deleted') await tx.delete(chapters).where(eq(chapters.id, c));
					else await tx.insert(arcs).values({ ...arcRow(storyId, 2), chapterIds: [change === 'overlap' ? c : d] });
					writer = upsertBackendArcFromLocal(storyId, { id, title: 'Arrival', summary: 'Home.', chapterIds: [c] });
					settled = Promise.allSettled([writer]);
					const deadline = Date.now() + 2000;
					while (Date.now() < deadline) {
						const waiting = await tx.execute(sql`select 1 from pg_locks w
							where not w.granted and pg_backend_pid() = any(pg_blocking_pids(w.pid))
							and exists (select 1 from pg_locks l where l.pid = w.pid and l.granted
								and l.relation = 'stories'::regclass and l.mode = 'RowExclusiveLock')`);
						if (waiting.length) return;
						await new Promise(resolve => setTimeout(resolve, 10));
					}
					throw new Error('Manual arc writer did not wait for the story lock');
				});
			} finally {
				await settled; // Drain the writer after commit or rollback, even on timeout.
			}
			const success = change === 'disjoint';
			if (success) await expect(writer).resolves.toMatchObject({ serverVersion: serverVersion + 1, arc: { id, chapterIds: [c] } });
			else await expect(writer).rejects.toThrow(change === 'deleted' ? 'not saved' : 'already belong to arc');
			const after = await snapshot(storyId);
			expect(after.version).toBe(serverVersion + Number(success));
			expect(after.arcs.filter(arc => arc.chapterIds.includes(c)).map(arc => arc.id))
				.toEqual(success ? [id] : change === 'deleted' ? [] : [arcRow(storyId, 2).id]);
		});
	});
});

integration('chapter rewrite', () => {
	it.each(['edit', 'delete', 'arc', 'success'])('%s during summarization', async intervention => {
		await fixture(async storyId => {
			const db = getDb();
			const id = `${storyId}_chapter`;
			const entryId = `${storyId}_entry`;
			await db.insert(storyEntries).values({ id: entryId, storyId, type: 'narration', content: 'Mira returns.', position: 1 });
			const original = { id, number: 1, title: 'Home', summary: 'Mira came home.', sourceEntryIds: [entryId], pinned: true };
			const seed = await upsertBackendChapterFromLocal(storyId, original);
			const oldAccounts = [{ sourceId: entryId, summary: 'Mira arrived.' }];
			await db.update(chapters).set({
				metadata: { ...seed.chapter.metadata, sourceAccounts: oldAccounts, projectionCompiler: 'old' },
			}).where(eq(chapters.id, id));

			async function snapshot() {
				const [chapter] = await db.select().from(chapters).where(eq(chapters.id, id));
				const [node] = await db.select().from(memoryNodes).where(eq(memoryNodes.id, `mem_chapter_${id}`));
				const [story] = await db.select().from(stories).where(eq(stories.id, storyId));
				return { chapter, node, version: story.serverVersion };
			}
			const digest = {
				title: 'Return', summary: 'Mira returns home.', source: 'llm' as const, model: 'test-model',
				sourceAccounts: [{ sourceId: entryId, summary: 'Mira returns.' }],
				keywords: [], keyCharacters: [], keyLocations: [], plotThreads: [], emotionalTone: '',
			};
			let afterIntervention: Awaited<ReturnType<typeof snapshot>> | undefined;
			const summarize = vi.fn(async () => {
				if (intervention === 'edit') await upsertBackendChapterFromLocal(storyId, { ...original, title: 'Manual edit' });
				if (intervention === 'delete') await deleteBackendChapter(storyId, id);
				if (intervention === 'arc') await upsertBackendArcFromLocal(storyId, { title: 'Journey', summary: 'Home again.', chapterIds: [id] });
				afterIntervention = await snapshot();
				return digest;
			});
			const rewrite = rewriteChapterSummary(storyId, id, { summarize, save: upsertBackendChapterFromLocal });
			const version = seed.serverVersion + 1;
			if (intervention === 'success') {
				await expect(rewrite).resolves.toMatchObject({ serverVersion: version });
				expect(await snapshot()).toMatchObject({
					version,
					chapter: {
						title: digest.title, sceneOutcome: digest.summary, serverVersion: version,
						metadata: {
							sourceAccounts: digest.sourceAccounts, summaryModel: digest.model, summarySource: 'llm',
							projectionCompiler: CHAPTER_PROJECTION_COMPILER, pinned: true, updatedBy: 'chapter-command',
							rewrite: { previousSummary: original.summary, previousTitle: original.title, previousCompiler: 'old' },
						},
					},
					node: { title: digest.title, summary: digest.summary, content: digest.summary, serverVersion: version },
				});
			} else {
				await expect(rewrite).rejects.toThrow(intervention === 'arc' ? 'part of an arc' : 'Chapter changed or was deleted');
				const saved = await snapshot();
				expect(saved).toEqual(afterIntervention);
				expect(saved.version).toBe(version);
				if (intervention === 'delete') {
					expect(saved.chapter).toBeUndefined();
					expect(saved.node).toBeUndefined();
				} else {
					const title = intervention === 'edit' ? 'Manual edit' : original.title;
					expect(saved.chapter).toMatchObject({ title, sceneOutcome: original.summary, metadata: { sourceAccounts: oldAccounts } });
					expect(saved.chapter.metadata).not.toHaveProperty('rewrite');
					expect(saved.node).toMatchObject({ title, content: original.summary });
				}
			}
			expect(summarize).toHaveBeenCalledTimes(1);
		});
	});
});

integration('chapter window', () => {
	it('falls back after a closed ID and preserves edits made under a competing row lock', async () => {
		await fixture(async storyId => {
			const db = getDb();
			const ids = ['Mira', 'Vale'].map(name => `${storyId}_${name}`);
			await db.insert(entities).values(ids.map(id => ({ id, storyId, type: 'character', name: id })));
			async function input(number: number, actorEntityIds: string[]) {
				const [chapter] = await db.insert(chapters).values({ id: `${storyId}_ch${number}`, storyId, number, sceneOutcome: '' }).returning();
				const events = await db.insert(storyEvents).values({ id: `${storyId}_e${number}`, storyId, actorEntityIds, type: 'promise', title: `Promise ${number}`, body: '' }).returning();
				return { storyId, chapter, events, digest: storedChapterMemoryDigest(chapter), sourceEntryIds: [`entry${number}`], serverVersion: 1, now: new Date().toISOString() };
			}
			const prior = await input(1, ids.slice(0, 1));
			const current = await input(2, ids);
			await createChapterCharacterContextWindow(prior);
			const scoped = eq(patchProposals.storyId, storyId);
			const [closed] = await db.update(patchProposals).set({ status: 'rejected' }).where(scoped).returning();
			const result = await createChapterCharacterContextWindow(current, { ...prior, events: [{ ...prior.events[0], actorEntityIds: ids }] });
			expect(result.previous).toMatchObject({ created: 1, skipped: 1 });
			expect(result.current).toMatchObject({ created: 1, updated: 1 });
			const rows = await db.select().from(patchProposals).where(scoped);
			expect(rows).toHaveLength(3);
			expect(rows).toContainEqual(closed);
			const pending = rows.filter(row => row.id !== closed.id);
			const edited = pending.find(row => row.targetRecordId === ids[0])!;
			const stable = pending.find(row => row.targetRecordId === ids[1])!;
			expect(edited.sourceEntryIds).toEqual(['entry2']);
			expect(stable.sourceEntryIds).toEqual(['entry1', 'entry2']);
			const prepared = new Map(pending.map(snapshot => [snapshot.id, { snapshot, metadata: { ...snapshot.metadata, characterUpdateBaseVersion: -1, prepared: true } }]));
			let apply!: ReturnType<typeof applyChapterScribeCharacterContextProposals>;
			await db.transaction(async tx => {
				await tx.update(patchProposals).set({ metadata: { ...edited.metadata, editor: true } }).where(eq(patchProposals.id, edited.id));
				apply = applyChapterScribeCharacterContextProposals({ storyId, proposalIds: [...prepared.keys()], prepared });
				for (let attempt = 0; attempt < 100; attempt++) {
					const [waiter] = await tx.execute(sql`select exists(select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`);
					if (waiter.blocked) return;
					await new Promise(resolve => setTimeout(resolve, 10));
				}
				throw new Error('Expected the proposal writer to wait for the editor lock');
			});
			expect((await apply).applications).toEqual(expect.arrayContaining([
				expect.objectContaining({ proposalId: edited.id, reason: 'stale_proposal_snapshot' }),
				expect.objectContaining({ proposalId: stable.id, reason: 'stale_character_snapshot' }),
			]));
			const saved = await db.select().from(patchProposals).where(scoped);
			expect(saved).toContainEqual({ ...edited, metadata: { ...edited.metadata, editor: true } });
			expect(saved.find(row => row.id === stable.id)).toMatchObject({ status: 'needs_review', metadata: { prepared: true } });
		});
	});
});

const arcRow = (storyId: string, number: number) => ({
	id: `${storyId}_arc_${number}`, storyId, number, title: `Season ${number}`, summary: `Arc overview:\nSeason ${number} happened.`,
	chapterIds: Array.from({ length: 10 }, (_, index) => `${storyId}_chapter_${(number - 1) * 10 + index + 1}`),
	metadata: { startChapterNumber: (number - 1) * 10 + 1, endChapterNumber: number * 10, sourceStart: (number - 1) * 400, sourceEnd: number * 400 - 1,
		sourceEntryIds: [`${storyId}_entry_${number}`], projectionFingerprint: `arc-${number}` },
});

async function seedOldSaga(storyId: string) {
	const db = getDb();
	const oldId = `${storyId}_saga_old`;
	await db.insert(sagas).values({ id: oldId, storyId, number: 1, title: 'Saga 1: Season 1 to Season 5', summary: 'Saga overview: cut off',
		arcIds: [1, 2, 3, 4, 5].map(number => `${storyId}_arc_${number}`), metadata: { projectionCompiler: 'saga-projection-v1' } });
	await upsertRollupMemoryNode({ storyId, sagaId: oldId, title: 'Saga 1: Season 1 to Season 5', summary: 'Saga overview: cut off', arcIds: [], sourceEntryIds: [],
		sourceEventIds: [], openThreadIds: [], entityIds: [], serverVersion: 1, now: new Date().toISOString(), jobId: 'old', sourceFingerprint: 'old', sourceStart: 0, sourceEnd: 1 });
	return oldId;
}

function writtenSaga({ sources }: { sources: SagaSource[] }) {
	return { title: `Era of ${sources.map(source => source.label.split(':')[0]).join(' and ')}`, period: '296 AC',
		sections: sources.map(source => ({ heading: source.label, text: `${source.text} The consequences carried into the next season.` })),
		consequence: 'The realm changed hands and the old order did not survive.', continuity: ['The two eggs are not the same egg.'],
		openThreads: ['Who sent the letter?'], model: 'fixture' };
}

async function runRollup(storyId: string, key: string) {
	const jobId = await enqueueBackendJob({ storyId, type: 'rollup_saga', dedupeKey: key, payload: {}, maxAttempts: 3 });
	return runBackendJobNow(jobId, `worker_${key}`);
}

integration('saga rollup in disposable PostgreSQL', () => {
	it.each(['arc', 'saga'] as const)('guards %s memory lineage across stale and equal-version retries', async kind => {
		await fixture(async storyId => {
			const db = getDb();
			const id = `mem_${kind}_${storyId}`;
			const write = (serverVersion: number, label: string) => upsertRollupMemoryNode({
				storyId, serverVersion, title: label, summary: label, jobId: label, sourceFingerprint: label,
				sourceEntryIds: [label], sourceEventIds: [label], openThreadIds: [label], entityIds: [label],
				sourceStart: 3, sourceEnd: 8, now: new Date().toISOString(),
				...(kind === 'arc' ? { arcId: storyId, chapterIds: [label], branchIds: ['main'] } : { sagaId: storyId, arcIds: [label] }),
			});
			for (const [version, label, expected] of [[2,'first','first'], [1,'stale','first'], [2,'retry','retry'], [3,'new','new']] as const) {
				await write(version, label);
				const [node] = await db.select().from(memoryNodes).where(eq(memoryNodes.id, id));
				expect(node).toMatchObject({ storyId, title: expected, content: expected, summary: expected, type: 'plot_ledger',
					visibility: 'player_known', keywords: [kind, 'terminal_rollup'], sourceEntryIds: [expected], sourceEventIds: [expected],
					threadIds: [expected], entityIds: [expected], serverVersion: Math.max(2, version),
					metadata: { sourceType: `terminal_${kind}_job`, jobId: expected, projectionFingerprint: expected, campaignId: storyId,
						sourceStart: 3, sourceEnd: 8, pov: 'primary', ...(kind === 'arc' ? { chapterIds: [expected], branchIds: ['main'] } : { arcIds: [expected] }) } });
				expect(node.metadata).not.toHaveProperty(kind === 'arc' ? 'arcIds' : 'branchIds');
				expect(Number(node.importance)).toBeCloseTo(kind === 'arc' ? 0.78 : 0.86);
			}
		});
	});

	it('replaces the old five-arc saga with model-written two-arc sagas, numbered in order, and does not rewrite them on rerun', async () => {
		await fixture(async storyId => {
			const db = getDb();
			await db.insert(arcs).values([1, 2, 3, 4, 5].map(number => arcRow(storyId, number)));
			const oldId = await seedOldSaga(storyId);
			mocks.generateSaga.mockImplementation(async input => writtenSaga(input));

			const first = await runRollup(storyId, 'first');
			expect(first).toMatchObject({ completed: true, result: { created: true } });
			expect(mocks.generateSaga.mock.calls.map(([input]) => input.sources.map((source: SagaSource) => source.label))).toEqual([
				['Arc 1: Season 1 (chapters 1-10)', 'Arc 2: Season 2 (chapters 11-20)'],
				['Arc 3: Season 3 (chapters 21-30)', 'Arc 4: Season 4 (chapters 31-40)'],
			]);
			const rows = await db.select().from(sagas).where(eq(sagas.storyId, storyId)).orderBy(asc(sagas.number));
			expect(rows.map(row => [row.number, row.title, row.arcIds])).toEqual([
				[1, 'Era of Arc 1 and Arc 2', [`${storyId}_arc_1`, `${storyId}_arc_2`]],
				[2, 'Era of Arc 3 and Arc 4', [`${storyId}_arc_3`, `${storyId}_arc_4`]],
			]);
			expect(rows[0].metadata).toMatchObject({ summarySource: 'llm', projectionCompiler: 'saga-projection-v2', startChapterNumber: 1, endChapterNumber: 20,
				startArcNumber: 1, endArcNumber: 2, period: '296 AC', continuity: ['The two eggs are not the same egg.'] });
			expect(rows[0].summary).toContain('Saga consequence: The realm changed hands');
			expect(rows[0].lingeringThreads).toEqual(['Who sent the letter?']);
			const nodes = await db.select({ id: memoryNodes.id, title: memoryNodes.title }).from(memoryNodes)
				.where(and(eq(memoryNodes.storyId, storyId), inArray(memoryNodes.id, [`mem_saga_${oldId}`, ...rows.map(row => `mem_saga_${row.id}`)])));
			expect(nodes.map(node => node.title).sort()).toEqual(['Saga 1: Era of Arc 1 and Arc 2', 'Saga 2: Era of Arc 3 and Arc 4']);

			// Arc 5 waits for its partner; nothing is rewritten or bought again.
			expect(await runRollup(storyId, 'rerun')).toMatchObject({ completed: true, result: { created: false, reason: 'saga_threshold_not_met', uncoveredArcs: 1 } });
			expect(mocks.generateSaga).toHaveBeenCalledTimes(2);

			await db.insert(arcs).values(arcRow(storyId, 6));
			expect(await runRollup(storyId, 'arc6')).toMatchObject({ completed: true, result: { created: true } });
			const latest = await db.select().from(sagas).where(eq(sagas.storyId, storyId)).orderBy(asc(sagas.number));
			expect(latest.map(row => row.number)).toEqual([1, 2, 3]);
			expect(latest[2].arcIds).toEqual([`${storyId}_arc_5`, `${storyId}_arc_6`]);
		});
	});

	it.each([
		{ serverVersion: 2 }, { metadata: { projectionFingerprint: 'revised' } },
		{ chapterIds: ['revised'] }, { sourceEventIds: ['revised'] },
	])('checks arc changes %j in the locked transaction before replacing the old saga and memory', async edit => {
		await fixture(async storyId => {
			const db = getDb();
			await db.insert(arcs).values([1, 2].map(number => arcRow(storyId, number)));
			const oldId = await seedOldSaga(storyId);
			const transaction = db.transaction.bind(db);
			const spy = vi.spyOn(db, 'transaction');
			mocks.generateSaga.mockImplementationOnce(async input => {
				// Only the rollup transaction can see this uncommitted edit.
				spy.mockImplementationOnce((run, config) => transaction(async tx => {
					await tx.update(arcs).set(edit).where(eq(arcs.id, `${storyId}_arc_2`));
					const result = await run(tx);
					const locks = await tx.execute(sql`select 1 from pg_locks where pid = pg_backend_pid()
						and relation = 'stories'::regclass and mode = 'RowShareLock' and granted`);
					expect(locks).toHaveLength(1);
					return result;
				}, config));
				return writtenSaga(input);
			});
			try {
				expect(await runRollup(storyId, 'changed')).toMatchObject({ completed: true,
					result: { created: false, reason: 'projection_dependencies_changed', sagas: [] } });
			} finally { spy.mockRestore(); }
			expect(await db.select({ id: sagas.id }).from(sagas).where(eq(sagas.storyId, storyId))).toEqual([{ id: oldId }]);
			expect(await db.select().from(memoryNodes).where(eq(memoryNodes.id, `mem_saga_${oldId}`))).toHaveLength(1);
			expect(await db.select({ version: stories.serverVersion }).from(stories).where(eq(stories.id, storyId))).toEqual([{ version: 1 }]);
		});
	});

	it('keeps the sagas already written when a later saga fails, and leaves those arcs uncovered', async () => {
		await fixture(async storyId => {
			const db = getDb();
			await db.insert(arcs).values([1, 2, 3, 4].map(number => arcRow(storyId, number)));
			mocks.generateSaga.mockImplementationOnce(async input => writtenSaga(input)).mockRejectedValueOnce(new Error('Saga summarization failed; the arcs stay in the prompt.'));
			const result = await runRollup(storyId, 'partial');
			expect(result.completed).toBe(false);
			const rows = await db.select({ number: sagas.number, arcIds: sagas.arcIds }).from(sagas).where(eq(sagas.storyId, storyId));
			expect(rows).toEqual([{ number: 1, arcIds: [`${storyId}_arc_1`, `${storyId}_arc_2`] }]);
		});
	});
});
