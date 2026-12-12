import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Character, Story } from '$lib/types';
import { normalizePlayerSheet } from '$lib/utils/playerSheet';

const mocks = vi.hoisted(() => ({ saveCanonicalCharacter: vi.fn() }));
vi.mock('$lib/services/canonicalWrites', async importOriginal => ({
	...await importOriginal<typeof import('$lib/services/canonicalWrites')>(),
	saveCanonicalCharacter: mocks.saveCanonicalCharacter,
}));
import { story } from './story.svelte';

const player: Character = {
	id: 'player', storyId: 'story', branchId: null, name: 'Aurion', description: 'An exiled prince.',
	traits: ['patient'], relationship: 'self', status: 'active', metadata: {}, visualDescriptors: {}, portrait: null,
};

describe('protagonist saves', () => {
	beforeEach(() => {
		story.clear();
		story.currentStory = { id: 'story', serverStoryId: 'server_story', serverVersion: 1 } as Story;
		mocks.saveCanonicalCharacter.mockImplementation(async (character: Character) => ({
			character, serverVersion: 2, entry: { id: character.id, type: 'character', name: character.name, state: {} },
		}));
	});
	afterEach(() => { story.clear(); vi.restoreAllMocks(); vi.clearAllMocks(); });

	it('preserves description when saving only stats', async () => {
		story.characters = [{ ...player }];
		await story.saveProtagonist({ name: player.name, playerSheet: normalizePlayerSheet({ abilities: { str: 16 } }) });
		expect(story.protagonist?.description).toBe(player.description);
		expect(story.protagonist?.metadata?.playerSheet).toMatchObject({ abilities: { str: 16 } });
	});

	it('saves and clears player capabilities without changing biography or numeric scores', async () => {
		const playerSheet = normalizePlayerSheet({ abilities: { cha: 16 } });
		story.characters = [{ ...player, metadata: { playerSheet } }];
		for (const playerCapabilities of [{ skills: [{ name: 'Swordsmanship', level: 'master' as const, note: '' }], abilities: ['Keen senses'], buffs: ['Cold ward until dawn'], limits: [] }, { skills: [], abilities: [], buffs: [], limits: [] }]) {
			await story.saveProtagonist({ name: player.name, playerCapabilities });
			expect(story.protagonist?.description).toBe(player.description);
			expect(story.protagonist?.metadata).toMatchObject({ playerSheet, playerCapabilities });
		}
		const projection = story as unknown as { serverEntityToCharacter(value: Record<string, unknown>): Character };
		const reloaded = projection.serverEntityToCharacter({ id: player.id, name: player.name, type: 'character', state: { relationship: 'self', playerCapabilities: { abilities: [], buffs: [] } }, metadata: { originalMetadata: { playerCapabilities: { abilities: ['Old ability'], buffs: ['Expired ward'] } } } });
		expect(reloaded.metadata?.playerCapabilities).toEqual({ skills: [], abilities: [], buffs: [], limits: [] });
	});

	it.each([
		{ state: { relationship: { status: 'self', level: 100 }, currentDisposition: 'focused on the letter' }, metadata: {} },
		{ state: { relationship: { status: 'player_character' }, currentDisposition: 'grieving' }, metadata: {} },
		{ state: { currentDisposition: 'focused' }, metadata: { playerCharacter: true } },
	])('keeps the player identifiable when their disposition changes %#', row => {
		const projection = story as unknown as { serverEntityToCharacter(value: Record<string, unknown>): Character };
		story.characters = [projection.serverEntityToCharacter({ id: player.id, name: player.name, type: 'character', status: 'active', ...row })];
		expect(story.protagonist?.id).toBe(player.id);
		expect(story.protagonist?.metadata?.currentDisposition).toBe(row.state.currentDisposition);
	});

	it('preserves newly saved traits when creation also saves stats', async () => {
		vi.spyOn(story, 'addCharacter').mockImplementation(async () => {
			const created = { ...player, traits: [] };
			story.characters = [created];
			return created;
		});
		await story.saveProtagonist({ name: player.name, traits: ['resolute'], playerSheet: normalizePlayerSheet(null) });
		expect(story.protagonist?.traits).toEqual(['resolute']);
		expect(story.protagonist?.metadata?.playerSheet).toBeDefined();
	});
});

describe('Remove presence', () => {
	beforeEach(() => {
		story.clear();
		story.currentStory = { id: 'story', serverStoryId: 'server_story', serverVersion: 1 } as Story;
		mocks.saveCanonicalCharacter.mockImplementation(async (character: Character) => ({
			character, serverVersion: 2, entry: { id: character.id, type: 'character', name: character.name, state: {} },
		}));
	});
	afterEach(() => { story.clear(); vi.clearAllMocks(); });

	it('takes the character off the map, cast list and dossier at once, without waiting for a projection refresh', async () => {
		const mira: Character = { ...player, id: 'npc_mira', name: 'Mira', relationship: 'ally', metadata: { currentLocation: 'Black Quay', currentLocationId: 'loc_quay' } };
		story.characters = [mira];
		story.campaignProjection = { entities: [
			{ id: 'npc_mira', type: 'character', name: 'Mira', state: { currentLocation: 'Black Quay', currentLocationId: 'loc_quay', lastSeenLocation: 'Black Quay', isPresent: true, present: true, mood: 'tired' } },
			{ id: 'npc_other', type: 'character', name: 'Other', state: { currentLocation: 'Black Quay' } },
		] } as unknown as NonNullable<typeof story.campaignProjection>;
		await story.clearPresence('npc_mira');
		const entities = story.campaignProjection!.entities as Array<{ id: string; state: Record<string, unknown> }>;
		expect(entities[0].state).toEqual({ mood: 'tired', isPresent: false });
		expect(entities[1].state).toEqual({ currentLocation: 'Black Quay' });
		// One write: the save carries the whole clear; no second presence write that can fail on its own.
		expect(mocks.saveCanonicalCharacter).toHaveBeenCalledTimes(1);
		expect(mocks.saveCanonicalCharacter.mock.calls[0][0].metadata).toMatchObject({ currentLocation: null, currentLocationId: null });
	});
});

