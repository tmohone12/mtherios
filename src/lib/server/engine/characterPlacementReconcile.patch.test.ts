import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { entities, entityAliases, statePatches, stories } from '$lib/server/db/schema';
import { reconcileCharacterPlacement } from './characterPlacementReconcile';

// Unlike characterPlacementReconcile.test.ts, nothing of the write path is mocked here: every repair goes through
// the real patchWorldRecord (revision check, placement settling, audit rows), against a small in-memory store that
// answers its SQL. The store's transaction restores its snapshot when the callback throws, as PostgreSQL would.
const mocks = vi.hoisted(() => ({ getDb: vi.fn(), enqueueBackendJob: vi.fn(), enqueueStoryVaultSyncJob: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('$lib/server/jobs/outbox', () => ({ enqueueBackendJob: mocks.enqueueBackendJob, enqueueStoryVaultSyncJob: mocks.enqueueStoryVaultSyncJob }));

type Row = { id: string; storyId: string; type: string; name: string; status: string; state: Record<string, unknown>; metadata: Record<string, unknown>; serverVersion: number };
type Store = { rows: Row[]; storyVersion: number; inserts: Array<{ table: unknown; value: Record<string, unknown> }> };

const place = (id: string, name: string): Row => ({ id, storyId: 'story_1', type: 'location', name, status: 'active', state: {}, metadata: {}, serverVersion: 1 });
const person = (id: string, name: string, state: Record<string, unknown>, serverVersion = 40): Row => ({ id, storyId: 'story_1', type: 'character', name, status: 'active', state, metadata: {}, serverVersion });
const seed = (): Row[] => [
	place('loc_sword_court', 'The Sword Court'),
	place('loc_guards_quay', 'The Guard\'s Quay'),
	place('loc_counting_rooms', 'The Belaerys Counting Rooms'),
	place('loc_street_of_steel', 'The Street of Steel'),
	place('loc_illyrio', 'Magister Illyrio\'s Manse'),
	place('loc_silver_yard', 'The Silver Yard'),
	person('pc_aurion', 'Aurion Belaerys', { isProtagonist: true, currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay', mood: 'calm' }),
	person('npc_nyraea', 'Nyraea Belaerys', { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_counting_rooms' }, 41),
	person('npc_vogar', 'Vogar Qhaedar', { currentLocation: 'the silver yard' }, 42),
	person('npc_ghost', 'Old Ghost', { currentLocationId: 'loc_deleted' }, 43),
	person('npc_gendry', 'Gendry', { currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_street_of_steel' }),
	person('npc_daenerys', 'Daenerys Targaryen', { currentLocation: 'Magister Illyrio Mopatis\'s manse in Pentos', currentLocationId: 'loc_illyrio' }),
];

const dialect = new PgDialect();

function fakeDb(options: { conflictOn?: string } = {}) {
	let store: Store = { rows: seed(), storyVersion: 100, inserts: [] };
	const rootWrites: string[] = [];
	let transactions = 0;
	const snake = (row: Row) => ({ id: row.id, story_id: row.storyId, type: row.type, name: row.name, status: row.status, state: row.state, metadata: row.metadata, server_version: row.serverVersion });
	const connection = (label: 'root' | 'tx') => ({
		select: () => {
			let table: unknown;
			const chain = {
				from: (next: unknown) => { table = next; return chain; },
				where: () => chain,
				orderBy: () => chain,
				limit: async () => table === stories ? [{ id: 'story_1', currentLocationId: 'loc_sword_court', settings: { playerEntityId: 'pc_aurion' } }]
					: table === entityAliases ? []
					: table === entities ? store.rows.map(row => ({ ...row })) : [],
			};
			return chain;
		},
		execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
			const { sql, params } = dialect.sqlToQuery(query);
			if (/for update/.test(sql)) {
				const row = store.rows.find(item => item.id === params[0] && item.type === 'character');
				// A concurrent write between the plan's read and this lock shows up as a newer revision.
				return row ? [{ ...snake(row), server_version: row.serverVersion + (options.conflictOn === row.id ? 1 : 0) }] : [];
			}
			if (/from entities e/.test(sql)) return store.rows.filter(row => row.type === 'location').map(row => ({ ...snake(row), aliases: [] }));
			if (/update stories/.test(sql)) {
				if (label === 'root') rootWrites.push(sql);
				store.storyVersion += 1;
				return [{ server_version: store.storyVersion }];
			}
			if (/update "entities"/.test(sql)) {
				if (label === 'root') rootWrites.push(sql);
				const row = store.rows.find(item => item.id === params.at(-1))!;
				row.state = JSON.parse(params.find((param): param is string => typeof param === 'string' && param.startsWith('{'))!);
				row.serverVersion = store.storyVersion;
				return [snake(row)];
			}
			return [];
		},
		insert: (table: unknown) => ({ values: async (value: Record<string, unknown>) => { if (label === 'root') rootWrites.push('insert'); store.inserts.push({ table, value }); } }),
	});
	const tx = connection('tx');
	const db = {
		...connection('root'),
		transaction: async (callback: (value: typeof tx) => Promise<unknown>) => {
			transactions += 1;
			const snapshot = structuredClone({ rows: store.rows, storyVersion: store.storyVersion });
			const inserts = [...store.inserts];
			try { return await callback(tx); } catch (cause) { store = { ...snapshot, inserts }; throw cause; }
		},
	};
	return { db, tx, rootWrites, transactions: () => transactions, state: (id: string) => store.rows.find(row => row.id === id)!.state, row: (id: string) => store.rows.find(row => row.id === id)!, store: () => store };
}

describe('reconcileCharacterPlacement through the real record path', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.enqueueBackendJob.mockResolvedValue('job_index');
		mocks.enqueueStoryVaultSyncJob.mockResolvedValue('job_vault');
	});

	it('applies each repair with the record\'s revision and leaves review cases untouched', async () => {
		const fake = fakeDb();
		mocks.getDb.mockReturnValue(fake.db);
		const result = await reconcileCharacterPlacement('story_1', { apply: true });

		expect(result.changed.map(row => row.characterId)).toEqual(['pc_aurion', 'npc_nyraea', 'npc_vogar', 'npc_ghost']);
		expect(fake.state('pc_aurion')).toEqual({ isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court', mood: 'calm' });
		expect(fake.state('npc_nyraea')).toEqual({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay' });
		expect(fake.state('npc_vogar')).toEqual({ currentLocation: 'the silver yard', currentLocationId: 'loc_silver_yard' });
		expect(fake.state('npc_ghost')).toEqual({ currentLocationId: null });
		// Not repairs: a description that names its id's place, and one a person must review.
		expect(fake.state('npc_gendry')).toEqual({ currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_street_of_steel' });
		expect(fake.state('npc_daenerys')).toEqual({ currentLocation: 'Magister Illyrio Mopatis\'s manse in Pentos', currentLocationId: 'loc_illyrio' });
		expect(fake.row('npc_daenerys').serverVersion).toBe(40);
		expect(result.leftAlone.map(row => row.characterId)).toEqual(['npc_daenerys']);
		expect(result.counts).toMatchObject({ repair: 0, review: 1 });

		// One audit patch per repair, each a new story version, all written inside the one transaction.
		const patches = fake.store().inserts.filter(insert => insert.table === statePatches).map(insert => insert.value);
		expect(patches).toHaveLength(4);
		expect(patches.map(patch => patch.serverVersion)).toEqual([101, 102, 103, 104]);
		for (const patch of patches) expect(String(patch.reason)).toMatch(/^Placement reconcile: /);
		expect(result.changed.map(row => row.patchId)).toEqual(patches.map(patch => patch.id));
		expect(result.changed.map(row => row.storyVersion)).toEqual([101, 102, 103, 104]);
		// One transaction for the whole apply: a repair that opened its own would commit apart from the others.
		expect(fake.transactions()).toBe(1);
		expect(fake.rootWrites).toEqual([]);
		expect(mocks.enqueueStoryVaultSyncJob).toHaveBeenCalledTimes(4);
		for (const call of mocks.enqueueStoryVaultSyncJob.mock.calls) expect(call[1]).toBe(fake.tx);

		// A second apply reads the new revisions and finds nothing to write.
		const again = await reconcileCharacterPlacement('story_1', { apply: true });
		expect(again.changed).toEqual([]);
		expect(fake.store().storyVersion).toBe(104);
	});

	it('leaves nothing applied when a later repair fails its revision check', async () => {
		const fake = fakeDb({ conflictOn: 'npc_nyraea' });
		mocks.getDb.mockReturnValue(fake.db);
		const before = structuredClone(fake.store());

		await expect(reconcileCharacterPlacement('story_1', { apply: true })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });

		// The first repair (the player) was written inside the transaction and went back with it.
		expect(fake.store()).toEqual(before);
		expect(fake.transactions()).toBe(1);
		expect(fake.state('pc_aurion')).toEqual({ isProtagonist: true, currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_guards_quay', mood: 'calm' });
		expect(fake.rootWrites).toEqual([]);
		// The failure came from the second record's write, after the first had fully gone through.
		expect(mocks.enqueueStoryVaultSyncJob).toHaveBeenCalledTimes(1);
	});
});
