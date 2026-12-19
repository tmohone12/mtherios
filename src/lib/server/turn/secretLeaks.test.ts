import { describe, expect, it } from 'vitest';
import { applySecretLeakOutcome, evaluateSecretLeaks, isDirectQuestion, renderSecretSurfacingNote, revealSecretNow } from './secretLeaks';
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
		expect(first.askIncrements).toEqual([{ factId: 'fact_parentage', entityId: 'char_ned', count: 1, snapshot: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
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
function store() {
	let row: Record<string, unknown> = { ...secret(), sourceEntryIds: ['previous'] };
	const events: unknown[] = [];
	const db = {
		failEvent: false,
		async transaction(work: (tx: unknown) => Promise<unknown>) {
			const saved = structuredClone(row);
			try { return await work(db); } catch (error) { row = saved; throw error; }
		},
		select: () => db, from: () => db, where: () => db, for: () => db, limit: () => [row],
		update: () => db, set: (fields: object) => { Object.assign(row, fields); return db; },
		insert: () => db, values: (event: unknown) => {
			if (db.failEvent) throw Error('write unavailable');
			events.push(event); return db;
		}, onConflictDoNothing: () => db,
	};
	row = { ...row, targetEntityId: 'char_absent', serverVersion: 6, currentTurn: 10 };
	Object.assign(db, { orderBy: () => db, returning: () => [row] });
	const evaluation = evaluateSecretLeaks({ secrets: [secret({ targetEntityId: 'char_absent' })], currentTurn: 10, sceneLocationId: 'loc_crypts', addresseeId: 'char_ned', playerAsks: true });
	const apply = (verifiedFactIds: string[], entryId = 'n') => applySecretLeakOutcome({ evaluation, verifiedFactIds,
		storyId: 'story', entryId, serverVersion: 7, currentTurn: 10, db: db as never });
	return { db, apply, events, row: () => row };
}
it.each(['author', 'condition'])('does not turn a subject or target into a witness on %s disclosure', async mode => {
	const fixture = store();
	if (mode === 'author') await revealSecretNow('story', { factId: 'fact_parentage', expectedVersion: 6 }, fixture.db as never);
	else await fixture.apply(['fact_parentage']);
	expect(fixture.events).toEqual([expect.objectContaining({ actorEntityIds: [], targetEntityIds: [], visibility: 'player_known' })]);
});
it.each(['statement', 'conditions'])('does not charge a stale ask to replacement %s', async field => {
	const fixture = store();
	if (field === 'statement') fixture.row().statement = 'A replacement.';
	else fixture.row().metadata = { secret: { leak: { conditions: [{ kind: 'asked', entityId: 'char_ned', times: 3 }] } } };
	expect((await fixture.apply([])).askedFactIds).toEqual([]);
	expect(readSecretMetadata(fixture.row().metadata).asks).toEqual({});
});
it('a same-config author save invalidates both the pending ask and verified disclosure', async () => {
	const fixture = store();
	fixture.row().metadata = { secret: { leak: readSecretMetadata(fixture.row().metadata).leak, leakUpdatedAt: '2026-12-18T12:00:00Z' } };
	const result = await fixture.apply(['fact_parentage']);
	expect(result).toEqual({ askedFactIds: [], revealedFactIds: [], eventIds: [], failed: false });
	expect(fixture.events).toEqual([]);
	expect(fixture.row().visibility).toBe('secret');
	expect(readSecretMetadata(fixture.row().metadata).asks).toEqual({});
});
it('counts two accepted entries from the same snapshot but not a replay of either', async () => {
	const fixture = store();
	for (const id of ['n', 'n2', 'n', 'n2']) await fixture.apply([], id);
	expect(readSecretMetadata(fixture.row().metadata).asks).toEqual({ char_ned: 2 });
});
it('counts a surfaced ask even when the prose only hints; never upgrades a changed fact', async () => {
	const fixture = store();
	await fixture.apply([]);
	expect(fixture.row()).toMatchObject({ visibility: 'secret', metadata: { secret: { asks: { char_ned: 1 } } } });
	fixture.row().statement = 'A replacement.';
	await fixture.apply(['fact_parentage']);
	expect(fixture.events).toEqual([]);
});
it('rolls back a failed reveal without losing the ask; links successful disclosure exactly once', async () => {
	const fixture = store();
	fixture.db.failEvent = true;
	await fixture.apply(['fact_parentage']);
	expect(fixture.row()).toMatchObject({ visibility: 'secret', metadata: { secret: { asks: { char_ned: 1 } } } });
	fixture.db.failEvent = false;
	await fixture.apply(['fact_parentage']);
	await fixture.apply(['fact_parentage']);
	expect(fixture.events).toEqual([expect.objectContaining({ type: 'secret_revealed', visibility: 'player_known', sourceEntryIds: ['n'] })]);
	expect(fixture.row()).toMatchObject({ visibility: 'player_known', sourceEntryIds: ['previous', 'n'] });
});
