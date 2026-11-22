import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { factionLoreEntry, GM_WORLD_UPDATE_FIELDS, readGmWorldUpdateArgs } from './gmLed';
import { buildStateExtractionResponseSchema } from './orchestrator';
import { mergeFactionList } from './patchValidator';

describe('factions in the GameMaster\'s update', () => {
	it('tells the GameMaster about the factions list and keeps factions out of lore entries', () => {
		const fields = new Map(GM_WORLD_UPDATE_FIELDS);
		expect(fields.get('factions')).toContain('territory_lost');
		expect(fields.get('factions')).toContain('never guess a number');
		expect(fields.get('lorebook_entries')).toContain('type is concept or event');
	});

	it('carries a faction change into the update contract', () => {
		const args = readGmWorldUpdateArgs({
			factions: [{ name: 'House Maegyr', disposition: 'Aggressive', strength: { soldiers: 4200, ships: null, morale: 'high' },
				members_joined: 'Egon Dalt', members_left: ['Ser Dalton Hollard'], territory_gained: ['the Marine Courtyard'], territory_lost: ['the Long Bridge'],
				goals: ['Hold the harbour', { description: 'Break the Tigers', priority: 8, type: 'military' }], projects: [{ project: 'Raise a new company', status: 'active', progress: 20 }] },
				{ disposition: 'neutral' }],
			lorebook_entries: [{ name: 'The Black Walls', type: 'concept', description: 'The inner city.' }],
		});
		expect(args.ignored).toEqual([]);
		const parsed = worldStateUpdateSchema.parse(args.update);
		expect(parsed.lorebook_entries.map(entry => [entry.name, entry.type])).toEqual([['The Black Walls', 'concept'], ['House Maegyr', 'faction']]);
		const faction = parsed.lorebook_entries[1];
		expect(faction).toMatchObject({ description: '', faction_disposition: 'aggressive', faction_strength: { soldiers: 4200 },
			known_members: ['Egon Dalt'], members_left: ['Ser Dalton Hollard'], territory: ['the Marine Courtyard'], territory_lost: ['the Long Bridge'] });
		expect(faction.faction_strength).not.toHaveProperty('morale');
		expect(faction.faction_goals.map(goal => goal.description)).toEqual(['Hold the harbour', 'Break the Tigers']);
		expect(faction.faction_projects[0]).toMatchObject({ project: 'Raise a new company', status: 'active', progress: 20 });
	});

	it('leaves out a word the contract does not know instead of losing the faction', () => {
		expect(factionLoreEntry({ name: ' The Golden Company ', disposition: 'wary' })).toMatchObject({ name: 'The Golden Company', type: 'faction' });
		expect(factionLoreEntry({ name: 'The Golden Company', disposition: 'wary' })).not.toHaveProperty('faction_disposition');
		expect(factionLoreEntry({ description: 'nameless' })).toBeNull();
	});

	it('does not show the Classifier the lists only the GameMaster writes', () => {
		const text = JSON.stringify(buildStateExtractionResponseSchema());
		expect(text).toContain('known_members');
		expect(text).not.toContain('members_left');
		expect(text).not.toContain('territory_lost');
	});

	it('adds what a turn names to a faction\'s list and removes only what it says was lost', () => {
		expect(mergeFactionList(['char_a', 'char_b'], ['char_c', 'char_a'], ['char_b'])).toEqual(['char_a', 'char_c']);
		expect(mergeFactionList(['char_a'], [], [])).toEqual(['char_a']);
		const names: Record<string, string> = { loc_1: 'The Long Bridge' };
		const label = (value: string) => names[value] ?? value;
		expect(mergeFactionList(['loc_1', 'Old Volantis'], ['the long bridge', 'The Harbour'], [], label)).toEqual(['loc_1', 'Old Volantis', 'The Harbour']);
		expect(mergeFactionList(['loc_1', 'Old Volantis'], [], ['The Long Bridge'], label)).toEqual(['Old Volantis']);
	});
});
