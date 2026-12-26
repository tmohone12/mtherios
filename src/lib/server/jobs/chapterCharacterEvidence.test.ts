import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { chapters, entities, patchProposals, storyEntries } from '$lib/server/db/schema';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), refine: vi.fn(), apply: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('$lib/server/engine/characterDrafts', async original => ({
	...await original<typeof import('$lib/server/engine/characterDrafts')>(), refineChapterCharacterUpdates: mocks.refine,
}));
vi.mock('$lib/server/engine/canonRepair', async original => ({
	...await original<typeof import('$lib/server/engine/canonRepair')>(), applyChapterScribeCharacterContextProposals: mocks.apply,
}));

import { autoApplyChapterCharacterContextUpdates, createChapterCharacterContextWindow, storedChapterMemoryDigest, type StoryEventRow, selectChapterCharacterSourceEvidence } from './processor';

type Entry = typeof storyEntries.$inferSelect;
const entry = (id: string, position: number, extra: Partial<Entry> = {}): Entry => ({
	id, storyId: 'story', position, type: 'narration', content: `Mira remembers ${id}.`, parentId: null,
	metadata: {}, branchId: null, serverVersion: 1, createdAt: '2026-10-08T00:00:00Z', ...extra,
}) as Entry;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.refine.mockResolvedValue({ updates: [], status: 'skipped', reason: 'No unsupported updates', model: 'fixture' });
	mocks.apply.mockResolvedValue({ appliedCount: 0 });
});

describe('chapter character source evidence', () => {
	it.each(['skipped', 'failed_fallback', 'updated'])('prepares chapter evidence without early writes (%s)', async (status) => {
		const proposal = { id: 'proposal', targetRecordId: 'mira', sourceEntryIds: ['proposal-source', 'ooc-answer'],
			operations: [{ op: 'replace', path: '/characters/mira/state', value: { eventMemory: { did: ['kept the promise'] } } }],
			metadata: { sourceType: 'chapter_character_context', chapterNumber: 2, characterName: 'Mira' } };
		const rows = new Map<unknown, unknown[]>([
			[patchProposals, [proposal]],
			[entities, [{ id: 'mira', sourceEntryIds: [], state: { bio: 'A harbor broker.' }, description: 'A harbor broker.', serverVersion: 7 }]],
			[chapters, [1, 2].map(number => ({ number, sourceEntryIds: [`chapter-${number}-source`], title: `Chapter ${number}`,
				sceneOutcome: 'Mira kept the promise.', irreversibleChanges: [], npcKnowledgeChanges: [], relationshipChanges: [], openThreads: [] }))],
			[storyEntries, [entry('chapter-1-source', 10), entry('proposal-source', 15), entry('chapter-2-source', 20),
				entry('ooc-answer', 22, { parentId: 'ooc-question' }),
				entry('ooc-question', 21, { type: 'user_action', content: 'GM, explain the interface.', metadata: { nonCanon: true } })]],
		]);
		const writes: Array<Record<string, unknown>> = [];
		mocks.getDb.mockReturnValue({
			select: () => {
				let table: unknown;
				let condition: SQL;
				const query = {
					from: (value: unknown) => { table = value; return query; },
					where: (value: SQL) => { condition = value; return query; }, orderBy: () => query,
					then: (resolve: (values: unknown[]) => unknown) => {
						const values = rows.get(table) ?? [];
						const params = new PgDialect().sqlToQuery(condition).params;
						return Promise.resolve(table === storyEntries
							? values.filter(value => params.includes((value as Entry).id)) : values).then(resolve);
					},
				};
				return query;
			},
			update: () => ({ set: (value: Record<string, unknown>) => ({ where: async () => { writes.push(value); } }) }),
		});

		if (status === 'failed_fallback') mocks.refine.mockRejectedValueOnce(new Error('offline'));
		if (status === 'updated') mocks.refine.mockResolvedValueOnce({ status, model: 'fixture', updates: [{
			entityId: 'mira', confidence: 0.9, state: { knownFacts: ['A promise'] }, evidence: ['chapter-2-source'],
		}] });
		const outcome = await autoApplyChapterCharacterContextUpdates({ storyId: 'story', chapterNumber: 2 });
		expect(outcome.characterUpdate).toMatchObject({ status, updatedCount: status === 'updated' ? 1 : 0 });

		expect(mocks.refine).toHaveBeenCalledWith(expect.objectContaining({
			chapterWindow: [1, 2],
			sourceEvidence: [entry('chapter-1-source', 10), entry('proposal-source', 15), entry('chapter-2-source', 20)]
				.map(({ id, content }) => ({ id, content })),
			candidates: [expect.objectContaining({ entityId: 'mira', state: expect.objectContaining({ bio: 'A harbor broker.' }) })],
		}));
		expect(writes).toEqual([]);
		const prepared = mocks.apply.mock.calls[0][0].prepared.get('proposal');
		expect(prepared).toMatchObject({ snapshot: proposal, metadata: { characterUpdateBaseVersion: 7 } });
		expect(proposal.metadata).not.toHaveProperty('characterUpdateBaseVersion');
		if (status === 'updated') {
			expect(prepared).toMatchObject({
				confidence: 0.9, metadata: { characterUpdateModel: 'fixture', characterUpdateEvidence: ['chapter-2-source'] },
				operations: [{ value: { knownFacts: ['A promise'], eventMemory: { did: ['kept the promise'] } } }],
			});
		} else {
			expect(prepared).not.toHaveProperty('operations');
		}
		expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({ storyId: 'story', proposalIds: ['proposal'] }));
	});

	it('retains the newest chapter corrections before old biography sources under the evidence bound', () => {
		const current = Array.from({ length: 40 }, (_, index) => entry(`chapter-${index}`, index + 10));
		const old = Array.from({ length: 32 }, (_, index) => entry(`origin-${index}`, index));
		const selection = selectChapterCharacterSourceEvidence({ entries: [...old, ...current].reverse(),
			chapterSourceEntryIds: current.map(row => row.id), proposalSourceEntryIds: [], canonicalSourceEntryIds: old.map(row => row.id) });
		expect(selection).toHaveLength(32);
		expect(selection[0].id).toBe('chapter-8');
		expect(selection.at(-1)?.id).toBe('chapter-39');
		expect(selection.some(row => row.id.startsWith('origin-'))).toBe(false);
	});
});

