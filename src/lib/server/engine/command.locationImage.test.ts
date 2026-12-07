import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), model: vi.fn(), reserve: vi.fn(), complete: vi.fn(), lore: vi.fn() }));
vi.mock('$lib/server/db/client', async original => ({ ...await original<typeof import('$lib/server/db/client')>(), getDb: mocks.getDb }));
vi.mock('./imageRequests', async original => ({ ...await original<typeof import('./imageRequests')>(), configuredImageModel: mocks.model }));
vi.mock('./imageJobs', async original => ({ ...await original<typeof import('./imageJobs')>(), reserveDirectImageRequest: mocks.reserve, completeDirectImageRequest: mocks.complete }));
vi.mock('$lib/server/memory/locationLore', async original => ({ ...await original<typeof import('$lib/server/memory/locationLore')>(), loadLocationLore: mocks.lore }));

import { executeEngineCommand } from './command';
import { resetEngineEventsForTest, subscribeEngineEvents } from './events';

const args = { projectId: 'shelf', gameId: 'story', locationId: 'harbor', callId: 'call_1' };
const imagesOn = { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmImages: true } } };
const place = { id: 'harbor', name: 'Storm Harbor', description: 'Black pilings under copper lanterns.', state: { locationKind: 'district' }, status: 'active', server_version: 12 };

/** The reservation reads project, game, location and the pending job, in that order, inside one transaction. */
function database(gameSettings: unknown) {
	const answers: unknown[] = [{ settings: {} }, { settings: gameSettings, current_turn: 9 }, place, undefined];
	const execute = vi.fn(async () => { const next = answers.shift(); return next ? [next] : []; });
	mocks.getDb.mockReturnValue({ transaction: (run: (tx: { execute: typeof execute }) => Promise<unknown>) => run({ execute }) });
	return execute;
}
const request = (storyId: string, commandArgs: Record<string, unknown> = args) =>
	executeEngineCommand({ command: 'image.location.request', storyId, clientCommandId: 'picture_1', args: commandArgs });

describe('image.location.request command', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetEngineEventsForTest();
		mocks.model.mockResolvedValue('gpt-image-1');
		mocks.reserve.mockResolvedValue({ jobId: 'job_1', isNew: true });
		mocks.lore.mockResolvedValue({ chain: [{ id: 'harbor', name: 'Storm Harbor' }], facts: [] });
		mocks.complete.mockResolvedValue({ status: 'complete', jobId: 'job_1', imageResult: { assetId: 'a', applied: true, url: '/api/assets/a?projectId=shelf&gameId=story' } });
	});

	it('refuses a picture target outside the command story before reading anything', async () => {
		const execute = database(imagesOn);
		const response = await request('another_story');
		expect(response).toMatchObject({ status: 'failed', errorDetails: { code: 'SCOPE_DENIED' } });
		expect(response.error).toContain('does not match the picture target');
		expect(execute).not.toHaveBeenCalled();
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.complete).not.toHaveBeenCalled();
	});

	it('refuses arguments it does not know, so the browser cannot supply a prompt', async () => {
		const execute = database(imagesOn);
		expect((await request('story', { ...args, prompt: 'A harbor at dusk' })).status).toBe('failed');
		expect((await request('story', { projectId: 'shelf', gameId: 'story', locationId: 'harbor' })).status).toBe('failed');
		expect(execute).not.toHaveBeenCalled();
		expect(mocks.reserve).not.toHaveBeenCalled();
	});

	it('refuses when images are switched off for the game, with no reservation and no provider call', async () => {
		const events: Array<{ type: string; data: unknown }> = [];
		const stop = subscribeEngineEvents('story', event => { events.push(event as { type: string; data: unknown }); });
		database({});
		const response = await request('story');
		stop();
		expect(response).toMatchObject({ status: 'failed', error: 'Image generation is disabled for this game.', errorDetails: { code: 'IMAGE_DISABLED' } });
		expect(mocks.model).not.toHaveBeenCalled();
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.complete).not.toHaveBeenCalled();
		// Nothing was saved, so open stories are not told the place changed.
		expect(events.map(event => event.type)).not.toContain('state.changed');
	});

	it('generates for the command story and tells open stories the place changed', async () => {
		const events: Array<{ type: string; data: unknown }> = [];
		const stop = subscribeEngineEvents('story', event => { events.push(event as { type: string; data: unknown }); });
		database(imagesOn);
		const response = await request('story');
		stop();
		expect(response).toMatchObject({ status: 'succeeded', result: { status: 'complete', jobId: 'job_1', expectedEntityVersion: 12, imageResult: { applied: true } },
			projectionChanges: { location: { storyId: 'story', locationId: 'harbor' } } });
		expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ projectId: 'shelf', storyId: 'story', dedupeKey: 'location-picture:harbor:call_1' }));
		expect(events.find(event => event.type === 'state.changed')?.data).toEqual({ location: { storyId: 'story', locationId: 'harbor' } });
	});
});
