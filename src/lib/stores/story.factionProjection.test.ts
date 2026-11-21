import { describe, expect, it } from 'vitest';
import { enrichFactionEntities } from '$lib/server/engine/projections';
import type { FactionEntryState } from '$lib/types';
import { defaultEntryState } from './story.svelte';

// The server projection's faction state must survive the browser mapper: the Player Factions tab lists only
// entries with `operational`, and both views read pressure, projects and disposition from the mapped state.
describe('projected faction state in the browser store', () => {
	const now = new Date();
	const project = (existingState: Record<string, unknown> = {}) => {
		const rows = enrichFactionEntities({
			entities: [
				{ id: 'entity_tigers', type: 'faction', name: 'Tiger Cloaks', visibility: 'player_known', state: existingState, metadata: {} },
				{ id: 'char_mira', type: 'character', name: 'Mira', visibility: 'player_known' },
			],
			factions: [{
				id: 'faction_tigers', entityId: 'entity_tigers', storyId: 'story_alpha', name: 'Tiger Cloaks', goals: [], resources: {},
				memberEntityIds: [], territoryIds: ['loc_volantis'], pressure: 72, metadata: { leaderEntityId: 'char_mira' }, createdAt: now, updatedAt: now,
			} as any],
			memberships: [{ id: 'm1', factionId: 'faction_tigers', entityId: 'char_mira', role: 'leader', status: 'active', visibility: 'player_known' } as any],
			resources: [{ id: 'r1', factionId: 'faction_tigers', kind: 'soldiers', name: 'Soldiers', amount: 20000, unit: null, status: 'active', visibility: 'player_known', metadata: {} } as any],
			goals: [{ id: 'g1', factionId: 'faction_tigers', goal: 'Hold the Black Wall.', priority: 8, secrecy: 'player_known', status: 'active', metadata: { progress: 40 } } as any],
			projects: [{ id: 'p1', factionId: 'faction_tigers', project: 'Hire river pilots.', progress: 0.65, status: 'active', visibility: 'player_known', dueTurn: 12 } as any],
		});
		const row = rows.find((entity) => entity.id === 'entity_tigers')!;
		return defaultEntryState('faction', row.state as Record<string, unknown>) as FactionEntryState;
	};

	it('keeps the fields the server projection writes', () => {
		const state = project();
		expect(state).toMatchObject({
			type: 'faction',
			canonicalFactionId: 'faction_tigers',
			operational: true,
			pressure: 72,
			disposition: 'aggressive',
			leaderEntityId: 'char_mira',
			leaderName: 'Mira',
			knownMembers: ['char_mira'],
			territory: ['loc_volantis'],
			projects: [{ id: 'p1', project: 'Hire river pilots.', progress: 0.65, status: 'active', dueTurn: 12 }],
		});
		expect(state.goals?.[0]).toMatchObject({ description: 'Hold the Black Wall.', progress: 40 });
		expect(state.holdings?.soldiers?.amount).toBe(20000);
	});

	it('keeps saved GM fields from the entity state and drops values of the wrong shape', () => {
		const state = project({ unresolvedKnownMembers: ['A masked captain'], interFactionRelations: { 'Harbor Watch': -60 }, lastActionChapter: 4 });
		expect(state).toMatchObject({ unresolvedKnownMembers: ['A masked captain'], interFactionRelations: { 'Harbor Watch': -60 }, lastActionChapter: 4 });

		const bare = defaultEntryState('faction', { operational: 'yes', pressure: '55', projects: 'none', disposition: 'furious', interFactionRelations: [] }) as FactionEntryState;
		for (const key of ['operational', 'pressure', 'projects', 'disposition', 'canonicalFactionId', 'unresolvedKnownMembers', 'interFactionRelations', 'lastActionChapter']) expect(bare).not.toHaveProperty(key);
	});
});
