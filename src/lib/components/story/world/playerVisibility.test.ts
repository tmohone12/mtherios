import { describe, expect, it } from 'vitest';
import { entityVisibilityIndex, isPlayerVisible } from './playerVisibility';

describe('player visibility', () => {
	const index = entityVisibilityIndex([
		{ id: 'loc_public', visibility: 'public' },
		{ id: 'loc_gm', visibility: 'gm' },
		{ id: 'faction_secret', visibility: 'secret' },
		{ id: 'npc_known', visibility: 'player_known' },
		{ id: 'no_visibility' },
	]);

	it('indexes projected entity visibility by id', () => {
		expect(index.get('loc_gm')).toBe('gm');
		expect(index.has('no_visibility')).toBe(false);
		expect(entityVisibilityIndex(null).size).toBe(0);
	});

	it('hides gm and secret records from either source', () => {
		expect(isPlayerVisible({ id: 'npc_secret', metadata: { canonicalVisibility: 'secret' } }, index)).toBe(false);
		expect(isPlayerVisible({ id: 'npc_gm', metadata: { canonicalVisibility: 'gm' } }, index)).toBe(false);
		expect(isPlayerVisible({ id: 'loc_gm', metadata: null }, index)).toBe(false);
		expect(isPlayerVisible({ id: 'faction_secret', metadata: {} }, index)).toBe(false);
		// The projection is newer than a stale metadata copy: either one marking it hidden wins.
		expect(isPlayerVisible({ id: 'loc_gm', metadata: { canonicalVisibility: 'public' } }, index)).toBe(false);
	});

	it('shows public and player-known records, and records with no canonical tier (browser-only stories)', () => {
		expect(isPlayerVisible({ id: 'npc_known', metadata: { canonicalVisibility: 'player_known' } }, index)).toBe(true);
		expect(isPlayerVisible({ id: 'loc_public' }, index)).toBe(true);
		expect(isPlayerVisible({ id: 'local_only', metadata: { lastSeenLocation: 'Dock' } }, index)).toBe(true);
	});
});
