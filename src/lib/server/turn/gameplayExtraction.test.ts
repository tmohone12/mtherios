import { describe, expect, it } from 'vitest';
import { parseStateExtractionResult } from './worldUpdate';
import { unsettledStateNotice } from './orchestrator';
import { keepEffectOwnedState } from '$lib/server/memory/canonical';
import { isDatabaseError } from './gameplayEffects';
import { projectItemState } from '$lib/utils/itemProjection';


describe('gameplay extraction', () => {
	it('keeps the parts of an answer that are valid and reports a nested HP value', () => {
		const parsed = parseStateExtractionResult(JSON.stringify({ update: { characters: [{ name: 'Mira', hp: 11, presentation: 'bloodied' }],
			effects: [{ op: 'resource_delta', target: 'Mira', resource: 'hp', delta: -7, source: { quote: 'The arrow strikes Mira for 7 damage.' } }] }, dueEventFeedback: [] }));
		expect(parsed.update.characters[0]).not.toHaveProperty('hp');
		expect(parsed.update.effects).toHaveLength(1);
		expect(parsed.warnings).toEqual([expect.stringContaining('characters[0].hp')]);
		expect(parsed.operationCount).toBe(2);
	});

	it('tells the GM and player when an earlier turn\'s state is pending or failed', () => {
		expect(unsettledStateNotice([])).toBeNull();
		expect(unsettledStateNotice([{ status: 'failed', lastError: 'Provider returned 402' }, { status: 'queued', lastError: null }]))
			.toBe('State from 1 recent turn(s) could not be saved (Provider returned 402). State from 1 recent turn(s) is still being saved. HP, conditions and items may not include those turns yet.');
	});
});

describe('effect-owned state and the browser', () => {
	const current = { mechanicsRevision: 3, conditions: [{ id: 'cond_arm', name: 'broken left arm' }],
		playerSheet: { abilities: { str: 12 }, hitPoints: { current: 11, max: 18 } } };

	it('a save from an older projection keeps newer HP and conditions but the player\'s other edits', () => {
		const saved = keepEffectOwnedState(current, { mechanicsRevision: 2, bio: 'New bio.', playerSheet: { abilities: { str: 14 }, hitPoints: { current: 18, max: 18 } } });
		expect(saved).toMatchObject({ bio: 'New bio.', mechanicsRevision: 3, conditions: current.conditions,
			playerSheet: { abilities: { str: 14 }, hitPoints: { current: 11, max: 18 } } });
	});

	it('a save from the current projection that changes HP is an explicit edit and a new revision', () => {
		const saved = keepEffectOwnedState(current, { mechanicsRevision: 3, playerSheet: { abilities: { str: 12 }, hitPoints: { current: 15, max: 18 } } });
		expect(saved).toMatchObject({ mechanicsRevision: 4, playerSheet: { hitPoints: { current: 15, max: 18 } } });
		expect(keepEffectOwnedState({ bio: 'x' }, { bio: 'y' })).toEqual({ bio: 'y' });
	});

	it('shows 0 as none left, unknown amounts as unknown and carried items as not equipped', () => {
		expect(projectItemState({ ownerId: 'mira', quantity: 0 })).toMatchObject({ quantity: 0, quantityKnown: true, location: 'inventory' });
		expect(projectItemState({ ownerId: 'mira', quantity: null })).toMatchObject({ quantityKnown: false });
		expect(projectItemState({ inInventory: true })).toMatchObject({ equipped: false, location: 'inventory', quantity: 1 });
		expect(projectItemState({ location: 'altar' })).toMatchObject({ location: 'altar', ownerId: null });
	});
});

describe('effect application errors', () => {
	it('recognizes database errors, directly or wrapped', () => {
		expect(isDatabaseError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(true);
		expect(isDatabaseError(new Error('Failed query', { cause: Object.assign(new Error('aborted'), { name: 'PostgresError', code: '25P02' }) }))).toBe(true);
		expect(isDatabaseError(new Error('Unexpected effect shape'))).toBe(false);
	});
});
