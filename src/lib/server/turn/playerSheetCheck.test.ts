import { describe, expect, it } from 'vitest';
import { playerCapabilityLines, readPlayerCapabilities, skillForCheck, skillModifier } from '$lib/contracts/playerCapabilities';
import { checkActorForTurn } from './orchestrator';

const sheet = readPlayerCapabilities({
	skills: [
		{ name: 'Swordsmanship', level: 'legendary', note: 'Undefeated in single combat' },
		{ name: 'Dragonriding', level: 'master' },
	],
	abilities: ['Fire does not burn him'],
	limits: ['Numbers and poison can still kill him'],
});

describe('player sheet for the Decisions model', () => {
	it('keeps older saves that only had abilities and buffs', () => {
		expect(readPlayerCapabilities({ abilities: ['Keen senses'], buffs: [] })).toEqual({ skills: [], abilities: ['Keen senses'], buffs: [], limits: [] });
	});

	it('renders labelled lines and matches a check to a skill', () => {
		expect(playerCapabilityLines(sheet).join('\n')).toContain('- Swordsmanship (Legendary): Undefeated in single combat');
		expect(playerCapabilityLines(sheet).join('\n')).toContain('[Limits]:\n- Numbers and poison can still kill him');
		expect(skillForCheck(sheet, 'swordsmanship')?.level).toBe('legendary');
		expect(skillForCheck(sheet, 'Dragon')?.name).toBe('Dragonriding');
		expect(skillForCheck(sheet, 'Stealth')).toBeNull();
		expect(skillModifier(sheet.skills[0])).toBe(11);
	});

	it('gives the judge the sheet and conditions ahead of the bio, and the skill level as the d20 fallback', () => {
		const ctx = { entities: [{
			id: 'aegon', storyId: 's', type: 'character', name: 'Aegon', description: 'Rhaegar\'s son.', status: 'active', visibility: 'player_known',
			state: { relationship: 'self', isProtagonist: true, playerCapabilities: sheet, conditions: [{ name: 'cut hand', severity: 'minor' }] }, metadata: {},
		}] } as never;
		const actor = checkActorForTurn(ctx, 'Swordsmanship');
		expect(actor.record.indexOf('[Skills]')).toBeLessThan(actor.record.indexOf('Rhaegar'));
		expect(actor.record).toContain('[Conditions]:\n- cut hand (minor)');
		expect(actor.modifier).toBe(11);
		expect(checkActorForTurn(ctx, 'Stealth').modifier).toBeNull();
	});
});
