/**
 * Story UI store: in-story overlay and reading state shared by AppShell, StoryView and the World panel.
 * Nothing here is canon or story data; it only says which surface is open and how the reader looks.
 */

import { app } from './app.svelte';
import { settings } from './settings.svelte';
import type { BackendAgentRun } from '$lib/services/backendAgentRuns';

export type WorldView = 'player' | 'gm';
export type WorldTabs = { player: string; gm: string };
export type WorldFocus = { characterId?: string } | null;
export type TurnDetailsRequest = { entryId: string | null; at: number };

const DEFAULT_WORLD_TABS: WorldTabs = { player: 'scene', gm: 'brief' };

class StoryUiStore {
	/** The World panel (Player or GM view). */
	worldOpen = $state(false);
	/** Starts as 'player' on every load and story change; GM view is always an explicit choice. */
	worldView = $state<WorldView>('player');
	worldTab = $state<WorldTabs>({ ...DEFAULT_WORLD_TABS });
	/** A record the World panel should show first, such as the character opened from a dossier link. */
	worldFocus = $state<WorldFocus>(null);
	assistantOpen = $state(false);
	/** Phone tab bar tucked away while the reader scrolls down through older passages. */
	chromeTucked = $state(false);
	/** Asks the transcript to open a passage's Turn details (null: the newest passage). */
	turnDetailsRequest = $state<TurnDetailsRequest | null>(null);
	/** The newest finished run, shown inside the newest passage's Turn details. */
	lastRun = $state.raw<BackendAgentRun | null>(null);
	/** Live streamed narration text for the currently running turn, cleared when the run commits or stops. */
	streamingNarration = $state<{ runId: string; clientTurnId?: string; text: string; done?: boolean } | null>(null);

	/** Reader focus mode, saved in uiSettings.readerFocus so it survives a reload. */
	get focusMode(): boolean {
		return settings.uiSettings.readerFocus === true;
	}

	set focusMode(on: boolean) {
		void this.setFocusMode(on);
	}

	openWorld(view: WorldView = this.worldView, tab?: string, focus: WorldFocus = null) {
		this.worldView = view;
		if (tab) this.worldTab[view] = tab;
		this.worldFocus = focus;
		this.assistantOpen = false;
		this.worldOpen = true;
	}

	closeWorld() {
		this.worldOpen = false;
		this.worldFocus = null;
	}

	toggleAssistant() {
		this.assistantOpen = !this.assistantOpen;
	}

	async setFocusMode(on: boolean) {
		if (this.focusMode === on) return;
		settings.uiSettings.readerFocus = on;
		if (on) this.chromeTucked = false;
		try {
			await settings.saveUISettings();
		} catch (error) {
			console.warn('[StoryUi] Failed to save focus mode:', error);
		}
	}

	toggleFocus() {
		return this.setFocusMode(!this.focusMode);
	}

	/** Shows a passage's Turn details: closes Settings and World and returns to the Story tab. */
	requestTurnDetails(entryId: string | null = null): boolean {
		app.closeSettings();
		this.closeWorld();
		if (!app.selectStoryTab('play')) return false;
		this.turnDetailsRequest = { entryId, at: Date.now() };
		return true;
	}

	/** Runs on app load and on every story change. Focus mode is a saved preference and stays. */
	reset() {
		this.worldOpen = false;
		this.worldView = 'player';
		this.worldTab = { ...DEFAULT_WORLD_TABS };
		this.worldFocus = null;
		this.assistantOpen = false;
		this.chromeTucked = false;
		this.turnDetailsRequest = null;
		this.lastRun = null;
		this.streamingNarration = null;
	}
}

export const storyUi = new StoryUiStore();
