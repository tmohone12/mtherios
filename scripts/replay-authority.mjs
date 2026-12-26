// A single-process, offline transport replay. Never accept a DB URL or provider configuration.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const mode = process.argv[3];
const joined = process.argv[4] === '--joined';
const rival = process.argv[4] === '--rival';
assert.deepEqual(process.argv.slice(2), ['--disposable-pg16', mode, ...(joined ? ['--joined'] : rival ? ['--rival'] : [])]);
assert(['compact', 'classic'].includes(mode));
assert.equal(import.meta.url, pathToFileURL(resolve('scripts/replay-authority.mjs')).href);
for (const path of ['.env', '.env.local', 'mythengine.config.json'])
	assert(!existsSync(path), 'Use a clean test worktree');
assert(
	Object.keys(process.env).every((key) => key === 'PATH'),
	'Run under env -i PATH="$PATH"'
);
process.env.MYTHENGINE_CONTEXT_MODE = mode;
mkdirSync('.codex-run', { recursive: true });
const scratch = mkdtempSync(resolve('.codex-run', 'lifecycle-'));
const token = randomUUID();
const label = 'mythengine.disposition';
const docker = (...args) =>
	execFileSync('docker', args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, HOME: scratch, DOCKER_HOST: 'unix:///var/run/docker.sock' },
	}).trim();
let id, vite, client, report;
function inspectOwned() {
	const [info] = JSON.parse(docker('inspect', '--type=container', id));
	assert.equal(info.Id, id);
	assert.equal(info.Config.Labels[label], token);
	return info;
}
function cleanup() {
	if (id) {
		inspectOwned();
		docker('rm', '-fv', id);
		id = null;
	}
	rmSync(scratch, { recursive: true, force: true });
}
process.once('exit', cleanup);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(1));
try {
	id = docker(
		'run',
		'--pull=never',
		'--rm',
		'-d',
		'--name',
		`replay-authority-${token}`,
		'--label',
		`${label}=${token}`,
		'--tmpfs',
		'/var/lib/postgresql/data:rw,size=768m',
		'-e',
		'POSTGRES_HOST_AUTH_METHOD=trust',
		'-e',
		'POSTGRES_DB=lifecycle',
		'-p',
		'127.0.0.1::5432',
		'pgvector/pgvector:pg16'
	);
	const info = inspectOwned();
	assert(info.Mounts.every((m) => m.Type === 'tmpfs'));
	const bindings = info.NetworkSettings.Ports['5432/tcp'];
	assert.equal(bindings.length, 1);
	assert.equal(bindings[0].HostIp, '127.0.0.1');
	const port = Number(bindings[0].HostPort);
	assert(Number.isInteger(port) && port > 1024 && port !== 5432 && port !== 5433 && port <= 65535);
	const url = `postgres://postgres@127.0.0.1:${port}/lifecycle`;
	for (let i = 0; ; i++) {
		try {
			docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'lifecycle');
			break;
		} catch (e) {
			if (i >= 40) throw e;
			await delay(250);
		}
	}
	Object.assign(process.env, {
		HOME: scratch,
		TMPDIR: scratch,
		DATABASE_URL: url,
		MTHERIOS_CONFIG: resolve(scratch, 'config.json'),
		MTHERIOS_DATA_ROOT: resolve(scratch, 'data'),
		MTHERIOS_VAULT_ROOT: resolve(scratch, 'vaults'),
		MTHERIOS_DEFAULT_VAULT: resolve(scratch, 'vaults/default'),
		MTHERIOS_TURN_JOBS: 'false',
		MTHERIOS_WIKI_AUTO_INDEX: 'false',
		MTHERIOS_WIKI_AUTO_LINT: 'false',
		MTHERIOS_GENERATION_TIMING: 'off',
		WIKI_EMBED_PROVIDER: 'local-hash',
		REPLAY_API_KEY: 'synthetic-only',
	});
	writeFileSync(process.env.MTHERIOS_CONFIG, '{}');
	globalThis.fetch = async () => {
		throw Error('Network disabled');
	};
	const rerun = joined ? await (await import('./replay-joined.mjs')).migrations(url, scratch, mode === 'classic')
		: execFileSync(process.execPath, ['scripts/db-migrate.mjs', '--database-url', url], { timeout: 60_000, stdio: 'pipe' });
	const { createServer } = await import('vite');
	vite = await createServer({
		configFile: false,
		envFile: false,
		appType: 'custom',
		cacheDir: resolve(scratch, 'cache'),
		server: { middlewareMode: true, hmr: false, ws: false, watch: null },
		resolve: { alias: { $lib: resolve('src/lib') } },
		plugins: [
			{
				name: 'test-env',
				resolveId: (id) => (id === '$env/dynamic/private' ? '\0test-env' : undefined),
				load: (id) => (id === '\0test-env' ? 'export const env = process.env;' : undefined),
			},
		],
	});
	const load = (path) => vite.ssrLoadModule(`/src/lib/server/${path}.ts`);
	assert.equal((await load('env')).getServerMemoryConfig().databaseUrl, url);
	client = await load('db/client');
	const sql = client.getSqlClient();
	assert.equal((await sql`select current_database() as db`)[0].db, 'lifecycle');
	report = await exercise(load, sql, rerun);
} finally {
	await client?.closeDb();
	await vite?.close();
}
cleanup();
process.removeListener('exit', cleanup);
console.log(JSON.stringify(report));