describe('chapter character context folding', () => {
	const input = (number: number) => {
		const chapter = { id: `ch${number}`, number, title: 'Harbor', sceneOutcome: '', metadata: {}, openThreads: [] } as unknown as typeof chapters.$inferSelect;
		return { storyId: 'story', chapter, digest: storedChapterMemoryDigest(chapter),
			events: [{ id: `event${number}`, actorEntityIds: ['mira'], type: 'promise', title: `Promise ${number}`, body: '' } as StoryEventRow],
			sourceEntryIds: [`entry${number}`], serverVersion: 8, now: '2026-10-08T00:00:00Z' };
	};

	function fixture(conflict = false) {
		const inserted: Array<typeof patchProposals.$inferInsert> = [];
		const pending = vi.fn().mockResolvedValue([]);
		const set = vi.fn(() => ({ where: async () => {} }));
		const tx = {
			select: () => ({ from: () => ({ where: () => ({ for: pending,
				limit: async () => [{ id: 'mira', name: 'Mira', state: {} }] }) }) }),
			update: () => ({ set }),
			insert: () => ({ values: (rows: typeof inserted) => ({ onConflictDoNothing: () => ({
				returning: async () => {
					inserted.push(...rows);
					return conflict && inserted.length === 1 ? [] : rows;
				},
			}) }) }),
		};
		mocks.getDb.mockReturnValue({ ...tx, transaction: async (run: (db: typeof tx) => unknown) => run(tx) });
		return { inserted, pending, set };
	}

	it('creates once using the first identity and credits the current refresh separately', async () => {
		const { inserted } = fixture();
		const result = await createChapterCharacterContextWindow(input(2), input(1));
		expect(result.previous).toEqual({ candidates: 1, created: 1, updated: 0, skipped: 0 });
		expect(result.current).toEqual({ candidates: 1, created: 0, updated: 1, skipped: 0 });
		expect(inserted).toHaveLength(1);
		expect(inserted[0]).toMatchObject({
			id: 'proposal_chapter_character_context_story_ch1_mira',
			sourceEntryIds: ['entry1', 'entry2'], sourceEventIds: ['event1', 'event2'],
			metadata: { chapterNumber: 2, refreshedFromChapterNumber: 2 },
			operations: [{ value: { eventMemory: { did: ['promise: Promise 1', 'promise: Promise 2'] } } }],
		});
	});

	it('refreshes a locked pending proposal once and preserves its earlier evidence', async () => {
		const { pending, set, inserted } = fixture();
		pending.mockResolvedValueOnce([{ id: 'pending', targetRecordId: 'mira', sourceEntryIds: ['origin'],
			sourceEventIds: ['event0'], metadata: { keep: true },
			operations: [{ op: 'replace', path: '/characters/mira/state', value: { eventMemory: { knew: ['Old fact'] } } }] }]);
		const result = await createChapterCharacterContextWindow(input(2), input(1));
		expect(result.previous?.updated).toBe(1);
		expect(result.current.updated).toBe(1);
		expect(inserted).toEqual([]);
		expect(set).toHaveBeenCalledTimes(1);
		expect(set).toHaveBeenCalledWith(expect.objectContaining({
			sourceEntryIds: ['origin', 'entry1', 'entry2'], sourceEventIds: ['event0', 'event1', 'event2'],
			metadata: expect.objectContaining({ keep: true, chapterNumber: 2 }),
			operations: [{ op: 'replace', path: '/characters/mira/state', value: {
				eventMemory: { knew: ['Old fact'], did: ['promise: Promise 1', 'promise: Promise 2'], saw: [] },
			} }],
		}));
	});

	it('tries the current identity alone if the previous stable id is already closed', async () => {
		const { inserted, pending } = fixture(true);
		const result = await createChapterCharacterContextWindow(input(2), input(1));
		expect(pending).toHaveBeenCalledTimes(2);
		expect(result.previous).toMatchObject({ skipped: 1, created: 0 });
		expect(result.current).toMatchObject({ created: 1, updated: 0 });
		expect(inserted[1].id).not.toBe(inserted[0].id);
		expect(inserted[1].sourceEntryIds).toEqual(['entry2']);
	});
});
