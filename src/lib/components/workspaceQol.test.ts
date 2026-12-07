import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import ts from 'typescript';
import { pictureFileError, readPictureFile } from './story/world/pictureMenu';

// Run the actual event handlers with deferred I/O; browser checks cover rendering.
function handlers(file: string, names: string[], state: Record<string, unknown>) {
	const script = readFileSync(`src/lib/components/${file}.svelte`, 'utf8').match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
	const ast = ts.createSourceFile('component.ts', script, ts.ScriptTarget.Latest, true);
	const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ''));
	expect(functions).toHaveLength(names.length);
	const context = createContext({ Error, console: { error: vi.fn(), warn: vi.fn() }, ...state });
	runInContext(ts.transpileModule(functions.map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
	return context;
}
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void;
	const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
	return { promise, resolve, reject };
}

describe('library request recovery', () => {
	function library() {
		return handlers('library/LibraryPanel', ['loadStories'], { storyRequest: 0, alive: true, shelfOpen: true, selectedShelfId: 'a', stories: [], loadingStories: false, storiesError: '', catalogWarning: '' });
	}
	it('keeps the newest shelf when requests finish out of order', async () => {
		const page = library(), a = deferred<unknown>(), b = deferred<unknown>();
		page.refreshStoryCatalog = vi.fn(options => options.shelfId === 'a' ? a.promise : b.promise);
		const first = page.loadStories();
		page.selectedShelfId = 'b';
		const second = page.loadStories();
		b.resolve([{ id: 'story_b' }]); await second;
		a.resolve([{ id: 'story_a' }]); await first;
		expect(page.stories).toEqual([{ id: 'story_b' }]);
		expect(page.loadingStories).toBe(false);
	});
	it('fetches the selected shelf and labels cached data, then clears the warning on retry', async () => {
		const page = library();
		page.refreshStoryCatalog = vi.fn(async (_options, unavailable) => { unavailable(new Error('Offline')); return [{ id: 'cached' }]; });
		await page.loadStories();
		expect(page.refreshStoryCatalog.mock.calls[0][0]).toEqual({ shelfId: 'a' });
		expect(page.catalogWarning).toContain('cached stories');
		page.refreshStoryCatalog = vi.fn(async () => [{ id: 'fresh' }]);
		await page.loadStories();
		expect(page.catalogWarning).toBe(''); expect(page.stories).toEqual([{ id: 'fresh' }]);
	});
	it('shows a failure and preserves loaded results, ignoring failures after unmount', async () => {
		const page = library(); page.stories = [{ id: 'previous' }];
		page.refreshStoryCatalog = vi.fn(async () => { throw new Error('Cache unavailable'); });
		await page.loadStories();
		expect(page.storiesError).toBe('Cache unavailable');
		expect(page.stories).toEqual([{ id: 'previous' }]);
		const pending = deferred<unknown>(); page.refreshStoryCatalog = () => pending.promise;
		const loading = page.loadStories(); page.alive = false; page.storiesError = 'New workspace';
		pending.reject(new Error('Late failure')); await loading;
		expect(page.storiesError).toBe('New workspace');
	});
});

describe('lore navigation guards', () => {
	it('keeps a dirty editor mounted for sidebar and new-story navigation', () => {
		const app = { startNewStory: vi.fn(), selectWorkspace: vi.fn(() => true) };
		const page = handlers('layout/AppShell', ['canLeaveLore', 'selectPanel', 'startNewStory', 'updateLoreDirty'], { app, loreDirty: true, activePanel: 'database', mobileToolsOpen: true, navigationNotice: '' });
		page.selectPanel('library'); page.startNewStory();
		expect(page.activePanel).toBe('database'); expect(app.startNewStory).not.toHaveBeenCalled();
		expect(page.navigationNotice).toContain('Save or discard');
		page.updateLoreDirty(false); page.selectPanel('library');
		expect(app.selectWorkspace).toHaveBeenCalledWith('library'); expect(page.navigationNotice).toBe('');
	});
	it('protects reader Lore against the play tab and back-to-library button', () => {
		const story = { clear: vi.fn() }, app = { closeStory: vi.fn(() => true) };
		const page = handlers('story/StoryView', ['canLeaveLore', 'selectWorkspaceTab', 'goBack', 'updateLoreDirty'], { story, app, loreDirty: true, headerSaving: false, workspaceTab: 'lore', navigationNotice: '' });
		page.selectWorkspaceTab('play'); page.goBack();
		expect(page.workspaceTab).toBe('lore'); expect(story.clear).not.toHaveBeenCalled();
		page.updateLoreDirty(false); page.goBack(); expect(app.closeStory).toHaveBeenCalledOnce();
	});
});