async function exercise(load, sql, rerun) {
	let db = client.getDb(),
		schema = await load('db/schema');
	const { startAgentRun } = await load('engine/agentRuns');
	const { upsertLlmServiceSettings } = await load('engine/llmSettings');
	const { countTokens } = await vite.ssrLoadModule('/src/lib/utils/tokens.ts');
	await upsertLlmServiceSettings(
		['narrative', 'classifier', ...(rival ? ['strategicWorldBrain'] : ['actorDecision'])].map((serviceId) => ({
			serviceId,
			enabled: true,
			apiKeyRef: 'REPLAY_API_KEY',
			contextBudget: 12000,
			maxTokens: 2048,
			temperature: 0,
			...(serviceId === 'actorDecision'
				? { providerType: 'openrouter', model: 'typesafe/jev-1.13' }
				: { providerType: 'openai', baseUrl: 'http://replay.invalid/v1', model: `replay-${serviceId}` }),
		}))
	);
	const storyId = 'court';
	if (joined && mode === 'classic') {
		const rows = await sql`update stories set current_location_id='hall' where id='court' returning title`;
		assert.equal(rows[0].title, 'Court');
	} else await db.insert(schema.stories).values({ id: storyId, title: 'Court', currentLocationId: 'hall' });
	await db.insert(schema.entities).values([
		{ storyId, id: 'hall', name: 'Great Hall', type: 'location' },
		{ storyId, id: 'aegon', name: 'Aegon', type: 'character', state: { relationship: 'self', present: true } },
		{
			storyId,
			id: 'su',
			name: 'Su Lan',
			type: 'character',
			state: { present: true, locationId: 'hall', relationship: { level: -18 } },
		},
		{ storyId, id: 'bo', name: 'Bo Wen', type: 'character', state: { present: true, locationId: 'hall' } },
	]);
	await db.insert(schema.storyEntries).values({
		storyId,
		id: 'opening',
		type: 'narration',
		position: 1,
		content: '[Great Hall]\nSu Lan sits beside Aegon with a book of maps.',
	});
	const { createContextCheckpoint, revertToContextCheckpoint, exportBackendStory } = await load('memory/canonical');
	const { importWorldDatabaseBundle } = await load('db/worldDatabaseImport');
	const bundle = JSON.parse(JSON.stringify(await exportBackendStory(storyId)));
	const replace = () =>
		importWorldDatabaseBundle({
			bundle,
			options: {
				preserveIds: true,
				replaceExisting: true,
				syncWiki: false,
				sourceProjectId: bundle.shelf.id,
				destinationProjectId: bundle.shelf.id,
			},
		});
	assert.equal((await replace()).ok, true);
	const { checkpoint } = await createContextCheckpoint(storyId);
	const revert = () => revertToContextCheckpoint(storyId, { checkpointId: checkpoint.id });
	await revert();
	await reload();
	assert.deepEqual((await sql`select state from entities where id='su'`)[0].state.relationship, { level: -18 });
	const calls = [],
		failures = [];
	let step;
	globalThis.fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (init.method === 'DELETE' && new URL(url).pathname.startsWith('/collections/')) throw Error('Offline wiki cleanup');
		try {
			const body = JSON.parse(init.body);
			calls.push({ body, serialized: init.body });
			if (url === 'https://openrouter.ai/api/alpha/decisions') {
				assert.equal(body.model, 'typesafe/jev-1.13');
				const answers = {};
				for (const [key, q] of Object.entries(body.questions)) {
					const choice = key.startsWith('stance_') ? 'none' : Object.keys(q.criteria)[0];
					answers[key] = { type: 'choice', choice, confidence: 1, probabilities: { [choice]: 1 } };
				}
				return Response.json({ model: body.model, answers });
			}
			assert.equal(url, 'http://replay.invalid/v1/chat/completions');
			if (rival && body.model === 'replay-strategicWorldBrain') return Response.json({ id: 'chronicle', model: body.model,
				choices: [{ message: { role: 'assistant', content: '{"happenings":[]}' }, finish_reason: 'stop' }] });
			assert(['replay-classifier', 'replay-narrative'].includes(body.model));
			if (step.roll && body.model === 'replay-narrative' && !body.messages.some(m => m.role === 'tool')) {
				await step.roll();
				const roll = { name: 'gmRollDice', arguments: JSON.stringify({ reason: 'Weather', diceExpression: '1d6' }) };
				return Response.json({ id: 'roll', model: body.model, choices: [{ finish_reason: 'tool_calls',
					message: { role: 'assistant', content: null, tool_calls: [{ id: 'roll-1', type: 'function', function: roll }] } }] });
			}
			const content =
				body.model === 'replay-classifier'
					? JSON.stringify({ update: step.update, dueEventFeedback: [] })
					: `[Great Hall]\n${step.prose}\n<update_world>${step.fallback ? '{bad' : JSON.stringify(step.update ?? {})}</update_world>`;
			return Response.json({
				id: `mock${calls.length}`,
				model: body.model,
				choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
			});
		} catch (e) {
			failures.push(e);
			throw e;
		}
	};
	async function play(name, spec, storyId = 'court', cast = ['hall', 'su', 'bo']) {
		step = spec;
		const from = calls.length;
		const [{ server_version }] = await sql`select server_version from stories where id=${storyId}`;
		const turn = {
			storyId,
			clientTurnId: name,
			playerText: spec.action ?? 'Su Lan, what now?',
			actionType: 'say',
			localVersion: server_version,
			clientContext: { locationId: cast[0], presentNpcIds: cast.slice(1), deferStateExtraction: true },
		};
		const start = performance.now();
		const result = await startAgentRun({ turn, wait: true }, storyId);
		const turnMs = performance.now() - start;
		if (failures.length) throw failures[0];
		assert.equal(result.status, 'completed', result.error);
		const entries =
			await sql`select id, parent_id, content, metadata from story_entries where story_id=${storyId} and metadata->>'clientTurnId'=${name} order by position`;
		assert.equal(entries.length, 2);
		const [player, entry] = entries;
		assert.equal(entry.parent_id, player.id);
		assert(entry.content.includes(step.continuation ?? step.prose) && !entry.content.includes('<update_world>'));
		const wire = calls.slice(from);
		const gm = wire.filter((c) => c.body.model === 'replay-narrative');
		assert(!wire.some(c => c.serialized.includes('PRIVATE_AUDIT_CANARY')));
		assert.equal(gm.length, spec.roll ? 2 : 1);
		if (spec.roll) {
			assert(gm[1].body.messages.some(m => m.role === 'tool'));
			spec.rounds = gm.map(c => c.serialized.includes('Private pressure:'));
		}
		const sent = gm[0].serialized;
		const without = sent.replace(/\\n<private_standing>[\s\S]*?<\/private_standing>/g, '');
		console.log(
			mode,
			name,
			wire.length,
			countTokens(sent),
			Math.round(turnMs),
			'cueTokens',
			countTokens(sent) - countTokens(without),
			result.result.turn.warnings
		);
		return { sent, entry, turn };
	}
	async function reload() {
		await client.closeDb();
		db = client.getDb();
		sql = client.getSqlClient();
	}
	if (rival) return (await import('./replay-rival.mjs')).exerciseRival({ load, client, vite, play, reload, calls, mode });
	const first = await play('first', {
		prose: 'Aegon helps Su Lan at the gate.',
		update: { observation: { observerId: 'su', known: true } },
	});
	const probe = { prose: 'Su Lan sets down the map.' };
	const neutral = await play('neutral', probe);
	assert(!neutral.sent.includes('Private pressure:'));
	const engine = await load('engine/command');
	assert.equal(typeof engine.executeLocalStandingCommand, 'function', 'missing authenticated local command boundary');
	const { randomBytes } = await import('node:crypto');
	const auth = randomBytes(32),
		key = randomBytes(32);
	const local = (input, k = key, dest = storyId) => engine.executeLocalStandingCommand(dest, input, auth, k);
	const inspect = () => local({ op: 'inspect' });
	await assert.rejects(inspect, /permission/);
	const enable = (id, model = 'replay-narrative') => {
		const file = resolve(scratch, 'operator.json');
		writeFileSync(
			file,
			JSON.stringify({
				storyId: id,
				token: auth.toString('hex'),
				narratorUrl: 'http://replay.invalid/v1',
				model,
			}),
			{ mode: 0o600 }
		);
		process.env.MYTHENGINE_STANDING_GRANT = file;
	};
	enable(storyId);
	const digest = (content) => createHash('sha256').update(content).digest('hex');
	const act = {
		op: 'establish',
		entryId: first.entry.id,
		parentId: first.entry.parent_id,
		branchId: 'main',
		ordinal: 0,
		sourceDigest: digest(first.entry.content),
		agentId: 'aegon',
		targetId: 'su',
		placeId: 'hall',
		kind: 'help',
		severity: 4,
		rolesEligibleAtEvent: true,
	};
	await assert.rejects(engine.executeLocalStandingCommand(storyId, act, randomBytes(32)), /permission/);
	await assert.rejects(local(act, key, 'other'), /permission/);
	for (const patch of [
		{ sourceDigest: '0'.repeat(64) },
		{ rolesEligibleAtEvent: false },
		{ agentId: 'hall' },
		{ targetId: 'aegon' },
		{ parentId: 'opening' },
		{ placeId: 'su' },
		{ branchId: 'alt' },
		{ access: {} },
	])
		await assert.rejects(local({ ...act, ...patch }));
	await db.insert(schema.storyEvents).values({
		id: 'generic',
		storyId,
		type: 'imported_memory',
		title: 'A favor',
		body: first.entry.content,
		status: 'committed',
		visibility: 'player_known',
		actorEntityIds: ['aegon'],
		targetEntityIds: ['su'],
		sourceEntryIds: [first.entry.id],
		locationId: 'hall',
		metadata: { witnesses: ['su'], observation: { observerId: 'su', directAtEvent: true } },
	});
	assert.deepEqual(await inspect(), { acts: [], pairs: [] });
	if (joined) await (await import('./replay-joined.mjs')).firstStanding(sql, () => local(act), replace, () => exportBackendStory(storyId));
	const race = await Promise.allSettled([local(act), local(act)]);
	assert(race.every((r) => r.status === 'fulfilled'));
	const pending = await inspect();
	assert.equal(pending.acts.length, 1);
	assert.deepEqual(pending.pairs, []);
	const occurrence = pending.acts[0].occurrence;
	const seen = {
		op: 'observe',
		occurrence,
		observerId: 'su',
		identityKnownAtEvent: true,
		directAtEvent: true,
		eligibleAtEvent: true,
	};
	for (const patch of [
		{ observerId: 'bo' },
		{ directAtEvent: false },
		{ identityKnownAtEvent: false },
		{ eligibleAtEvent: false },
	])
		await assert.rejects(local({ ...seen, ...patch }));
	await Promise.all([local(seen), local(seen)]);
	await reload();
	const positive = await inspect();
	assert.equal(positive.pairs.length, 1);
	assert.equal(positive.pairs[0].axes.obligation, 16);
	// Fresh Node and Vite module graph. No credential in argv, URL, logs or environment.
	const restart = destination => JSON.parse(execFileSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`
		import {createServer} from 'vite';
		import {readFileSync} from 'node:fs';
		import {resolve} from 'node:path';
		globalThis.fetch=async()=>{throw Error('offline')};
		const vite=await createServer({configFile:false,envFile:false,cacheDir:resolve(process.env.HOME,'restart'),
			server:{middlewareMode:true,hmr:false,ws:false,watch:null},resolve:{alias:{$lib:resolve('src/lib')}},
			plugins:[{name:'offline',resolveId:id=>id==='$env/dynamic/private'?'virtual:env':undefined,
			load:id=>id==='virtual:env'?'export const env=process.env':undefined}]});
		const load=name=>vite.ssrLoadModule('/src/lib/server/'+name+'.ts');
		const command=await load('engine/standingBackup');
		const standing=await command.executeLocalStandingCommand(${JSON.stringify(destination)},{op:'inspect'},readFileSync(0));
		let result=standing;
		if (${joined}) {
			const {runDeliveryCommand}=await load('factions/delivery');
			const read=agreementId=>runDeliveryCommand('court',{action:'read',agreementId});
			result={standing, missed:await read('PRIVATE_GRAIN_CANARY'), paid:await read('PRIVATE_PAID_CANARY')};
		}
		await (await load('db/client')).closeDb();await vite.close();
		process.stdout.write(JSON.stringify(result));`,
		],
		{ input: auth, timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'] }
	).toString());
	if (joined) return (await import('./replay-joined.mjs')).joined({
		load, client, vite, local, inspect, play, probe, reload, restart, rerun,
		act, seen, digest, positive, replace, revert, calls, storyId, mode
	});
	const next = await play('next', probe);
	assert(
		next.sent.includes('Private pressure: Su Lan → Aegon') &&
			next.sent.includes('open favor') &&
			next.sent.includes('Mask:'),
		'missing private cue'
	);
	assert(!(await play('peer', { ...probe, action: 'Bo Wen, what now?' })).sent.includes('Private pressure:'));
	delete process.env.MYTHENGINE_STANDING_GRANT;
	await assert.rejects(inspect, /permission/);
	assert(!(await play('off', probe)).sent.includes('Private pressure:'));
	enable(storyId);
	assert.deepEqual(await inspect(), positive);
	const { removeEntryTraces } = await load('memory/entryTraces');
	const remove = async (entryId) => {
		const [{ server_version }] = await sql`select server_version from stories where id=${storyId}`;
		await db.transaction((tx) =>
			removeEntryTraces(tx, { storyId, entryIds: [entryId], serverVersion: server_version })
		);
		await reload();
	};
	const { contrasts } = await import('./authority-cases.mjs');
	await contrasts({ play, load, local, inspect, act, seen, calls, reload, storyId, remove });
	assert.equal(
		(await sql`select count(*)::int n from agent_runs where continuation::text like '%Private pressure:%'`)[0].n,
		0
	);
	assert.equal(
		(await sql`select count(*)::int n from agent_run_events where data::text like '%Private pressure:%'`)[0].n,
		0
	);
	const checkpointResponse = await engine.executeEngineCommand({
		storyId,
		command: 'context.checkpoint.create',
		requestId: 'protected',
		args: {},
	});
	assert.equal(checkpointResponse.status, 'succeeded');
	const cp = checkpointResponse.result;
	assert(!JSON.stringify(checkpointResponse).includes(occurrence));
	assert.equal(checkpointResponse.projectionChanges.contextCheckpoint.id, cp.checkpoint.id);
	const stale = await local({ op: 'backup' });
	await local({ op: 'withdraw', occurrence, observerId: 'su' });
	await assert.rejects(local(seen));
	assert.deepEqual((await inspect()).pairs, []);
	const restore = (backup) => ({ op: 'restore', sourceId: storyId, remap: false, backup });
	await assert.rejects(local(restore(stale)));
	await revertToContextCheckpoint(storyId, { checkpointId: cp.checkpoint.id });
	assert.deepEqual(await inspect(), positive);
	await assert.rejects(replace);
	const { importIndexedDbBundle } = await load('memory/canonical');
	await assert.rejects(
		importIndexedDbBundle({
			bundle: { story: { id: storyId, title: 'not allowed' }, storyEntries: [] },
			options: { preserveIds: true },
		}),
		/protected story/
	);
	const ordinary = await engine.executeEngineCommand({
		command: 'story.export',
		storyId,
		requestId: 'public',
		args: {},
	});
	assert.equal(ordinary.status, 'succeeded');
	assert.equal(ordinary.result.standing, 'public-copy-only');
	assert(!JSON.stringify(ordinary).includes(occurrence));
	const copy = await exportBackendStory(storyId);
	assert.equal(copy.standing, 'public-copy-only');
	assert(!JSON.stringify(copy).includes(occurrence));
	const backup = await local({ op: 'backup' });
	assert(!JSON.stringify(backup).includes(occurrence));
	const [versionBefore] = await sql`select server_version from stories where id=${storyId}`;
	await assert.rejects(engine.executeLocalStandingCommand(storyId, restore(backup), auth));
	await assert.rejects(local({ ...restore(backup), sourceId: 'foreign' }));
	await assert.rejects(local(restore(backup), randomBytes(32)));
	assert.deepEqual((await sql`select server_version from stories where id=${storyId}`)[0], versionBefore);
	await assert.rejects(local(restore({ ...backup, tag: '0'.repeat(32) })));
	await assert.rejects(local(restore(undefined)));
	assert.deepEqual(await inspect(), positive);
	await local(restore(backup));
	await reload();
	assert.deepEqual(await inspect(), positive);
	await local({ op: 'revoke', occurrence });
	await revertToContextCheckpoint(storyId, { checkpointId: cp.checkpoint.id });
	assert.deepEqual(await inspect(), positive);
	enable('copy');
	await local({ ...restore(backup), remap: true }, key, 'copy');
	const cloned = await local({ op: 'inspect' }, key, 'copy');
	assert.deepEqual(cloned.pairs[0].axes, positive.pairs[0].axes);
	assert.notEqual(cloned.acts[0].targetId, 'su');
	assert.equal(cloned.acts[0].access.observerId, cloned.acts[0].targetId);
	const [mapped] =
		await sql`select id from context_checkpoints where story_id='copy' order by entry_position desc limit 1`;
	assert.notEqual(mapped.id, cp.checkpoint.id);
	await local({ op: 'revoke', occurrence }, key, 'copy');
	await revertToContextCheckpoint('copy', { checkpointId: mapped.id });
	assert.deepEqual(await local({ op: 'inspect' }, key, 'copy'), cloned);
	await client.closeDb();
	inspectOwned();
	assert.deepEqual(restart('copy'), cloned);
	await reload();
	enable(storyId);
	const mismatches = [];
	const check = (name, ok) => { if (!ok) mismatches.push(name); };
	const denied = async input => local(input).then(() => false, e => {
		assert.match(e.message, /Invalid standing source or roles|Retired source|Invalid observation/);
		return true;
	});
	const [player] = await sql`select state, metadata from entities where id='aegon'`;
	const mark = async ({ state = {}, metadata = {} }) => {
		await sql`update entities set state=${JSON.stringify(state)}, metadata=${JSON.stringify(metadata)} where id='aegon'`;
	};
	const peer = { ...act, ordinal: 32, agentId: 'bo', targetId: 'aegon' };
	await mark({});
	const pendingPeer = (await local(peer)).acts.find(a => a.ordinal === 32);
	for (const marker of [
		{ state: { relationship: 'self' } }, { state: { relationship: { status: 'player_character' } } },
		{ state: { isProtagonist: true } }, { state: { currentDisposition: 'self' } },
		{ metadata: { relationship: { status: 'player_character' } } },
		{ metadata: { originalMetadata: { relationship: 'player_character' } } }, { metadata: { playerPrompt: '' } },
	]) {
		await mark(marker);
		check(`admission ${JSON.stringify(marker)}`, await denied({ ...peer, ordinal: 33 }));
		check(`observation ${JSON.stringify(marker)}`, await denied({ ...seen, occurrence: pendingPeer.occurrence, observerId: 'aegon' }));
	}
	await mark(player);
	const [{ metadata: suMeta }] = await sql`select metadata from entities where id='su'`;
	await sql`update entities set metadata=metadata || '{"playerPrompt":""}'::jsonb where id='su'`;
	check('player projection', !(await inspect()).pairs.some(p => p.owner === 'su'));
	const { privatePressure } = await load('engine/standing');
	check('player cue', !(await privatePressure(storyId, 'su', 'http://replay.invalid/v1', 'replay-narrative')));
	await sql`update entities set metadata=${JSON.stringify(suMeta)} where id='su'`;
	const delayed = (await local({ ...act, ordinal: 34, agentId: 'bo' })).acts.find(a => a.ordinal === 34);
	for (const [name, branch, extra, active] of [
		['implicit', null, {}, false], ['explicit', 'main', {}, false], ['metadata', 'main', { branchId: 'main' }, false],
		['conflict', 'main', { branch_id: 'alt' }, true], ['alternate', 'alt', {}, true],
	]) {
		const meta = { ...neutral.entry.metadata, supersedesEntryId: first.entry.id, ...extra };
		await sql`update story_entries set branch_id=${branch},metadata=${JSON.stringify(meta)} where id=${neutral.entry.id}`;
		await reload();
		check(`${name} inspect`, (await inspect()).pairs.some(p => p.owner === 'su') === active);
		check(`${name} observe`, (await denied(seen)) !== active);
		if (!active) {
			check(`${name} delayed`, await denied({ ...seen, occurrence: delayed.occurrence }));
			assert.equal((await inspect()).acts.find(a => a.ordinal === 34).access, null);
		}
		check(`${name} wire`, (await play(name, probe)).sent.includes('Private pressure:') === active);
	}
	for (const id of [act.parentId, act.entryId]) {
		await sql`update story_entries set metadata=metadata || '{"branchId":"alt"}'::jsonb where id=${id}`;
		check(`alternate source ${id}`, !(await inspect()).pairs.some(p => p.owner === 'su'));
		await sql`update story_entries set metadata=metadata || '{"branchId":"main"}'::jsonb where id=${id}`;
		check(`primary source ${id}`, (await inspect()).pairs.some(p => p.owner === 'su'));
		await sql`update story_entries set metadata=metadata-'branchId' where id=${id}`;
	}
	for (const [label, flags] of [['origin', { source: 'import' }], ['nestedParent', { originalMetadata: { retired: true } }]]) {
		const [{ metadata }] = await sql`select metadata from story_entries where id=${act.parentId}`;
		await sql`update story_entries set metadata=${JSON.stringify({ ...metadata, ...flags })} where id=${act.parentId}`;
		check(`${label} source`, !(await inspect()).pairs.some(p => p.owner === 'su'));
		check(`${label} observation`, await denied(seen));
		await sql`update story_entries set metadata=${JSON.stringify(metadata)} where id=${act.parentId}`;
	}
	const revision = { storyId, type: 'correction', status: 'committed', title: 'Correction', body: 'Ledger revised.' };
	const sibling = (await local({ ...act, entryId: next.entry.id, parentId: next.entry.parent_id,
		sourceDigest: digest(next.entry.content), targetId: 'bo' })).acts.find(a => a.entryId === next.entry.id);
	await local({ ...seen, occurrence: sibling.occurrence, observerId: 'bo' });
	await db.insert(schema.storyEvents).values([
		{ ...revision, id: 'old', createdTurn: 2, sourceEntryIds: [act.entryId] },
		{ ...revision, id: 'new', createdTurn: 3, metadata: { supersedesEventId: 'old' } },
	]);
	const undo = async branchId => {
		await sql`update story_events set metadata=${JSON.stringify({ supersedesEventId: 'old', branchId })} where id='new'`;
	};
	for (const branch of ['alt', null, 'main']) {
		await undo(branch);
		await reload();
		const active = branch !== 'alt';
		const state = await inspect();
		const amount = state.pairs.find(p => p.owner === 'su')?.axes.obligation ?? 0;
		check(`chain ${branch} sibling`, state.pairs.some(p => p.owner === 'bo' && p.axes.obligation === 16));
		check(`chain ${branch} inspect ${amount}`, amount === (active ? 16 : 0));
		check(`chain ${branch} establish`, await denied(act) !== active);
		check(`chain ${branch} retry`, await denied(seen) !== active);
		if (!active) check('chain pending', await denied({ ...seen, occurrence: delayed.occurrence }));
		const sent = (await play(`chain-${branch}`, probe)).sent;
		check(`chain ${branch} wire`, sent.includes('Private pressure: Su Lan → Aegon') === active && !sent.includes('Private pressure: Bo Wen'));
		if (branch !== null) {
			const destination = `chainCopy-${branch}`;
			const archive = await local({ op: 'backup' });
			enable(destination);
			await local({ ...restore(archive), remap: true }, key, destination);
			await reload();
			const reopened = restart(destination);
			const mapped = reopened.acts.find(a => a.occurrence === delayed.occurrence);
			const cast = [mapped.placeId, mapped.targetId, mapped.agentId];
			const amount = reopened.pairs.find(p => p.owner === mapped.targetId)?.axes.obligation ?? 0;
			check(`${destination} inspect`, amount === (active ? 16 : 0));
			const request = await play(destination, probe, destination, cast);
			check(`${destination} wire`, request.sent.includes('Private pressure: Su Lan → Aegon') === active);
			const observe = () => local({ ...seen, occurrence: delayed.occurrence, observerId: mapped.targetId }, key, destination);
			if (active) {
				const accepted = await observe();
				assert.deepEqual(await observe(), accepted);
				assert(accepted.pairs.some(p => p.owner === mapped.targetId && p.subject === mapped.agentId && p.axes.obligation === 16));
			} else await assert.rejects(observe, /Retired source/);
			enable(storyId);
		}
	}
	await sql`update story_events set source_entry_ids='[]'::jsonb, metadata=${JSON.stringify({ supersedesEntryId: act.entryId })} where id='old'`;
	for (const branch of ['alt', 'main']) {
		const spec = { ...probe, roll: () => undo(branch) };
		await play(`undo-roll-${branch}`, spec);
		check(`chain roll ${branch} ${spec.rounds}`, spec.rounds.join() === (branch === 'alt' ? 'true,false' : 'false,true'));
	}
	await local({ op: 'revoke', occurrence: sibling.occurrence });
	await sql`update story_events set status='cancelled' where story_id=${storyId} and id in ('old','new')`;
	for (const [name, roll, active] of [
		['retained', () => {}, true],
		['repinned', () => enable(storyId, 'different-model'), false],
		['disabled', () => { delete process.env.MYTHENGINE_STANDING_GRANT; }, false],
		['withdrawn', async () => {
			await local({ op: 'withdraw', occurrence, observerId: 'su' });
			assert(!(await inspect()).pairs.some(p => p.owner === 'su'));
		}, false],
	]) {
		const spec = { ...probe, roll };
		await play(name, spec);
		check(`${name} tool rounds ${spec.rounds}`, spec.rounds[0] && spec.rounds[1] === active);
		enable(storyId);
	}
	// Reversing a veto cannot mint a new receipt after withdrawal or revocation.
	await sql`update story_events set status='committed' where story_id=${storyId} and id in ('old','new')`;
	await undo('main');
	await reload();
	assert.deepEqual((await inspect()).pairs, []);
	await assert.rejects(local(seen), /Invalid observation/);
	assert(!(await play('withdrawnUndo', probe)).sent.includes('Private pressure:'));
	// Settings alone can assign a player. Keep the same observed and pending acts across switches.
	await mark({ state: { present: true, locationId: 'hall' } });
	const { playerCharacterId } = await vite.ssrLoadModule('/src/lib/contracts/characterPlacement.ts');
	const { isPlayerCharacterRecord } = await vite.ssrLoadModule('/src/lib/contracts/gameplayEffects.ts');
	const configure = async id => {
		await sql`update stories set settings=coalesce(settings,'{}'::jsonb) || jsonb_build_object('playerEntityId',${id}::text) where id=${storyId}`;
	};
	await configure('aegon');
	const fresh = await play('settingsStory', { prose: 'Bo Wen helps Su Lan lift a chest. Bo Wen helps Su Lan close it.' });
	const help = { ...act, entryId: fresh.entry.id, parentId: fresh.entry.parent_id, sourceDigest: digest(fresh.entry.content), agentId: 'bo' };
	const put = async ordinal => (await local({ ...help, ordinal })).acts.find(a => a.entryId === help.entryId && a.ordinal === ordinal).occurrence;
	const granted = await put(0), waiting = await put(1);
	const history = (await local({ ...seen, occurrence: granted })).acts;
	assert.equal(history.find(a => a.occurrence === waiting).access, null);
	for (const [label, id] of [['npc', 'aegon'], ['settingsOnly', 'su'], ['back', 'aegon']]) {
		await configure(id);
		await reload();
		const rows = await sql`select id,state,metadata,status from entities where story_id=${storyId} and type='character'`;
		assert(!rows.some(isPlayerCharacterRecord));
		const actual = (await exportBackendStory(storyId)).worldDatabase.story.settings.playerEntityId;
		assert.equal(actual, id);
		assert.equal(playerCharacterId(rows, actual), id);
		const pair = (await inspect()).pairs.find(p => p.owner === 'su' && p.subject === 'bo');
		check(`${label} obligation ${pair?.axes.obligation}`, id === 'su' ? !pair : pair?.axes.obligation === 16);
		check(`${label} wire`, (await play(label, probe)).sent.includes('Private pressure: Su Lan → Bo Wen') === (id !== 'su'));
		if (id === 'su') {
			check('configured establish', await denied({ ...help, ordinal: 2 }));
			check('configured delayed observe', await denied({ ...seen, occurrence: waiting }));
		}
		check(`${label} receipts unchanged`, JSON.stringify((await inspect()).acts) === JSON.stringify(history));
	}
	const flip = { ...probe, roll: () => configure('su') };
	await play('switchOnRoll', flip);
	check(`configured rounds ${flip.rounds}`, flip.rounds[0] && !flip.rounds[1]);
	const switched = await local({ op: 'backup' });
	enable('switched');
	await local({ ...restore(switched), remap: true }, key, 'switched');
	const recovered = await local({ op: 'inspect' }, key, 'switched');
	const remappedOwner = recovered.acts.find(a => a.occurrence === granted).targetId;
	assert.notEqual(remappedOwner, 'su');
	assert.equal((await exportBackendStory('switched')).worldDatabase.story.settings.playerEntityId, remappedOwner);
	check('remapped player hidden', !recovered.pairs.some(p => p.owner === remappedOwner));
	check('remapped pending', recovered.acts.find(a => a.occurrence === waiting).access === null);
	enable(storyId);
	await sql`update stories set settings=settings-'playerEntityId', metadata=metadata || '{"playerEntityId":"su"}'::jsonb where id=${storyId}`;
	check('legacy configured player', !(await inspect()).pairs.some(p => p.owner === 'su'));
	await configure('aegon');
	check('settings override legacy', (await inspect()).pairs.some(p => p.owner === 'su' && p.axes.obligation === 16));
	assert.equal((await sql`select count(*)::int n from agent_runs where continuation::text like '%Private pressure:%'`)[0].n, 0);
	assert.equal((await sql`select count(*)::int n from agent_run_events where data::text like '%Private pressure:%'`)[0].n, 0);
	const ledger = (await play('ledger', probe)).entry;
	for (const [label, extra, active] of [
		['topSide', { branchId: 'side' }, true], ['topRetired', { retired: true }, true],
		['nestedSide', { originalMetadata: { branchId: 'side', audit: 'PRIVATE_AUDIT_CANARY' } }, true],
		['nestedRetired', { originalMetadata: { retired: true } }, true],
		['future', { validFromTurn: 9999 }, true], ['deep', { originalMetadata: { originalMetadata: { branch_id: 'side' } } }, true],
		['nestedLink', { supersedesEntryIds: undefined, originalMetadata: { supersedesEntryId: help.entryId } }, false],
		['validMain', { branchId: 'main' }, false],
	]) {
		const meta = { ...ledger.metadata, supersedesEntryIds: [help.entryId], ...extra };
		await sql`update story_entries set branch_id='main', metadata=${JSON.stringify(meta)} where id=${ledger.id}`;
		await reload();
		const amount = (await inspect()).pairs.find(p => p.owner === 'su' && p.subject === 'bo')?.axes.obligation ?? 0;
		check(`${label} inspect ${amount}`, amount === (active ? 16 : 0));
		check(`${label} retry`, await denied({ ...seen, occurrence: granted }) !== active);
		if (!active) check(`${label} delayed`, await denied({ ...seen, occurrence: waiting }));
		check(`${label} wire`, (await play(label, probe)).sent.includes('Private pressure: Su Lan → Bo Wen') === active);
	}
	const [{ current_turn: now }] = await sql`select current_turn from stories where id=${storyId}`;
	await db.insert(schema.storyEvents).values({ ...revision, id: 'mixed', createdTurn: now, metadata: { supersedesEntryId: ledger.parent_id } });
	for (const [dest, target, active] of [['parentUndo', ledger.parent_id, true], ['entryUndo', ledger.id, true], ['stillHidden', null, false]]) {
		await sql`update story_events set metadata=${JSON.stringify({ supersedesEntryId: target })} where id='mixed'`;
		const snapshot = await local({ op: 'backup' });
		enable(dest);
		await local({ ...restore(snapshot), remap: true }, key, dest);
		await reload();
		const copyState = await local({ op: 'inspect' }, key, dest);
		assert.deepEqual(restart(dest), copyState);
		const pending = copyState.acts.find(a => a.occurrence === waiting);
		check(`${dest} restored`, copyState.pairs.length === Number(active) && (!active || copyState.pairs[0].axes.obligation === 16));
		const cast = [pending.placeId, pending.targetId, pending.agentId];
		const sent = (await play(`restored-${dest}`, probe, dest, cast)).sent;
		check(`${dest} wire`, sent.includes('Private pressure: Su Lan → Bo Wen') === active && !sent.includes('→ Aegon:'));
		const delayedCopy = () => local({ ...seen, occurrence: waiting, observerId: pending.targetId }, key, dest);
		if (active) {
			const result = await delayedCopy();
			assert.equal(result.pairs[0].axes.obligation, 32);
			assert.deepEqual(await delayedCopy(), result);
		} else await assert.rejects(delayedCopy, /Retired source/);
		enable(storyId);
	}
	// #349: legacy adjacency is a veto, never an evidence link.
	const [action] = await sql`select p.id,p.metadata,p.position from story_entries p join story_entries e
		on p.story_id=e.story_id and p.position=e.position-1 and p.type='user_action'
		where e.id=${ledger.id} and p.metadata->>'clientTurnId'=e.metadata->>'clientTurnId'`;
	assert.equal(action.id, ledger.parent_id);
	assert(action.metadata.clientTurnId.trim());
	await assert.rejects(sql`update story_entries set position=${action.position} where id=${ledger.id}`,
		e => e.code === '23505' && e.constraint_name === 'story_entries_story_position_unique_idx');
	const [foreign] = await sql`select id from story_entries where story_id='stillHidden' and position=${action.position}
		and type='user_action' and metadata->>'clientTurnId'=${action.metadata.clientTurnId}`;
	assert.notEqual(foreign.id, action.id);
	const { retiredSources } = await load('engine/standingHistory');
	const cue = 'Private pressure: Su Lan → Bo Wen';
	for (const [label, veto, options = {}] of [
		['linked', true, { parent: action.id }], ['adjacent', true],
		['sideAdjacent', false, { flags: { originalMetadata: { branchId: 'side' } } }],
		['sideAction', false, { branch: 'side' }], ['retiredAction', false, { flagsParent: { originalMetadata: { retired: true } } }],
		['badNested', false, { flags: { originalMetadata: false } }],
		['conflictingTurn', false, { flagsParent: { originalMetadata: { clientTurnId: 'other' } } }],
		['blank', false, { turnId: '  ' }], ['number', false, { turnId: 12 }], ['absent', false, { turnId: null }],
		['mismatch', false, { flags: { clientTurnId: action.metadata.clientTurnId + ' ' } }],
		['gapWithForeignMatch', false, { position: -100 }], ['wrongStory', false, { parent: foreign.id }],
		['conflicting', false, { parent: help.parentId }], ['dangling', false, { parent: 'missing-action' }],
		['undoAction', false, { undo: action.id }], ['undoNarration', false, { undo: ledger.id }],
		['mainAdjacent', true, { branch: 'main' }], ['linkedAgain', true, { parent: action.id }],
	]) {
		const { parent = null, turnId = action.metadata.clientTurnId, branch = null, position = action.position } = options;
		const clientTurnId = turnId ?? undefined;
		const meta = { ...ledger.metadata, supersedesEntryId: help.entryId, clientTurnId, ...options.flags };
		const parentMeta = { ...action.metadata, clientTurnId, ...options.flagsParent };
		await sql`update story_entries set branch_id=null,parent_id=${parent},metadata=${JSON.stringify(meta)} where id=${ledger.id}`;
		await sql`update story_entries set branch_id=${branch},position=${position},metadata=${JSON.stringify(parentMeta)} where id=${action.id}`;
		await sql`update story_events set metadata=${JSON.stringify({ supersedesEntryId: options.undo })} where id='mixed'`;
		await reload();
		const state = await inspect();
		const amount = state.pairs.find(p => p.owner === 'su' && p.subject === 'bo')?.axes.obligation ?? 0;
		assert.equal(amount, veto ? 0 : 16, label);
		assert.equal(await denied({ ...seen, occurrence: granted }), veto, label);
		if (veto) await assert.rejects(local({ ...seen, occurrence: waiting }), /Retired source/);
		if (parent === null) assert(await denied({ ...help, entryId: ledger.id, parentId: action.id, sourceDigest: digest(ledger.content) }));
		assert.deepEqual((await inspect()).acts, history, label);
		assert.equal((await play(`legacy-${label}`, probe)).sent.includes(cue), !veto, label);
		if (label === 'adjacent' || label === 'linked') {
			const sources = await retiredSources(db, storyId, [{ entryId: ledger.id }]);
			assert.equal(sources.has(ledger.id), parent === null, 'only explicit linkage can clear missing');
			assert(sources.has(help.entryId));
			const dest = `legacy${label}`;
			const snapshot = await local({ op: 'backup' });
			enable(dest);
			await local({ ...restore(snapshot), remap: true }, key, dest);
			await reload();
			const cold = restart(dest);
			const pending = cold.acts.find(a => a.occurrence === waiting);
			assert.equal(pending.access, null);
			assert.deepEqual(cold.pairs, []);
			const cast = [pending.placeId, pending.targetId, pending.agentId];
			assert(!(await play(`legacy-remap-${label}`, probe, dest, cast)).sent.includes(cue));
			for (const occurrence of [granted, waiting]) {
				await assert.rejects(local({ ...seen, occurrence, observerId: pending.targetId }, key, dest), /Retired source/);
			}
			assert.deepEqual(await local({ op: 'inspect' }, key, dest), cold);
			enable(storyId);
		}
	}
	// A separate receipt survives the same inferred veto, without reviving Su's favor.
	await sql`update story_entries set parent_id=null where id=${ledger.id}`;
	const other = (await play('legacy-sibling', { prose: 'Su Lan helps Bo Wen carry the ledger.' })).entry;
	const established = await local({ ...act, entryId: other.id, parentId: other.parent_id,
		sourceDigest: digest(other.content), agentId: 'su', targetId: 'bo' });
	const otherAct = established.acts.find(a => a.entryId === other.id);
	await local({ ...seen, occurrence: otherAct.occurrence, observerId: 'bo' });
	await reload();
	const surviving = (await inspect()).pairs;
	assert.equal(surviving.length, 1);
	assert.equal(surviving[0].owner, 'bo');
	assert.equal(surviving[0].axes.obligation, 16);

	// #356: changing record identities must not change the effective revision graph.
	const score = (state, id) => state.pairs.find(p => p.open.some(c => c.occurrence === id))?.axes.obligation ?? 0;
	const receipts = state => state.acts.map(({ occurrence, access }) => [occurrence, access && { ...access, observerId: undefined }]);
	const initial = await inspect();
	for (const [label, parent, veto] of [
		['exact', null, true], ['empty', '', false], ['dangling', 'lost', false],
		['padded', null, true], ['linkedPad', action.id, true], ['nestedList', null, true],
		['eventUndo', action.id, false], ['emptyBranch', null, false],
	]) {
		const target = ['padded', 'linkedPad'].includes(label) ? ` ${help.entryId} ` : help.entryId;
		const link = label === 'nestedList'
			? { originalMetadata: { originalMetadata: { replacesIds: ['missing', `	${target} `] } } }
			: { supersedesEntryId: target };
		const undo = label === 'eventUndo' ? { originalMetadata: { supersedesEntryIds: [` ${ledger.id} `] } } : {};
		await sql`update story_events set metadata=${JSON.stringify(undo)} where id='mixed'`;
		await sql`update story_entries set parent_id=${parent}, branch_id=${label === 'emptyBranch' ? '' : null},
			metadata=${JSON.stringify({ ...ledger.metadata, ...link })} where id=${ledger.id}`;
		async function verify(dest, stage) {
			await reload();
			const state = await local({ op: 'inspect' }, key, dest);
			if (stage !== 'before') assert.deepEqual(restart(dest), state);
			const pending = state.acts.find(a => a.occurrence === waiting);
			assert.deepEqual(receipts(state), receipts(initial));
			assert.equal(score(state, otherAct.occurrence), 16);
			assert.equal(score(state, granted), veto ? 0 : 16, label);
			const retired = await retiredSources(db, dest, state.acts);
			assert.equal(retired.has(pending.entryId), veto);
			const [row] = await sql`select e.parent_id, e.metadata, p.id as action_id from story_entries e
				join story_entries p on p.story_id=e.story_id and p.position=e.position-1
				where e.story_id=${dest} and e.type='narration' and e.metadata->>'clientTurnId'='ledger'`;
			assert.equal(row.parent_id, parent === action.id ? row.action_id : parent);
			const ref = row.metadata.supersedesEntryId ?? row.metadata.originalMetadata.originalMetadata.replacesIds[1];
			assert.equal(ref.trim(), pending.entryId);
			const cast = [pending.placeId, pending.targetId, pending.agentId];
			assert.equal((await play(`identity-${label}-${stage}`, probe, dest, cast)).sent.includes(cue), !veto);
			const observe = occurrence => local({ ...seen, occurrence, observerId: pending.targetId }, key, dest);
			if (veto) {
				for (const id of [granted, waiting]) await assert.rejects(observe(id), /Retired source/);
			} else assert.deepEqual(await observe(granted), state);
			assert.deepEqual(await local({ op: 'inspect' }, key, dest), state);
			if (!veto && stage !== 'before') {
				const delayed = await observe(waiting);
				assert.equal(score(delayed, granted), 32);
				assert.deepEqual(await observe(waiting), delayed);
			}
		}
		await verify(storyId, 'before');
		const { checkpoint: saved } = await createContextCheckpoint(storyId, { label });
		const snap = await local({ op: 'backup' });
		await local(restore(snap));
		await verify(storyId, 'same');
		await revertToContextCheckpoint(storyId, { checkpointId: saved.id });
		assert.deepEqual((await inspect()).acts, initial.acts);
		const dest = `identity-${label}`;
		enable(dest);
		await local({ ...restore(snap), remap: true }, key, dest);
		await verify(dest, 'fresh');
		const [mapped] = await sql`select id from context_checkpoints where story_id=${dest} and label=${label}`;
		await revertToContextCheckpoint(dest, { checkpointId: mapped.id });
		await verify(dest, 'checkpoint');
		enable(storyId);
	}
	assert(!calls.some(c => c.body.model !== 'replay-narrative' && c.serialized.includes('Private pressure:')));
	assert.equal((await sql`select count(*)::int n from agent_runs where continuation::text like '%Private pressure:%'`)[0].n, 0);
	assert.equal((await sql`select count(*)::int n from agent_run_events where data::text like '%Private pressure:%'`)[0].n, 0);
	assert.deepEqual(mismatches, []);
	return { mode, passed: true };
}
