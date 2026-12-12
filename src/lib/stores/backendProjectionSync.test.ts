import { describe, expect, it } from 'vitest';
import { projectionReconciliationPlan, staleWindowEntryIds, windowHoldsWholeTranscript } from './backendProjectionSync';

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
	const current = { windowIsWholeTranscript: false, projectionIsCurrent: true, hasPendingLocalOps: false };

	it('removes a loaded passage the server no longer has inside the refreshed window', () => {
		expect(staleWindowEntryIds(local, [row('e3', 3), row('e5', 5)], current)).toEqual(['e4']);
	});

	it('removes the newest passages when the server is known to be at least as new (delete last turn)', () => {
		expect(staleWindowEntryIds(local, [row('e2', 2), row('e3', 3)], current)).toEqual(['e4', 'e5']);
	});

	it('removes nothing at all on the strength of a projection read before what this browser holds', () => {
		// A refresh in flight while the turn committed: the composer already added e4 and e5.
		const stale = { ...current, projectionIsCurrent: false };
		expect(staleWindowEntryIds(local, [row('e2', 2), row('e3', 3)], stale)).toEqual([]);
		// Inside the window too: the missing passage may have been saved after the projection was read.
		expect(staleWindowEntryIds(local, [row('e3', 3), row('e5', 5)], stale)).toEqual([]);
		expect(staleWindowEntryIds(local, [row('e4', 4), row('e5', 5)], { ...stale, windowIsWholeTranscript: true })).toEqual([]);
		expect(staleWindowEntryIds(local, [], { ...stale, windowIsWholeTranscript: true })).toEqual([]);
	});

	it('never touches passages older than the refreshed window', () => {
		expect(staleWindowEntryIds(local, [row('e4', 4), row('e5', 5)], current)).toEqual([]);
	});

	it('treats a window proven to hold the whole transcript as covering everything', () => {
		expect(staleWindowEntryIds(local, [row('e4', 4), row('e5', 5)], { ...current, windowIsWholeTranscript: true })).toEqual(['e1', 'e2', 'e3']);
		expect(staleWindowEntryIds(local, [], { ...current, windowIsWholeTranscript: true })).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
	});

	it('leaves everything alone when the projection is empty without proof the story is, or local edits are unsent', () => {
		expect(staleWindowEntryIds(local, [], current)).toEqual([]);
		expect(staleWindowEntryIds(local, [row('e3', 3), row('e5', 5)], { ...current, hasPendingLocalOps: true })).toEqual([]);
	});

	it('takes the window for the whole transcript only when the row query itself returned fewer rows than it asked for', () => {
		expect(windowHoldsWholeTranscript(2, 80)).toBe(true);
		expect(windowHoldsWholeTranscript(0, 80)).toBe(true);
		// A full window may have older passages behind it, whatever a separately read count says.
		expect(windowHoldsWholeTranscript(80, 80)).toBe(false);
		expect(windowHoldsWholeTranscript(2, 2)).toBe(false);
		// A projection that arrived without a known limit (a stream event) proves nothing.
		expect(windowHoldsWholeTranscript(2, null)).toBe(false);
		expect(windowHoldsWholeTranscript(2, undefined)).toBe(false);
	});
});
