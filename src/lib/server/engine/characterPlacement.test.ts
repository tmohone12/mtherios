import { describe, expect, it } from 'vitest';
import { resolveLocationReference } from '$lib/contracts/characterPlacement';
import { entities, entityAliases, stories } from '$lib/server/db/schema';
import { loadPlacementIndex, movePlayerToStoryLocation } from './characterPlacement';

type Row = Record<string, unknown>;

/** A drizzle-shaped reader and writer over fixed rows. Conditions are not evaluated: each table returns its rows. */
function mockDb(input: { entityRows: Row[]; aliasRows?: Row[]; story?: Row }) {
	const selects: unknown[] = [];
	const updates: Array<{ state: Row; serverVersion: number }> = [];
	const db = {
		select: () => {
			let table: unknown;
			const rows = async () => table === entities ? input.entityRows : table === entityAliases ? input.aliasRows ?? [] : table === stories ? [input.story ?? { id: 'story_1', settings: {} }] : [];
			const chain = {
				from: (next: unknown) => { table = next; selects.push(next); return chain; },
				where: () => chain,
				limit: () => rows(),
				then: (resolve: (value: Row[]) => unknown, reject?: (cause: unknown) => unknown) => rows().then(resolve, reject),
			};
			return chain;
		},
		update: () => ({ set: (value: { state: Row; serverVersion: number }) => ({ where: async () => { updates.push(value); } }) }),
	};
	return { db: db as unknown as Parameters<typeof movePlayerToStoryLocation>[0], selects, updates };
}

const place = (id: string, name: string, extra: Row = {}) => ({ id, storyId: 'story_1', type: 'location', name, status: 'active', state: {}, metadata: {}, ...extra });
const person = (id: string, state: Row, extra: Row = {}) => ({ id, storyId: 'story_1', type: 'character', name: id, status: 'active', state, metadata: {}, ...extra });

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
});
