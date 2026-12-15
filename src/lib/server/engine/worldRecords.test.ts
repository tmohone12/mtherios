import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorldRecord, listWorldRecords, patchWorldRecord } from './worldRecords';
import { PgDialect } from 'drizzle-orm/pg-core';

const dbMocks = vi.hoisted(() => ({
	getDb: vi.fn(),
	enqueueBackendJob: vi.fn(),
	enqueueStoryVaultSyncJob: vi.fn(),
}));

vi.mock('$lib/server/db/client', () => ({
	getDb: dbMocks.getDb,
}));

vi.mock('$lib/server/jobs/outbox', () => ({
	enqueueBackendJob: dbMocks.enqueueBackendJob,
	enqueueStoryVaultSyncJob: dbMocks.enqueueStoryVaultSyncJob,
}));

beforeEach(() => {
	vi.clearAllMocks();
	dbMocks.enqueueBackendJob.mockResolvedValue('job_index');
	dbMocks.enqueueStoryVaultSyncJob.mockResolvedValue('job_vault');
});

it('bounds list columns while keeping complete detail and export records', async () => {
	const execute = vi.fn().mockResolvedValue([{ id: 'npc' }]);
	dbMocks.getDb.mockReturnValue({ execute });
	await listWorldRecords('story', { type: 'characters', view: 'list' });
	await listWorldRecords('story', { type: 'memoryNodes', view: 'list' });
	await listWorldRecords('story', { type: 'characters' });
	await getWorldRecord('story', 'characters', 'npc');
	await getWorldRecord('story', 'memoryNodes', 'memo');
	const dialect = new PgDialect();
	const queries = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query).sql);
	expect(queries[0]).toMatch(/left\(description, 160\)/);
	expect(queries[0]).not.toMatch(/select \*|metadata|eventMemory/i);
	expect(queries[1]).toMatch(/left\(content, 160\)/);
	expect(queries[1]).not.toContain('embedding');
	expect(queries[2]).toMatch(/select \*/i);
	expect(queries[3]).toMatch(/select \*/i);
	expect(queries[4]).not.toMatch(/memory_search_vector|select \*/i);
	expect(queries[4]).toContain('"content"');
});

it('bundles only the first desktop detail without saving a truncated preview as the record', async () => {
	const full = { id: 'pilot', story_id: 'story', description: 'Long, detailed notes. '.repeat(500),
		state: { role: 'pilot', inventory: ['a compass'] }, source_entry_ids: ['first'] };
	const brief = { id: 'pilot', description: full.description.slice(0, 160) };
	const execute = vi.fn().mockResolvedValueOnce([brief]).mockResolvedValueOnce([full]).mockResolvedValue([brief]);
	const select = vi.fn().mockReturnValue({ from: () => ({ where: async () => [{ id: 'first', content: 'Orren heard a knock.' }] }) });
	dbMocks.getDb.mockReturnValue({ execute, select });
	const desktop = await listWorldRecords('story', { type: 'characters', view: 'list', firstDetail: true });
	expect(desktop.records).toEqual([brief]);
	expect(desktop.firstDetail?.record).toEqual(full);
	expect(desktop.firstDetail?.sourceEntries).toHaveLength(1);
	expect(Object.keys(select.mock.calls[0][0])).toEqual(['id', 'content']);
	expect((await listWorldRecords('story', { type: 'characters', view: 'list', firstDetail: true, cursor: '60' })).firstDetail).toBeUndefined();
	expect((await listWorldRecords('story', { type: 'characters', view: 'list' })).firstDetail).toBeUndefined();
	expect(execute).toHaveBeenCalledTimes(4);
});

