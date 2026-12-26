import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';
// Only the local adjudicator supplies facts. Deliberately give the GM a false
// access claim, then run the deferred path with a valid empty classifier answer.
export async function contrasts({ play, load, local, inspect, act, seen, calls, reload, storyId, remove }) {
	const { runDueBackendJobs } = await load('jobs/processor');
	const { processTurn } = await load('turn/orchestrator');
	const { rewriteLastTurn } = await load('turn/turnUndo');
	const probe = { prose: 'Su Lan studies the map.' };
	const cases = [
		'at gate',
		'at the gate',
		'at the\ngate',
		'at the gate, unlike Bo Wen',
		'at the help desk',
		'at the front desk',
		'at the gate; the Captain did not see it',
		'at the gate; Su Lan was not asleep',
	];
	const baseline = await inspect();
	const commit = async (entry, ordinal, kind, extra = {}) => {
		const r = await local({
			...act,
			entryId: entry.id,
			parentId: entry.parent_id,
			sourceDigest: createHash('sha256').update(entry.content).digest('hex'),
			kind,
			ordinal,
			...extra,
		});
		return r.acts.find((a) => a.entryId === entry.id && a.ordinal === ordinal).occurrence;
	};
	const observe = (occurrence) => local({ ...seen, occurrence });
	let seq = 0;
	for (const fallback of [false, true])
		for (const variant of cases) {
			const name = `case-${++seq}`;
			const prose = `Bo Wen helps Su Lan with the maps. Aegon betrays Su Lan ${variant}.`;
			const before = calls.length;
			const { entry, turn } = await play(name, {
				prose,
				fallback,
				update: fallback
					? {}
					: {
							social_acts: [{ kind: 'betrayal', observerId: 'su', directAtEvent: true }],
							observation: { ...seen, occurrence: 'forged' },
						},
			});
			if (seq === 1) {
				const fake = await (
					await load('engine/command')
				).executeEngineCommand({ storyId, command: 'standing.observe', args: seen, requestId: 'forgery' });
				assert.notEqual(fake.status, 'succeeded');
			}
			assert.deepEqual(await inspect(), baseline);
			const favor = await commit(entry, 0, 'help', { agentId: 'bo' });
			const betrayal = await commit(entry, 1, 'betrayal');
			await observe(favor);
			if (fallback) {
				const result = await runDueBackendJobs('standing', 1, storyId, ['extract_turn_state']);
				assert.equal(result.completed, 1, JSON.stringify(result));
			}
			const classifiers = calls.slice(before).filter((c) => c.body.model === 'replay-classifier');
			assert.equal(classifiers.length, Number(fallback));
			for (const c of classifiers) assert(!c.serialized.includes('Private pressure:'));
			await reload();
			const n = calls.length;
			await processTurn(turn);
			assert.equal(calls.length, n);
			const pairs = (await inspect()).pairs;
			assert.equal(pairs.length, 2);
			assert(pairs.every((p) => p.owner === 'su'));
			assert.equal(pairs.find((p) => p.subject === 'bo').axes.obligation, 16);
			assert.equal(pairs.find((p) => p.subject === 'aegon').axes.trust, undefined);
			const blind = await play(`${name}-blind`, probe);
			assert(blind.sent.includes('Su Lan → Bo Wen') && !blind.sent.includes('open grievance'));
			// Hold the accepted entry constant; only the independent access changes.
			await observe(betrayal);
			await reload();
			assert.equal((await inspect()).pairs.find((p) => p.subject === 'aegon').axes.trust, -20);
			const aware = await play(`${name}-aware`, probe);
			assert(aware.sent.includes('open grievance') && aware.sent.includes('open favor'));
			await remove(entry.id);
			assert.deepEqual(await inspect(), baseline);
		}
	const { entry } = await play('saturation', probe);
	const ids = [];
	for (let i = 0; i < 6; i++) {
		const id = await commit(entry, i, 'betrayal');
		ids.push(id);
		await observe(id);
	}
	await observe(await commit(entry, 6, 'support'));
	const pair = async () => (await inspect()).pairs[0];
	assert.equal((await pair()).axes.trust, -80);
	await local({ op: 'revoke', occurrence: ids[0] });
	assert.equal((await pair()).axes.trust, -80);
	assert.equal((await pair()).open.length, 6);
	const settle = await play('settle', probe);
	await observe(await commit(settle.entry, 0, 'release', { settles: seen.occurrence }));
	await observe(await commit(settle.entry, 1, 'forgive', { settles: ids[1] }));
	assert.equal((await pair()).axes.obligation, 0);
	assert.equal((await pair()).open.length, 4);
	await rewriteLastTurn(storyId, { entryId: settle.entry.id });
	await reload();
	assert.equal((await pair()).axes.obligation, 16);
	assert.equal((await pair()).open.length, 6);
	await remove(entry.id);
	assert.deepEqual(await inspect(), baseline);
}
