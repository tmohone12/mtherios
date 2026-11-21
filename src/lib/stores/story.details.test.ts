import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Story } from '$lib/types';

const mocks = vi.hoisted(() => ({ updateStory: vi.fn() }));
vi.mock('$lib/services/database', async original => ({
	...await original<typeof import('$lib/services/database')>(), updateStory: mocks.updateStory,
}));
import { story } from './story.svelte';

const original = { id: 'local_a', serverStoryId: 'canon_a', title: 'Original', headerPrompt: 'Old rules', description: 'Old setting', serverVersion: 1 } as Story;
const details = { title: ' Updated ', headerPrompt: ' New rules ', description: ' New setting ' };
/** The record read answers with the server's current revision; the save gets `save`. */
const server = (save: (options: { body: string }) => Response | Promise<Response>, serverVersion = 7) =>
	vi.fn(async (_url: string, options?: { method?: string; body: string }) => options?.method === 'PATCH'
		? save(options) : Response.json({ record: { server_version: serverVersion, metadata: {} } }));

describe('story controls persistence', () => {
	beforeEach(() => { story.clear(); story.currentStory = { ...original }; mocks.updateStory.mockResolvedValue(undefined); });
	afterEach(() => { story.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

	it('saves title, preamble and setting in one canonical update before updating the cache', async () => {
		const fetch = server(() => {
			expect(mocks.updateStory).not.toHaveBeenCalled();
			return Response.json({ serverVersion: 8 });
		});
		vi.stubGlobal('fetch', fetch);
		await story.updateStoryDetails(details);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls[1][0]).toBe('/api/records/stories/canon_a');
		// The server refuses a story patch without the revision it applies to (REVISION_REQUIRED).
		expect(JSON.parse(fetch.mock.calls[1][1]!.body)).toMatchObject({ expectedVersion: 7, updates: { title: 'Updated', headerPrompt: 'New rules', description: 'New setting' } });
		expect(story.currentStory).toMatchObject({ title: 'Updated', headerPrompt: 'New rules', description: 'New setting', serverVersion: 8 });
	});

	it('does not save when the current revision cannot be read', async () => {
		const fetch = vi.fn(async () => Response.json({ error: 'Runtime unavailable' }, { status: 503 }));
		vi.stubGlobal('fetch', fetch);
		await expect(story.updateStoryDetails(details)).rejects.toThrow('Runtime unavailable');
		expect(fetch).toHaveBeenCalledOnce();
		expect(story.currentStory).toMatchObject({ title: 'Original', description: 'Old setting' });
	});

	it('retains original fields when canon rejects a save so the draft can be retried', async () => {
		vi.stubGlobal('fetch', server(() => Response.json({ error: 'Runtime unavailable' }, { status: 503 })));
		await expect(story.updateStoryDetails(details)).rejects.toThrow('Runtime unavailable');
		expect(story.currentStory).toMatchObject({ title: 'Original', headerPrompt: 'Old rules', description: 'Old setting' });
		expect(mocks.updateStory).not.toHaveBeenCalledWith('local_a', expect.objectContaining({ title: 'Updated' }));
	});

	it.each([true, false])('does not replace another active story after a late save (success=%s)', async success => {
		let complete!: (response: Response) => void;
		let saveStarted!: () => void;
		const started = new Promise<void>(resolve => { saveStarted = resolve; });
		vi.stubGlobal('fetch', server(() => new Promise<Response>(resolve => { complete = resolve; saveStarted(); })));
		const saving = story.updateStoryDetails(details).catch(() => {});
		await started;
		story.currentStory = { id: 'local_b', title: 'Other story' } as Story;
		complete(Response.json(success ? { serverVersion: 2 } : { error: 'Late failure' }, { status: success ? 200 : 503 }));
		await saving;
		expect(story.currentStory).toEqual({ id: 'local_b', title: 'Other story' });
		expect(mocks.updateStory.mock.calls.every(call => call[0] === 'local_a')).toBe(true);
	});

	it('keeps a blank title and explicitly clears the optional fields', async () => {
		const fetch = server(() => Response.json({ serverVersion: 8 }));
		vi.stubGlobal('fetch', fetch);
		await story.updateStoryDetails({ title: ' ', headerPrompt: ' ', description: '' });
		expect(JSON.parse(fetch.mock.calls[1][1]!.body).updates).toMatchObject({ headerPrompt: null, description: null });
		expect(story.currentStory).toMatchObject({ title: 'Original', headerPrompt: null, description: null });
	});
});
