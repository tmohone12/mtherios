// Only invoked by replay-authority inside its owned offline PG16 sandbox.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';

export async function migrations(url, scratch, upgrade) {
	const run = (cwd) => execFileSync(process.execPath, [resolve('scripts/db-migrate.mjs'), '--database-url', url],
		{ cwd, timeout: 60000, encoding: 'utf8', stdio: 'pipe' });
	if (upgrade) {
		mkdirSync(resolve(scratch, 'drizzle'));
		for (const name of readdirSync('drizzle').filter(n => n.endsWith('.sql') && n < '0068'))
			copyFileSync(resolve('drizzle', name), resolve(scratch, 'drizzle', name));
		run(scratch);
		const sql = postgres(url);
		try {
			await sql`insert into stories(id,title) values('court','Court')`;
		} finally { await sql.end(); }
	}
	const applied = run(process.cwd());
	const rerun = run(process.cwd());
	for (const name of ['0068_delivery_agreements.sql', '0069_private_standing.sql']) {
		assert(applied.includes(`apply ${name}`));
		assert(rerun.includes(`skip ${name}`));
	}
	console.log(upgrade ? 'upgrade from 0067' : 'fresh', '0068+0069 applied once');
	return () => assert(!run(process.cwd()).includes('apply '));
}

async function waiting(sql, n) {
	for (let i = 0; i < 200; i++) {
		const [row] = await sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`;
		if (row.n >= n) return;
		await delay(25);
	}
	assert.fail(`expected ${n} blocked writers`);
}

export async function firstStanding(sql, write, replace, copy) {
	let first, competing;
	await sql.begin(async tx => {
		await tx`lock table standing_history in share mode`;
		first = write();
		await waiting(sql, 1);
		competing = assert.rejects(replace(), /Current authenticated standing backup required/);
		await waiting(sql, 2);
		assert.equal((await copy()).standing, undefined);
	});
	await Promise.all([first, competing]);
	assert.equal((await copy()).standing, 'public-copy-only');
}

export async function joined({ load, client, vite, local, inspect, play, probe, reload, restart, rerun,
	act, seen, digest, positive, replace, revert, calls, storyId, mode }) {
	const schema = await load('db/schema');
	const { createContextCheckpoint, exportBackendStory } = await load('memory/canonical');
	const { applyWorldTimeChange } = await load('events/worldClock');
	const { POST } = await vite.ssrLoadModule('/src/routes/api/engine/command/+server.ts');
	const { buildEngineCommandPayload } = await import('./app-engine.mjs');
	const db = () => client.getDb(), sql = () => client.getSqlClient();
	const agreementId = 'PRIVATE_GRAIN_CANARY', fullId = 'PRIVATE_PAID_CANARY';
	const from = { factionId: 'north', locationId: 'hall', lotId: 'a' };
	const to = { factionId: 'south', locationId: 'hall', lotId: 'b' };
	await db().insert(schema.factions).values(['north', 'south'].map(id => ({ storyId, id, name: id })));
	await db().insert(schema.factionResources).values([from, to].map(({ factionId, locationId, lotId }, i) => ({
		storyId, factionId, locationId, id: lotId, name: 'Wheat', kind: 'grain', amount: [1100, 50][i],
		visibility: 'public', metadata: { unit: 'sack' }
	})));
	const balances = async () => (await sql()`select amount from faction_resources where story_id=${storyId} order by id`).map(r => r.amount);
	async function command(args) {
		const payload = buildEngineCommandPayload(['command', '--story', storyId, '--url', 'http://127.0.0.1:5173',
			'--command', 'world.delivery', '--args', JSON.stringify({ agreementId, ...args })]);
		const url = new URL(payload.requestPath, payload.url);
		const request = new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload.body) });
		const response = await (await POST({ url, request, getClientAddress: () => '127.0.0.1', cookies: { get: () => undefined } })).json();
		assert.equal(response.status, 'succeeded', response.error);
		return response.result;
	}
	const agree = { action: 'agree', key: 'seal', from, to, unit: 'sack', resource: 'grain', quantity: 500,
		days: 14, graceMinutes: 60, defaultRule: 'explicit-after-grace' };
	const read = (id = agreementId) => command({ action: 'read', agreementId: id });
	const backup = () => local({ op: 'backup' });
	const prior = await backup();
	const restore = () => local({ op: 'restore', sourceId: storyId, remap: false, backup: prior });
	const refused = /^(Snapshot incompatible with this story\. Use a full PostgreSQL backup\.)$/;
	async function guards() {
		const snapshot = async () => [await balances(), await read(), await inspect(),
			await sql()`select s.server_version,h.revision,(select count(*) from context_checkpoints where story_id=s.id) n
				from stories s join standing_history h on h.story_id=s.id where s.id=${storyId}`];
		const before = await snapshot();
		for (const operation of [backup, restore, replace, revert, () => createContextCheckpoint(storyId), () => exportBackendStory(storyId)])
			await assert.rejects(operation(), { message: refused });
		await reload();
		assert.deepEqual(await snapshot(), before);
	}
	// Hold a lot, forcing agreement to own the story lock while recovery queues behind it.
	let first, competing;
	await sql().begin(async tx => {
		await tx`select id from faction_resources where id='a' for update`;
		first = command(agree);
		await waiting(sql(), 1);
		competing = assert.rejects(restore(), { message: refused });
		await waiting(sql(), 2);
		const copy = await exportBackendStory(storyId);
		assert.equal(copy.standing, 'public-copy-only');
		assert(!JSON.stringify(copy).includes(agreementId));
		await backup();
	});
	const [terms] = await Promise.all([first, competing]);
	assert.deepEqual(await balances(), [1100, 50]);
	assert.equal(terms.dueMinute - terms.minute, 14 * 1440);
	const payment = { action: 'deliver', key: 'first', amount: 200 };
	const partial = await command(payment);
	assert.equal(partial.outstanding, 300);
	assert.deepEqual(await balances(), [900, 250]);
	await guards();
	assert.deepEqual(await command(payment), partial);
	await command({ ...agree, agreementId: fullId });
	assert.equal((await command({ ...payment, amount: 500, agreementId: fullId })).status, 'fulfilled');
	assert.deepEqual(await balances(), [400, 750]);
	await sql()`update faction_resources set amount=100 where id='a'`; // separate raid, not a payment
	const advance = (minutes, opKey) => db().transaction(async tx => {
		await tx.select().from(schema.stories).for('update');
		return applyWorldTimeChange(tx, { storyId, opKey, proposer: 'operator', reason: 'skip', proposal: { kind: 'advance', minutes, interruptible: true } });
	});
	await advance(14 * 1440, 'deadline');
	assert.equal((await read()).timing, 'due');
	await advance(61, 'past');
	assert.equal((await read()).timing, 'overdue');
	assert.equal((await read()).status, 'partial');
	await command({ action: 'default', key: 'ruling', reason: 'PRIVATE_RULING_CANARY' });
	await reload();
	const missed = await read(), paid = await read(fullId);
	assert.deepEqual([missed.status, missed.delivered, missed.outstanding, missed.currentMinute], ['defaulted', 200, 300, terms.dueMinute + 61]);
	assert.deepEqual([paid.status, paid.delivered, paid.outstanding], ['fulfilled', 500, 0]);
	assert.deepEqual(await inspect(), positive);
	await guards();
	assert(!(await play('allegation', { prose: 'Bo Wen repeats a rumor of betrayal.', update: { observation: { ...seen, occurrence: 'spoof' } } })).sent.includes('open grievance'));
	assert.deepEqual(await inspect(), positive);
	const { entry } = await play('betrayal', { prose: 'Aegon betrays Su Lan at the gate.' });
	const proposal = { ...act, kind: 'betrayal', entryId: entry.id, parentId: entry.parent_id, sourceDigest: digest(entry.content) };
	const occurrence = (await local(proposal)).acts.find(a => a.entryId === entry.id).occurrence;
	const observe = () => local({ ...seen, occurrence });
	await reload();
	assert.deepEqual((await inspect()).pairs, positive.pairs);
	assert(!(await play('unseen', probe)).sent.includes('open grievance'));
	const aware = await observe();
	assert.deepEqual(await observe(), aware);
	assert.equal(aware.pairs.length, 1);
	const [pair] = aware.pairs;
	assert.deepEqual([pair.owner, pair.subject, pair.axes.obligation, pair.axes.trust], ['su', 'aegon', 16, -20]);
	assert(!(await play('peer', { ...probe, action: 'Bo Wen, what now?' })).sent.includes('Private pressure:'));
	const openId = 'PRIVATE_PENDING_CANARY';
	await command({ ...agree, agreementId: openId });
	const correction = (await play('correction', probe)).entry;
	await db().insert(schema.storyEvents).values({ storyId, id: 'undo', type: 'correction', status: 'committed',
		title: 'Revision', body: 'Ledger revised.', createdTurn: 5 });
	for (const [label, nested, parent, undo, active] of [
		['linked', {}, correction.parent_id, false, false], ['adjacent', {}, null, false, false],
		['side', { branchId: 'side' }, null, false, true], ['retired', { retired: true }, null, false, true],
		['reopen', {}, correction.parent_id, true, true]
	]) {
		const metadata = { ...correction.metadata, supersedesEntryId: ` ${entry.id} `, originalMetadata: nested };
		await sql()`update story_entries set metadata=${JSON.stringify(metadata)},parent_id=${parent} where id=${correction.id}`;
		await sql()`update story_events set metadata=${JSON.stringify(undo ? { supersedesEntryId: correction.id } : {})} where id='undo'`;
		await reload();
		assert.deepEqual((await inspect()).pairs, active ? aware.pairs : positive.pairs, label);
		if (active) assert.deepEqual(await observe(), aware);
		else await assert.rejects(observe(), /Retired source/);
		const { sent } = await play(label, probe);
		assert(sent.includes('open favor'));
		assert.equal(sent.includes('open grievance'), active);
	}
	// #343: event C retires B and never targets the favor itself.
	const revision = { storyId, type: 'correction', status: 'committed', title: 'Correction', body: 'Ledger revised.' };
	await db().insert(schema.storyEvents).values([
		{ ...revision, id: 'B', createdTurn: 2, metadata: { supersedesEntryId: act.entryId } },
		{ ...revision, id: 'C', createdTurn: 3 }
	]);
	for (const branchId of ['side', null, 'main']) {
		const active = branchId !== 'side';
		await sql()`update story_events set metadata=${JSON.stringify({ supersedesEventId: 'B', branchId })} where id='C'`;
		await reload();
		const state = await inspect();
		assert.equal(state.pairs[0].axes.obligation ?? 0, active ? 16 : 0);
		assert.deepEqual(state.acts, aware.acts);
		if (active) assert.deepEqual(await local(seen), aware);
		else await assert.rejects(local(seen), /Retired source/);
		const { sent } = await play(`event-${branchId}`, probe);
		assert.equal(sent.includes('open favor'), active);
		assert(sent.includes('open grievance'));
		assert.equal((await read(openId)).status, 'open');
	}
	assert.equal((await command({ action: 'cancel', agreementId: openId, key: 'close', reason: 'Release' })).status, 'cancelled');
	await guards();
	rerun();
	await reload();
	assert.deepEqual(restart(storyId), { standing: aware, missed, paid });
	assert.deepEqual(await command(payment), partial);
	assert.deepEqual(await balances(), [100, 750]);
	for (const { serialized, body } of calls) {
		assert(!/PRIVATE_(GRAIN|PAID|RULING|PENDING)_CANARY/.test(serialized));
		assert(!serialized.includes(occurrence) && !serialized.includes(seen.occurrence));
		if (body.model === 'replay-narrative')
			assert.equal(serialized.includes('Run the world and its people. Write concrete in-world prose.'), mode === 'compact');
		else assert(!serialized.includes('Private pressure:'));
	}
	assert.equal(calls.length, 45);
	return { joined: true, race: true, balances: await balances(), deadline: terms.dueMinute,
		missed: missed.status, paid: paid.status, trust: pair.axes.trust, obligation: pair.axes.obligation, calls: calls.length };
}