it('accepts the database name for faction goals on read', async () => {
	dbMocks.getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([]) });
	await expect(getWorldRecord('story', 'faction_goals', 'missing')).rejects.toThrow('Record not found');
});
describe('patchWorldRecord', () => {
	it('fails stale writes before changing canon, audit or jobs', async () => {
		const execute = vi.fn().mockResolvedValue([{ id: 'npc', story_id: 'story_alpha', type: 'character', server_version: 12 }]);
		const insert = vi.fn();
		const tx = { execute, insert };
		dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		await expect(patchWorldRecord('story_alpha', 'characters', 'npc', { updates: { name: 'Stale' }, reason: 'Test', expectedVersion: 11 })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
		expect(execute).toHaveBeenCalledTimes(1);
		expect(insert).not.toHaveBeenCalled();
		expect(dbMocks.enqueueBackendJob).not.toHaveBeenCalled();
	});

	it('rejects cross-game references before writes and checks adapter type', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'npc', story_id: 'story_alpha', type: 'character', server_version: 12 }]).mockResolvedValueOnce([]);
		const insert = vi.fn(); const tx = { execute, insert };
		dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		await expect(patchWorldRecord('story_alpha', 'characters', 'npc', { updates: { sourceEntryIds: ['other_game_entry'] }, reason: 'Test', expectedVersion: 12 })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' });
		expect(insert).not.toHaveBeenCalled();
		const dialect = new PgDialect();
		expect(dialect.sqlToQuery(execute.mock.calls[0][0]).params).toContain('character');
		expect(dialect.sqlToQuery(execute.mock.calls[1][0]).params).toContain('story_alpha');
	});

	it('propagates outbox failures out of the transaction rather than committing an unprojected edit', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'npc', story_id: 'story_alpha', type: 'character', server_version: 1, state: { bio: 'Keep', stats: { hp: 12, ac: 16 } } }]).mockResolvedValueOnce([{ server_version: 2 }]).mockResolvedValueOnce([{ id: 'npc' }]);
		const audits: any[] = []; const tx = { execute, insert: () => ({ values: async (row: any) => { audits.push(row); } }) };
		dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		dbMocks.enqueueBackendJob.mockRejectedValueOnce(new Error('Outbox unavailable'));
		await expect(patchWorldRecord('story_alpha', 'characters', 'npc', { updates: { state: { stats: { hp: 10 } } }, reason: 'Test', expectedVersion: 1 })).rejects.toThrow('Outbox unavailable');
		expect(audits[1].metadata.before.state.stats.hp).toBe(12);
		expect(audits[1].metadata.after.state).toEqual({ bio: 'Keep', stats: { hp: 10, ac: 16 } });
		expect(audits[1]).toMatchObject({ proposedBy: 'client', validatedBy: 'schema_validator' });
		expect(dbMocks.enqueueBackendJob.mock.calls[0][1]).toBe(tx);
	});

	it('merges one capability list under the row lock while retaining stats and the other list', async () => {
		const state = { relationship: 'self', bio: 'A harbor scout.', playerSheet: { abilities: { cha: 16 } }, playerCapabilities: { abilities: ['Keen senses'], buffs: ['Old ward'] } };
		const expected = { ...state, playerCapabilities: { skills: [], abilities: ['Keen senses'], buffs: [], limits: [] } };
		const inserts: any[] = [];
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'player', server_version: 11, story_id: 'story_alpha', type: 'character', state }]).mockResolvedValueOnce([{ server_version: 12 }]).mockResolvedValueOnce([{ id: 'player', server_version: 11, story_id: 'story_alpha', type: 'character', state: expected }]);
		const tx = { execute, insert: () => ({ values: async (value: any) => { inserts.push(value); } }) };
		dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		await patchWorldRecord('story_alpha', 'characters', 'player', { expectedVersion: 11, updates: { playerCapabilities: { buffs: [] } }, reason: 'Ward ended' });
		const dialect = new PgDialect();
		expect(dialect.sqlToQuery(execute.mock.calls[0][0]).sql).toContain('for update');
		expect(dialect.sqlToQuery(execute.mock.calls[0][0]).params).toContain('story_alpha');
		expect(dialect.sqlToQuery(execute.mock.calls[2][0]).params).toContain(JSON.stringify(expected));
		expect(inserts[0].operations).toEqual([{ op: 'replace', path: '/characters/player/state/playerCapabilities', value: expected.playerCapabilities, source: 'manual_edit', previousValue: state.playerCapabilities }]);
	});

	it.each([{}, { buffs: null }, { buffs: ['x'.repeat(301)] }, { abilities: Array(13).fill('Power') }])('rejects invalid capability updates before a write transaction %#', async playerCapabilities => {
		const transaction = vi.fn();
		dbMocks.getDb.mockReturnValue({ transaction });
		await expect(patchWorldRecord('story_alpha', 'characters', 'player', { expectedVersion: 11, updates: { playerCapabilities }, reason: 'Test' })).rejects.toThrow();
		expect(transaction).not.toHaveBeenCalled();
	});

	it('rejects capabilities on NPCs before changing the story version', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'npc', server_version: 11, story_id: 'story_alpha', type: 'character', state: { relationship: 'ally' } }]);
		const insert = vi.fn();
		const tx = { execute, insert };
		dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		await expect(patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 11, updates: { playerCapabilities: { buffs: [] } }, reason: 'Test' })).rejects.toThrow('canonical player character ID');
		expect(execute).toHaveBeenCalledTimes(1);
		expect(insert).not.toHaveBeenCalled();
	});

	describe('character placement', () => {
		const locations = [
			{ id: 'loc_quay', name: 'The Guard\'s Quay', state: {}, aliases: ['The Guard\'s Quay'] },
			{ id: 'loc_court', name: 'The Sword Court', state: { aliases: ['Sword Yard'] }, aliases: [] },
		];
		const dialect = new PgDialect();
		function mockTx(responses: unknown[][]) {
			const execute = vi.fn();
			for (const response of responses) execute.mockResolvedValueOnce(response);
			execute.mockResolvedValue([]);
			const tx = { execute, insert: () => ({ values: async () => {} }) };
			dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
			return { execute, queries: () => execute.mock.calls.map(call => dialect.sqlToQuery(call[0])) };
		}
		const npc = (state: Record<string, unknown>) => ({ id: 'npc', story_id: 'story_alpha', type: 'character', name: 'Nyraea', server_version: 4, state, metadata: {} });

		it('settles the location id in the same write as the location text', async () => {
			const mock = mockTx([[npc({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay', mood: 'calm' })], locations, [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { currentLocation: 'sword yard' } }, reason: 'Moved' });
			const update = mock.queries().find(query => query.sql.startsWith('\n\t\t\tupdate "entities"'));
			expect(update?.params).toContain(JSON.stringify({ currentLocation: 'sword yard', currentLocationId: 'loc_court', mood: 'calm' }));
		});

		it('clears the id when the written text names no location record and creates no record for it', async () => {
			const mock = mockTx([[npc({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' })], locations, [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { currentLocation: 'At sea aboard the Silence' } }, reason: 'Sailed' });
			const queries = mock.queries();
			expect(queries.find(query => query.sql.startsWith('\n\t\t\tupdate "entities"'))?.params).toContain(JSON.stringify({ currentLocation: 'At sea aboard the Silence', currentLocationId: null }));
			expect(queries.some(query => /insert into "?entities/i.test(query.sql))).toBe(false);
		});

		it('resolves a name past a merged duplicate that still carries it', async () => {
			const merged = { id: 'loc_court_dupe', name: 'The Sword Court', status: 'inactive', metadata: { mergedInto: 'loc_court' }, state: {}, aliases: [] };
			const mock = mockTx([[npc({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' })], [...locations, merged], [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { currentLocation: 'The Sword Court' } }, reason: 'Moved' });
			expect(mock.queries().find(query => query.sql.startsWith('\n\t\t\tupdate "entities"'))?.params).toContain(JSON.stringify({ currentLocation: 'The Sword Court', currentLocationId: 'loc_court' }));
		});

		it('keeps the id, without reading the story\'s locations, when an edit sends the same text and id back', async () => {
			// Reconcile leaves this pair for review; an edit that restates it must not clear the id.
			const state = { currentLocation: 'Magister Illyrio Mopatis\'s manse in Pentos', currentLocationId: 'loc_illyrio' };
			const mock = mockTx([[npc(state)], [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { ...state, mood: 'wary' } }, reason: 'Mood' });
			expect(mock.execute).toHaveBeenCalledTimes(3);
			expect(mock.queries().find(query => query.sql.startsWith('\n\t\t\tupdate "entities"'))?.params).toContain(JSON.stringify({ ...state, mood: 'wary' }));
		});

		it('names the place when only the id is written', async () => {
			const mock = mockTx([[npc({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' })], locations, [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { currentLocationId: 'loc_court' } }, reason: 'Moved' });
			expect(mock.queries().find(query => query.sql.startsWith('\n\t\t\tupdate "entities"'))?.params).toContain(JSON.stringify({ currentLocation: 'The Sword Court', currentLocationId: 'loc_court' }));
		});

		it('does not read the story\'s locations for an edit that leaves the place alone', async () => {
			const mock = mockTx([[npc({ currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_court' })], [{ server_version: 5 }], [{ id: 'npc' }]]);
			await patchWorldRecord('story_alpha', 'characters', 'npc', { expectedVersion: 4, updates: { state: { mood: 'tense' } }, reason: 'Mood' });
			expect(mock.execute).toHaveBeenCalledTimes(3);
		});

		it('moves the player character when the story\'s current location is edited', async () => {
			const player = { id: 'pc', type: 'character', state: { isProtagonist: true, currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' }, metadata: {} };
			const bystander = { id: 'npc', type: 'character', state: { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' }, metadata: {} };
			const mock = mockTx([
				[{ id: 'story_alpha', server_version: 8, current_location_id: 'loc_quay' }], [{ id: 'loc_court' }], [{ server_version: 9 }], [{ id: 'story_alpha' }],
				locations, [player, bystander],
			]);
			await patchWorldRecord('story_alpha', 'stories', 'story_alpha', { expectedVersion: 8, updates: { currentLocationId: 'loc_court' }, reason: 'Travel' });
			const moves = mock.queries().filter(query => query.sql.includes('update entities set state'));
			expect(moves).toHaveLength(1);
			expect(moves[0].params).toEqual(expect.arrayContaining([JSON.stringify({ isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_court' }), 9, 'pc']));
		});
	});

	describe('the player character on a story location edit', () => {
		const locations = [{ id: 'loc_quay', name: 'The Guard\'s Quay', state: {}, aliases: [] }, { id: 'loc_court', name: 'The Sword Court', state: {}, aliases: [] }];
		const dialect = new PgDialect();
		const atQuay = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' };
		const player = { id: 'pc', type: 'character', status: 'active', state: { isProtagonist: true, ...atQuay }, metadata: {} };
		const prompted = { id: 'npc_prompted', type: 'character', status: 'active', state: { playerPrompt: 'You are the envoy.', ...atQuay }, metadata: {} };
		async function moves(settings: Record<string, unknown>) {
			const execute = vi.fn();
			const story = { id: 'story_alpha', server_version: 8, current_location_id: 'loc_quay', settings };
			for (const response of [[story], [{ id: 'loc_court' }], [{ server_version: 9 }], [{ ...story, current_location_id: 'loc_court' }], locations, [player, prompted]]) execute.mockResolvedValueOnce(response);
			execute.mockResolvedValue([]);
			const tx = { execute, insert: () => ({ values: async () => {} }) };
			dbMocks.getDb.mockReturnValue({ transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
			await patchWorldRecord('story_alpha', 'stories', 'story_alpha', { expectedVersion: 8, updates: { currentLocationId: 'loc_court' }, reason: 'Travel' });
			return execute.mock.calls.map(call => dialect.sqlToQuery(call[0])).filter(query => query.sql.includes('update entities set state'));
		}

		it('moves nobody when more than one record carries a player marker and the story names no player', async () => {
			expect(await moves({})).toHaveLength(0);
		});

		it('moves only the record the story names as the player', async () => {
			const moved = await moves({ playerEntityId: 'pc' });
			expect(moved).toHaveLength(1);
			expect(moved[0].params).toEqual(expect.arrayContaining(['pc']));
		});
	});

	it('keeps review listings focused on actionable patch proposals', async () => {
		const execute = vi.fn().mockResolvedValue([]);
		dbMocks.getDb.mockReturnValue({ execute });

		await listWorldRecords('story_alpha', { type: 'patchProposals' });

		const query = JSON.stringify(execute.mock.calls[0][0]);
		expect(query).toContain("in ('pending', 'needs_review')");
		expect(query).toContain('character_context_update');
		expect(query).not.toContain('turn_summary');
	});

	it('queues vault sync and canonical indexing after manual character edits', async () => {
		const inserts: unknown[] = [];
		const execute = vi.fn()
			.mockResolvedValueOnce([{
				id: 'npc_mira',
				server_version: 11, story_id: 'story_alpha',
				type: 'character',
				name: 'Mira',
			}])
			.mockResolvedValueOnce([{ server_version: 12 }])
			.mockResolvedValueOnce([{
				id: 'npc_mira',
				server_version: 11, story_id: 'story_alpha',
				type: 'character',
				name: 'Mira',
				state: { currentAction: 'Guarding the quay.' },
			}]);
		const tx = {
			execute,
			insert: (table: unknown) => ({
				values: async (value: unknown) => {
					inserts.push({ table, value });
				},
			}),
		};
		dbMocks.getDb.mockReturnValue({
			transaction: (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
		});

		const result = await patchWorldRecord('story_alpha', 'characters', 'npc_mira', {
			expectedVersion: 11,
			updates: { state: { currentAction: 'Guarding the quay.' } },
			reason: 'Manual explorer edit.',
		});

		expect(result).toMatchObject({
			storyId: 'story_alpha',
			type: 'characters',
			record: {
				id: 'npc_mira',
				state: { currentAction: 'Guarding the quay.' },
			},
			serverVersion: 12,
		});
		expect(inserts.length).toBe(4);
		expect(dbMocks.enqueueStoryVaultSyncJob).toHaveBeenCalledWith({
			storyId: 'story_alpha',
			serverVersion: 12,
			reason: 'manual-record-edit',
			payload: { recordType: 'characters', recordId: 'npc_mira' },
		}, tx);
		expect(dbMocks.enqueueBackendJob).toHaveBeenCalledWith(expect.objectContaining({
			storyId: 'story_alpha',
			type: 'index_canonical_records',
			dedupeKey: 'record-edit-index-story_alpha-characters-npc_mira-12',
			payload: {
				recordTypes: ['entities'],
				recordId: 'npc_mira',
				reason: 'manual_record_edit',
			},
		}), tx);
	});

	it('lists concepts as their own filtered lore section', async () => {
		const execute = vi.fn().mockResolvedValue([]);
		dbMocks.getDb.mockReturnValue({ execute });

		await listWorldRecords('story_alpha', { type: 'concepts' });

		const query = JSON.stringify(execute.mock.calls[0][0]);
		expect(query).toContain('entities');
		expect(query).toContain('concept');
	});

	it('normalizes memory aliases before writing the record and audit trail', async () => {
		const inserts: Array<{ value: Record<string, unknown> }> = [];
		const execute = vi.fn()
			.mockResolvedValueOnce([{
				id: 'memory_rules',
				server_version: 11, story_id: 'story_alpha',
				type: 'canonical',
			}])
			.mockResolvedValueOnce([{ server_version: 12 }])
			.mockResolvedValueOnce([{
				id: 'memory_rules',
				server_version: 11, story_id: 'story_alpha',
				type: 'canonical',
				importance: 0.8,
			}]);
		const tx = {
			execute,
			insert: () => ({
				values: async (value: Record<string, unknown>) => {
					inserts.push({ value });
				},
			}),
		};
		dbMocks.getDb.mockReturnValue({
			transaction: (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
		});

		await patchWorldRecord('story_alpha', 'memoryNodes', 'memory_rules', {
			expectedVersion: 11,
			updates: { type: 'world', importance: 8 },
			reason: 'MCP memory edit.',
		});

		const auditedOperations = inserts
			.flatMap((insert) => Array.isArray(insert.value.operations) ? insert.value.operations : []);
		expect(auditedOperations).toEqual(expect.arrayContaining([
			expect.objectContaining({ path: '/memoryNodes/memory_rules/type', value: 'canonical' }),
			expect.objectContaining({ path: '/memoryNodes/memory_rules/importance', value: 0.8 }),
		]));
	});

	it('rejects unknown memory types before opening a write transaction', async () => {
		const transaction = vi.fn();
		dbMocks.getDb.mockReturnValue({ transaction });

		await expect(patchWorldRecord('story_alpha', 'memoryNodes', 'memory_rules', {
			expectedVersion: 11,
			updates: { type: 'invented_memory_kind' },
			reason: 'MCP memory edit.',
		})).rejects.toThrow('Invalid option');
		expect(transaction).not.toHaveBeenCalled();
	});
});
