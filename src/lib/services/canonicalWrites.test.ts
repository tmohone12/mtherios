import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Arc, Character } from '$lib/types';

const mocks = vi.hoisted(() => ({
	database: {
		getStory: vi.fn(),
		getLorebookEntry: vi.fn(),
		getArcs: vi.fn(),
		putLorebookEntry: vi.fn(),
		putCharacter: vi.fn(),
		updateStory: vi.fn(),
		deleteLorebookEntry: vi.fn(),
		deleteArc: vi.fn(),
		deleteChapter: vi.fn(),
		createConversationMemory: vi.fn(),
		bulkPutFactionActions: vi.fn(),
		bulkPutRumors: vi.fn(),
		putArc: vi.fn(),
		putChapter: vi.fn(),
		putSaga: vi.fn(),
		putItem: vi.fn(),
		putLocation: vi.fn(),
		putWorldEvent: vi.fn(),
		updateLorebookEntry: vi.fn(),
	},
	serverStories: {
		createBackendLorebookEntry: vi.fn(),
		upsertBackendLorebookEntry: vi.fn(),
		deleteBackendLorebookEntry: vi.fn(),
		createBackendArc: vi.fn(),
		createBackendChapter: vi.fn(),
		createBackendSaga: vi.fn(),
		deleteBackendArc: vi.fn(),
		deleteBackendChapter: vi.fn(),
		upsertBackendArc: vi.fn(),
		upsertBackendChapter: vi.fn(),
		upsertBackendSaga: vi.fn(),
	},
}));

vi.mock('$lib/services/database', () => mocks.database);
vi.mock('$lib/services/serverStories', () => mocks.serverStories);

import { deleteCanonicalChapter, saveCanonicalCharacter } from './canonicalWrites';

