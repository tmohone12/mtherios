import { describe, expect, it } from 'vitest';
import { factionStandingLabel, readFactionStanding, renderFactionStandingLine, shiftFactionStanding } from './factionStanding';

describe('faction standing', () => {
	it('reads only a well-formed saved standing', () => {
		expect(readFactionStanding({ playerStanding: { tier: 1, reason: 'Returned the heirloom.', updatedTurn: 4, updatedAt: null, history: [] } }))
			.toMatchObject({ tier: 1, reason: 'Returned the heirloom.' });
		expect(readFactionStanding({ playerStanding: { tier: 7 } })).toBeNull();
		expect(readFactionStanding(null)).toBeNull();
	});

	it('moves one step per classifier change from neutral and clamps at the ends', () => {
		const first = shiftFactionStanding(null, { delta: -1, reason: 'Sheltered a deserter.', turn: 12, at: 't1', by: 'classifier', entryId: 'entry_1' });
		expect(first).toMatchObject({ tier: -1, reason: 'Sheltered a deserter.', updatedTurn: 12, history: [{ tier: -1, previousTier: null, by: 'classifier', entryId: 'entry_1' }] });
		const second = shiftFactionStanding(first, { delta: -1, reason: 'Struck a guardsman.', turn: 13, at: 't2', by: 'classifier' });
		expect(second?.tier).toBe(-2);
		const third = shiftFactionStanding(second, { delta: -1, reason: 'Again.', turn: 14, at: 't3', by: 'classifier' });
		expect(third?.tier).toBe(-2);
		expect(third?.history).toHaveLength(3);
		expect(shiftFactionStanding(second, { delta: -1, reason: 'Again.', turn: 15, at: 't4', by: 'classifier' })?.history.at(-1)?.turn).toBe(15);
	});

	it('lets the author set a tier outright and reports no change when nothing moves', () => {
		const set = shiftFactionStanding(null, { tier: 2, reason: 'Sworn allies.', turn: 1, at: 't', by: 'author' });
		expect(set).toMatchObject({ tier: 2, history: [{ tier: 2, previousTier: null, by: 'author' }] });
		expect(shiftFactionStanding(set, { tier: 2, reason: 'Sworn allies.', turn: 2, at: 't', by: 'author' })).toBeNull();
		expect(factionStandingLabel(2)).toBe('allied');
		expect(renderFactionStandingLine('House Stark', set!)).toBe('House Stark: allied (Sworn allies., turn 1)');
	});

	it('keeps only the newest twelve changes', () => {
		let standing = shiftFactionStanding(null, { tier: 0, reason: 'start', turn: 0, at: 't', by: 'author' });
		for (let turn = 1; turn <= 20; turn += 1) {
			standing = shiftFactionStanding(standing, { delta: turn % 2 ? 1 : -1, reason: `change ${turn}`, turn, at: 't', by: 'classifier' }) ?? standing;
		}
		expect(standing?.history).toHaveLength(12);
		expect(standing?.history[0].turn).toBe(9);
	});
});
