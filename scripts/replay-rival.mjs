// Run only through replay-authority's disposable PG16 and offline transport.
import assert from 'node:assert/strict';
import { buildEngineCommandPayload } from './app-engine.mjs';

export async function exerciseRival({ load, client, vite, play, reload, calls, mode }) {
	const db = () => client.getDb(), sql = () => client.getSqlClient();
	const schema = await load('db/schema');
	const { POST } = await vite.ssrLoadModule('/src/routes/api/engine/command/+server.ts');
	const { loadWorldChronicleContext, buildWorldChroniclePrompt } = await load('jobs/worldChronicle');
	const storyId = 'court', entityId = 'ren';
	const enroll = { action: 'enroll', entityId, goal: 'Win the cup', plan: 'Practice archery', awayId: 'range' };
	const away = { currentGoal: enroll.goal, currentPlan: enroll.plan, currentLocationId: 'range', currentLocation: 'Range', status: 'active', present: false, isPresent: false };
	await db().insert(schema.entities).values([
		{ storyId, id: 'range', type: 'location', name: 'Range' },
		{ storyId, id: entityId, type: 'character', name: 'Ren Vale', state: away, updatedAt: '2000-01-01T00:00:00Z' },
		...Array.from({ length: 200 }, (_, i) => ({ storyId, id: `extra${i}`, name: `Extra ${i}`, type: 'character', state: i < 12 ? { currentGoal: 'Read' } : {} }))
	]);
	async function command(args, headers = {}, ok = true, dest = storyId) {
		const payload = buildEngineCommandPayload(['command', '--story', dest, '--url', 'http://127.0.0.1:5173', '--command', 'world.rival', '--args', JSON.stringify(args)]);
		const url = new URL(payload.requestPath, payload.url);
		const request = new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload.body) });
		const response = await (await POST({ url, request, getClientAddress: () => '127.0.0.1', cookies: { get: () => undefined } })).json();
		assert.equal(response.status, ok ? 'succeeded' : 'failed', response.error);
		return response.result;
	}
	const read = () => command({ action: 'read' });
	const rank = async expected => {
		const { context } = await loadWorldChronicleContext(storyId, { span: 'day', creativity: 'balanced', eventfulness: 'normal', source: 'manual' });
		const wire = JSON.stringify(buildWorldChroniclePrompt(context));
		assert.equal(context.agendas.length, 12);
		assert.equal(context.agendas.findIndex(a => a.id === entityId), expected ? 0 : -1);
		assert.equal(wire.includes('Practice archery'), expected);
		assert.doesNotMatch(wire, /rival_generation|preparedMinutes/);
	};
	const { generateWorldChronicle, simulateWorldHappenings } = await load('jobs/worldChronicle');
	const payload = { span: 'day', creativity: 'balanced', eventfulness: 'normal', source: 'manual' };
	async function dispatch(expected) {
		const { context, preparation } = await loadWorldChronicleContext(storyId, payload);
		const prior = calls.length;
		await generateWorldChronicle({ storyId, preparation, jobId: `probe-${expected}`, payload, clockMinutes: context.clock.minutes, ...buildWorldChroniclePrompt(context) });
		assert.equal(calls.length, prior + 1);
		const { serialized, body } = calls.at(-1);
		assert.equal(body.model, 'replay-strategicWorldBrain');
		assert.equal(serialized.includes('Practice archery'), expected);
		assert.doesNotMatch(serialized, /rival_generation|preparedMinutes/);
	}
	await rank(false);
	await command(enroll, { origin: 'http://127.0.0.1:5173' }, false);
	await command(enroll, { forwarded: 'for=remote' }, false);
	await command({ ...enroll, minutes: 1440 }, {}, false);
	await command({ ...enroll, plan: 'Wrong' }, {}, false);
	assert.equal((await read()).entityId, null);
	await command(enroll);
	const { applyValidatedTurnUpdate } = await load('turn/patchValidator');
	const { worldStateUpdateSchema } = await vite.ssrLoadModule('/src/lib/services/ai/tools/schemas.ts');
	// Exercise the real writer with persisted pairs, varying just scope/authority. Roll back each synthetic span.
	for (const flag of ['primary', 'scheduled', 'branch', 'deferred', 'fallback', 'client-cast', 'switch']) {
		await assert.rejects(db().transaction(async tx => {
			const metadata = { source: 'server_turn', clientTurnId: 'scope' };
			const branchId = flag === 'branch' ? 'side' : 'main';
			const narration = '[Great Hall]\nSu Lan studies the map.';
			await tx.insert(schema.storyEntries).values([
				{ storyId, id: 'act', position: 2, type: 'user_action', content: 'Wait.', branchId, metadata },
				{ storyId, id: 'reply', position: 3, type: 'narration', content: narration, parentId: 'act', branchId, metadata }
			]);
			await applyValidatedTurnUpdate({ storyId, playerEntryId: 'act', assistantEntryId: 'reply', narration,
				update: worldStateUpdateSchema.parse({ time_delta: '10 minutes', locations: flag === 'switch' ? [{ name: 'Range', current: true }] : [],
					timeline_events: flag === 'scheduled' ? [{ title: 'Future contest', description: 'Contest tomorrow.', status: 'scheduled', delay_turns: 2, actor_names: ['Ren Vale'] }] : [] }),
				authoredByGm: !['deferred','fallback'].includes(flag), mode: flag === 'deferred' ? 'supplemental' : 'turn',
				sceneHints: flag === 'client-cast' ? ['ren'] : [], serverVersion: 5, retrievedMemoryIds: [], parseWarnings: [] }, { transaction: tx, enqueueProjectionJobs: false });
			const [row] = await tx.execute((await import('drizzle-orm')).sql`select applied_minutes, rival_generation from world_time_changes where source_entry_id='reply'`);
			assert.equal(row.applied_minutes, 10);
			assert.equal(Boolean(row.rival_generation), flag === 'primary' || flag === 'scheduled', flag);
			throw Error('rollback probe');
		}), /rollback probe/);
	}
	const minutes = async expected => assert.equal((await read()).minutes, expected);
	await minutes(0);
	await db().insert(schema.stories).values({ id: 'other', title: 'Other' });
	await command(enroll, {}, false, 'other');
	assert.equal((await command({ action: 'read' }, {}, true, 'other')).entityId, null);
	await dispatch(false);
	await play('zero', { prose: 'Su Lan studies a map.', update: {} });
	await rank(false);
	const day = await play('day', { prose: 'Su Lan studies the map for a day.', update: { time_delta: 'one day' } });
	await reload();
	await rank(true);
	await sql().begin('read only', async tx => {
		const [counts] = await tx`select count(*)::int as n from entities where story_id='court' and id like 'extra%'`;
		assert.equal(counts.n, 200);
	});
	const [beforeRead] = await sql()`select xmin::text, generation from rival_preparation where story_id='court'`;
	assert.equal((await read()).minutes, 1440);
	await dispatch(true);
	assert.deepEqual((await sql()`select xmin::text, generation from rival_preparation where story_id='court'`)[0], beforeRead);
	assert(!calls.some(c => c.serialized.includes(beforeRead.generation)));
	assert.deepEqual((await sql()`select state from entities where id='ren'`)[0].state, away);
	const state = async patch => sql()`update entities set state=${JSON.stringify({ ...away, ...patch })} where id='ren'`;
	const tick = (name, time_delta = '10 minutes', prose = 'Su Lan reads quietly.', update = {}) => play(name, { prose, update: { time_delta, ...update } });
	const stale = await loadWorldChronicleContext(storyId, payload);
	const { rewriteLastTurn } = await load('turn/turnUndo');
	await rewriteLastTurn(storyId, { entryId: day.entry.id });
	const prior = calls.length;
	await assert.rejects(generateWorldChronicle({ storyId, preparation: stale.preparation, jobId: 'stale', payload,
		clockMinutes: stale.context.clock.minutes, ...buildWorldChroniclePrompt(stale.context) }), /Agenda selection changed/);
	assert.equal(calls.length, prior);
	await minutes(0);
	await rank(false);
	const [clock] = await sql()`select minutes from world_clocks where story_id='court'`;
	await db().insert(schema.storyEvents).values({ storyId, id: 'bell', type: 'reveal', status: 'scheduled', title: 'Bell', body: 'The bell rings.', metadata: { dueWorldMinutes: (clock?.minutes ?? 0) + 25 } });
	const part = await tick('interrupt', 'one day');
	await minutes(25);
	await rank(false);
	const { applyWorldTimeChange, configureWorldClock, worldClockStatus } = await load('events/worldClock');
	const duplicate = await db().transaction(tx => applyWorldTimeChange(tx, { storyId, opKey: `turn:${part.entry.id}`, proposal: { kind: 'advance', minutes: 1440 }, proposer: 'classifier', reason: 'retry' }));
	assert.equal(duplicate.status, 'duplicate');
	await command(enroll);
	await minutes(25);
	assert(!JSON.stringify(await worldClockStatus(storyId)).includes('rival_generation'));
	await tick('enter', '10 minutes', 'Ren Vale enters the Great Hall.', { characters: [{ name: 'Ren Vale', present: true, currentLocation: 'Great Hall' }] });
	assert.equal((await sql()`select state from entities where id='ren'`)[0].state.present, true);
	await tick('present', 'one day');
	await tick('exit', '0 minutes', 'Ren Vale returns to the Range.', { characters: [{ name: 'Ren Vale', present: false, currentLocation: 'Range' }] });
	await minutes(25);
	await tick('resume');
	await minutes(35);
	await tick('remote', 'one hour', 'Over the radio Ren Vale says, “Hello.”');
	await minutes(35);
	for (const [label, patch] of Object.entries({ dead: { lifeStatus: 'deceased' }, player: { relationship: 'self' }, unknown: { currentLocationId: null }, conflict: { currentLocation: 'Great Hall' }, stale: { present: true } })) {
		await state(patch);
		await tick(label);
		await minutes(35);
	}
	await state({});
	await sql()`update stories set settings='{"playerEntityId":"ren"}' where id='court'`;
	await tick('controlled');
	await minutes(35);
	await sql()`update stories set settings='{}' where id='court'`;
	// The player placement writer moved Ren to the hall while controlled.
	await state({});
	const revision = { storyId, type: 'correction', status: 'committed', title: 'Correction', body: 'Ledger revised.' };
	await db().insert(schema.storyEvents).values({ ...revision, id: 'B', createdTurn: 3, metadata: { supersedesEntryId: part.entry.id } });
	await minutes(10);
	await db().insert(schema.storyEvents).values({ ...revision, id: 'C', createdTurn: 4, metadata: { supersedesEventId: 'B' } });
	await minutes(35);
	await sql()`update story_entries set content='Edited passage' where id=${part.entry.id}`;
	await minutes(10);
	await sql()`update story_entries set content=${part.entry.content} where id=${part.entry.id}`;
	await minutes(35);
	await sql()`update story_entries set branch_id='other' where id=${part.entry.id}`;
	await minutes(10);
	await sql()`delete from story_entries where id=${part.entry.id}`;
	await minutes(10);
	await configureWorldClock({ storyId, label: 'Day 1', reviewedBy: 'test' });
	await minutes(0);
	await tick('after-reset');
	await minutes(10);
	await state({ currentPlan: null });
	await state({});
	assert.equal((await read()).entityId, null);
	await command(enroll);
	await tick('new-plan');
	await minutes(10);
	await command({ action: 'cancel', entityId });
	await command(enroll);
	await minutes(0);
	const { createContextCheckpoint, revertToContextCheckpoint, exportBackendStory } = await load('memory/canonical');
	const { checkpoint } = await createContextCheckpoint(storyId);
	const job = { id: 'season', storyId, payload: { ...payload, span: 'season' } };
	const [{ shelf_id: projectId }] = await sql()`select shelf_id from stories where id='court'`;
	await db().insert(schema.backendJobs).values({ ...job, projectId, type: 'simulate_world_happenings' });
	await simulateWorldHappenings(job);
	await minutes(1440);
	const [saved] = await sql()`select metadata from backend_jobs where id='season'`;
	assert.equal((await simulateWorldHappenings({ ...job, metadata: saved.metadata })).replayed, true);
	assert.equal((await sql()`select count(*)::int as n from world_time_changes where op_key='world-chronicle:season'`)[0].n, 1);
	await revertToContextCheckpoint(storyId, { checkpointId: checkpoint.id });
	assert.equal((await read()).entityId, null);
	await command(enroll);
	const observed = [];
	for (const [title, actor, target] of [['Other', 'Su Lan'], ['Answer', 'Ren Vale'], ['Listener', 'Su Lan', 'Ren Vale']]) {
		const prose = 'Over the radio the archer answers your question, “The gate closes at dusk.”';
		const turn = await tick(title, '10 minutes', prose, { timeline_events: [{ type: 'reveal', status: 'committed',
			title, description: prose, location_name: 'Great Hall', actor_names: [actor], target_names: target ? [target] : [] }] });
		await reload();
		const [event] = await sql()`select actor_entity_ids, target_entity_ids from story_events where story_id='court'
			and status='committed' and title=${title} and source_entry_ids ? ${turn.entry.id}`;
		assert.deepEqual(event?.actor_entity_ids, [actor === 'Su Lan' ? 'su' : 'ren']);
		assert.deepEqual(event.target_entity_ids, target ? ['ren'] : []);
		observed.push((await read()).minutes);
	}
	await tick('absent-again');
	observed.push((await read()).minutes);
	const [aegon] = await sql()`select state from entities where id='aegon'`;
	await sql()`update entities set state=state-'relationship' where id='aegon'`;
	const legacy = async enabled => sql()`update entities set metadata=${JSON.stringify(enabled ? { originalMetadata: { playerPrompt: 'Synthetic player' } } : {})} where id='ren'`;
	await legacy(true);
	assert.equal((await loadWorldChronicleContext(storyId, payload)).playerId, entityId);
	await tick('legacy-player');
	await legacy(false);
	await state({});
	observed.push((await read()).minutes);
	await tick('npc-again', 'one day');
	assert.equal((await loadWorldChronicleContext(storyId, payload)).preparation?.ready, true);
	await legacy(true);
	const boosted = (await loadWorldChronicleContext(storyId, payload)).preparation?.ready ?? false;
	await command({ action: 'cancel', entityId });
	assert.deepEqual({ observed, boosted }, { observed: [10, 10, 10, 20, 20], boosted: false });
	await command(enroll, {}, false);
	assert.equal((await read()).entityId, null);
	await legacy(false);
	await sql()`update entities set state=${JSON.stringify(aegon.state)} where id='aegon'`;
	await command(enroll);
	await tick('before-import');
	await minutes(10);
	const bundle = JSON.parse(JSON.stringify(await exportBackendStory(storyId)));
	assert.doesNotMatch(JSON.stringify(bundle), /rival_generation|rival_preparation/);
	const { importWorldDatabaseBundle } = await load('db/worldDatabaseImport');
	await importWorldDatabaseBundle({ bundle, options: { preserveIds: true, replaceExisting: true, syncWiki: false, sourceProjectId: bundle.shelf.id, destinationProjectId: bundle.shelf.id } });
	assert.equal((await read()).entityId, null);
	assert.equal((await sql()`select state from entities where id='ren'`)[0].state.currentPlan, enroll.plan);
	assert(!calls.some(c => /rival_generation|rival_preparation|preparedMinutes/.test(c.serialized)));
	// #377 correction 2: applied gameplay resolves participants the veto must see, not the item ID in the receipt.
	const badgeStart = { type: 'item', ownerId: 'aegon', quantity: 1, equipped: false, inInventory: true, location: null, currentLocation: 'inventory' };
	await db().insert(schema.entities).values({ storyId, id: 'badge', type: 'item', name: 'Silver Badge', state: badgeStart });
	await command(enroll);
	await minutes(0);
	const handoffProse = 'You hand the archer the silver badge; the archer takes it directly from your hand.';
	const handoffs = [];
	for (const toEntityId of ['su', entityId]) {
		await sql()`update entities set state=${JSON.stringify(badgeStart)} where story_id='court' and id='badge'`;
		const before = (await read()).minutes;
		const turn = await play(`handoff-${toEntityId}`, { prose: handoffProse, update: { time_delta: '10 minutes', effects: [
			{ op: 'item_transfer', entityId: 'aegon', item: 'Silver Badge', toEntityId, source: { quote: handoffProse } },
		] } });
		await reload();
		const [receipt] = await sql()`select status, metadata from gameplay_effects where story_id='court'
			and source_entry_id=${turn.entry.id} and op='item_transfer'`;
		assert.equal(receipt?.status, 'applied');
		assert.equal(receipt.metadata?.recipientId, toEntityId);
		const [badge] = await sql()`select state from entities where story_id='court' and id='badge'`;
		assert.equal(badge.state.ownerId, toEntityId);
		handoffs.push((await read()).minutes - before);
	}
	await tick('absent-after-handoff');
	const afterHandoff = (await read()).minutes;
	// #377 correction 2: supported current and legacy death metadata overrides an active record.
	const metadata = async value => sql()`update entities set metadata=${JSON.stringify(value)} where story_id='court' and id='ren'`;
	await command({ action: 'cancel', entityId });
	await metadata({});
	await command(enroll);
	await minutes(0);
	const deaths = [];
	for (const [label, value] of [['living-control', {}], ['current-dead', { lifeStatus: 'dead' }], ['legacy-dead', { originalMetadata: { lifeStatus: 'deceased' } }]]) {
		await metadata(value);
		const before = (await read()).minutes;
		await tick(label);
		await reload();
		deaths.push((await read()).minutes - before);
	}
	await metadata({});
	await tick('living-again');
	deaths.push((await read()).minutes);
	console.log(mode, 'correction2-observed', JSON.stringify({ handoffs, afterHandoff, deaths }));
	await metadata({ lifeStatus: 'dead' });
	await command({ action: 'cancel', entityId });
	await command(enroll, {}, false);
	assert.equal((await read()).entityId, null);
	await metadata({});
	await command(enroll);
	await minutes(0);
	await tick('ready-away', 'one day');
	assert.equal((await read()).minutes, 1440);
	const prepared = await loadWorldChronicleContext(storyId, payload);
	assert.equal(prepared.preparation?.ready, true);
	await metadata({ originalMetadata: { lifeStatus: 'deceased' } });
	const deadPrepared = await loadWorldChronicleContext(storyId, payload);
	assert.equal(deadPrepared.preparation, undefined);
	const deadCalls = calls.length;
	await assert.rejects(generateWorldChronicle({ storyId, preparation: prepared.preparation, jobId: 'dead-stale', payload,
		clockMinutes: deadPrepared.context.clock.minutes, ...buildWorldChroniclePrompt(deadPrepared.context) }), /Agenda selection changed/);
	assert.equal(calls.length, deadCalls);
	await metadata({});
	assert.equal((await loadWorldChronicleContext(storyId, payload)).preparation?.ready, true);
	assert.deepEqual({ handoffs, afterHandoff, deaths }, { handoffs: [10, 0], afterHandoff: 20, deaths: [10, 0, 0, 20] });
	return { mode, requests: calls.length, rank: 'out → first', interrupted: 25, resumed: 35, cap: 1440, handoffs, deaths };
}
