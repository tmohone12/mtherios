import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSetting: vi.fn(), setSetting: vi.fn(), deleteSetting: vi.fn(), catalog: vi.fn() }));
vi.mock('$lib/services/database', () => ({ getSetting: mocks.getSetting, setSetting: mocks.setSetting, deleteSetting: mocks.deleteSetting }));
vi.mock('$lib/services/serverStories', () => ({ refreshStoryCatalog: mocks.catalog }));
import { app } from './app.svelte';

function browser(url: string) {
	const listeners = new Map<string, Set<(event: any) => void>>();
	const entries = [{ url, state: { routerState: 'keep' } as Record<string, unknown> }];
	let position = 0;
	const emit = (name: string, event: unknown) => { for (const listener of listeners.get(name) ?? []) listener(event); };
	const history = {
		get state() { return entries[position].state; },
		get length() { return entries.length; },
		pushState: vi.fn((state: Record<string, unknown>, _title: string, next: string | URL) => {
			entries.splice(position + 1);
			entries.push({ state, url: String(next) });
			position += 1;
		}),
		replaceState: vi.fn((state: Record<string, unknown>, _title: string, next: string | URL) => { entries[position] = { state, url: String(next) }; }),
		go: vi.fn((delta: number) => {
			const target = position + delta;
			if (target < 0 || target >= entries.length) return;
			position = target;
			emit('popstate', { state: history.state });
		}),
	};
	const window = {
		location: { get href() { return entries[position].url; } }, history,
		addEventListener: (name: string, fn: (event: any) => void) => {
			if (!listeners.has(name)) listeners.set(name, new Set());
			listeners.get(name)!.add(fn);
		},
		removeEventListener: (name: string, fn: (event: any) => void) => { listeners.get(name)?.delete(fn); },
	};
	vi.stubGlobal('window', window);
	return { history, window, emit };
}

