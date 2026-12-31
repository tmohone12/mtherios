/**
 * App Store — Mtherios
 * Global application state: current story, onboarding, navigation.
 */

import { deleteSetting, getSetting, setSetting } from '$lib/services/database';
import { refreshStoryCatalog } from '$lib/services/serverStories';
import { isLoreEditor } from '$lib/contracts/loreEditors';

export type WorkspacePanel = 'content' | 'library' | 'database' | 'engine';
/** Retired panel ids that old bookmarks and the PWA still use; each resolves to a current panel. */
export type WorkspacePanelAlias = 'terminal';
export type StoryTab = 'play' | 'lore' | 'chapters' | 'memory' | 'map';
/** Where Lore should land when it opens; WorldExplorer reads it, then clears it. */
export type LoreTarget = { storyId?: string; section?: string; recordId?: string; query?: string };
/** The Settings tab (and Models role) to show when the modal opens. */
export type SettingsTarget = { tab?: string; role?: string };
const historyKey = 'mythengineViewIndex';
const workspacePanels: WorkspacePanel[] = ['content', 'library', 'database', 'engine'];
const panelAliases: Record<WorkspacePanelAlias, WorkspacePanel> = { terminal: 'engine' };
const storyTabs: StoryTab[] = ['play', 'lore', 'chapters', 'memory', 'map'];

/** Display names for the workspace panels (rail, tab bar and document titles). */
export const workspaceLabels: Record<WorkspacePanel, string> = { library: 'Library', database: 'People and places', content: 'Documents', engine: 'System' };

/** Story tabs a player sees. The tab ids stay the same so old links still open. */
export const storyTabLabels: Record<StoryTab, string> = {
	play: 'Story',
	lore: 'People and places',
	memory: 'What I remember',
	chapters: 'Chapters',
	map: 'Map',
};

function resolvePanel(value: string | null | undefined): WorkspacePanel | null {
	if (!value) return null;
	const panel = (panelAliases as Record<string, WorkspacePanel>)[value] ?? value;
	return workspacePanels.includes(panel as WorkspacePanel) ? panel as WorkspacePanel : null;
}

class AppStore {
	onboardingComplete = $state(false);
	currentStoryId = $state<string | null>(null);
	pendingStoryEntryId = $state<string | null>(null);
	activeShelfId = $state<string | null>(null);
	showWizard = $state(false);
	loading = $state(true);
	workspacePanel = $state<WorkspacePanel>('library');
	storyTab = $state<StoryTab>('play');
	/** One SettingsModal, mounted in AppShell. Opening or closing it adds no history entry. */
	settingsOpen = $state(false);
	settingsTarget = $state<SettingsTarget | null>(null);
	loreTarget = $state<LoreTarget | null>(null);
	private navigationGuards = new Set<() => boolean>();
	private historyIndex = 0;
	private acceptedUrl = '';
	private restoringHistory = false;
	private navigationReady = false;
	private knownStoryIds = new Map<string, string>();

	registerNavigationGuard(guard: () => boolean) {
		this.navigationGuards.add(guard);
		return () => { this.navigationGuards.delete(guard); };
	}

	private canNavigate() {
		return !this.restoringHistory && [...this.navigationGuards].every(guard => guard());
	}

	private readLocation() {
		const params = new URL(window.location.href).searchParams;
		const panel = resolvePanel(params.get('workspace'));
		const tab = params.get('tab') as StoryTab;
		const storyId = params.get('story');
		return {
			storyId: storyId ? this.knownStoryIds.get(storyId) ?? null : null,
			panel: panel ?? (params.has('source') ? 'content' as const : 'library' as const),
			tab: storyTabs.includes(tab) ? tab : 'play' as const,
		};
	}

	private writeLocation(replace = false) {
		if (!this.navigationReady) return;
		const url = new URL(window.location.href);
		url.searchParams.set('workspace', this.workspacePanel);
		// A link into the Lore editor is a one-time destination. Don't carry
		// it through to another story or reopen it after changing categories.
		if (isLoreEditor(url.searchParams.get('lore'))) url.searchParams.delete('lore');
		if (this.currentStoryId) {
			url.searchParams.set('story', this.currentStoryId);
			url.searchParams.set('tab', this.storyTab);
		} else {
			url.searchParams.delete('story');
			url.searchParams.delete('tab');
		}
		if (!replace && url.href === this.acceptedUrl) return;
		if (!replace) this.historyIndex += 1;
		// These are views within one route. Retain SvelteKit's route state so
		// its router does not reload data or unmount a guarded editor on popstate.
		const state = { ...window.history.state, [historyKey]: this.historyIndex };
		window.history[replace ? 'replaceState' : 'pushState'](state, '', url);
		this.acceptedUrl = url.href;
	}

