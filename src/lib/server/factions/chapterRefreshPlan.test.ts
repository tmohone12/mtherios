import { describe, expect, it } from 'vitest';
import { FACTION_DESCRIPTION_LIMIT, chapterFactionPrompt, mergeNamedList, passageBudget, readChapterFactionUpdates, type FactionRefreshCandidate } from './chapterRefreshPlan';

const tully: FactionRefreshCandidate = {
	factionId: 'faction_tully', name: 'House Tully', description: 'The lords of Riverrun, led by the ailing Lord Hoster Tully.', leader: 'Hoster Tully',
	goals: ['Hold the Trident against the lions', 'See Edmure wed'], members: ['Hoster Tully', 'Edmure Tully'], territories: ['Riverrun'],
	holdings: { soldiers: 11000, ships: null, gold: null, goldUnit: null, influence: 'regional' },
};
const company: FactionRefreshCandidate = {
	factionId: 'faction_company', name: 'The Golden Company', description: 'Ten thousand sellswords.', leader: null,
	goals: [], members: [], territories: [], holdings: { soldiers: 10000, ships: null, gold: null, goldUnit: null, influence: null },
};
const passages = 'The raven came at dusk. "Lord Hoster died in his sleep; Edmure is Lord of Riverrun now." Of the eleven thousand who marched, six thousand came home across the Red Fork.';

describe('readChapterFactionUpdates', () => {
	it('keeps a supported update and reads each field against the record', () => {
		const { updates, refused } = readChapterFactionUpdates({ factions: [{
			factionId: 'faction_tully',
			description: 'The lords of Riverrun. Lord Hoster is dead and his son Edmure rules, with six thousand men left after the Red Fork.',
			goalsRetired: [{ goal: 'see edmure wed.', outcome: 'moot' }, { goal: 'Take Casterly Rock', outcome: 'failed' }],
			goalsAdded: ['Hold the Trident against the lions', 'Bury Lord Hoster with honour and keep the river lords together'],
			membersLeft: ['hoster tully', 'Brynden Tully'], membersJoined: ['Edmure Tully', 'Roslin Frey'],
			leader: 'Edmure Tully',
			holdings: { soldiers: { amount: '6,000', note: 'What came home across the Red Fork.' }, ships: 0, influence: 'regional' },
			evidence: ['Lord Hoster died in his sleep;  Edmure is Lord of Riverrun now.', 'a quote that is nowhere'],
		}] }, [tully, company], passages);
		expect(updates).toHaveLength(1);
		expect(updates[0]).toMatchObject({
			factionId: 'faction_tully',
			goalsRetired: [{ goal: 'See Edmure wed', outcome: 'moot' }],
			goalsAdded: ['Bury Lord Hoster with honour and keep the river lords together'],
			membersLeft: ['hoster tully'], membersJoined: ['Roslin Frey'],
			leader: 'Edmure Tully',
			holdings: { soldiers: { amount: 6000, note: 'What came home across the Red Fork.' }, ships: { amount: 0 } },
			evidence: ['Lord Hoster died in his sleep; Edmure is Lord of Riverrun now.'],
		});
		expect(updates[0].description).toContain('Edmure rules');
		expect(updates[0].holdings?.influence).toBeUndefined();
		expect(refused).toEqual(['House Tully: "Take Casterly Rock" is not one of its goals, so it was not retired.']);
	});

	it('drops an update with no quote from the chapter, an unknown faction and a repeat', () => {
		const { updates, refused } = readChapterFactionUpdates({ factions: [
			{ factionId: 'faction_tully', leader: 'Edmure Tully', evidence: ['Edmure was crowned at Harrenhal'] },
			{ factionId: 'faction_made_up', leader: 'Nobody', evidence: ['The raven came at dusk.'] },
			{ factionId: 'faction_company', holdings: { soldiers: 9000 }, evidence: 'The raven came at dusk.' },
			{ factionId: 'faction_company', holdings: { soldiers: 1 }, evidence: ['The raven came at dusk.'] },
		] }, [tully, company], passages);
		expect(updates.map(update => update.factionId)).toEqual(['faction_company']);
		expect(updates[0].holdings).toEqual({ soldiers: { amount: 9000 } });
		expect(refused).toHaveLength(3);
	});

	it('trims a description slightly over 420 characters cleanly, and refuses a runaway essay', () => {
		const slight = `${'House Tully holds Riverrun and the Red Fork under Lord Edmure. '.repeat(6)}Six thousand men came home after the battle, and the river lords now look to him for orders.`;
		expect(slight.length).toBeGreaterThan(FACTION_DESCRIPTION_LIMIT);
		const trimmed = readChapterFactionUpdates({ factions: [{
			factionId: 'faction_tully', description: slight, leader: 'Edmure Tully', evidence: ['Edmure is Lord of Riverrun now.'],
		}] }, [tully], passages);
		expect(trimmed.updates[0].description).toBeDefined();
		expect(trimmed.updates[0].description!.length).toBeLessThanOrEqual(FACTION_DESCRIPTION_LIMIT);
		expect(trimmed.refused).toEqual([]);

		const essay = readChapterFactionUpdates({ factions: [{
			factionId: 'faction_tully', description: 'x'.repeat(561), leader: 'Edmure Tully', evidence: ['Edmure is Lord of Riverrun now.'],
		}] }, [tully], passages);
		expect(essay.updates[0].description).toBeUndefined();
		expect(essay.updates[0].leader).toBe('Edmure Tully');
		expect(essay.refused[0]).toContain('561 characters');
	});

	it('accepts anchored quotes with typography or punctuation differences', () => {
		const { updates, refused } = readChapterFactionUpdates({ factions: [{
			factionId: 'faction_tully',
			leader: 'Edmure Tully',
			evidence: ['“Lord Hoster died in his sleep—Edmure is Lord of Riverrun now.”'],
		}] }, [tully], passages);
		expect(updates).toHaveLength(1);
		expect(updates[0].leader).toBe('Edmure Tully');
		expect(refused).toEqual([]);
	});

	it('returns nothing for an unchanged faction or an unreadable answer', () => {
		expect(readChapterFactionUpdates({ factions: [{ factionId: 'faction_tully', description: tully.description, leader: 'hoster tully', holdings: { soldiers: 11000 }, evidence: ['The raven came at dusk.'] }] }, [tully], passages).updates).toEqual([]);
		expect(readChapterFactionUpdates('no', [tully], passages)).toEqual({ updates: [], refused: [] });
	});
});

describe('helpers', () => {
	it('merges a list by name', () => {
		const label = (value: string) => value === 'loc_1' ? 'Riverrun' : value;
		expect(mergeNamedList(['loc_1', 'Harrenhal'], ['riverrun', 'Seagard'], ['HARRENHAL'], label)).toEqual(['loc_1', 'Seagard']);
	});

	it('shares the passage budget across a long chapter', () => {
		expect(passageBudget(20)).toBe(2600);
		expect(passageBudget(60)).toBe(1500);
		expect(passageBudget(400)).toBe(600);
	});

	it('shows the model the records and the passages', () => {
		const prompt = chapterFactionPrompt({ chapterNumber: 27, chapterTitle: 'The Red Fork', worldTime: 'Day 3', summary: 'Hoster dies.', factionChanges: ['Tully loses its lord'], irreversibleChanges: [], events: [], factions: [tully], passages: [{ id: 'e1', content: passages }] });
		expect(prompt).toContain('"factionId":"faction_tully"');
		expect(prompt).toContain('six thousand came home');
		expect(prompt).toContain('Chapter 27: The Red Fork');
	});
});
