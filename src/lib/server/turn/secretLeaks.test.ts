import { describe, expect, it } from 'vitest';
import { evaluateSecretLeaks, isDirectQuestion, renderSecretSurfacingNote } from './secretLeaks';
import { describeSecretLeakCondition, readSecretMetadata } from '$lib/contracts/secretLeaks';

const secret = (overrides: Partial<Parameters<typeof evaluateSecretLeaks>[0]['secrets'][number]> = {}) => ({
	id: 'fact_parentage', title: "Jon's true parents", statement: 'Jon is the son of Rhaegar and Lyanna.',
	subjectEntityId: 'char_jon', targetEntityId: null, visibility: 'secret', status: 'active',
	metadata: { secret: { leak: { conditions: [{ kind: 'asked', entityId: 'char_ned', times: 2 }, { kind: 'location', locationId: 'loc_crypts' }], how: 'Ned confesses.' } } },
	...overrides,
});

describe('secret leak evaluation', () => {
	it('reads only well-formed leak metadata', () => {
		expect(readSecretMetadata({ secret: { leak: { conditions: [{ kind: 'turn', turn: 5 }] }, asks: { char_ned: 1, bad: -2 } } }))
			.toEqual({ leak: { conditions: [{ kind: 'turn', turn: 5 }] }, asks: { char_ned: 1 }, revealed: null });
		expect(readSecretMetadata({ secret: { leak: { conditions: [] } } }).leak).toBeNull();
		expect(readSecretMetadata(null)).toEqual({ leak: null, asks: {}, revealed: null });
	});

	it('counts a direct question to the holder and surfaces once the count is reached', () => {
		const first = evaluateSecretLeaks({ secrets: [secret()], currentTurn: 10, sceneLocationId: 'loc_hall', addresseeId: 'char_ned', playerAsks: true });
		expect(first.askIncrements).toEqual([{ factId: 'fact_parentage', entityId: 'char_ned', count: 1 }]);
		expect(first.surfacing).toEqual([]);
		const second = evaluateSecretLeaks({
			secrets: [secret({ metadata: { secret: { leak: { conditions: [{ kind: 'asked', entityId: 'char_ned', times: 2 }] }, asks: { char_ned: 1 } } } })],
			currentTurn: 11, sceneLocationId: 'loc_hall', addresseeId: 'char_ned', playerAsks: true,
		});
		expect(second.surfacing.map(item => [item.fact.id, item.condition.kind])).toEqual([['fact_parentage', 'asked']]);
		expect(second.askIncrements[0].count).toBe(2);
	});

	it('ignores questions to someone else, statements, revealed secrets and non-secret facts', () => {
		const other = evaluateSecretLeaks({ secrets: [secret()], currentTurn: 10, sceneLocationId: null, addresseeId: 'char_robb', playerAsks: true });
		expect(other).toEqual({ surfacing: [], askIncrements: [] });
		const statement = evaluateSecretLeaks({ secrets: [secret()], currentTurn: 10, sceneLocationId: null, addresseeId: 'char_ned', playerAsks: false });
		expect(statement.askIncrements).toEqual([]);
		const revealed = secret({ metadata: { secret: { leak: { conditions: [{ kind: 'turn', turn: 1 }] }, revealed: { turn: 3, entryId: null, eventId: null, at: 'x', by: 'author', conditionKind: null } } } });
		expect(evaluateSecretLeaks({ secrets: [revealed], currentTurn: 10, sceneLocationId: null, addresseeId: null, playerAsks: false }).surfacing).toEqual([]);
		const known = secret({ visibility: 'player_known', metadata: { secret: { leak: { conditions: [{ kind: 'turn', turn: 1 }] } } } });
		expect(evaluateSecretLeaks({ secrets: [known], currentTurn: 10, sceneLocationId: null, addresseeId: null, playerAsks: false }).surfacing).toEqual([]);
	});

	it('surfaces on the scene location or a reached turn', () => {
		const place = evaluateSecretLeaks({ secrets: [secret()], currentTurn: 10, sceneLocationId: 'loc_crypts', addresseeId: null, playerAsks: false });
		expect(place.surfacing[0].condition).toEqual({ kind: 'location', locationId: 'loc_crypts' });
		const turn = evaluateSecretLeaks({ secrets: [secret({ metadata: { secret: { leak: { conditions: [{ kind: 'turn', turn: 10 }] } } } })], currentTurn: 10, sceneLocationId: null, addresseeId: null, playerAsks: false });
		expect(turn.surfacing[0].condition).toEqual({ kind: 'turn', turn: 10 });
	});

	it('recognizes direct questions', () => {
		expect(isDirectQuestion('Ned, who was my mother?')).toBe(true);
		expect(isDirectQuestion('I press Ned about Lyanna')).toBe(true);
		expect(isDirectQuestion('I walk to the window and wait.')).toBe(false);
		expect(isDirectQuestion('')).toBe(false);
	});

	it('renders narrator-only guidance that names the holder, the cause and the author\'s hint', () => {
		const note = renderSecretSurfacingNote([{ fact: secret(), condition: { kind: 'location', locationId: 'loc_crypts' } }],
			{ entity: id => ({ char_jon: 'Jon Snow', loc_crypts: 'the crypts of Winterfell' })[id] ?? null });
		expect(note).toContain("Jon's true parents (concerns Jon Snow)");
		expect(note).toContain('Why now: the player reaches the crypts of Winterfell.');
		expect(note).toContain('How it comes out: Ned confesses.');
		expect(note).toContain('do not state it as narrator exposition');
		expect(describeSecretLeakCondition({ kind: 'asked', entityId: 'char_ned', times: 2 }, { entity: () => 'Ned Stark' })).toBe('the player asks Ned Stark directly 2 times');
	});
});