	private persistStory() {
		const saving = this.currentStoryId
			? setSetting('lastStoryId', this.currentStoryId)
			: deleteSetting('lastStoryId');
		saving.catch(error => console.warn('[App] Failed to persist current story:', error));
	}

	private onPopState = (event: PopStateEvent) => {
		const nextIndex = event.state?.[historyKey];
		if (this.restoringHistory && nextIndex === this.historyIndex) {
			this.restoringHistory = false;
			return;
		}
		const next = this.readLocation();
		const changed = next.storyId !== this.currentStoryId || next.panel !== this.workspacePanel || next.tab !== this.storyTab || this.showWizard;
		if (changed && !this.canNavigate()) {
			if (Number.isSafeInteger(nextIndex) && nextIndex !== this.historyIndex) {
				this.restoringHistory = true;
				window.history.go(this.historyIndex - nextIndex);
			} else {
				// An untracked same-document entry (for example an old bookmark)
				// has no reliable traversal direction. Keep the editor and its URL.
				window.history.pushState({ ...window.history.state, [historyKey]: this.historyIndex }, '', this.acceptedUrl);
			}
			return;
		}
		this.historyIndex = Number.isSafeInteger(nextIndex) ? nextIndex : this.historyIndex;
		this.currentStoryId = next.storyId;
		this.workspacePanel = next.panel;
		this.storyTab = next.tab;
		this.memoryQuery = null;
		this.pendingStoryEntryId = null;
		this.showWizard = false;
		this.persistStory();
		this.writeLocation(true);
	};

	private onBeforeUnload = (event: BeforeUnloadEvent) => {
		if ([...this.navigationGuards].every(guard => guard())) return;
		event.preventDefault();
		event.returnValue = '';
	};

	disposeNavigation() {
		if (typeof window !== 'undefined') {
			window.removeEventListener('popstate', this.onPopState);
			window.removeEventListener('beforeunload', this.onBeforeUnload);
		}
		this.navigationReady = false;
		this.restoringHistory = false;
	}

	async init(terminalReady: Promise<void> = Promise.resolve()) {
		this.disposeNavigation();
		try {
			// Overlap independent reads, but don't trigger story loading before settings settle.
			const [onboarded, lastStory, lastShelf, catalog] = await Promise.all([
				getSetting('onboardingComplete'),
				getSetting('lastStoryId'),
				getSetting('lastShelfId'),
				refreshStoryCatalog().catch((error) => {
					console.warn('[App] Backend story catalog unavailable during startup:', error);
					return null;
				}),
				terminalReady,
			]);
			const catalogStoryIds = new Set((catalog ?? []).map((story) => story.id));
			this.knownStoryIds = new Map();
			for (const story of catalog ?? []) {
				this.knownStoryIds.set(story.id, story.id);
				if (story.serverStoryId) this.knownStoryIds.set(story.serverStoryId, story.id);
			}
			const recoveredStoryId = lastStory && catalogStoryIds.has(lastStory)
				? lastStory
				: catalog?.length === 1
					? catalog[0]?.id ?? null
					: catalog === null ? lastStory ?? null : null;

			const params = typeof window !== 'undefined' ? new URL(window.location.href).searchParams : null;
			const explicitView = params?.has('story') || params?.has('workspace') || params?.has('source');
			const location = params ? this.readLocation() : null;
			this.currentStoryId = explicitView ? location?.storyId ?? null : recoveredStoryId;
			// The library, imports and recall work before a narrator is connected.
			// Only the explicit New story action enters the setup wizard.
			this.onboardingComplete = onboarded === 'true' || Boolean(this.currentStoryId || recoveredStoryId);
			if (this.currentStoryId) this.knownStoryIds.set(this.currentStoryId, this.currentStoryId);
			this.workspacePanel = location?.panel ?? 'library';
			this.storyTab = location?.tab ?? 'play';
			const opensLore = this.currentStoryId ? this.storyTab === 'lore'
				: this.workspacePanel === 'database' && !params?.has('story');
			const editor = params?.get('lore');
			this.loreTarget = opensLore && isLoreEditor(editor) ? { section: editor } : null;
			this.activeShelfId = catalog?.find((story) => story.id === this.currentStoryId)?.shelfId ?? lastShelf ?? null;

			if (this.currentStoryId) {
				await setSetting('onboardingComplete', 'true');
				await setSetting('lastStoryId', this.currentStoryId);
			} else if (lastStory && (explicitView || catalog !== null)) {
				await deleteSetting('lastStoryId');
			}

			this.showWizard = false;
			if (typeof window !== 'undefined') {
				const index = window.history.state?.[historyKey];
				this.historyIndex = Number.isSafeInteger(index) ? index : 0;
				this.navigationReady = true;
				this.writeLocation(true);
				window.addEventListener('popstate', this.onPopState);
				window.addEventListener('beforeunload', this.onBeforeUnload);
			}
		} catch (e) {
			console.error('DB init failed:', e);
			// Degrade gracefully — show wizard so user can still set up
			this.showWizard = true;
		} finally {
			this.loading = false;
		}
	}

