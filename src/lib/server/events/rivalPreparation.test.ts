import { describe, expect, it } from 'vitest';
import { ineligibleLifeStatus, mayParticipate, rivalCommand } from './rivalPreparation';

const enroll = { action: 'enroll', entityId: 'ren', goal: 'Win', plan: 'Train', awayId: 'range' };
describe('reviewed rival preparation', () => {
	it('accepts exact review, not supplied authority, elapsed time or generation', () => {
		expect(rivalCommand.parse(enroll)).toEqual(enroll);
		for (const extra of [{ reviewed: true }, { minutes: 1 }, { generation: 'old' }, { goal: ' ' }, { branch: 'side' }, { ready: true }]) {
			expect(rivalCommand.safeParse({ ...enroll, ...extra }).success).toBe(false);
		}
	});
	it('withholds ambiguous mentions including remote aliases without granting presence', () => {
		const row = { name: 'Ren Vale', aliases: ['Ranger'], state: { aliases: ['Bowman'], present: false }, metadata: { localAliases: ['Scout'] },
			entity_id: 'ren', away_id: 'range', scene: 'hall', generation: 'a' };
		for (const name of ['Ren', 'Vale', 'Ranger', 'Bowman', 'Scout']) expect(mayParticipate(row, `${name} replies on the radio.`)).toBe(true);
		expect(mayParticipate(row, 'A different visitor waits.')).toBe(false);
		expect(row.state.present).toBe(false);
	});
	it('treats current and legacy death markers as ineligible despite an active record', () => {
		const state = { status: 'active', present: false };
		expect(ineligibleLifeStatus(state, {})).toBe(false);
		expect(ineligibleLifeStatus(state, { lifeStatus: 'alive' })).toBe(false);
		for (const metadata of [{ lifeStatus: 'dead' }, { lifeStatus: 'deceased' }, { lifeStatus: ' Deceased ' },
			{ originalMetadata: { lifeStatus: 'dead' } }, { originalMetadata: { originalMetadata: { lifeStatus: 'deceased' } } }, { lifeStatus: 'historical' }])
			expect(ineligibleLifeStatus(state, metadata), JSON.stringify(metadata)).toBe(true);
		expect(ineligibleLifeStatus({ ...state, lifeStatus: 'dead' }, { lifeStatus: 'alive' })).toBe(true);
		expect(ineligibleLifeStatus({ ...state, dead: true }, {})).toBe(true);
	});
});