describe('app view navigation', () => {
	beforeEach(() => {
		mocks.getSetting.mockImplementation(async (key: string) => key === 'onboardingComplete' ? 'true' : key === 'lastStoryId' ? 'story-a' : null);
		mocks.setSetting.mockResolvedValue(undefined);
		mocks.deleteSetting.mockResolvedValue(undefined);
		mocks.catalog.mockResolvedValue([{ id: 'story-a', shelfId: 'shelf-a' }, { id: 'story-b', serverStoryId: 'server-b', shelfId: 'shelf-b' }]);
	});
	afterEach(() => { app.disposeNavigation(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

	it('loads the catalog during terminal sync but waits before publishing navigation', async () => {
		const { history } = browser('http://localhost/?story=server-b');
		let release!: () => void;
		const syncing = new Promise<void>(resolve => { release = resolve; });
		const boot = app.init(syncing);
		try {
			await vi.waitFor(() => expect(mocks.catalog).toHaveBeenCalledOnce());
			expect(history.replaceState).not.toHaveBeenCalled();
		} finally {
			release();
			await boot;
		}
		expect(app.currentStoryId).toBe('story-b');
	});

	it.each(['heritage', 'religion', 'relationships', 'personal'])('opens %s only in the intended story or global Lore and consumes the target', async section => {
		const {window,history} = browser('http://localhost/?story=server-b&tab=lore&lore=' + section);
		await app.init();
		expect(app.currentStoryId).toBe('story-b');
		expect(app.storyTab).toBe('lore');
		expect(app.loreTarget).toEqual({section});
		expect(new URL(window.location.href).searchParams.has('lore')).toBe(false);
		expect(history.length).toBe(1);
		await app.init();
		expect(app.loreTarget).toBeNull();
		app.disposeNavigation();
		browser('http://localhost/?story=missing&tab=lore&lore=' + section + '&workspace=database');
		await app.init();
		expect(app.loreTarget).toBeNull();
		app.disposeNavigation();
		browser('http://localhost/?workspace=database&lore=' + section);
		await app.init();
		expect(app.loreTarget).toEqual({section});
	});

	it('opens a memory deep link and keeps the search term out of browser history', async () => {
		const { window } = browser('http://localhost/?story=server-b&tab=memory');
		await app.init();
		expect(app.currentStoryId).toBe('story-b');
		expect(app.storyTab).toBe('memory');
		app.selectStoryTab('lore');
		app.openRelatedMemory('Orren');
		expect(app.storyTab).toBe('memory');
		expect(window.location.href).not.toContain('Orren');
		expect(app.takeMemoryQuery()).toBe('Orren');
		expect(app.takeMemoryQuery()).toBe('');
		app.openRelatedMemory('Do not carry this to another story');
		expect(app.openStorySource('story-b', 'entry-2')).toBe(true);
		expect(app.storyTab).toBe('play');
		expect(app.pendingStoryEntryId).toBe('entry-2');
		expect(app.takeMemoryQuery()).toBe('');
	});

	it('restores explicit Story tabs and workspace views while retaining source links', async () => {
		const { window, history } = browser('http://localhost/?story=server-b&tab=chapters&source=content%3Anote%401&project=shelf-b');
		await app.init();
		expect(app.currentStoryId).toBe('story-b');
		expect(app.storyTab).toBe('chapters');
		expect(app.activeShelfId).toBe('shelf-b');
		expect(app.selectWorkspace('engine')).toBe(true);
		expect(new URL(window.location.href).searchParams.get('source')).toBe('content:note@1');
		expect(history.state.routerState).toBe('keep');
		await app.init();
		expect(app.currentStoryId).toBeNull();
		expect(app.workspacePanel).toBe('engine');
	});

	it('honors source links ahead of the saved story and rejects missing story IDs', async () => {
		browser('http://localhost/?source=content%3Anote%401');
		await app.init();
		expect(app.currentStoryId).toBeNull();
		expect(app.workspacePanel).toBe('content');
		app.disposeNavigation();
		const { window } = browser('http://localhost/?story=missing&tab=bogus');
		await app.init();
		expect(app.currentStoryId).toBeNull();
		expect(app.storyTab).toBe('play');
		expect(new URL(window.location.href).searchParams.has('story')).toBe(false);
	});

	it('supports Back/Forward across stories, tabs and workspaces without duplicate entries', async () => {
		const { history } = browser('http://localhost/?workspace=library');
		await app.init();
		app.openStory('story-a');
		app.selectStoryTab('lore');
		app.selectStoryTab('lore');
		app.selectWorkspace('database');
		expect(history.length).toBe(4);
		history.go(-1);
		expect([app.currentStoryId, app.storyTab]).toEqual(['story-a', 'lore']);
		history.go(-1);
		expect(app.storyTab).toBe('play');
		history.go(-1);
		expect([app.currentStoryId, app.workspacePanel]).toEqual([null, 'library']);
		history.go(2);
		expect([app.currentStoryId, app.storyTab]).toEqual(['story-a', 'lore']);
	});

	it('retains a dirty editor on direct navigation, Back and reload; Back works after saving', async () => {
		const { history, window, emit } = browser('http://localhost/?workspace=library');
		await app.init();
		app.selectWorkspace('content');
		const accepted = window.location.href;
		let dirty = true;
		const removeGuard = app.registerNavigationGuard(() => !dirty);
		try {
			expect(app.openStory('story-b')).toBe(false);
			expect(app.startNewStory()).toBe(false);
			history.go(-1);
			expect(app.workspacePanel).toBe('content');
			expect(window.location.href).toBe(accepted);
			const unload = { preventDefault: vi.fn(), returnValue: undefined };
			emit('beforeunload', unload);
			expect(unload.preventDefault).toHaveBeenCalledOnce();
			dirty = false;
			history.go(-1);
			expect(app.workspacePanel).toBe('library');
			history.go(1);
			expect(app.workspacePanel).toBe('content');
		} finally { removeGuard(); }
	});

	it('hydrates the saved story for a bare URL and disposes browser listeners', async () => {
		const { history } = browser('http://localhost/');
		await app.init();
		expect(app.currentStoryId).toBe('story-a');
		app.selectStoryTab('chapters');
		app.disposeNavigation();
		history.go(-1);
		expect(app.storyTab).toBe('chapters');
	});

	it('opens an old ?workspace=terminal bookmark on System and rewrites it in place', async () => {
		const { window, history } = browser('http://localhost/?workspace=terminal');
		await app.init();
		expect(app.workspacePanel).toBe('engine');
		expect(new URL(window.location.href).searchParams.get('workspace')).toBe('engine');
		expect(history.replaceState).toHaveBeenCalled();
		expect(history.pushState).not.toHaveBeenCalled();
		expect(history.length).toBe(1);
	});

	it('resolves selectWorkspace("terminal") to System', async () => {
		const { window } = browser('http://localhost/?workspace=library');
		await app.init();
		expect(app.selectWorkspace('terminal')).toBe(true);
		expect(app.workspacePanel).toBe('engine');
		expect(new URL(window.location.href).searchParams.get('workspace')).toBe('engine');
	});

	it('opens and closes Settings without adding history', async () => {
		const { history } = browser('http://localhost/?workspace=library');
		await app.init();
		const entries = history.length;
		app.openSettings('models', 'narrative');
		expect(app.settingsOpen).toBe(true);
		expect(app.settingsTarget).toEqual({ tab: 'models', role: 'narrative' });
		app.closeSettings();
		expect(app.settingsOpen).toBe(false);
		expect(app.settingsTarget).toBeNull();
		app.openSettings();
		expect(app.settingsTarget).toBeNull();
		app.closeSettings();
		expect(history.length).toBe(entries);
		expect(history.pushState).not.toHaveBeenCalled();
	});

	it('opens Lore inside the open story without leaving it, by local or server id', async () => {
		browser('http://localhost/?story=story-b&tab=play');
		await app.init();
		expect(app.openLore({ storyId: 'server-b', section: 'characters' })).toBe(true);
		expect([app.currentStoryId, app.storyTab]).toEqual(['story-b', 'lore']);
		expect(app.loreTarget).toEqual({ storyId: 'server-b', section: 'characters' });
		app.selectStoryTab('play');
		expect(app.openLore({ storyId: 'story-b' })).toBe(true);
		expect([app.currentStoryId, app.storyTab]).toEqual(['story-b', 'lore']);
	});

	it('opens global Lore outside a story and keeps the target for WorldExplorer', async () => {
		browser('http://localhost/?workspace=library');
		await app.init();
		expect(app.openLore({ storyId: 'server-b', recordId: 'char_1' })).toBe(true);
		expect(app.currentStoryId).toBeNull();
		expect(app.workspacePanel).toBe('database');
		expect(app.loreTarget).toEqual({ storyId: 'server-b', recordId: 'char_1' });
	});

	it('clears the Lore target and changes nothing else when a guard refuses', async () => {
		const { window, history } = browser('http://localhost/?story=story-a&tab=play');
		await app.init();
		const accepted = window.location.href;
		const entries = history.length;
		const removeGuard = app.registerNavigationGuard(() => false);
		try {
			expect(app.openLore({ storyId: 'story-a', section: 'characters' })).toBe(false);
			expect(app.loreTarget).toBeNull();
			expect([app.currentStoryId, app.storyTab, app.workspacePanel]).toEqual(['story-a', 'play', 'library']);
			expect(app.openLore({ storyId: 'story-b' })).toBe(false);
			expect(app.loreTarget).toBeNull();
			expect(app.currentStoryId).toBe('story-a');
			expect(window.location.href).toBe(accepted);
			expect(history.length).toBe(entries);
		} finally { removeGuard(); }
	});
});