describe('reader controls', () => {
	it.each([{ isComposing: true }, { keyCode: 229 }, { repeat: true }])('does not submit composition or repeated Enter: %j', flags => {
		const page = handlers('story/ActionInput', ['handleKeydown'], { window: { matchMedia: () => ({ matches: false }) }, handleSubmit: vi.fn() });
		const event = { key: 'Enter', shiftKey: false, preventDefault: vi.fn(), ...flags };
		page.handleKeydown(event); expect(page.handleSubmit).not.toHaveBeenCalled(); expect(event.preventDefault).not.toHaveBeenCalled();
	});
	it.each([[false, false, true], [false, true, false], [true, false, false], [true, true, true]])('retains desktop/mobile Enter behavior (%s/%s)', (mobile, shiftKey, submits) => {
		const page = handlers('story/ActionInput', ['handleKeydown'], { window: { matchMedia: () => ({ matches: mobile }) }, handleSubmit: vi.fn() });
		page.handleKeydown({ key: 'Enter', shiftKey, preventDefault: vi.fn() });
		expect(page.handleSubmit).toHaveBeenCalledTimes(submits ? 1 : 0);
	});
	it('keeps a failed story-controls draft open and ignores duplicate save clicks', async () => {
		const pending = deferred<void>();
		const story = { currentStory: { id: 'a' }, updateStoryDetails: vi.fn(() => pending.promise) };
		const page = handlers('story/StoryView', ['saveHeaderPrompt'], { story, headerSaving: false, headerError: '', titleDraft: 'Title', headerDraft: 'Rules', descriptionDraft: 'Setting', closeHeaderEditor: vi.fn() });
		const saving = page.saveHeaderPrompt(); await page.saveHeaderPrompt();
		expect(story.updateStoryDetails).toHaveBeenCalledExactlyOnceWith({ title: 'Title', headerPrompt: 'Rules', description: 'Setting' });
		pending.reject(new Error('Please reconnect')); await saving;
		expect(page.closeHeaderEditor).not.toHaveBeenCalled(); expect(page.headerDraft).toBe('Rules'); expect(page.headerError).toBe('Please reconnect'); expect(page.headerSaving).toBe(false);
	});
});

