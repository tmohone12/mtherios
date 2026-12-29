import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	allocate: vi.fn(),
	openUndo: vi.fn(),
	saveScenePacket: vi.fn(),
	enqueueBackendJob: vi.fn(),
}));

vi.mock('$lib/server/db/storyEntryPositions', () => ({ allocateStoryEntryPosition: mocks.allocate }));
vi.mock('./turnUndo', () => ({ openTurnUndoScope: mocks.openUndo }));
vi.mock('../scene/operation', () => ({ saveScenePacket: mocks.saveScenePacket }));
vi.mock('$lib/server/jobs/outbox', () => ({ enqueueBackendJob: mocks.enqueueBackendJob }));

import { persistTurnEntries } from './turnPersistence';

function fakeTransaction() {
	let rolledBack = false;
	let committed = false;
	const chain = {
		set: vi.fn(() => chain),
		where: vi.fn(() => chain),
		returning: vi.fn(async () => [{ serverVersion: 7 }]),
		then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
			Promise.resolve(undefined).then(resolve, reject),
	};
	const tx = {
		update: vi.fn(() => chain),
		insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
		select: vi.fn(),
		execute: vi.fn(),
		delete: vi.fn(),
	};
	const db = {
		transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => {
			try {
				const result = await callback(tx);
				committed = true;
				return result;
			} catch (error) {
				rolledBack = true;
				throw error;
			}
		}),
	};
	return { db, tx, state: () => ({ rolledBack, committed }) };
}

function input(db: unknown, extra: Record<string, unknown> = {}) {
	return {
		db: db as never,
		scenePacket: { prior: { revision: 6, storyId: 'story_a' }, selection: [] } as never,
		assertCanCommit: vi.fn(async () => undefined),
		recorder: { record: vi.fn(), time: vi.fn(async (_phase: string, _metadata: unknown, run: () => Promise<unknown>) => run()) } as never,
		request: { storyId: 'story_a', clientTurnId: 'client_1', playerText: 'Cross the bridge.', actionType: 'do', localVersion: 0 } as never,
		effectiveActionType: 'do', oocMode: false, parallelPov: null,
		playerEntryId: 'entry_client_1', assistantEntryId: 'narration_client_1', createdAt: '2026-01-01T00:00:00.000Z',
		narration: 'The bridge keeper lets them pass.', assistantEntryMetadata: { stateExtraction: { mode: 'sync', source: 'gm_update' } },
		factionPresentationUpdate: null, secrets: null,
		...extra,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.allocate.mockResolvedValue(9);
	mocks.openUndo.mockResolvedValue(undefined);
	mocks.saveScenePacket.mockResolvedValue(undefined);
	mocks.enqueueBackendJob.mockResolvedValue(undefined);
});

describe('atomic narration and GM state persistence', () => {
	it('applies GM state inside the narration transaction before the turn is committed', async () => {
		const { db, state } = fakeTransaction();
		const insideTransaction = vi.fn(async (_tx: unknown, info: { turnVersion: number; position: number; playerEntryId: string; assistantEntryId: string }) => {
			expect(info).toMatchObject({ turnVersion: 7, position: 9, playerEntryId: 'entry_client_1', assistantEntryId: 'narration_client_1' });
			expect(state()).toEqual({ rolledBack: false, committed: false });
		});
		const result = await persistTurnEntries(input(db, { insideTransaction }) as never);
		expect(insideTransaction).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ turnVersion: 7, position: 9 });
		expect(state()).toEqual({ rolledBack: false, committed: true });
	});

	it('rolls back the narration transaction when GM state application rejects', async () => {
		const { db, state } = fakeTransaction();
		const insideTransaction = vi.fn(async () => { throw new Error('state update rejected'); });
		await expect(persistTurnEntries(input(db, { insideTransaction }) as never)).rejects.toThrow('state update rejected');
		expect(insideTransaction).toHaveBeenCalledTimes(1);
		expect(state()).toEqual({ rolledBack: true, committed: false });
	});
});
