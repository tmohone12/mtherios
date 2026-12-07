import { beforeEach, expect, test, vi } from 'vitest';
import { MutationError } from '$lib/server/engine/mutationSafety';

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('$lib/server/engine/imageAssets', () => ({ readImageAsset: mocks.read }));

import { GET } from './[assetId]/+server';

function event(query = 'projectId=project_1&gameId=game_1') {
  return { params: { assetId: 'asset_1' }, url: new URL(`http://127.0.0.1:5174/api/assets/asset_1?${query}`) } as Parameters<typeof GET>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.read.mockResolvedValue({ asset: { media_type: 'image/png', byte_size: 3, visibility: 'public' }, bytes: Buffer.from([1, 2, 3]) });
});

test('a public game image is served once and then kept by the browser, never by a shared cache', async () => {
  const response = await GET(event());
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  // An asset id names one stored file whose bytes never change, so the phone need not download it again.
  expect(response.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(response.headers.get('content-length')).toBe('3');
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith({ projectId: 'project_1', gameId: 'game_1', assetId: 'asset_1' });
});

test('a refusal is never remembered: GM-only images, a wrong game and a missing scope stay uncached', async () => {
  mocks.read.mockResolvedValueOnce({ asset: { media_type: 'image/png', byte_size: 3, visibility: 'gm' }, bytes: Buffer.from([1, 2, 3]) });
  const hidden = await GET(event());
  expect(hidden.status).toBe(404);
  expect(await hidden.text()).toBe('Image not found.');
  expect(hidden.headers.get('cache-control')).toBe('no-store');
  mocks.read.mockRejectedValueOnce(new MutationError('SCOPE_DENIED', 'Wrong game.'));
  const wrongGame = await GET(event('projectId=project_1&gameId=other_game'));
  expect(wrongGame.status).toBe(404);
  expect(wrongGame.headers.get('cache-control')).toBe('no-store');
  const noScope = await GET(event(''));
  expect(noScope.status).toBe(400);
  expect(noScope.headers.get('cache-control')).toBe('no-store');
});
