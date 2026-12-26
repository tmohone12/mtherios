import assert from 'node:assert/strict';

// Called only inside verify-lifecycle's isolated PG16 environment.
export async function replay(load, client, vite) {
	const schema = await load('db/schema');
	let db = client.getDb(), sql = client.getSqlClient();
	const { POST } = await vite.ssrLoadModule('/src/routes/api/engine/command/+server.ts');
	const storyId = 'delta', agreementId = 'private-grain-17';
	await db.insert(schema.stories).values({ id: storyId, title: 'Delta', currentWorldTime: 'Day 1 | 00:00' });
	await db.insert(schema.entities).values(['mill', 'port', 'peer'].map(id => ({ storyId, id, name: id, type: id === 'peer' ? 'character' : 'location' })));
	await db.insert(schema.factions).values(['north', 'south'].map(id => ({ storyId, id, name: id })));
	const from = { factionId: 'north', locationId: 'mill', lotId: 'a' }, to = { factionId: 'south', locationId: 'port', lotId: 'b' };
	await db.insert(schema.factionResources).values([from, to, { ...from, lotId: 'c' }].map(({ factionId, locationId, lotId }, i) => ({
		storyId, factionId, locationId, id: lotId, name: 'Wheat', kind: 'grain', amount: [600, 50, 99][i], visibility: 'public', metadata: { unit: 'sack' }
	})));
	await db.insert(schema.agreements).values({ storyId, id: 'legacy', category: 'trade', secrecy: 'secret', terms: 'They may deliver 500 grain.' });
	const balances = async () => (await client.getSqlClient()`select amount from faction_resources order by id`).map(r => Number(r.amount));
	const { buildEngineCommandPayload } = await import('./app-engine.mjs');
	async function request(args, address = '127.0.0.1', headers = {}) {
		const payload = buildEngineCommandPayload(['command', '--story', storyId, '--url', 'http://127.0.0.1:5173',
			'--command', 'world.delivery', '--args', JSON.stringify({ agreementId, ...args })]);
		const url = new URL(payload.requestPath, payload.url);
		const request = new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload.body) });
		return (await POST({ url, request, getClientAddress: () => address, cookies: { get: () => undefined } })).json();
	}
	async function ok(args) {
		const response = await request(args);
		assert.equal(response.status, 'succeeded', JSON.stringify(response));
		return response.result;
	}
	const create = { action: 'agree', key: 'seal', from, to, unit: 'sack', resource: 'grain', quantity: 500, days: 14, graceMinutes: 60, defaultRule: 'explicit-after-grace' };
	const read = () => ok({ action: 'read' });
	const { createContextCheckpoint, revertToContextCheckpoint, exportBackendStory } = await load('memory/canonical');
	const { importWorldDatabaseBundle } = await load('db/worldDatabaseImport');
	const bundle = JSON.parse(JSON.stringify(await exportBackendStory(storyId)));
	const replace = () => importWorldDatabaseBundle({ bundle, options: {
		preserveIds: true, replaceExisting: true, syncWiki: false,
		sourceProjectId: bundle.shelf.id, destinationProjectId: bundle.shelf.id
	} });
	assert.equal((await replace()).ok, true);
	const { checkpoint } = await createContextCheckpoint(storyId);
	const revert = () => revertToContextCheckpoint(storyId, { checkpointId: checkpoint.id });
	await sql`update faction_resources set amount=1 where id='a'`;
	await revert();
	assert.deepEqual(await balances(), [600, 50, 99]);
	const promise = await ok(create);
	assert.equal(promise.dueMinute, 14 * 1440);
	assert.deepEqual(await balances(), [600, 50, 99]);
	assert.equal((await read()).delivered, 0);
	const fail = async args => assert.equal((await request(args)).status, 'failed', JSON.stringify(args));
	assert.equal((await request({ action: 'read' }, '192.0.2.1')).status, 'failed');
	await fail({ ...create, quantity: 200 });
	await fail({ action: 'read', agreementId: 'legacy' });
	await fail({ action: 'rumor', key: 'gossip', amount: 500 });
	for (const bad of [{ factionId: 'south' }, { locationId: 'port' }, { lotId: 'b' }]) {
		await fail({ ...create, agreementId: 'bad', from: { ...from, ...bad } });
	}
	const delivery = { action: 'deliver', key: 'first', amount: 200 };
	for (const amount of [-1, 0, 1.2, null, '3', 501, 2 ** 24 + 1]) await fail({ ...delivery, amount });
	await sql`update faction_resources set metadata = metadata || '{"reservedGrain":500}' where id='a'`;
	await fail(delivery);
	await sql`update faction_resources set metadata = metadata - 'reservedGrain' where id='a'`;
	const { openTurnUndoScope, undoTurnScope, closeTurnUndoScope } = await load('turn/turnUndo');
	const scope = 'rewrite-test';
	assert.equal(await db.transaction(tx => openTurnUndoScope(tx, storyId, scope)), true);
	const full = { ...delivery, key: 'full', amount: 500 };
	assert.equal((await ok(full)).status, 'fulfilled');
	assert.deepEqual(await balances(), [100, 550, 99]);
	await db.transaction(async tx => {
		await undoTurnScope(tx, { storyId, scope, serverVersion: 4 });
		await closeTurnUndoScope(tx, storyId);
	});
	assert.deepEqual(await balances(), [600, 50, 99]);
	assert.equal((await read()).history.length, 1);
	await sql`update faction_resources set amount=16777216 where id='b'`;
	await fail(delivery);
	await sql`update faction_resources set amount=50, visibility='secret' where id='b'`;
	await fail(delivery);
	await sql`update faction_resources set visibility='public', location_id='mill' where id='b'`;
	await fail(delivery);
	await sql`update faction_resources set location_id='port' where id='b'`;
	await fail({ ...create, agreementId: 'unit', unit: 'ton' });
	for (const headers of [{ origin: 'http://127.0.0.1:5173' }, { 'x-forwarded-for': '192.0.2.1' }]) {
		assert.equal((await request({ action: 'read' }, '127.0.0.1', headers)).status, 'failed');
	}
	// Fail the credit after the debit, then fail the journal after both writes.
	await sql`alter table faction_resources add constraint fail_credit check (id <> 'b' or amount=50)`;
	await fail(delivery);
	await sql`alter table faction_resources drop constraint fail_credit`;
	assert.deepEqual(await balances(), [600, 50, 99]);
	await sql`alter table delivery_agreements add constraint inject_failure check (false) not valid`;
	await fail(delivery);
	await sql`alter table delivery_agreements drop constraint inject_failure`;
	assert.deepEqual(await balances(), [600, 50, 99]);
	assert.equal((await read()).history.length, 1);
	const [first, retry] = await Promise.all([ok(delivery), ok(delivery)]);
	assert.deepEqual(first, retry);
	assert.equal(first.status, 'partial');
	assert.equal(first.outstanding, 300);
	assert.deepEqual(await balances(), [400, 250, 99]);
	const partial = await read();
	const revision = async () => (await sql`select server_version from stories where id=${storyId}`)[0].server_version;
	const before = await revision();
	const outcomes = [];
	for (const operation of [() => createContextCheckpoint(storyId), () => exportBackendStory(storyId), revert, replace]) {
		outcomes.push(await operation().then(() => 'unsafe success', error => error.message));
	}
	assert.deepEqual(outcomes, Array(4).fill('Snapshot incompatible with this story. Use a full PostgreSQL backup.'));
	assert.equal(await revision(), before);
	await client.closeDb();
	db = client.getDb();
	sql = client.getSqlClient();
	assert.deepEqual(await read(), partial);
	assert.deepEqual(await ok(delivery), first);
	assert.deepEqual(await balances(), [400, 250, 99]);
	await fail({ ...delivery, amount: 10 });
	const { applyWorldTimeChange } = await load('events/worldClock');
	const advance = (minutes, opKey) => db.transaction(async tx => {
		await tx.select().from(schema.stories).for('update');
		return applyWorldTimeChange(tx, { storyId, opKey, proposer: 'operator', reason: 'skip', proposal: { kind: 'advance', minutes, interruptible: true } });
	});
	await db.insert(schema.storyEvents).values({ storyId, id: 'raid', status: 'scheduled', type: 'incident', title: 'Raid', body: 'Shortage', metadata: { dueWorldMinutes: promise.dueMinute - 1 } });
	assert.equal((await advance(21000, 'wait')).interrupted, true);
	assert.equal((await advance(21000, 'wait')).status, 'duplicate');
	assert.equal((await read()).timing, 'before');
	await advance(1, 'boundary');
	assert.equal((await read()).timing, 'due');
	const declare = { action: 'default', key: 'ruling', reason: 'Unresolved after grace' };
	await fail(declare);
	await advance(60, 'grace');
	assert.equal((await read()).timing, 'overdue');
	await fail(declare);
	await advance(1440, 'skip');
	assert.equal((await read()).status, 'partial');
	assert.deepEqual(await balances(), [400, 250, 99]);
	// Independent raid fixture: a physical loss is not a payment or a ruling.
	await sql`update faction_resources set amount=100 where id='a'`;
	await fail({ ...delivery, key: 'loss' });
	assert.equal((await read()).delivered, 200);
	assert.equal((await ok(declare)).status, 'defaulted');
	await fail({ action: 'deliver', amount: 10, key: 'late' });
	const extend = { action: 'renegotiate', key: 'extend', quantity: 300, days: 1, graceMinutes: 0, reason: 'New crop' };
	assert.equal((await ok(extend)).timing, 'before');
	assert.equal((await read()).terms.quantity, 300);
	const final = { action: 'deliver', key: 'final', amount: 100 };
	assert.equal((await ok(final)).status, 'fulfilled');
	assert.deepEqual(await balances(), [0, 350, 99]);
	const reverse = { action: 'reverse', key: 'correction', target: 'final', reason: 'Duplicate manifest' };
	await fail({ ...reverse, target: 'first' });
	assert.equal((await ok(reverse)).delivered, 200);
	await ok(reverse);
	await ok(final);
	assert.deepEqual(await balances(), [100, 250, 99]);
	await ok({ ...create, agreementId: 'other' });
	const race = await Promise.all([request({ ...final, key: 'last' }), request({ ...final, agreementId: 'other', key: 'second' })]);
	assert.equal(race.filter(r => r.status === 'succeeded').length, 1);
	assert.deepEqual(await balances(), [0, 350, 99]);
	const loser = race[0].status === 'failed' ? agreementId : 'other';
	assert.equal((await ok({ agreementId: loser, action: 'cancel', key: 'end', reason: 'Release' })).status, 'cancelled');
	const saved = await read();
	await client.closeDb();
	assert.deepEqual(await read(), saved);
	assert.deepEqual(await balances(), [0, 350, 99]);
	const { getActorDecisionView } = await load('engine/gmTools');
	const peer = JSON.stringify(await getActorDecisionView(storyId, { actorId: 'peer', eventLimit: 6 }));
	assert.match(peer, /peer/);
	assert.doesNotMatch(peer, /private-grain|Duplicate manifest|Unresolved after grace|New crop/);
	const fresh = client.getSqlClient();
	assert.deepEqual([...await fresh`select terms,secrecy from agreements`], [{ terms: 'They may deliver 500 grain.', secrecy: 'secret' }]);
	for (const table of ['relationships', 'npc_beliefs', 'npc_event_links']) assert.equal((await fresh`select * from ${fresh(table)}`).length, 0);
	assert.equal((await fresh`select * from story_events`).length, 1);
	await ok({ ...create, agreementId: 'calendar' });
	const calendar = { action: 'read', agreementId: 'calendar' };
	const { configureWorldClock } = await load('events/worldClock');
	await configureWorldClock({ storyId, label: 'Day 51 | 00:00', calendar: { hoursPerDay: 20 }, reviewedBy: 'fixture' });
	assert.equal((await ok(calendar)).timing, 'reanchored');
	await fail({ ...declare, agreementId: 'calendar' });
	const renewed = await ok({ ...extend, days: 14, agreementId: 'calendar' });
	assert.equal(renewed.dueMinute - renewed.minute, 14 * 20 * 60);
	return { balances: await balances(), raceWinners: 1, reloaded: true, peerIsolated: true, undo: true, calendar: true, legacyRestore: true, snapshotGuards: true };
}
