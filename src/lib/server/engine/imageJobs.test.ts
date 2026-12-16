import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(), settings: vi.fn(), find: vi.fn(), select: vi.fn(), record: vi.fn(), recordManual: vi.fn(), patch: vi.fn(),
}));
vi.mock('$lib/server/db/client', () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock('./agentSettings', () => ({ getAgentSettings: mocks.settings }));
vi.mock('./imageAssets', () => ({ findImageAssetForJob: mocks.find, selectContentCover: mocks.select }));
vi.mock('./storyImageCards', () => ({ recordStoryImageCard: mocks.record, recordManualStoryImageCard: mocks.recordManual }));
vi.mock('./worldRecords', () => ({ patchWorldRecord: mocks.patch }));

import { processImageJob } from './imageJobs';
import { MutationError } from './mutationSafety';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.execute.mockResolvedValue([]);
  mocks.settings.mockResolvedValue({ effective: { gmImages: true, assistantImages: true, automaticCovers: false } });
  mocks.find.mockResolvedValue({ id: 'asset_1', visibility: 'public' });
});

test.each(['gm_chat', 'assistant_chat', 'manual_scene', 'character_portrait', 'location_picture', 'automatic_cover', 'explicit_cover'])(
  'legacy %s jobs without a stored image cannot request new artwork',
  async kind => {
    mocks.settings.mockResolvedValue({ effective: { gmImages: true, assistantImages: true, automaticCovers: true } });
    mocks.find.mockResolvedValue(null);
    await expect(processImageJob({ id: 'job_old', projectId: 'project_1', storyId: 'game_1', payload: {
      kind, prompt: 'A lighthouse', itemId: 'doc', expectedCoverRevision: 1,
    } })).rejects.toMatchObject({ code: 'IMAGE_DISABLED', message: expect.stringContaining('image provider') });
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
  }
);

test.each(['gm_chat', 'assistant_chat'])('existing %s images respect asset visibility during recovery', async kind => {
  const visible = kind === 'gm_chat';
  mocks.find.mockResolvedValue({ id: 'art', visibility: visible ? 'public' : 'gm' });
  const result = await processImageJob({ id: 'job_art', projectId: 'project_1', storyId: 'game_1', payload: { kind, prompt: 'Moonlight' } });
  expect(result).toMatchObject({ assetId: 'art' });
  if (visible) expect(result).toMatchObject({ url: '/api/assets/art?projectId=project_1&gameId=game_1' });
  else expect(result).not.toHaveProperty('url');
});

test('a concurrent cover edit leaves the generated asset unattached', async () => {
  mocks.settings.mockResolvedValue({ effective: { gmImages: false, assistantImages: false, automaticCovers: true } });
  mocks.execute.mockResolvedValueOnce([{ visibility: 'public', cover_revision: 0 }]);
  mocks.select.mockRejectedValueOnce(new MutationError('REVISION_CONFLICT', 'The cover changed.'));
  const result = await processImageJob({ id: 'job_late_cover', projectId: 'project_1', storyId: null, payload: {
    kind: 'automatic_cover', itemId: 'item_1', expectedCoverRevision: 0, prompt: 'A lighthouse', model: 'gpt-image-1',
  } });
  expect(result).toMatchObject({ assetId: 'asset_1', applied: false, reason: 'cover_changed' });
});

test('replaying a cover job after attachment reuses its asset and does not select twice', async () => {
  mocks.settings.mockResolvedValue({ effective: { gmImages: false, assistantImages: false, automaticCovers: true } });
  mocks.find.mockResolvedValue({ id: 'asset_1', visibility: 'public' });
  mocks.execute.mockResolvedValueOnce([{ visibility: 'public', cover_revision: 1, cover_asset_id: 'asset_1' }]);
  const result = await processImageJob({ id: 'job_replayed_cover', projectId: 'project_1', storyId: null, payload: {
    kind: 'automatic_cover', itemId: 'item_1', expectedCoverRevision: 0, prompt: 'A lighthouse', model: 'gpt-image-1',
  } });
  expect(result).toMatchObject({ assetId: 'asset_1', applied: true });
  expect(mocks.select).not.toHaveBeenCalled();
});

test('replaying a cover job does not overwrite a later different cover', async () => {
  mocks.settings.mockResolvedValue({ effective: { gmImages: false, assistantImages: false, automaticCovers: true } });
  mocks.find.mockResolvedValue({ id: 'asset_1', visibility: 'public' });
  mocks.execute.mockResolvedValueOnce([{ visibility: 'public', cover_revision: 2, cover_asset_id: 'asset_2' }]);
  const result = await processImageJob({ id: 'job_old_cover', projectId: 'project_1', storyId: null, payload: {
    kind: 'automatic_cover', itemId: 'item_1', expectedCoverRevision: 0, prompt: 'A lighthouse', model: 'gpt-image-1',
  } });
  expect(result).toEqual({ applied: false, reason: 'cover_changed' });
  expect(mocks.select).not.toHaveBeenCalled();
});

test('manual scene jobs do not attach after their originating turn is removed', async () => {
  const result = await processImageJob({ id: 'job_4', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'manual_scene', prompt: 'A vanished turn', browserOrigin: { clientTurnId: 'turn_1', callId: 'manual_1' },
  } });
  expect(result).toEqual({ applied: false, reason: 'turn_unavailable' });
});

