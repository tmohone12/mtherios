import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), importAsset: vi.fn(), cleanup: vi.fn(), vaultJob: vi.fn(), backendJob: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./imageAssets', async original => ({ ...await original<typeof import('./imageAssets')>(), importImageAsset: mocks.importAsset, cleanupImportedImageAssets: mocks.cleanup }));
vi.mock('$lib/server/jobs/outbox', async original => ({ ...await original<typeof import('$lib/server/jobs/outbox')>(), enqueueStoryVaultSyncJob: mocks.vaultJob, enqueueBackendJob: mocks.backendJob }));

import { getLocationWorkspace, saveLocationWorkspace, validateLocationParent } from './locationRecords';
import { LOCATION_PICTURE_MAX_BYTES, locationPictureUrl, locationSaveArgsSchema } from '$lib/contracts/locationLore';
import { entities, facts, relationships, statePatches, stories } from '$lib/server/db/schema';

const places = ['city', 'manse', 'room', 'harbor'].map(id => ({ id, storyId: 'story', type: 'location', status: 'active' }));
const edge = (child: string, parent: string) => ({ id: `${child}-${parent}`, storyId: 'story', sourceEntityId: child, targetEntityId: parent, type: 'part-of', bidirectional: false, metadata: {} });
const validate = (childId: string, parentId: string | null, relationships = [edge('room', 'manse'), edge('manse', 'city')]) => validateLocationParent({ storyId: 'story', childId, parentId, turn: 20, places, relationships });