describe('provider model request ownership', () => {
	type Connection = { providerType: string; baseUrl: string | null; apiKeyRef: string | null };
	const connectionKey = (connection: Connection) => JSON.stringify([connection.providerType, connection.baseUrl ?? '', connection.apiKeyRef ?? '']);
	const router: Connection = { providerType: 'openrouter', baseUrl: null, apiKeyRef: 'env:OPENROUTER_API_KEY' };
	const nano: Connection = { providerType: 'nanogpt', baseUrl: null, apiKeyRef: 'env:NANOGPT_API_KEY' };
	const listed = (models: string[], authVerified: boolean | null = null) => ({ ok: true, reachable: true, authVerified, models, message: `Reached (${models.length} models)`, latencyMs: 1, keySource: 'environment' });

	// ModelPicker lists a connection's models through settings.models.probe with the server key.
	function picker(probeConnection: (args: Connection) => Promise<unknown>) {
		return handlers('settings/models/ModelPicker', ['loadConnectionModels'], { connection: router, modelRequest: 0, loadingModels: false, models: [], listOk: false, listMessage: '', listFetchedAt: null, modelListCache: new Map(), probeConnection: vi.fn(probeConnection), connectionKey });
	}
	// ConnectionForm tests on the server; a typed key goes to that one probe only.
	function form(probeConnection: (args: Record<string, unknown>) => Promise<unknown>) {
		return handlers('settings/models/ConnectionForm', ['testConnection'], { requestId: 0, testing: false, testStatus: 'idle', testMessage: '', providerType: 'openrouter', baseUrl: '', apiKeyRef: 'env:OPENROUTER_API_KEY', keyValue: '', needsKey: true, probeConnection: vi.fn(probeConnection), rememberProbe: vi.fn(), connectionKey });
	}

	it('ignores a stale model list after switching connection', async () => {
		const first = deferred<unknown>(), second = deferred<unknown>();
		const page = picker(args => args.providerType === 'openrouter' ? first.promise : second.promise);
		const firstLoad = page.loadConnectionModels(); page.connection = nano;
		const secondLoad = page.loadConnectionModels();
		second.resolve(listed(['nano-model'])); await secondLoad;
		first.resolve(listed(['router-model'])); await firstLoad;
		expect(page.models).toEqual(['nano-model']); expect(page.loadingModels).toBe(false);
		expect(page.probeConnection).toHaveBeenCalledWith(router);
	});
	it('does not apply a model list after the selected connection changed', async () => {
		const pending = deferred<unknown>(), page = picker(() => pending.promise);
		const load = page.loadConnectionModels(); page.connection = { ...router, apiKeyRef: 'env:OTHER_KEY' };
		pending.resolve(listed(['router-model'])); await load;
		expect(page.models).toEqual([]); expect(page.listMessage).toBe(''); expect(page.loadingModels).toBe(false);
		// The answer still belongs to the connection it was asked for.
		expect(page.modelListCache.get(connectionKey(router)).models).toEqual(['router-model']);
	});
	it('releases the loading flag after a failure on a changed endpoint and reuses a cached list until refreshed', async () => {
		const pending = deferred<unknown>(), page = picker(() => pending.promise);
		const load = page.loadConnectionModels(); page.connection = { ...router, baseUrl: 'https://proxy.example/v1' };
		pending.reject(new Error('Old endpoint')); await load;
		expect(page.listMessage).toBe(''); expect(page.loadingModels).toBe(false);
		page.connection = router; page.probeConnection = vi.fn(async () => listed(['fresh']));
		page.modelListCache.set(connectionKey(router), { models: ['cached'], message: 'cached', fetchedAt: 1 });
		await page.loadConnectionModels();
		expect(page.models).toEqual(['cached']); expect(page.probeConnection).not.toHaveBeenCalled();
		await page.loadConnectionModels(true);
		expect(page.models).toEqual(['fresh']); expect(page.listOk).toBe(true);
	});
	it('ignores a stale connection test after switching provider', async () => {
		const pending = deferred<unknown>(), page = form(() => pending.promise);
		const test = page.testConnection(); page.providerType = 'nanogpt';
		page.testStatus = 'idle'; page.testMessage = 'Second provider';
		pending.resolve(listed(['router-model'], true)); await test;
		expect(page.testMessage).toBe('Second provider'); expect(page.testStatus).toBe('idle'); expect(page.testing).toBe(false);
	});
	it('ignores a changed key mid-test, releases the testing flag and never records a typed-key probe', async () => {
		const pending = deferred<unknown>(), page = form(() => pending.promise); page.keyValue = 'typed-key';
		const test = page.testConnection(); page.keyValue = 'different-key';
		pending.reject(new Error('Old key')); await test;
		expect(page.testMessage).toBe(''); expect(page.testStatus).toBe('idle'); expect(page.testing).toBe(false);
		expect(page.probeConnection).toHaveBeenCalledWith({ providerType: 'openrouter', baseUrl: null, apiKeyRef: 'env:OPENROUTER_API_KEY', secret: 'typed-key', verify: false });
		expect(page.rememberProbe).not.toHaveBeenCalled();
	});
	it('says the key was accepted only when the server verified it', async () => {
		const page = form(async () => listed(['a', 'b']));
		await page.testConnection();
		expect(page.testStatus).toBe('unverified'); expect(page.testMessage).toContain('without checking the key'); expect(page.testMessage).not.toContain('accepted');
		expect(page.rememberProbe).toHaveBeenCalledOnce();
		page.probeConnection = vi.fn(async () => listed(['a'], true));
		await page.testConnection(true);
		expect(page.probeConnection).toHaveBeenCalledWith(expect.objectContaining({ verify: true }));
		expect(page.testStatus).toBe('success'); expect(page.testMessage).toBe('Key accepted · 1 model');
	});
});

 describe('portrait upload boundary', () => {
	it.each([3_000_000, 3_000_001])('handles a %i-byte portrait at the 3 MB boundary', async size => {
		const savePortrait = vi.fn(async () => true);
		class FileReader { result = 'data:image/png;base64,portrait'; onload = () => {}; readAsDataURL() { this.onload(); } }
		const page = handlers('story/world/PortraitMenu', ['loadPortraitFile'], { FileReader, portraitError: '', savePortrait, pictureFileError, readPictureFile });
		const input = { files: [{ type: 'image/png', size }], value: 'portrait.png' };
		await page.loadPortraitFile({ currentTarget: input });
		// The input is cleared either way, so choosing the same file again fires a new change event.
		expect(input.value).toBe('');
		if (size === 3_000_000) {
			// The file's data URL is saved as the portrait, and nothing else is sent with it.
			expect(savePortrait).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,portrait');
			expect(page.portraitError).toBe('');
		} else {
			expect(savePortrait).not.toHaveBeenCalled();
			expect(page.portraitError).toBe('Portrait files must be 3 MB or smaller.');
		}
	});
	it('rejects a file that is not an image without saving', async () => {
		const savePortrait = vi.fn(async () => true);
		const page = handlers('story/world/PortraitMenu', ['loadPortraitFile'], { portraitError: '', savePortrait, pictureFileError, readPictureFile });
		await page.loadPortraitFile({ currentTarget: { files: [{ type: 'application/pdf', size: 10 }], value: 'notes.pdf' } });
		expect(savePortrait).not.toHaveBeenCalled();
		expect(page.portraitError).toBe('Choose an image file.');
	});
	it('saves the portrait alone, so the party role is never rewritten', async () => {
		const story = { updateCharacterParty: vi.fn(async () => undefined) };
		const page = handlers('story/world/PortraitMenu', ['savePortrait', 'setBusy'], { story, character: { id: 'npc' }, blocked: false, saving: false, generating: false, portraitError: '', onbusy: vi.fn() });
		expect(await page.savePortrait(null)).toBe(true);
		expect(story.updateCharacterParty).toHaveBeenCalledExactlyOnceWith('npc', { portrait: null });
		expect(page.onbusy.mock.calls).toEqual([[true, 'npc'], [false, 'npc']]);
		story.updateCharacterParty = vi.fn(async () => { throw new Error('Version conflict'); });
		expect(await page.savePortrait('https://example.test/a.png')).toBe(false);
		expect(page.portraitError).toBe('Version conflict'); expect(page.saving).toBe(false);
	});
 });