	startNewStory(shelfId?: string | null) {
		if (!this.canNavigate()) return false;
		this.activeShelfId = shelfId ?? this.activeShelfId;
		if (this.activeShelfId) setSetting('lastShelfId', this.activeShelfId).catch(e => console.warn('[App] Failed to persist last shelf:', e));
		this.showWizard = true;
		return true;
	}

	completeOnboarding(storyId: string) {
		this.onboardingComplete = true;
		this.showWizard = false;
		this.openStory(storyId);
	}

	openStory(storyId: string) {
		if (!this.canNavigate()) return false;
		storyId = this.knownStoryIds.get(storyId) ?? storyId;
		this.memoryQuery = null;
		this.pendingStoryEntryId = null;
		this.currentStoryId = storyId;
		this.knownStoryIds.set(storyId, storyId);
		this.storyTab = 'play';
		this.showWizard = false;
		this.persistStory();
		this.writeLocation();
		return true;
	}

	openStorySource(storyId: string, entryId: string) {
		if (!this.openStory(storyId)) return false;
		this.pendingStoryEntryId = entryId;
		return true;
	}

	/** Records another id (a server story id) for a story the app already knows, so links and Lore targets resolve. */
	rememberStoryId(alias: string, storyId: string) {
		if (alias && storyId) this.knownStoryIds.set(alias, storyId);
	}

	openSettings(tab?: string, role?: string) {
		this.settingsTarget = tab || role ? { tab, role } : null;
		this.settingsOpen = true;
	}

	closeSettings() {
		this.settingsOpen = false;
		this.settingsTarget = null;
	}

	/**
	 * Opens Lore at a target. Inside the open story (matched by its id or server id) it switches to the
	 * story's Lore tab; otherwise it opens the global Lore workspace. A refusing guard clears the target.
	 */
	openLore(target: LoreTarget = {}): boolean {
		this.loreTarget = { ...target };
		const storyId = target.storyId ? this.knownStoryIds.get(target.storyId) ?? target.storyId : null;
		const opened = this.currentStoryId && storyId === this.currentStoryId
			? this.selectStoryTab('lore')
			: this.selectWorkspace('database');
		if (!opened) this.loreTarget = null;
		return opened;
	}

	selectWorkspace(requested: WorkspacePanel | WorkspacePanelAlias) {
		const panel = resolvePanel(requested);
		if (!panel) return false;
		if (!this.currentStoryId && panel === this.workspacePanel && !this.showWizard) return true;
		if (!this.canNavigate()) return false;
		this.workspacePanel = panel;
		this.currentStoryId = null;
		this.memoryQuery = null;
		this.pendingStoryEntryId = null;
		this.storyTab = 'play';
		this.showWizard = false;
		this.persistStory();
		this.writeLocation();
		return true;
	}

	// A one-time handoff. Search terms stay out of URLs and persistent settings.
	private memoryQuery: string | null = null;

	openRelatedMemory(query: string) {
		if (!this.currentStoryId || !this.selectStoryTab('memory')) return;
		this.memoryQuery = query.slice(0, 500);
	}

	takeMemoryQuery() {
		const result = this.memoryQuery;
		this.memoryQuery = null;
		return result ?? '';
	}

	selectStoryTab(tab: StoryTab) {
		if (!storyTabs.includes(tab)) return false;
		if (tab === this.storyTab) return true;
		if (!this.canNavigate()) return false;
		if (tab !== 'memory') this.memoryQuery = null;
		this.storyTab = tab;
		this.writeLocation();
		return true;
	}

	openShelf(shelfId: string | null) {
		this.activeShelfId = shelfId;
		if (shelfId) setSetting('lastShelfId', shelfId).catch(e => console.warn('[App] Failed to persist last shelf:', e));
		else deleteSetting('lastShelfId').catch(e => console.warn('[App] Failed to clear last shelf:', e));
	}

	closeStory(options: { replace?: boolean } = {}) {
		if (!this.canNavigate()) return false;
		this.memoryQuery = null;
		this.pendingStoryEntryId = null;
		this.currentStoryId = null;
		this.storyTab = 'play';
		this.persistStory();
		this.writeLocation(options.replace);
		return true;
	}
}

export const app = new AppStore();
