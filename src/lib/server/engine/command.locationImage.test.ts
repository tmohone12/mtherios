import { expect, it, vi } from 'vitest';
import { executeEngineCommand } from './command';

const getDb = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/db/client', () => ({ getDb }));

it.each(['image.scene.request', 'image.location.request', 'image.portrait.request', 'image.portrait.status'] as const)(
	'declines %s from an old client without starting or reserving any work',
	async command => {
		const response = await executeEngineCommand({
			command, storyId: 'story', clientCommandId: 'picture_1',
			args: { projectId: 'shelf', gameId: 'story', locationId: 'harbor', callId: 'call_1' },
		}, { listStories: async () => [{ id: 'story' }] });
		expect(response).toMatchObject({ status: 'failed', errorDetails: { code: 'IMAGE_DISABLED' } });
		expect(response.error).toContain('image provider');
		expect(getDb).not.toHaveBeenCalled();
	},
);
