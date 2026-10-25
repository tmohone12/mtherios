import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	settings: { uiSettings: { readerFocus: false } as { readerFocus?: boolean }, saveUISettings: vi.fn(async () => undefined) },
	app: { closeSettings: vi.fn(), selectStoryTab: vi.fn(() => true) },
}));
vi.mock('./settings.svelte', () => ({ settings: mocks.settings }));
vi.mock('./app.svelte', () => ({ app: mocks.app }));
import { storyUi } from './storyUi.svelte';

describe('story UI state', () => {
	beforeEach(() => {
		mocks.settings.uiSettings = { readerFocus: false };
		mocks.settings.saveUISettings.mockClear();
		mocks.app.closeSettings.mockClear();
		mocks.app.selectStoryTab.mockReset().mockReturnValue(true);
		storyUi.reset();
	});

	it('resets to the Player view with every overlay closed', () => {
		storyUi.openWorld('gm', 'diagnostics', { characterId: 'npc_1' });
		storyUi.assistantOpen = true;
		storyUi.chromeTucked = true;
		storyUi.turnDetailsRequest = { entryId: 'entry_1', at: 1 };
		storyUi.reset();
		expect(storyUi.worldOpen).toBe(false);
		expect(storyUi.worldView).toBe('player');
		expect(storyUi.worldTab).toEqual({ player: 'scene', gm: 'brief' });
		expect(storyUi.worldFocus).toBeNull();
		expect(storyUi.assistantOpen).toBe(false);
		expect(storyUi.chromeTucked).toBe(false);
		expect(storyUi.turnDetailsRequest).toBeNull();
		expect(storyUi.lastRun).toBeNull();
	});

	it('opens the World panel at a view, tab and record, and closes it', () => {
		storyUi.assistantOpen = true;
		storyUi.openWorld('gm', 'cast', { characterId: 'npc_1' });
		expect([storyUi.worldOpen, storyUi.worldView, storyUi.worldTab.gm]).toEqual([true, 'gm', 'cast']);
		expect(storyUi.worldFocus).toEqual({ characterId: 'npc_1' });
		expect(storyUi.assistantOpen).toBe(false);
		storyUi.closeWorld();
		expect(storyUi.worldOpen).toBe(false);
		expect(storyUi.worldFocus).toBeNull();
		storyUi.openWorld();
		expect([storyUi.worldOpen, storyUi.worldView, storyUi.worldTab.gm]).toEqual([true, 'gm', 'cast']);
	});

	it('reads focus mode from uiSettings.readerFocus and saves each toggle', async () => {
		mocks.settings.uiSettings = { readerFocus: true };
		expect(storyUi.focusMode).toBe(true);
		await storyUi.toggleFocus();
		expect(mocks.settings.uiSettings.readerFocus).toBe(false);
		expect(storyUi.focusMode).toBe(false);
		expect(mocks.settings.saveUISettings).toHaveBeenCalledTimes(1);
		await storyUi.toggleFocus();
		expect(mocks.settings.uiSettings.readerFocus).toBe(true);
		expect(mocks.settings.saveUISettings).toHaveBeenCalledTimes(2);
		storyUi.reset();
		expect(storyUi.focusMode).toBe(true);
	});

	it('asks for turn details only once the Story tab is showing', () => {
		storyUi.openWorld('player');
		expect(storyUi.requestTurnDetails('entry_9')).toBe(true);
		expect(mocks.app.closeSettings).toHaveBeenCalledOnce();
		expect(mocks.app.selectStoryTab).toHaveBeenCalledWith('play');
		expect(storyUi.worldOpen).toBe(false);
		expect(storyUi.turnDetailsRequest).toMatchObject({ entryId: 'entry_9' });
		storyUi.turnDetailsRequest = null;
		mocks.app.selectStoryTab.mockReturnValue(false);
		expect(storyUi.requestTurnDetails()).toBe(false);
		expect(storyUi.turnDetailsRequest).toBeNull();
	});
});
