import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ model: vi.fn(), reserve: vi.fn(), complete: vi.fn(), lore: vi.fn(), getDb: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./imageRequests', () => ({ configuredImageModel: mocks.model }));
vi.mock('./imageJobs', () => ({ reserveDirectImageRequest: mocks.reserve, completeDirectImageRequest: mocks.complete }));
vi.mock('$lib/server/memory/locationLore', () => ({ loadLocationLore: mocks.lore }));

import { generateLocationPicture, reserveLocationPictureInTransaction } from './locationImages';

const input = { projectId: 'shelf', gameId: 'story', locationId: 'harbor', callId: 'call_1' };
const enabled = { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmImages: true } } };
const place = { id: 'harbor', name: 'Storm Harbor', description: 'Black pilings under copper lanterns.\n[gm-only] SECRET_TUNNEL below.', state: { locationKind: 'district' }, status: 'active', server_version: 12 };
type Tx = Parameters<typeof reserveLocationPictureInTransaction>[0];

/** Answers the reservation's reads in order: project, game, location, pending job, then the story turn. */
function transaction(rows: { project?: unknown; game?: unknown; location?: unknown; pending?: unknown } = {}) {
  const answers = [
    'project' in rows ? rows.project : { settings: { imageStyle: { revision: 3, prompt: 'Copperplate watercolor' } } },
    'game' in rows ? rows.game : { settings: enabled, current_turn: 9 },
    'location' in rows ? rows.location : place,
    rows.pending,
  ];
  const execute = vi.fn(async () => { const next = answers.shift(); return next ? [next] : []; });
  return { execute } as unknown as Tx & { execute: typeof execute };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.model.mockResolvedValue('gpt-image-1');
  mocks.reserve.mockResolvedValue({ jobId: 'job_1', isNew: true });
  mocks.lore.mockResolvedValue({ chain: [{ id: 'city', name: 'Saltmere' }, { id: 'harbor', name: 'Storm Harbor' }],
    facts: [{ id: 'f1', ownerId: 'harbor', title: 'Skyline', statement: 'Slate roofs climb to a white lighthouse.', lore: { category: 'geography' }, inherited: false },
      { id: 'f2', ownerId: 'city', title: 'Walls', statement: 'Grey sea walls ring the city.', lore: { category: 'geography' }, inherited: true }] });
});

test('reserves one picture request built from the saved place, its open lore and the project art style', async () => {
  const receipt = await reserveLocationPictureInTransaction(transaction(), input);
  expect(receipt).toEqual({ jobId: 'job_1', isNew: true, expectedEntityVersion: 12, styleRevision: 3 });
  expect(mocks.lore).toHaveBeenCalledWith(expect.objectContaining({ storyId: 'story', locationId: 'harbor', atTurn: 9 }));
  const request = mocks.reserve.mock.calls[0][1];
  expect(request).toMatchObject({ projectId: 'shelf', storyId: 'story', dedupeKey: 'location-picture:harbor:call_1',
    payload: { kind: 'location_picture', locationId: 'harbor', callId: 'call_1', expectedEntityVersion: 12, model: 'gpt-image-1', styleRevision: 3 } });
  for (const detail of ['Storm Harbor', 'district', 'Saltmere', 'Black pilings under copper lanterns.', 'Slate roofs climb to a white lighthouse.', 'Grey sea walls ring the city.', 'Project art style: Copperplate watercolor'])
    expect(request.payload.prompt).toContain(detail);
  expect(request.payload.prompt).not.toContain('SECRET_TUNNEL');
});

test('refuses before any reservation when images are switched off or no image service is ready', async () => {
  await expect(reserveLocationPictureInTransaction(transaction({ game: { settings: {}, current_turn: 9 } }), input)).rejects.toMatchObject({ code: 'IMAGE_DISABLED' });
  mocks.model.mockRejectedValueOnce(Object.assign(new Error('Configure an enabled image generation service'), { code: 'IMAGE_UNAVAILABLE' }));
  await expect(reserveLocationPictureInTransaction(transaction(), input)).rejects.toMatchObject({ code: 'IMAGE_UNAVAILABLE' });
  expect(mocks.reserve).not.toHaveBeenCalled();
});

test('refuses a place outside the game, a retired place and a game outside the project', async () => {
  await expect(reserveLocationPictureInTransaction(transaction({ location: undefined }), input)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  await expect(reserveLocationPictureInTransaction(transaction({ location: { ...place, status: 'archived' } }), input)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  await expect(reserveLocationPictureInTransaction(transaction({ game: undefined }), input)).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
  expect(mocks.reserve).not.toHaveBeenCalled();
});

test('a second request while one is generating does not start another paid image', async () => {
  const running = { id: 'job_0', status: 'running', payload: { callId: 'other_call', expectedEntityVersion: 12, styleRevision: 3 } };
  await expect(reserveLocationPictureInTransaction(transaction({ pending: running }), input)).rejects.toMatchObject({ code: 'IMAGE_PENDING' });
  expect(mocks.reserve).not.toHaveBeenCalled();
  // The same tap delivered twice is answered with the request already running.
  const same = { ...running, payload: { ...running.payload, callId: 'call_1' } };
  expect(await reserveLocationPictureInTransaction(transaction({ pending: same }), input)).toEqual({ isNew: false, jobId: 'job_0', expectedEntityVersion: 12, styleRevision: 3 });
  expect(mocks.reserve).not.toHaveBeenCalled();
});

test('generation reserves inside one transaction and then waits for the shared image request path', async () => {
  const tx = transaction();
  mocks.getDb.mockReturnValue({ transaction: (fn: (value: Tx) => Promise<unknown>) => fn(tx) });
  mocks.complete.mockResolvedValue({ status: 'complete', jobId: 'job_1', imageResult: { assetId: 'a', applied: true, url: '/api/assets/a?projectId=shelf&gameId=story' } });
  const result = await generateLocationPicture(input);
  expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: 'job_1', isNew: true }));
  expect(result).toMatchObject({ status: 'complete', jobId: 'job_1', expectedEntityVersion: 12, styleRevision: 3, imageResult: { applied: true } });
});