test('manual scene jobs save a public card on the originating turn', async () => {
  mocks.execute.mockResolvedValueOnce([{ id: 'turn_1' }]).mockResolvedValue([]);
  await processImageJob({ id: 'job_5', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'manual_scene', prompt: 'The castle', browserOrigin: { clientTurnId: 'turn_1', callId: 'manual_2' },
  } });
  expect(mocks.recordManual).toHaveBeenCalledWith(expect.objectContaining({ clientTurnId: 'turn_1', callId: 'manual_2', assetId: 'asset_1' }));
});

test('portrait jobs reject a changed character before attachment', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 8, visibility: 'public' }]);
  await expect(processImageJob({ id: 'job_portrait_stale', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'character_portrait', prompt: 'Saved portrait', characterId: 'character_1', expectedEntityVersion: 7,
  } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
});

test('portrait completion patches canonical state at the captured revision', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 7, visibility: 'player_known' }]).mockResolvedValue([]);
  const result = await processImageJob({ id: 'job_portrait', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'character_portrait', prompt: 'Saved portrait', characterId: 'character_1', expectedEntityVersion: 7,
  } });
  const url = '/api/assets/asset_1?projectId=project_1&gameId=game_1';
  expect(mocks.patch).toHaveBeenCalledWith('game_1', 'characters', 'character_1',
    expect.objectContaining({ updates: { state: { portrait: url } }, expectedVersion: 7 }),
    expect.objectContaining({ role: 'client' }));
  expect(result).toMatchObject({ assetId: 'asset_1', applied: true, url });
});

test('a late portrait asset cannot overwrite a newer character edit', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 7, visibility: 'public' }]).mockResolvedValue([]);
  mocks.patch.mockRejectedValueOnce(new MutationError('REVISION_CONFLICT', 'The character changed.'));
  const result = await processImageJob({ id: 'job_portrait_late', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'character_portrait', prompt: 'Saved portrait', characterId: 'character_1', expectedEntityVersion: 7,
  } });
  expect(result).toMatchObject({ assetId: 'asset_1', applied: false, reason: 'character_changed' });
});

test('replaying an applied portrait job does not patch twice', async () => {
  mocks.find.mockResolvedValue({ id: 'asset_1', visibility: 'public' });
  const url = '/api/assets/asset_1?projectId=project_1&gameId=game_1';
  mocks.execute.mockResolvedValueOnce([{ server_version: 8, visibility: 'public', state: { portrait: url } }]);
  const result = await processImageJob({ id: 'job_replayed_portrait', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'character_portrait', prompt: 'Saved portrait', characterId: 'character_1', expectedEntityVersion: 7,
  } });
  expect(result).toMatchObject({ assetId: 'asset_1', applied: true, url });
  expect(mocks.patch).not.toHaveBeenCalled();
});

test('location picture jobs reject a changed place before attachment', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 8, status: 'active', state: {} }]);
  await expect(processImageJob({ id: 'job_place_stale', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  mocks.execute.mockResolvedValueOnce([]);
  await expect(processImageJob({ id: 'job_place_gone', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  await expect(processImageJob({ id: 'job_place_incomplete', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', expectedEntityVersion: 7,
  } })).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
});

test('location picture completion saves the asset address on the place at the captured revision', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 7, status: 'active', state: { locationKind: 'city' } }]).mockResolvedValue([]);
  const result = await processImageJob({ id: 'job_place', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } });
  const url = '/api/assets/asset_1?projectId=project_1&gameId=game_1';
  expect(mocks.patch).toHaveBeenCalledExactlyOnceWith('game_1', 'locations', 'location_1',
    expect.objectContaining({ updates: { state: { picture: url } }, expectedVersion: 7, jsonMode: 'merge' }),
    expect.objectContaining({ role: 'client' }));
  expect(result).toMatchObject({ assetId: 'asset_1', applied: true, url });
});

test('a late location picture cannot overwrite a newer edit, and a replay does not apply twice', async () => {
  mocks.execute.mockResolvedValueOnce([{ server_version: 7, status: 'active', state: {} }]).mockResolvedValue([]);
  mocks.patch.mockRejectedValueOnce(new MutationError('REVISION_CONFLICT', 'The place changed.'));
  expect(await processImageJob({ id: 'job_place_late', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } })).toMatchObject({ assetId: 'asset_1', applied: false, reason: 'location_changed' });
  vi.clearAllMocks();
  mocks.settings.mockResolvedValue({ effective: { gmImages: true, assistantImages: true, automaticCovers: false } });
  mocks.find.mockResolvedValue({ id: 'asset_1', visibility: 'public' });
  const url = '/api/assets/asset_1?projectId=project_1&gameId=game_1';
  mocks.execute.mockResolvedValueOnce([{ server_version: 8, status: 'active', state: { picture: url } }]).mockResolvedValue([]);
  expect(await processImageJob({ id: 'job_place_replay', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } })).toMatchObject({ assetId: 'asset_1', applied: true, url });
  expect(mocks.patch).not.toHaveBeenCalled();
});

test('location pictures obey the same image switch as portraits', async () => {
  mocks.settings.mockResolvedValue({ effective: { gmImages: false, assistantImages: true, automaticCovers: true } });
  await expect(processImageJob({ id: 'job_place_off', projectId: 'project_1', storyId: 'game_1', payload: {
    kind: 'location_picture', prompt: 'Saved place', locationId: 'location_1', expectedEntityVersion: 7,
  } })).rejects.toMatchObject({ code: 'IMAGE_DISABLED' });
});
