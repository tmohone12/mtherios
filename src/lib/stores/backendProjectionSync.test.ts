import { describe, expect, it } from 'vitest';
import { projectionReconciliationPlan, staleWindowEntryIds } from './backendProjectionSync';

describe('backend projection sync', () => {
	it('deletes stale local rows only when the backend projection has complete coverage', () => {
		const localRows = [
			{ id: 'chapter_1' },
			{ id: 'chapter_2' },
			{ id: 'chapter_old' },
		];
		const projectedRows = [
			{ id: 'chapter_1' },
			{ id: 'chapter_2' },
		];

		expect(projectionReconciliationPlan(localRows, projectedRows, 2)).toEqual({
			upserts: projectedRows,
			deleteIds: ['chapter_old'],
			hasFullCoverage: true,
		});
		expect(projectionReconciliationPlan(localRows, projectedRows, 50)).toEqual({
			upserts: projectedRows,
			deleteIds: [],
			hasFullCoverage: false,
		});
	});
});

describe('passages deleted on another device', () => {
	const row = (id: string, position: number) => ({ id, position });
	const local = [row('e1', 1), row('e2', 2), row('e3', 3), row('e4', 4), row('e5', 5)];
	const current = { totalCount: 40, projectionIsCurrent: true, hasPendingLocalOps: false };

	it('removes a loaded passage the server no longer has inside the refreshed window', () => {
		expect(staleWindowEntryIds(local, [row('e3', 3), row('e5', 5)], current)).toEqual(['e4']);
	});

	it('removes the newest passages when the server is known to be at least as new (delete last turn)', () => {
		expect(staleWindowEntryIds(local, [row('e2', 2), row('e3', 3)], current)).toEqual(['e4', 'e5']);
	});

	it('keeps passages newer than a projection that was read before they were saved', () => {
		// A refresh in flight while the turn committed: the composer already added e4 and e5.
		expect(staleWindowEntryIds(local, [row('e2', 2), row('e3', 3)], { ...current, projectionIsCurrent: false })).toEqual([]);
	});

	it('never touches passages older than the refreshed window', () => {
		expect(staleWindowEntryIds(local, [row('e4', 4), row('e5', 5)], current)).toEqual([]);
	});

	it('treats a projection that holds the whole transcript as covering everything', () => {
		expect(staleWindowEntryIds(local, [row('e4', 4), row('e5', 5)], { ...current, totalCount: 2 })).toEqual(['e1', 'e2', 'e3']);
		expect(staleWindowEntryIds(local, [], { ...current, totalCount: 0 })).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
	});

	it('leaves everything alone when the projection is empty without saying the story is, or local edits are unsent', () => {
		expect(staleWindowEntryIds(local, [], current)).toEqual([]);
		expect(staleWindowEntryIds(local, [row('e3', 3), row('e5', 5)], { ...current, hasPendingLocalOps: true })).toEqual([]);
	});
});

