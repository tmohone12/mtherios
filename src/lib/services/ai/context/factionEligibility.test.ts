import { describe, expect, it } from 'vitest';
import { canonicalFactionIdentity, isWorldSimEligibleFaction } from './factionEligibility';

describe('faction world-simulation eligibility', () => {
	it('keeps imported scratch-lore factions searchable but out of world simulation until explicitly promoted', () => {
		const scratchFaction = {
			id: 'veil_scratch_faction_house_x',
			entityId: 'scratch_entity',
			metadata: { scratchSeed: true, veilFoundationImport: true },
			status: 'active',
		};
		const scratchEntity = {
			id: 'scratch_entity',
			status: 'active',
			state: {},
			metadata: { scratchSeed: true },
		};
		const entityById = new Map([['scratch_entity', scratchEntity]]);
		expect(isWorldSimEligibleFaction(scratchFaction, entityById.get(scratchFaction.entityId))).toBe(false);
		const promoted = {
			...scratchFaction,
			metadata: {
				...scratchFaction.metadata,
				currentStoryEvidence: true,
				worldSimEnabled: true,
				worldSimPromoted: true,
				factionType: 'feudal_house',
			},
		};
		expect(isWorldSimEligibleFaction(promoted, entityById.get(scratchFaction.entityId))).toBe(true);
	});

	it('keeps role and culture tag factions passive until an explicit promotion', () => {
		const generated = {
			id: 'faction_tag_story_valyrian',
			status: 'active',
			metadata: {
				sourceType: 'character_faction_tag',
				currentStoryEvidence: true,
				worldSimEnabled: true,
				factionType: 'culture',
			},
		};
		expect(isWorldSimEligibleFaction(generated)).toBe(false);
		expect(isWorldSimEligibleFaction({ id: 'faction_tag_story_old_blood', metadata: { worldSimEnabled: true } })).toBe(false);
		expect(isWorldSimEligibleFaction({
			...generated,
			metadata: { ...generated.metadata, worldSimPromoted: true },
		})).toBe(true);
	});

	it('resolves linked and merged faction rows to one canonical simulation identity', () => {
		expect(canonicalFactionIdentity({
			id: 'faction_tag_house_belaerys',
			metadata: { canonicalFactionId: 'faction_house_belaerys' },
		})).toBe('faction_house_belaerys');
		expect(canonicalFactionIdentity({
			id: 'faction_alias',
			metadata: {},
		}, {
			state: { linkedFactionId: 'faction_house_belaerys' },
		})).toBe('faction_house_belaerys');
	});
});