describe('canonical location parent validation', () => {
	it('accepts one physical parent and removal without treating sibling places as routes', () => {
		expect(() => validate('harbor', 'city')).not.toThrow();
		expect(() => validate('room', null)).not.toThrow();
	});
	it('rejects self-parenting, descendant cycles and ambiguous ancestry', () => {
		expect(() => validate('room', 'room')).toThrow('cycle');
		expect(() => validate('city', 'room')).toThrow('cycle');
		expect(() => validate('harbor', 'room', [edge('room', 'manse'), edge('room', 'city')])).toThrow('ambiguous');
	});
	it('rejects missing, foreign and non-location endpoints', () => {
		for (const invalid of [{ id: 'outside', storyId: 'other', type: 'location', status: 'active' }, { id: 'outside', storyId: 'story', type: 'character', status: 'active' }]) {
			expect(() => validateLocationParent({ storyId: 'story', childId: 'room', parentId: 'outside', turn: 20, places: [...places, invalid], relationships: [] })).toThrow('parent');
		}
		expect(() => validate('room', 'missing')).toThrow('parent');
	});
	it('ignores historical parents after their validity interval closes', () => {
		expect(() => validate('harbor', 'room', [edge('room', 'city'), { ...edge('room', 'manse'), metadata: { validToTurn: 20 } }])).not.toThrow();
	});
	it('requires a revision and a concrete change while rejecting duplicate parent storage', () => {
		expect(locationSaveArgsSchema.safeParse({ locationId: 'room', parentLocationId: 'city' }).success).toBe(false);
		expect(locationSaveArgsSchema.safeParse({ locationId: 'room', expectedVersion: 2 }).success).toBe(false);
		expect(locationSaveArgsSchema.safeParse({ locationId: 'room', expectedVersion: 2, parentLocationId: 'city', state: { parentId: 'other' } }).success).toBe(false);
		expect(locationSaveArgsSchema.parse({ locationId: 'room', expectedVersion: 2, parentLocationId: null }).parentLocationId).toBe(null);
	});
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==';
const ASSET_ID = '11111111-2222-4333-8444-555555555555';
const ASSET_URL = `/api/assets/${ASSET_ID}?projectId=shelf%201&gameId=story`;

describe('location picture contract', () => {
	const base = { locationId: 'room', expectedVersion: 2 };
	it('accepts a picture as the only change, and null as an explicit clear', () => {
		expect(locationSaveArgsSchema.parse({ ...base, picture: 'https://example.test/harbor.jpg' }).picture).toBe('https://example.test/harbor.jpg');
		expect(locationSaveArgsSchema.parse({ ...base, picture: null }).picture).toBe(null);
		expect(locationSaveArgsSchema.parse({ ...base, locationKind: 'room' }).picture).toBeUndefined();
		expect(locationSaveArgsSchema.safeParse({ ...base, picture: `data:image/png;base64,${PNG}` }).success).toBe(true);
	});
	it('rejects anything that is not an https address or a PNG, JPEG or WebP upload', () => {
		for (const picture of ['', 'harbor.jpg', 'http://example.test/harbor.jpg', 'HTTP://example.test/harbor.jpg', 'javascript:alert(1)', 'file:///c:/harbor.jpg', '/api/assets/x?projectId=p', 'data:image/gif;base64,R0lGODlh', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', 'data:image/png,plain', `https://example.test/${'a'.repeat(2100)}`])
			expect(locationSaveArgsSchema.safeParse({ ...base, picture }).success, picture.slice(0, 40)).toBe(false);
	});
	it('says why a plain http link is refused: the phone would block it as mixed content', () => {
		const refused = locationSaveArgsSchema.safeParse({ ...base, picture: 'http://example.test/harbor.jpg' });
		expect(refused.success).toBe(false);
		const message = JSON.stringify(refused.error?.issues);
		expect(message).toContain('starts with https://');
		expect(message).toContain('http:// picture');
		expect(locationSaveArgsSchema.safeParse({ ...base, picture: 'HTTPS://example.test/harbor.jpg' }).success).toBe(true);
		// A link saved before the rule is still shown, and can still be cleared.
		expect(locationPictureUrl({ state: { picture: 'http://example.test/old.png' } })).toBe('http://example.test/old.png');
		expect(locationSaveArgsSchema.parse({ ...base, picture: null }).picture).toBe(null);
	});
	it('holds uploads to the 3,000,000-byte portrait limit', () => {
		expect(LOCATION_PICTURE_MAX_BYTES).toBe(3_000_000);
		const atLimit = `data:image/jpeg;base64,${'A'.repeat(4_000_000)}`;
		expect(locationSaveArgsSchema.safeParse({ ...base, picture: atLimit }).success).toBe(true);
		const over = locationSaveArgsSchema.safeParse({ ...base, picture: `data:image/jpeg;base64,${'A'.repeat(4_000_004)}` });
		expect(over.success).toBe(false);
		expect(JSON.stringify(over.error?.issues)).toContain('3 MB or smaller');
		// 3,000,001 bytes: one more byte than the limit, written with padding.
		expect(locationSaveArgsSchema.safeParse({ ...base, picture: `data:image/jpeg;base64,${'A'.repeat(4_000_000)}AA==` }).success).toBe(false);
	});
	it('reads a picture address from a location record and never returns stored bytes', () => {
		expect(locationPictureUrl({ state: { picture: ASSET_URL } })).toBe(ASSET_URL);
		expect(locationPictureUrl({ state: { picture: 'https://example.test/a.png' } })).toBe('https://example.test/a.png');
		for (const location of [null, undefined, {}, { state: null }, { state: { picture: '' } }, { state: { picture: `data:image/png;base64,${PNG}` } }, { state: { picture: 7 } }])
			expect(locationPictureUrl(location)).toBe(null);
	});
});

describe('location picture saves', () => {
	type Write = { table: unknown; values: Record<string, unknown> };
	function database(options: { version?: number; state?: Record<string, unknown>; failPatch?: boolean; parent?: string } = {}) {
		const story = { id: 'story', shelfId: 'shelf 1', serverVersion: options.version ?? 4, currentTurn: 9 };
		const location = { id: 'room', storyId: 'story', type: 'location', name: 'Lantern Room', description: 'A round room.', status: 'active', visibility: 'public',
			state: options.state ?? { locationKind: 'room', terrain: 'stone' }, metadata: {}, sourceEntryIds: [], sourcePatchIds: ['old_patch'], serverVersion: 3 };
		const updates: Write[] = [], inserts: Write[] = [];
		// The place being saved comes first; the city is there to be chosen as its parent.
		const placeRows = [location, { ...location, id: 'city', name: 'Saltmere', state: { locationKind: 'city' } }];
		const edgeRows = options.parent ? [{ ...edge('room', options.parent), sourcePatchIds: [] }] : [];
		const select = () => {
			let table: unknown;
			const chain = { from(value: unknown) { table = value; return chain; }, where: () => chain, for: () => chain, limit: () => chain, orderBy: () => chain, innerJoin: () => chain,
				then(resolve: (rows: unknown[]) => unknown, reject: (error: unknown) => unknown) { return Promise.resolve(table === stories ? [story] : table === entities ? placeRows : table === relationships ? edgeRows : []).then(resolve, reject); } };
			return chain;
		};
		const tx = { select,
			update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({ where: async () => { updates.push({ table, values }); } }) }),
			insert: (table: unknown) => ({ values: async (values: Record<string, unknown>) => {
				if (options.failPatch && table === statePatches) throw new Error('patch insert failed');
				inserts.push({ table, values });
			} }) };
		mocks.getDb.mockReturnValue({ select, transaction: (fn: (value: typeof tx) => Promise<unknown>) => fn(tx) });
		const entityState = () => updates.filter(row => row.table === entities).at(-1)?.values.state as Record<string, unknown> | undefined;
		return { updates, inserts, entityState };
	}
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.importAsset.mockImplementation(async (_tx: unknown, input: { createdKeys: string[] }) => { input.createdKeys.push(`${ASSET_ID}.png`); return ASSET_ID; });
	});

	it('clears an explicit kind without erasing unrelated state', async () => {
		const db = database();
		await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, locationKind: null });
		expect(db.entityState()).toEqual({ terrain: 'stone' });
	});
	it('saves an image address on the location state and records the change', async () => {
		const db = database();
		const result = await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: ' https://example.test/harbor.jpg ' });
		expect(result).toMatchObject({ locationId: 'room', serverVersion: 5 });
		expect(db.entityState()).toEqual({ locationKind: 'room', terrain: 'stone', picture: 'https://example.test/harbor.jpg' });
		const patch = db.inserts.find(row => row.table === statePatches)!.values;
		expect(patch.operations).toEqual([{ op: 'replace', path: '/entities/room/state/picture', before: null, value: 'https://example.test/harbor.jpg' }]);
		expect(mocks.importAsset).not.toHaveBeenCalled();
	});

	it('keeps the picture when a save leaves it out', async () => {
		const db = database({ state: { locationKind: 'room', picture: ASSET_URL } });
		await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, locationKind: 'building' });
		expect(db.entityState()).toEqual({ locationKind: 'building', picture: ASSET_URL });
	});

	it('clears the picture on an explicit null and leaves the rest of the state alone', async () => {
		const db = database({ state: { locationKind: 'room', picture: ASSET_URL } });
		await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: null });
		expect(db.entityState()).toEqual({ locationKind: 'room' });
		expect(db.inserts.find(row => row.table === statePatches)!.values.operations).toEqual([{ op: 'remove', path: '/entities/room/state/picture', before: ASSET_URL, value: null }]);
	});

	it('applies a kind and a picture from one save together', async () => {
		const db = database();
		await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, locationKind: 'site', picture: 'https://example.test/a.webp' });
		expect(db.entityState()).toEqual({ locationKind: 'site', terrain: 'stone', picture: 'https://example.test/a.webp' });
	});

	it('rejects a stale revision before anything is stored', async () => {
		const db = database({ version: 6 });
		await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: `data:image/png;base64,${PNG}` })).rejects.toThrow('changed since this location was opened');
		expect(db.updates).toEqual([]);
		expect(db.inserts).toEqual([]);
		expect(mocks.importAsset).not.toHaveBeenCalled();
	});

	it('reports a stale revision as a typed conflict, like the other revision-checked saves', async () => {
		database({ version: 6 });
		await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, locationKind: 'site' }))
			.rejects.toMatchObject({ name: 'MutationError', code: 'REVISION_CONFLICT', details: { expected: 4, actual: 6 } });
	});

	describe('a save that changes nothing', () => {
		const unchanged = async (db: ReturnType<typeof database>, save: Parameters<typeof saveLocationWorkspace>[1]) => {
			const result = await saveLocationWorkspace('story', save);
			// The story keeps its version, so nobody else with this place open is made stale.
			expect(result).toEqual({ storyId: 'story', locationId: 'room', serverVersion: 4, patchId: null, unchanged: true });
			expect(db.updates).toEqual([]);
			expect(db.inserts).toEqual([]);
			expect(mocks.vaultJob).not.toHaveBeenCalled();
			expect(mocks.backendJob).not.toHaveBeenCalled();
		};
		it('leaves the story version alone when the same link is saved again', async () => {
			await unchanged(database({ state: { locationKind: 'room', picture: 'https://example.test/harbor.jpg' } }), { locationId: 'room', expectedVersion: 4, picture: ' https://example.test/harbor.jpg ' });
		});
		it('leaves the story version alone when a place with no picture is cleared', async () => {
			await unchanged(database(), { locationId: 'room', expectedVersion: 4, picture: null });
		});
		it('leaves the story version alone when the same kind and the same parent are saved again', async () => {
			await unchanged(database({ parent: 'city' }), { locationId: 'room', expectedVersion: 4, locationKind: 'room', parentLocationId: 'city' });
			await unchanged(database(), { locationId: 'room', expectedVersion: 4, parentLocationId: null });
		});
		it('still refuses a stale revision', async () => {
			database({ version: 6, state: { locationKind: 'room', picture: 'https://example.test/harbor.jpg' } });
			await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: 'https://example.test/harbor.jpg' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
		});
	});

	describe('a save that changes one thing', () => {
		const lore = { title: 'Lamp law', statement: 'The lamp is lit at dusk.', locationLore: { version: 1 as const, category: 'law' as const, scope: 'self' as const, origin: 'campaign' as const, salience: 'core' as const, exceptionToFactIds: [] } };
		it('saves lore alone: one new fact, one patch, one version', async () => {
			const db = database({ state: { locationKind: 'room', picture: ASSET_URL } });
			const result = await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, lore });
			expect(result).toMatchObject({ locationId: 'room', serverVersion: 5 });
			expect(result.patchId).toMatch(/^location_patch_/);
			expect(db.inserts.find(row => row.table === facts)!.values).toMatchObject({ subjectEntityId: 'room', title: 'Lamp law', statement: 'The lamp is lit at dusk.', serverVersion: 5 });
			expect((db.inserts.find(row => row.table === statePatches)!.values.operations as unknown[]).length).toBe(1);
			// Lore does not touch the place record, so its picture is not rewritten.
			expect(db.entityState()).toBeUndefined();
			expect(db.updates.find(row => row.table === stories)!.values).toMatchObject({ serverVersion: 5 });
			expect(mocks.vaultJob).toHaveBeenCalledTimes(1);
		});
		it('saves a parent alone', async () => {
			const db = database();
			const result = await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, parentLocationId: 'city' });
			expect(result).toMatchObject({ serverVersion: 5 });
			expect(db.inserts.find(row => row.table === relationships)!.values).toMatchObject({ sourceEntityId: 'room', targetEntityId: 'city', type: 'part-of' });
			expect(db.inserts.find(row => row.table === statePatches)!.values.operations).toEqual([{ op: 'replace', path: '/locations/room/parent', before: [], value: 'city' }]);
			expect(db.entityState()).toBeUndefined();
		});
		it('removes a parent alone', async () => {
			const db = database({ parent: 'city' });
			const result = await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, parentLocationId: null });
			expect(result).toMatchObject({ serverVersion: 5 });
			expect(db.updates.find(row => row.table === relationships)!.values.metadata).toMatchObject({ validToTurn: 9 });
			expect(db.inserts.find(row => row.table === statePatches)!.values.operations).toEqual([{ op: 'replace', path: '/locations/room/parent', before: ['city'], value: null }]);
		});
		it('saves a picture alone and bumps the version once', async () => {
			const db = database({ state: { locationKind: 'room', picture: 'https://example.test/old.jpg' } });
			const result = await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: 'https://example.test/new.jpg' });
			expect(result).toMatchObject({ serverVersion: 5 });
			expect(result.patchId).toMatch(/^location_patch_/);
			expect(db.entityState()).toEqual({ locationKind: 'room', picture: 'https://example.test/new.jpg' });
			expect(db.updates.find(row => row.table === stories)!.values).toMatchObject({ serverVersion: 5 });
		});
		it('a new kind beside an unchanged picture records only the kind', async () => {
			const db = database({ state: { locationKind: 'room', picture: 'https://example.test/harbor.jpg' } });
			await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, locationKind: 'site', picture: 'https://example.test/harbor.jpg' });
			expect(db.inserts.find(row => row.table === statePatches)!.values.operations).toEqual([{ op: 'replace', path: '/entities/room/state/locationKind', before: 'room', value: 'site' }]);
		});
	});

	it('stores an upload as a game image asset and saves only its address', async () => {
		const db = database();
		await saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: `data:image/png;base64,${PNG}` });
		expect(mocks.importAsset).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ projectId: 'shelf 1', gameId: 'story', mediaType: 'image/png', bytesBase64: PNG, visibility: 'public' }));
		expect(db.entityState()).toEqual({ locationKind: 'room', terrain: 'stone', picture: ASSET_URL });
		expect(JSON.stringify([db.updates.map(row => row.values), db.inserts.map(row => row.values)])).not.toContain('base64');
		expect(mocks.cleanup).not.toHaveBeenCalled();
	});

	it('rejects an upload whose bytes are not the image type it claims', async () => {
		const db = database();
		const text = Buffer.from('not an image at all').toString('base64');
		await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: `data:image/png;base64,${text}` })).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
		await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: `data:image/jpeg;base64,${PNG}` })).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
		expect(mocks.importAsset).not.toHaveBeenCalled();
		expect(db.updates).toEqual([]);
	});

	it('removes the stored file when the save fails after the upload was written', async () => {
		database({ failPatch: true });
		await expect(saveLocationWorkspace('story', { locationId: 'room', expectedVersion: 4, picture: `data:image/png;base64,${PNG}` })).rejects.toThrow('patch insert failed');
		expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([`${ASSET_ID}.png`]);
	});

	it('reads the picture address and project with the location, in the one workspace request', async () => {
		database({ state: { locationKind: 'room', picture: ASSET_URL } });
		const withPicture = await getLocationWorkspace('story', { locationId: 'room' });
		expect(withPicture).toMatchObject({ pictureUrl: ASSET_URL, projectId: 'shelf 1', storyVersion: 4 });
		database();
		expect((await getLocationWorkspace('story', { locationId: 'room' })).pictureUrl).toBe(null);
	});
});