describe('canonical character writes', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.database.getStory.mockResolvedValue({
			id: 'local-story-1',
			serverStoryId: 'server-story-1',
		});
		mocks.database.getLorebookEntry.mockResolvedValue(null);
		mocks.database.getArcs.mockResolvedValue([]);
		mocks.database.putLorebookEntry.mockResolvedValue(undefined);
		mocks.database.putCharacter.mockResolvedValue(undefined);
		mocks.database.updateStory.mockResolvedValue(undefined);
		mocks.database.putArc.mockResolvedValue(undefined);
		mocks.database.deleteChapter.mockResolvedValue(undefined);
		mocks.serverStories.createBackendLorebookEntry.mockResolvedValue({
			serverVersion: 42,
			entity: { id: 'char_mira', type: 'character', name: 'Mira of the Harbor' },
			resolvedCharacterReferences: [
				{ proposalId: 'proposal_ser_olyvar', name: 'Ser Olyvar', entityId: 'char_mira' },
			],
		});
		mocks.serverStories.upsertBackendLorebookEntry.mockResolvedValue({ serverVersion: 43 });
		mocks.serverStories.deleteBackendChapter.mockResolvedValue({
			storyId: 'server-story-1',
			serverVersion: 44,
			chapterId: 'chapter-1',
			deleted: true,
			unwrappedArcIds: [],
			unwrappedArcs: [],
		});
	});

	it.each(['ally', 'self'])('preserves explicit character control fields for %s', async relationship => {
		const character = {
			id: 'char_mira',
			storyId: 'local-story-1',
			branchId: null,
			name: 'Mira of the Harbor',
			description: 'A harbor fixer with an eye for debt and silence.',
			traits: ['watchful', 'pragmatic'],
			relationship,
			status: 'active',
			metadata: {
				currentDisposition: 'focused on the letter',
				playerSheet: { abilities: { str: 16 }, armorClass: 15, hitPoints: { current: 7, max: 12 } },
				appearance: 'Salt-stiff cloak, copper rings, narrow scar over one brow.',
				voice: 'Low, amused, never rushed.',
				mannerisms: ['taps coin twice before lying'],
				personalityDescriptors: ['patient', 'transactional'],
				lastSeenLocation: 'Black Quay',
				factionName: 'Harbor Compact',
				partyMember: true,
				partyRole: 'Face',
				rank: 'Broker',
				role: 'Informant',
				visibilityNote: 'Player-known contact; her patron remains secret.',
			},
			visualDescriptors: {
				distinguishing: 'Salt-stiff cloak, copper rings, narrow scar over one brow.',
			},
			portrait: null,
		} satisfies Character;

		const result = await saveCanonicalCharacter(character, 'create');

		expect(result.serverVersion).toBe(42);
		expect(result.resolvedCharacterReferences).toEqual([
			{ proposalId: 'proposal_ser_olyvar', name: 'Ser Olyvar', entityId: 'char_mira' },
		]);
		expect(result.entry).toMatchObject({
			id: 'char_mira',
			type: 'character',
			name: 'Mira of the Harbor',
			state: {
				type: 'character',
				relationship: { status: relationship === 'self' ? 'self' : 'focused on the letter' },
				currentDisposition: 'focused on the letter',
				playerSheet: { abilities: { str: 16 }, armorClass: 15, hitPoints: { current: 7, max: 12 } },
				appearance: 'Salt-stiff cloak, copper rings, narrow scar over one brow.',
				voice: 'Low, amused, never rushed.',
				mannerisms: ['taps coin twice before lying'],
				personalityDescriptors: ['patient', 'transactional'],
				lastSeenLocation: 'Black Quay',
				factionName: 'Harbor Compact',
				partyMember: true,
				partyRole: 'Face',
				rank: 'Broker',
				role: 'Informant',
				visibilityNote: 'Player-known contact; her patron remains secret.',
			},
		});
		expect(mocks.serverStories.createBackendLorebookEntry).toHaveBeenCalledWith('server-story-1', result.entry);
		expect(mocks.database.putLorebookEntry).toHaveBeenCalledWith(result.entry);
		expect(mocks.database.putCharacter).toHaveBeenCalledWith(character);
	});

	it.each([false, true])('clears a saved party role when membership is %s and the role is explicitly cleared', async partyMember => {
		mocks.database.getLorebookEntry.mockResolvedValue({
			id: 'char_mira', type: 'character', state: { type: 'character', partyMember: true, partyRole: 'Scout' },
		});
		const character = {
			id: 'char_mira', storyId: 'local-story-1', branchId: null, name: 'Mira', description: 'A scout.',
			traits: [], relationship: 'ally', status: 'active', visualDescriptors: {}, portrait: null,
			metadata: { partyMember, partyRole: null },
		} satisfies Character;
		const result = await saveCanonicalCharacter(character);
		expect(result.entry.state).toMatchObject({ partyMember, partyRole: null });
		expect(mocks.serverStories.upsertBackendLorebookEntry).toHaveBeenCalledWith('server-story-1', expect.objectContaining({ state: expect.objectContaining({ partyMember, partyRole: null }) }));
	});

	it('preserves existing capabilities on unrelated edits and commits explicit clears', async () => {
		const capabilities = { skills: [], abilities: ['Keen senses'], buffs: ['Cold ward until dawn'], limits: [] };
		mocks.database.getLorebookEntry.mockResolvedValue({ id: 'char_mira', type: 'character', state: { type: 'character', playerCapabilities: capabilities } });
		const character = { id: 'char_mira', storyId: 'local-story-1', branchId: null, name: 'Mira', description: 'A scout.', traits: [], relationship: 'self', status: 'active', visualDescriptors: {}, portrait: null, metadata: {} } satisfies Character;
		expect((await saveCanonicalCharacter(character)).entry.state).toMatchObject({ playerCapabilities: capabilities });
		const cleared = { skills: [], abilities: [], buffs: [], limits: [] };
		await saveCanonicalCharacter({ ...character, metadata: { playerCapabilities: cleared } });
		expect(mocks.serverStories.upsertBackendLorebookEntry).toHaveBeenLastCalledWith('server-story-1', expect.objectContaining({ state: expect.objectContaining({ playerCapabilities: cleared }) }));
	});

	it('tells the server which fields an edit changed, so a stale local copy cannot revert newer turn state', async () => {
		const character = { id: 'char_mira', storyId: 'local-story-1', branchId: null, name: 'Mira', description: 'A scout.', traits: ['quiet'], relationship: 'ally', status: 'active', visualDescriptors: {}, portrait: null,
			metadata: { lastSeenLocation: 'Black Quay' } } satisfies Character;
		const local = { ...(await saveCanonicalCharacter(character, 'create')).entry, id: 'char_mira', name: 'Mira' };
		mocks.database.getLorebookEntry.mockResolvedValue(local);
		await saveCanonicalCharacter({ ...character, traits: ['quiet', 'cunning'] });
		expect(mocks.serverStories.upsertBackendLorebookEntry).toHaveBeenLastCalledWith('server-story-1', expect.objectContaining({
			metadata: expect.objectContaining({ manualEdit: { fields: [], stateKeys: ['traits'] } }) }));
		await saveCanonicalCharacter({ ...character, name: 'Mira Vance', description: 'A veteran scout.' });
		expect(mocks.serverStories.upsertBackendLorebookEntry).toHaveBeenLastCalledWith('server-story-1', expect.objectContaining({
			metadata: expect.objectContaining({ manualEdit: expect.objectContaining({ fields: ['name', 'description'] }) }) }));
	});

	it('clears the whole placement when presence is removed, so the map and cast list stop showing the character there', async () => {
		const character = { id: 'char_mira', storyId: 'local-story-1', branchId: null, name: 'Mira', description: 'A scout.', traits: [], relationship: 'ally', status: 'active', visualDescriptors: {}, portrait: null,
			metadata: {} } satisfies Character;
		mocks.database.getLorebookEntry.mockResolvedValue({ id: 'char_mira', type: 'character', name: 'Mira', state: { type: 'character', currentLocation: 'Black Quay', currentLocationId: 'loc_quay', lastSeenLocation: 'Black Quay' } });
		const result = await saveCanonicalCharacter({ ...character, metadata: { currentLocation: null, currentLocationId: null } });
		expect(result.entry.state).not.toHaveProperty('currentLocation');
		expect(result.entry.state).not.toHaveProperty('currentLocationId');
		const sent = mocks.serverStories.upsertBackendLorebookEntry.mock.lastCall?.[1] as { metadata: { manualEdit: { stateKeys: string[] } } };
		expect(sent.metadata.manualEdit.stateKeys).toEqual(expect.arrayContaining(['currentLocation', 'currentLocationId']));
		// An unrelated edit keeps the placement.
		await saveCanonicalCharacter({ ...character, traits: ['quiet'] });
		const kept = mocks.serverStories.upsertBackendLorebookEntry.mock.lastCall?.[1] as { state: Record<string, unknown> };
		expect(kept.state).toMatchObject({ currentLocation: 'Black Quay', currentLocationId: 'loc_quay' });
	});

	it('clears placement on the server even when the local copy never had it (a turn moved the character since)', async () => {
		const character = { id: 'char_mira', storyId: 'local-story-1', branchId: null, name: 'Mira', description: 'A scout.', traits: [], relationship: 'ally', status: 'active', visualDescriptors: {}, portrait: null,
			metadata: { currentLocation: null, currentLocationId: null } } satisfies Character;
		mocks.database.getLorebookEntry.mockResolvedValue({ id: 'char_mira', type: 'character', name: 'Mira', state: { type: 'character', isPresent: true } });
		const result = await saveCanonicalCharacter(character);
		expect(result.entry.state).toMatchObject({ isPresent: false });
		for (const key of ['currentLocation', 'currentLocationId', 'lastSeenLocation', 'present']) expect(result.entry.state).not.toHaveProperty(key);
		const sent = mocks.serverStories.upsertBackendLorebookEntry.mock.lastCall?.[1] as { metadata: { manualEdit: { stateKeys: string[] } } };
		expect(sent.metadata.manualEdit.stateKeys).toEqual(expect.arrayContaining(['currentLocation', 'currentLocationId', 'lastSeenLocation', 'present', 'isPresent']));
	});

	it('adopts the backend-resolved character id before updating local canon projections', async () => {
		mocks.serverStories.createBackendLorebookEntry.mockResolvedValueOnce({
			serverVersion: 45,
			entity: { id: 'char_existing_mira', type: 'character', name: 'Mira of the Harbor' },
		});
		const duplicateDraft = {
			id: 'char_duplicate_draft',
			storyId: 'local-story-1',
			branchId: null,
			name: 'Mira of the Harbor',
			description: 'A second manual entry for the same harbor fixer.',
			traits: [],
			relationship: 'ally',
			status: 'active',
			metadata: null,
			visualDescriptors: {},
			portrait: null,
		} satisfies Character;

		const result = await saveCanonicalCharacter(duplicateDraft, 'create');

		expect(result.entry.id).toBe('char_existing_mira');
		expect(mocks.database.putLorebookEntry).toHaveBeenCalledWith(expect.objectContaining({
			id: 'char_existing_mira',
			name: 'Mira of the Harbor',
			type: 'character',
		}));
		expect(mocks.database.putCharacter).toHaveBeenCalledWith(expect.objectContaining({
			id: 'char_existing_mira',
			name: 'Mira of the Harbor',
		}));
		expect(mocks.database.putCharacter).not.toHaveBeenCalledWith(expect.objectContaining({
			id: 'char_duplicate_draft',
		}));
	});

	it('deletes chapters through the backend and unwraps local arcs that referenced them', async () => {
		const arcWithChapter = {
			id: 'arc-1',
			storyId: 'local-story-1',
			arcNumber: 1,
			title: 'Harbor Trouble',
			summary: 'The harbor thread tightens.',
			keyPlotPoints: [],
			characterArcs: [],
			unresolvedThreads: [],
			threadIds: [],
			resolvedThreadIds: [],
			emotionalProgression: 'uneasy',
			chapterIds: ['chapter-1', 'chapter-2'],
			chapterRange: '1-2',
			branchId: null,
			createdAt: 1,
		} satisfies Arc;
		const unrelatedArc = {
			...arcWithChapter,
			id: 'arc-2',
			arcNumber: 2,
			title: 'Market Ashes',
			chapterIds: ['chapter-3'],
			chapterRange: '3',
		} satisfies Arc;
		mocks.database.getArcs.mockResolvedValueOnce([arcWithChapter, unrelatedArc]);
		mocks.serverStories.deleteBackendChapter.mockResolvedValueOnce({
			storyId: 'server-story-1',
			serverVersion: 46,
			chapterId: 'chapter-1',
			deleted: true,
			unwrappedArcIds: ['arc-1'],
			unwrappedArcs: [{ id: 'arc-1', chapterIds: ['chapter-2'] }],
		});

		await expect(deleteCanonicalChapter('local-story-1', 'chapter-1')).resolves.toBe(46);

		expect(mocks.serverStories.deleteBackendChapter).toHaveBeenCalledWith('server-story-1', 'chapter-1');
		expect(mocks.database.deleteChapter).toHaveBeenCalledWith('chapter-1');
		expect(mocks.database.getArcs).toHaveBeenCalledWith('local-story-1');
		expect(mocks.database.putArc).toHaveBeenCalledTimes(1);
		expect(mocks.database.putArc).toHaveBeenCalledWith({
			...arcWithChapter,
			chapterIds: ['chapter-2'],
		});
	});
});
