import { beforeEach, describe, expect, it, vi } from 'vitest';
import { placementIndex, settleCharacterPlacement } from '$lib/contracts/characterPlacement';
import { entities, entityAliases, stories } from '$lib/server/db/schema';
import { planPlacementReconcile, reconcileCharacterPlacement } from './characterPlacementReconcile';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), patchWorldRecord: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./worldRecords', () => ({ patchWorldRecord: mocks.patchWorldRecord }));

// The damage measured on story_belaerys_298ac (2026-12), reduced to one record per case.
const locations = [
	{ id: 'loc_sword_court', name: 'The Sword Court' },
	{ id: 'loc_guards_quay', name: 'The Guard\'s Quay' },
	{ id: 'loc_counting_rooms', name: 'The Belaerys Counting Rooms' },
	{ id: 'loc_red_keep', name: 'The Red Keep' },
	{ id: 'entity_council', name: 'The Red Keep - The Small Council Chamber' },
	{ id: 'entity_river_court', name: 'Volantis - The Qhaedar River-Court' },
	{ id: 'loc_silver_yard', name: 'The Silver Yard' },
	{ id: 'loc_street_of_steel', name: 'The Street of Steel' },
	{ id: 'loc_illyrio', name: 'Magister Illyrio\'s Manse' },
	{ id: 'loc_hall', name: 'The Hall of the Three Thrones' },
	{ id: 'loc_harbor_a', name: 'The Harbor' },
	{ id: 'loc_harbor_b', name: 'The Harbor' },
];
const character = (id: string, name: string, state: Record<string, unknown>, serverVersion = 40) =>
	({ id, storyId: 'story_1', type: 'character', name, status: 'active', state, metadata: {}, serverVersion });
