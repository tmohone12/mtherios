import { describe, expect, it } from 'vitest';
import type { Character } from '$lib/types';
import { dispositionNote, relationshipBadge } from './relationshipBadge';

const PROSE = 'Wary but quietly grateful after the ambush at the ford; she still suspects Aurion of carrying the stolen seal and watches every exchange with House Belaerys envoys for proof of it.';

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 's', branchId: null, name: 'Khai-Mora', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: {}, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

describe('relationship badge', () => {
	it('is You for the player and Party for a party member', () => {
		expect(relationshipBadge(character({ relationship: 'self' }))).toBe('You');
		expect(relationshipBadge(character({ metadata: { partyMember: true, currentDisposition: PROSE } }))).toBe('Party');
	});

	it('keeps a short relationship word as a capitalised badge', () => {
		expect(relationshipBadge(character({ relationship: 'rival' }))).toBe('Rival');
		expect(relationshipBadge(character({ relationship: 'neutral', metadata: { currentDisposition: 'wary ally' } }))).toBe('Wary ally');
	});

	it('never turns prose into a badge, so a 174-character disposition cannot crush the name', () => {
		expect(PROSE.length).toBeGreaterThanOrEqual(170);
		// The store copies currentDisposition into relationship too, so both carry the prose.
		const flooded = character({ relationship: PROSE, metadata: { currentDisposition: PROSE } });
		expect(relationshipBadge(flooded)).toBeNull();
		expect(dispositionNote(flooded)).toBe(PROSE);
	});

	it('falls back to a short relationship when only the disposition is prose', () => {
		const mixed = character({ relationship: 'ally', metadata: { currentDisposition: PROSE } });
		expect(relationshipBadge(mixed)).toBe('Ally');
		expect(dispositionNote(mixed)).toBe(PROSE);
	});

	it('has no note when the disposition is already the badge', () => {
		expect(dispositionNote(character({ relationship: 'rival', metadata: { currentDisposition: 'rival' } }))).toBe('');
		expect(dispositionNote(character({ relationship: 'self', metadata: { currentDisposition: PROSE } }))).toBe(PROSE);
	});
});
