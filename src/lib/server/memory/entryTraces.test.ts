import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/db/client', () => ({ getDb: vi.fn() }));
vi.mock('$lib/server/jobs/outbox', () => ({ enqueueBackendJob: vi.fn(), enqueueStoryVaultSyncJob: vi.fn() }));

import { planRecordRestore, type RecordSnapshot } from './entryTraces';

const snapshot = (revision: number, record: Record<string, unknown>): RecordSnapshot => ({ revision, record: { id: 'entity_mara', ...record } });
const deleted = new Set(['narration_2']);

describe('planRecordRestore', () => {
	it('puts back the fields a deleted message wrote when nothing changed them since', () => {
		const before = { description: 'A ferrywoman.', status: 'active', state: { currentLocation: 'the ford', emotionalState: 'calm' }, source_entry_ids: ['narration_1'] };
		const after = { description: 'A ferrywoman with a fresh scar.', status: 'active', state: { currentLocation: 'the gaol', emotionalState: 'calm', currentAction: 'pacing' }, source_entry_ids: ['narration_1', 'narration_2'] };
		expect(planRecordRestore([snapshot(1, before), snapshot(2, after)], { id: 'entity_mara', ...after }, deleted)).toEqual({
			description: 'A ferrywoman.',
			state: { currentLocation: 'the ford', emotionalState: 'calm' },
		});
	});

	it('leaves a field that a later message changed again, and still restores the rest', () => {
		const before = { description: 'A ferrywoman.', state: { currentLocation: 'the ford' }, source_entry_ids: ['narration_1'] };
		const wrote = { description: 'A ferrywoman with a fresh scar.', state: { currentLocation: 'the gaol' }, source_entry_ids: ['narration_1', 'narration_2'] };
		const later = { description: 'A ferrywoman with a fresh scar.', state: { currentLocation: 'the market' }, source_entry_ids: ['narration_1', 'narration_2', 'narration_3'] };
		expect(planRecordRestore([snapshot(1, before), snapshot(2, wrote), snapshot(3, later)], { id: 'entity_mara', ...later }, deleted)).toEqual({
			description: 'A ferrywoman.',
		});
	});

	it('walks back through several deleted messages in a row', () => {
		const first = { description: 'one', source_entry_ids: ['narration_1'] };
		const second = { description: 'two', source_entry_ids: ['narration_1', 'narration_2'] };
		const third = { description: 'three', source_entry_ids: ['narration_1', 'narration_2', 'narration_3'] };
		expect(planRecordRestore([snapshot(1, first), snapshot(2, second), snapshot(3, third)], { id: 'entity_mara', ...third }, new Set(['narration_2', 'narration_3'])))
			.toEqual({ description: 'one' });
	});

	it('does not touch changes made by messages that were kept, or by hand', () => {
		const before = { description: 'one', source_entry_ids: ['narration_1'] };
		const kept = { description: 'two', source_entry_ids: ['narration_1', 'narration_3'] };
		const byHand = { description: 'edited', source_entry_ids: ['narration_1', 'narration_3'] };
		expect(planRecordRestore([snapshot(1, before), snapshot(2, kept), snapshot(3, byHand)], { id: 'entity_mara', ...byHand }, deleted)).toBeNull();
	});

	it('never restores identity or bookkeeping columns', () => {
		const before = { type: 'character', server_version: 4, updated_at: 'then', source_entry_ids: [] };
		const after = { type: 'item', server_version: 5, updated_at: 'now', source_entry_ids: ['narration_2'] };
		expect(planRecordRestore([snapshot(1, before), snapshot(2, after)], { id: 'entity_mara', ...after }, deleted)).toBeNull();
	});

	it('has nothing to restore for a record with no earlier snapshot', () => {
		const created = { description: 'new', source_entry_ids: ['narration_2'] };
		expect(planRecordRestore([snapshot(1, created)], { id: 'entity_mara', ...created }, deleted)).toBeNull();
	});
});
