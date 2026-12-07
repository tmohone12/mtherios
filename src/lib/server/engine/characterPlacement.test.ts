import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { resolveLocationReference } from '$lib/contracts/characterPlacement';
import { entities, entityAliases, stories } from '$lib/server/db/schema';
import { loadPlacementIndex, movePlayerToStoryLocation } from './characterPlacement';

type Row = Record<string, unknown>;

/** A drizzle-shaped reader and writer over fixed rows. Conditions are not evaluated: each table returns its rows. */
function mockDb(input: { entityRows: Row[]; aliasRows?: Row[]; story?: Row }) {
	const selects: unknown[] = [];
	const wheres: Array<{ table: unknown; params: unknown[] }> = [];
	const dialect = new PgDialect();
	const updates: Array<{ state: Row; serverVersion: number }> = [];
	const db = {
		select: () => {
			let table: unknown;
			const rows = async () => table === entities ? input.entityRows : table === entityAliases ? input.aliasRows ?? [] : table === stories ? [input.story ?? { id: 'story_1', settings: {} }] : [];
			const chain = {
				from: (next: unknown) => { table = next; selects.push(next); return chain; },
				where: (condition: Parameters<PgDialect['sqlToQuery']>[0]) => { wheres.push({ table, params: dialect.sqlToQuery(condition).params }); return chain; },
				limit: () => rows(),
				then: (resolve: (value: Row[]) => unknown, reject?: (cause: unknown) => unknown) => rows().then(resolve, reject),
			};
			return chain;
		},
		update: () => ({ set: (value: { state: Row; serverVersion: number }) => ({ where: async () => { updates.push(value); } }) }),
	};
	return { db: db as unknown as Parameters<typeof movePlayerToStoryLocation>[0], selects, wheres, updates };
}

const place = (id: string, name: string, extra: Row = {}) => ({ id, storyId: 'story_1', type: 'location', name, status: 'active', state: {}, metadata: {}, ...extra });
const person = (id: string, state: Row, extra: Row = {}) => ({ id, storyId: 'story_1', type: 'character', name: id, status: 'active', state, metadata: {}, ...extra });