const fixture = () => [
	character('pc_aurion', 'Aurion Belaerys', { isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_guards_quay' }),
	character('npc_nyraea', 'Nyraea Belaerys', { currentLocation: 'The Guard\'s Quay', currentLocationId: 'loc_counting_rooms' }),
	character('npc_varys', 'Varys', { currentLocation: 'The Red Keep - The Small Council Chamber', currentLocationId: 'loc_red_keep' }),
	character('npc_renly', 'Renly Baratheon', { currentLocation: 'The Red Keep - The Small Council Chamber', currentLocationId: 'loc_red_keep' }),
	character('npc_vogar', 'Vogar Qhaedar', { currentLocation: 'Volantis - The Qhaedar River-Court' }),
	character('npc_phoaopha', 'Phoaopha Qhaedar', { currentLocation: 'Volantis - The Qhaedar River-Court' }),
	character('npc_euron', 'Euron Greyjoy', { currentLocation: 'At sea aboard the Silence, in exile from the Iron Islands' }),
	character('npc_jon', 'Jon Arryn', {}),
	character('npc_cersei', 'Cersei Lannister', { currentLocation: 'the Red Keep', currentLocationId: 'loc_red_keep' }),
	character('npc_gendry', 'Gendry', { currentLocation: 'Tobho Mott\'s forge on the Street of Steel', currentLocationId: 'loc_street_of_steel' }),
	character('npc_nyessos', 'Nyessos Vhassar', { currentLocationId: 'loc_hall' }),
	character('npc_marro', 'Marro', { currentLocation: 'The Qhaedar River-Court', currentLocationId: 'loc_silver_yard' }),
	character('npc_daenerys', 'Daenerys Targaryen', { currentLocation: 'Magister Illyrio Mopatis\'s manse in Pentos', currentLocationId: 'loc_illyrio' }),
	character('npc_pilot', 'Harbor Pilot', { currentLocation: 'The Harbor' }),
	character('npc_ghost', 'Old Ghost', { currentLocationId: 'loc_deleted' }),
];
const index = placementIndex(locations);
const repairsOf = (plan: ReturnType<typeof planPlacementReconcile>) => Object.fromEntries(plan.filter(row => row.action === 'repair').map(row => [row.characterId, row.proposedId]));

describe('planPlacementReconcile', () => {
	it('proposes exactly the unambiguous repairs', () => {
		const plan = planPlacementReconcile(fixture(), index, 'loc_sword_court');
		expect(plan).toHaveLength(15);
		expect(repairsOf(plan)).toEqual({
			pc_aurion: 'loc_sword_court',
			npc_nyraea: 'loc_guards_quay',
			npc_varys: 'entity_council',
			npc_renly: 'entity_council',
			npc_vogar: 'entity_river_court',
			npc_phoaopha: 'entity_river_court',
			npc_ghost: null,
		});
	});

	it('reports the current id, the current text, the proposed id and a reason for every character', () => {
		const plan = planPlacementReconcile(fixture(), index, 'loc_sword_court');
		const row = (id: string) => plan.find(item => item.characterId === id)!;
		expect(row('npc_nyraea')).toMatchObject({ name: 'Nyraea Belaerys', currentId: 'loc_counting_rooms', currentText: 'The Guard\'s Quay', proposedId: 'loc_guards_quay', proposedName: 'The Guard\'s Quay', code: 'text-resolved', patch: { currentLocationId: 'loc_guards_quay' }, serverVersion: 40 });
		expect(row('npc_nyraea').reason).toContain('The Belaerys Counting Rooms');
		expect(row('pc_aurion')).toMatchObject({ isPlayer: true, code: 'player-current-location', patch: { currentLocationId: 'loc_sword_court' } });
		expect(row('npc_ghost')).toMatchObject({ action: 'repair', currentId: 'loc_deleted', proposedId: null, patch: { currentLocationId: null } });
		for (const item of plan) expect(item.reason.length).toBeGreaterThan(10);
	});

	it('leaves consistent and unplaced characters alone and sends unverifiable ids to review without changing them', () => {
		const plan = planPlacementReconcile(fixture(), index, 'loc_sword_court');
		const actions = Object.fromEntries(plan.map(row => [row.characterId, row.action]));
		expect(actions).toMatchObject({ npc_cersei: 'none', npc_gendry: 'none', npc_nyessos: 'none', npc_euron: 'none', npc_jon: 'none', npc_marro: 'review', npc_daenerys: 'review', npc_pilot: 'review' });
		expect(plan.find(row => row.characterId === 'npc_marro')).toMatchObject({ currentId: 'loc_silver_yard', proposedId: 'loc_silver_yard', patch: null });
		expect(plan.find(row => row.characterId === 'npc_gendry')).toMatchObject({ proposedId: 'loc_street_of_steel', code: 'id-named-in-text' });
		expect(plan.find(row => row.characterId === 'npc_euron')).toMatchObject({ currentId: null, proposedId: null });
	});

	it('treats nobody as the player when several records carry a player marker, and the named record when the story names one', () => {
		const pair = [
			character('pc_aurion', 'Aurion Belaerys', { isProtagonist: true, currentLocation: 'The Red Keep', currentLocationId: 'loc_red_keep' }),
			character('npc_prompted', 'Envoy', { playerPrompt: 'You are the envoy.', currentLocation: 'The Silver Yard', currentLocationId: 'loc_silver_yard' }),
		];
		const unnamed = planPlacementReconcile(pair, index, 'loc_sword_court');
		expect(unnamed.map(row => [row.isPlayer, row.action, row.proposedId])).toEqual([[false, 'none', 'loc_red_keep'], [false, 'none', 'loc_silver_yard']]);
		const named = planPlacementReconcile(pair, index, 'loc_sword_court', 'pc_aurion');
		expect(named.map(row => [row.isPlayer, row.action, row.proposedId])).toEqual([[true, 'repair', 'loc_sword_court'], [false, 'none', 'loc_silver_yard']]);
	});

	it('rewrites the player\'s text only when it does not already name the story location', () => {
		const [fits] = planPlacementReconcile([character('pc', 'Aurion', { isProtagonist: true, currentLocation: 'the Sword Court, by the gate', currentLocationId: 'loc_red_keep' })], index, 'loc_sword_court');
		expect(fits.patch).toEqual({ currentLocationId: 'loc_sword_court' });
		const [moved] = planPlacementReconcile([character('pc', 'Aurion', { isProtagonist: true, currentLocation: 'The Red Keep', currentLocationId: 'loc_red_keep' })], index, 'loc_sword_court');
		expect(moved.patch).toEqual({ currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' });
	});
});

describe('reconcileCharacterPlacement', () => {
	let rows: ReturnType<typeof fixture>;

	beforeEach(() => {
		rows = fixture();
		const connection = () => {
			let table: unknown;
			const chain = {
				from: (next: unknown) => { table = next; return chain; },
				where: () => chain,
				orderBy: () => chain,
				limit: async () => table === stories ? [{ id: 'story_1', currentLocationId: 'loc_sword_court' }]
					: table === entityAliases ? []
					: table === entities ? [...locations.map(location => ({ ...location, storyId: 'story_1', type: 'location', state: {} })), ...rows] : [],
			};
			return { select: () => chain };
		};
		const tx = connection();
		mocks.getDb.mockReset();
		mocks.getDb.mockReturnValue({ ...connection(), transaction: (callback: (value: typeof tx) => Promise<unknown>) => callback(tx) });
		mocks.patchWorldRecord.mockReset();
		// Stands in for the revision-checked record path, including its placement settling.
		mocks.patchWorldRecord.mockImplementation(async (_storyId: string, _type: string, recordId: string, request: { updates: { state: Record<string, unknown> }; expectedVersion: number }) => {
			const row = rows.find(item => item.id === recordId)!;
			if (request.expectedVersion !== row.serverVersion) throw Object.assign(new Error('This record changed since it was loaded.'), { code: 'REVISION_CONFLICT' });
			row.state = settleCharacterPlacement(row.state, { ...row.state, ...request.updates.state }, index, { text: 'currentLocation' in request.updates.state, id: true });
			row.serverVersion += 1;
			return { storyId: 'story_1', type: 'characters', record: row, patchId: `patch_${recordId}`, serverVersion: row.serverVersion };
		});
	});

	it('is a dry run by default and writes nothing', async () => {
		const result = await reconcileCharacterPlacement('story_1', {});
		expect(mocks.patchWorldRecord).not.toHaveBeenCalled();
		expect(result).toMatchObject({ storyId: 'story_1', applied: false, storyLocationId: 'loc_sword_court', counts: { characters: 15, repair: 7, review: 3, none: 5 }, changed: [] });
		expect(result.characters).toHaveLength(15);
		expect(result.leftAlone.map(row => row.characterId).sort()).toEqual(['npc_daenerys', 'npc_marro', 'npc_pilot']);
	});

	it('applies only the unambiguous repairs through the revision-checked record path', async () => {
		const result = await reconcileCharacterPlacement('story_1', { apply: true });
		expect(result.applied).toBe(true);
		expect(result.changed.map(row => row.characterId).sort()).toEqual(['npc_ghost', 'npc_nyraea', 'npc_phoaopha', 'npc_renly', 'npc_varys', 'npc_vogar', 'pc_aurion']);
		expect(result.leftAlone.map(row => row.characterId).sort()).toEqual(['npc_daenerys', 'npc_marro', 'npc_pilot']);
		expect(mocks.patchWorldRecord).toHaveBeenCalledTimes(7);
		const [storyId, type, recordId, request, actor, transaction] = mocks.patchWorldRecord.mock.calls.find(call => call[2] === 'npc_nyraea')!;
		expect([storyId, type, recordId]).toEqual(['story_1', 'characters', 'npc_nyraea']);
		expect(request).toMatchObject({ updates: { state: { currentLocationId: 'loc_guards_quay' } }, expectedVersion: 40 });
		expect(request.jsonMode).toBeUndefined();
		expect(actor).toMatchObject({ role: 'client' });
		expect(transaction).toBeTruthy();
		expect(rows.find(row => row.id === 'npc_marro')!.state).toEqual({ currentLocation: 'The Qhaedar River-Court', currentLocationId: 'loc_silver_yard' });
		expect(rows.find(row => row.id === 'pc_aurion')!.state).toEqual({ isProtagonist: true, currentLocation: 'The Sword Court', currentLocationId: 'loc_sword_court' });
	});

	it('is idempotent: a second apply changes nothing', async () => {
		await reconcileCharacterPlacement('story_1', { apply: true });
		mocks.patchWorldRecord.mockClear();
		const again = await reconcileCharacterPlacement('story_1', { apply: true });
		expect(mocks.patchWorldRecord).not.toHaveBeenCalled();
		expect(again).toMatchObject({ applied: true, changed: [], counts: { repair: 0, review: 3 } });
	});

	it('rejects unknown or malformed arguments', async () => {
		await expect(reconcileCharacterPlacement('story_1', { apply: 'yes' })).rejects.toThrow();
		await expect(reconcileCharacterPlacement('story_1', { force: true })).rejects.toThrow();
	});
});
