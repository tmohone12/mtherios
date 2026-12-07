import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Story, StoryEntry } from '$lib/types';

const mocks = vi.hoisted(() => ({
	projection: vi.fn(),
	deleteStoryEntry: vi.fn(),
	getSyncOpsForStory: vi.fn(),
}));

vi.mock('$lib/services/serverStories', async original => ({
	...await original<typeof import('$lib/services/serverStories')>(),
	fetchBackendStoryProjection: mocks.projection,
}));

vi.mock('$lib/services/database', async original => ({
	...await original<typeof import('$lib/services/database')>(),
	bulkPutStoryEntries: vi.fn().mockResolvedValue(undefined),
	bulkPutChapters: vi.fn().mockResolvedValue(undefined),
	bulkPutArcs: vi.fn().mockResolvedValue(undefined),
	bulkPutSagas: vi.fn().mockResolvedValue(undefined),
	bulkDeleteMemoryRecords: vi.fn().mockResolvedValue(undefined),
	updateStory: vi.fn().mockResolvedValue(undefined),
	getChapters: vi.fn().mockResolvedValue([]),
	getArcs: vi.fn().mockResolvedValue([]),
	getSagas: vi.fn().mockResolvedValue([]),
	deleteStoryEntry: mocks.deleteStoryEntry,
	getSyncOpsForStory: mocks.getSyncOpsForStory,
}));

import { story } from './story.svelte';

const currentStory = {
	id: 'story_local', title: 'Two devices', description: null, genre: null, templateId: null, mode: 'adventure', createdAt: 1, updatedAt: 1,
	settings: null, memoryConfig: null, retryState: null, styleReviewState: null, timeTracker: null, currentBranchId: null, currentBgImage: null,
	headerPrompt: null, serverStoryId: 'story_server', serverVersion: 7, syncStatus: 'synced', lastWorldSimDay: null, compactedLore: null,
	compactedLoreHistory: null, meters: null,
} satisfies Story;

const serverEntry = (id: string, position: number, content = id) => ({ id, storyId: 'story_server', type: position % 2 ? 'user_action' : 'narration', content, position, createdAt: '2026-12-06T10:00:00.000Z' });
const localEntry = (id: string, position: number, content = id) => ({ id, storyId: 'story_local', type: position % 2 ? 'user_action' : 'narration', content, position, createdAt: 1, metadata: null, branchId: null }) as unknown as StoryEntry;

function projection(entries: ReturnType<typeof serverEntry>[], serverVersion: number, total = 40) {
	return {
		mode: 'control_surface',
		story: { id: 'story_server', title: 'Two devices', serverVersion },
		entries, entities: [], threads: [], recentEvents: [], chapters: [], arcs: [], sagas: [],
		counts: { entries: total, entities: 0, events: 0, memoryNodes: 0, chapters: 0, arcs: 0, sagas: 0 },
		vault: { vaultPath: 'data/vaults/campaigns/story_server', fileCount: 0, lastIndexedVersion: serverVersion },
		cache: { storyId: 'story_server', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
		servedAt: '2026-12-06T10:00:05.000Z',
	};
}

type Internal = {
	_loadGeneration: number;
	queueEngineProjectionRefresh(localStoryId: string, generation: number): void;
	disconnectEngineStream(): void;
};

describe('the same story open on two devices', () => {
	beforeEach(() => {
		story.clear();
		vi.clearAllMocks();
		mocks.deleteStoryEntry.mockResolvedValue(undefined);
		mocks.getSyncOpsForStory.mockResolvedValue([]);
		story.currentStory = { ...currentStory };
		story.entries = [localEntry('e1', 1), localEntry('e2', 2), localEntry('e3', 3), localEntry('e4', 4)];
	});

	afterEach(() => {
		(story as unknown as Internal).disconnectEngineStream();
		story.clear();
		vi.useRealTimers();
	});

	it('shows a passage the other device created, once', async () => {
		mocks.projection.mockResolvedValue(projection([serverEntry('e3', 3), serverEntry('e4', 4), serverEntry('e5', 5), serverEntry('e6', 6)], 8));
		await story.refreshCampaignProjection();
		await story.refreshCampaignProjection();
		expect(story.entries.map(entry => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
	});

	it('shows an edit made on the other device', async () => {
		mocks.projection.mockResolvedValue(projection([serverEntry('e3', 3), serverEntry('e4', 4, 'The edited passage.')], 8));
		await story.refreshCampaignProjection();
		expect(story.entries.find(entry => entry.id === 'e4')?.content).toBe('The edited passage.');
	});

	it('removes a passage the other device deleted', async () => {
		mocks.projection.mockResolvedValue(projection([serverEntry('e2', 2), serverEntry('e3', 3)], 8));
		await story.refreshCampaignProjection();
		expect(story.entries.map(entry => entry.id)).toEqual(['e1', 'e2', 'e3']);
		expect(mocks.deleteStoryEntry).toHaveBeenCalledExactlyOnceWith('e4');
	});

	it('keeps a passage this device just received when an older refresh lands after it', async () => {
		// The projection was read at version 7, before the turn that this device already applied at version 8.
		story.currentStory = { ...currentStory, serverVersion: 8 };
		story.entries = [...story.entries, localEntry('e5', 5), localEntry('e6', 6)];
		mocks.projection.mockResolvedValue(projection([serverEntry('e3', 3), serverEntry('e4', 4)], 7));
		await story.refreshCampaignProjection();
		expect(story.entries.map(entry => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
		expect(mocks.deleteStoryEntry).not.toHaveBeenCalled();
	});

	it('keeps local passages while an edit of this device is still unsent', async () => {
		mocks.getSyncOpsForStory.mockResolvedValue([{ id: 'op_1', status: 'pending' }]);
		mocks.projection.mockResolvedValue(projection([serverEntry('e2', 2), serverEntry('e3', 3)], 8));
		await story.refreshCampaignProjection();
		expect(story.entries.map(entry => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
	});

	it('does not lose a change that arrives while a refresh is in flight, and never runs two at once', async () => {
		vi.useFakeTimers();
		const internal = story as unknown as Internal;
		const generation = internal._loadGeneration;
		let inFlight = 0;
		let maxInFlight = 0;
		const finish: Array<() => void> = [];
		mocks.projection.mockImplementation(() => new Promise(resolve => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			finish.push(() => { inFlight -= 1; resolve(projection([serverEntry('e3', 3), serverEntry('e4', 4)], 8)); });
		}));
		// A burst of events asks once.
		for (let request = 0; request < 5; request += 1) internal.queueEngineProjectionRefresh('story_local', generation);
		await vi.advanceTimersByTimeAsync(250);
		expect(mocks.projection).toHaveBeenCalledTimes(1);
		// Another device changes the story while that request is still running.
		internal.queueEngineProjectionRefresh('story_local', generation);
		internal.queueEngineProjectionRefresh('story_local', generation);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(mocks.projection).toHaveBeenCalledTimes(1);
		finish[0]();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(mocks.projection).toHaveBeenCalledTimes(2);
		finish[1]();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(mocks.projection).toHaveBeenCalledTimes(2);
		expect(maxInFlight).toBe(1);
		expect(story.engineStreamStatus.refreshPending).toBe(false);
	});
});