describe('movePlayerToStoryLocation', () => {
	const places = [place('loc_court', 'The Sword Court'), place('loc_quay', 'The Guard\'s Quay')];
	const atQuay = { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_quay' };
	const aurion = person('pc_aurion', { ...atQuay, isProtagonist: true });
	const prompted = person('npc_prompted', { ...atQuay, playerPrompt: 'You are the envoy.' });
	const selfish = person('npc_self', { ...atQuay, currentDisposition: 'self' });
	const move = (db: Parameters<typeof movePlayerToStoryLocation>[0], playerEntityId?: unknown) =>
		movePlayerToStoryLocation(db, { storyId: 'story_1', locationId: 'loc_court', serverVersion: 9, now: '2026-12-07T00:00:00.000Z', playerEntityId });

	it('moves the one record that carries the player markers', async () => {
		const { db, updates } = mockDb({ entityRows: [...places, aurion, person('npc_mira', atQuay)] });
		expect(await move(db)).toEqual(['pc_aurion']);
		expect(updates).toEqual([expect.objectContaining({ state: { isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_court' }, serverVersion: 9 })]);
	});

	it('moves nobody when more than one record carries a player marker', async () => {
		const { db, updates } = mockDb({ entityRows: [...places, aurion, prompted, selfish] });
		expect(await move(db)).toEqual([]);
		expect(updates).toEqual([]);
	});

	it('moves only the record the story names as the player', async () => {
		const { db, updates } = mockDb({ entityRows: [...places, aurion, prompted, selfish] });
		expect(await move(db, 'pc_aurion')).toEqual(['pc_aurion']);
		expect(updates).toHaveLength(1);
	});

	it('reads the story setting itself when the caller does not pass it', async () => {
		const { db, updates } = mockDb({ entityRows: [...places, aurion, prompted], story: { id: 'story_1', settings: { playerEntityId: 'pc_aurion' } } });
		expect(await movePlayerToStoryLocation(db, { storyId: 'story_1', locationId: 'loc_court', serverVersion: 9, now: 'now' })).toEqual(['pc_aurion']);
		expect(updates).toHaveLength(1);
	});

	it('reads only the named player record, and every character only when the story names none', async () => {
		const named = mockDb({ entityRows: [...places, aurion, prompted] });
		await move(named.db, 'pc_aurion');
		const characterReads = (mock: typeof named) => mock.wheres.filter(read => read.table === entities && read.params.includes('character'));
		expect(characterReads(named)).toEqual([]);
		expect(named.wheres.filter(read => read.table === entities && read.params.includes('pc_aurion'))).toHaveLength(1);
		expect(named.selects).not.toContain(stories);

		const unnamed = mockDb({ entityRows: [...places, aurion] });
		await move(unnamed.db, null);
		expect(characterReads(unnamed)).toHaveLength(1);
	});

	it('falls back to the markers when the named record is missing or was merged away', async () => {
		const twin = person('pc_old', { ...atQuay, isProtagonist: true }, { status: 'inactive', metadata: { mergedInto: 'pc_aurion' } });
		expect(await move(mockDb({ entityRows: [...places, aurion, twin] }).db, 'pc_old')).toEqual(['pc_aurion']);
		expect(await move(mockDb({ entityRows: [...places, aurion] }).db, 'pc_missing')).toEqual(['pc_aurion']);
		expect(await move(mockDb({ entityRows: [...places, aurion, prompted] }).db, 'pc_missing')).toEqual([]);
	});

	it('does not count a merged twin as a second player', async () => {
		const twin = person('pc_old', { ...atQuay, isProtagonist: true }, { status: 'inactive', metadata: { mergedInto: 'pc_aurion' } });
		const { db } = mockDb({ entityRows: [...places, aurion, twin] });
		expect(await move(db)).toEqual(['pc_aurion']);
	});
});

describe('loadPlacementIndex', () => {
	it('leaves out merged, inactive, archived and deleted location records', async () => {
		const { db } = mockDb({
			entityRows: [
				place('loc_court', 'The Sword Court'),
				place('loc_court_dupe', 'The Sword Court', { status: 'inactive', metadata: { mergedInto: 'loc_court' } }),
				place('loc_old_quay', 'The Old Quay', { status: 'archived' }),
				place('loc_gone', 'The Burned Inn', { status: 'deleted' }),
				place('loc_merged_active', 'The Yard', { metadata: { mergedInto: 'loc_court' } }),
			],
			aliasRows: [{ entityId: 'loc_court', alias: 'Sword Yard' }, { entityId: 'loc_court_dupe', alias: 'Dupe Yard' }],
		});
		const index = await loadPlacementIndex(db, 'story_1');
		expect([...index.byId.keys()]).toEqual(['loc_court']);
		expect(resolveLocationReference(index, 'The Sword Court').locationId).toBe('loc_court');
		expect(resolveLocationReference(index, 'sword yard').locationId).toBe('loc_court');
		expect(resolveLocationReference(index, 'Dupe Yard').locationId).toBeNull();
		expect(resolveLocationReference(index, 'The Old Quay').locationId).toBeNull();
	});

	it('asks the alias table for the aliases of live places only', async () => {
		const mock = mockDb({ entityRows: [place('loc_court', 'The Sword Court'), place('loc_quay', 'The Quay'), place('loc_gone', 'The Burned Inn', { status: 'deleted' }), person('npc_mira', {})] });
		await loadPlacementIndex(mock.db, 'story_1');
		expect(mock.wheres.filter(read => read.table === entityAliases).map(read => read.params)).toEqual([['story_1', 'loc_court', 'loc_quay']]);
	});
});
