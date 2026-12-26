// A single-process, offline transport replay. Never accept a DB URL or provider configuration.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const commitments = process.argv[3] === '--commitments' && process.argv.length === 4;
const flags = commitments ? [] : process.argv.slice(3);
const positiveStance = flags.includes('--positive-stance');
const enforce = flags.includes('--enforce');
assert.deepEqual(process.argv.slice(2), ['--disposable-pg16', ...(commitments ? ['--commitments'] : []), ...(positiveStance ? ['--positive-stance'] : []), ...(enforce ? ['--enforce'] : [])], 'Requires explicit --disposable-pg16');
const supplemental = c => Object.keys(c.body.questions ?? {}).some(key => /^(?:s_\d|source_\d|[wc]_[\da-f]{16}$)/.test(key));
assert.equal(import.meta.url, pathToFileURL(resolve('scripts/verify-lifecycle.mjs')).href);
for (const path of ['.env', '.env.local', 'mythengine.config.json']) assert(!existsSync(path), 'Use a clean test worktree');
assert(Object.keys(process.env).every(key => key === 'PATH'), 'Run under env -i PATH="$PATH"');
if (enforce) process.env.MYTHENGINE_GM_VERIFICATION = 'enforce';
mkdirSync('.codex-run', { recursive: true });
const scratch = mkdtempSync(resolve('.codex-run', 'lifecycle-'));
const token = randomUUID();
const label = 'mythengine.lifecycle';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	env: { PATH: process.env.PATH, HOME: scratch, DOCKER_HOST: 'unix:///var/run/docker.sock' } }).trim();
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
	id = docker('run', '--pull=never', '--rm', '-d', '--name', `verify-lifecycle-${token}`, '--label', `${label}=${token}`,
		'--tmpfs', '/var/lib/postgresql/data:rw,size=256m', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=lifecycle',
		'-p', '127.0.0.1::5432', 'pgvector/pgvector:pg16');
	const info = inspectOwned();
	assert(info.Mounts.every(m => m.Type === 'tmpfs'));
	const bindings = info.NetworkSettings.Ports['5432/tcp'];
	assert.equal(bindings.length, 1);
	assert.equal(bindings[0].HostIp, '127.0.0.1');
	const port = Number(bindings[0].HostPort);
	assert(Number.isInteger(port) && port > 1024 && port !== 5432 && port !== 5433 && port <= 65535);
	const url = `postgres://postgres@127.0.0.1:${port}/lifecycle`;
	for (let i = 0; ; i++) {
		try { docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'lifecycle'); break; }
		catch (e) { if (i >= 40) throw e; await delay(250); }
	}
	Object.assign(process.env, { HOME: scratch, TMPDIR: scratch, DATABASE_URL: url, MTHERIOS_CONFIG: resolve(scratch, 'config.json'),
		MTHERIOS_DATA_ROOT: resolve(scratch, 'data'), MTHERIOS_VAULT_ROOT: resolve(scratch, 'vaults'),
		MTHERIOS_DEFAULT_VAULT: resolve(scratch, 'vaults/default'), MTHERIOS_TURN_JOBS: 'false', MTHERIOS_WIKI_AUTO_INDEX: 'false',
		MTHERIOS_WIKI_AUTO_LINT: 'false', MTHERIOS_GENERATION_TIMING: 'off', WIKI_EMBED_PROVIDER: 'local-hash', REPLAY_API_KEY: 'synthetic-only' });
	writeFileSync(process.env.MTHERIOS_CONFIG, '{}');
	globalThis.fetch = async () => { throw Error('Network disabled'); };
	execFileSync(process.execPath, ['scripts/db-migrate.mjs', '--database-url', url], { timeout: 60_000, stdio: 'pipe' });
	const { createServer } = await import('vite');
	vite = await createServer({ configFile: false, envFile: false, appType: 'custom', cacheDir: resolve(scratch, 'cache'),
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }, resolve: { alias: { $lib: resolve('src/lib') } },
		plugins: [{ name: 'test-env', resolveId: id => id === '$env/dynamic/private' ? '\0test-env' : undefined,
			load: id => id === '\0test-env' ? 'export const env = process.env;' : undefined }] });
	const load = path => vite.ssrLoadModule(`/src/lib/server/${path}.ts`);
	assert.equal((await load('env')).getServerMemoryConfig().databaseUrl, url);
	client = await load('db/client');
	const sql = client.getSqlClient();
	assert.equal((await sql`select current_database() as db`)[0].db, 'lifecycle');
	report = commitments ? await (await import('./replay-commitments.mjs')).replay(load, client, vite) : await exercise(load, sql);
} finally {
	await client?.closeDb();
	await vite?.close();
}
cleanup();
process.removeListener('exit', cleanup);
console.log(JSON.stringify(report));

async function exercise(load, sql) {
	const db = client.getDb(), schema = await load('db/schema');
	const { startAgentRun } = await load('engine/agentRuns');
	const { upsertLlmServiceSettings } = await load('engine/llmSettings');
	const { runDueBackendJobs } = await load('jobs/processor');
	const { memoryJobTypes, historyJobTypes, worldJobTypes, backgroundJobTypes } = await load('jobs/outbox');
	const { countTokens } = await vite.ssrLoadModule('/src/lib/utils/tokens.ts');
	await upsertLlmServiceSettings(['narrative', 'classifier', 'actorDecision'].map(serviceId => ({
		serviceId, enabled: true, apiKeyRef: 'REPLAY_API_KEY', contextBudget: 12000, maxTokens: 2048, temperature: 0,
		...(serviceId === 'actorDecision' ? { providerType: 'openrouter', model: 'typesafe/jev-1.13' }
			: { providerType: 'openai', baseUrl: 'http://replay.invalid/v1', model: `replay-${serviceId}` })
	})));
	const storyId = 'court';
	await db.insert(schema.stories).values({ id: storyId, title: 'Court', currentLocationId: 'hall' });
	await db.insert(schema.entities).values([
		{ storyId, id: 'hall', name: 'Great Hall', type: 'location' },
		{ storyId, id: 'aegon', name: 'Aegon', type: 'character', state: { relationship: 'self', present: true } },
		{ storyId, id: 'su', name: 'Su Lan', type: 'character', state: { present: true, locationId: 'hall',
			...(positiveStance ? { speechStyle: 'Clipped coastal vowels.' } : {}) } },
	]);
	await db.insert(schema.storyEntries).values({ storyId, id: 'opening', type: 'narration', position: 1,
		content: '[Great Hall]\nSu Lan sits beside Aegon with a book of maps.' });
	const calls = [], failures = [];
	const seenLogIds = new Set();
	const samples = [];
	let phase, scenario, step;
	globalThis.fetch = async (input, init) => {
		try {
			const url = input instanceof Request ? input.url : String(input);
			const body = JSON.parse(init.body);
			calls.push({ scenario, phase, body, serialized: init.body });
			if (url === 'https://openrouter.ai/api/alpha/decisions') {
				assert.equal(body.model, 'typesafe/jev-1.13');
				const answers = {};
				for (const [key, q] of Object.entries(body.questions)) {
					// Baseline receipt schema rejects a populated reaction. Keep both real floor calls.
					const choice = scenario === 'roll' && key === 's_0' ? 'revealed'
						: scenario === 'roll' && key === 'source_0' ? Object.keys(body.state.s_0.sentences).find(k => body.state.s_0.sentences[k].includes(statement))
						: !positiveStance && key.startsWith('stance_') ? 'none'
						: ['hinted', 'unsupported', 'evaded'].find(c => c in q.criteria) ?? Object.keys(q.criteria)[0];
					answers[key] = { type: 'choice', choice, confidence: 1, probabilities: { [choice]: 1 } };
				}
				if (supplemental({ body }) && step.failure) {
					if (step.failure === 'timeout') return Promise.reject(new DOMException('Synthetic timeout', 'TimeoutError'));
					if (step.failure === 'malformed') return new Response('{');
					for (const answer of Object.values(answers)) answer.confidence = 0.4;
				}
				return Response.json({ model: body.model, answers });
			}
			assert.equal(url, 'http://replay.invalid/v1/chat/completions');
			assert(['replay-classifier', 'replay-narrative'].includes(body.model));
			let content;
			if (body.model === 'replay-classifier') content = JSON.stringify({ update: { relationships: [] }, dueEventFeedback: [] });
			else if (body.messages[0].content.includes('currentSituation is where the story stands')) {
				content = JSON.stringify({ forecasts: [] });
			} else if (phase === 'worker') {
				const prompt = body.messages.at(-1).content;
				const accounts = [...prompt.matchAll(/^SOURCE \d+ \| sourceId: (\S+)/gm)].map(([, sourceId], i) => ({
					sourceId, summary: dialogue[i].prose,
				}));
				assert.equal(accounts.length, 20, 'Expected a full chapter request');
				content = JSON.stringify({ accounts, title: 'The map book',
					narrative: 'Su Lan and Aegon studied the coastal maps in the Great Hall. Su Lan asked about public recognition.' });
			} else if (step.continuation && body.messages.at(-1).content.includes('Continue immediately after the result')) {
				content = step.continuation;
			} else content = `[Great Hall]\n${step.prose}\n<update_world>${step.invalid ? '{bad' : JSON.stringify(step.update ?? {})}</update_world>`;
			return Response.json({ id: `mock${calls.length}`, model: body.model,
				choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
		} catch (e) { failures.push(e); throw e; }
	};
	async function play(name, spec) {
		scenario = name;
		phase = 'turn';
		step = spec;
		const from = calls.length;
		const [{ server_version }] = await sql`select server_version from stories where id=${storyId}`;
		const turn = { storyId, clientTurnId: name, playerText: spec.action, actionType: step.continuation ? 'do' : 'say', localVersion: server_version,
			clientContext: { locationId: 'hall', presentNpcIds: ['su'], deferStateExtraction: true } };
		const start = performance.now();
		const result = await startAgentRun({ turn, wait: true }, storyId);
		const turnMs = performance.now() - start;
		if (failures.length) throw failures[0];
		assert.equal(result.status, 'completed', result.error);
		const entries = await sql`select id, parent_id, content, metadata from story_entries where metadata->>'clientTurnId'=${name} order by position`;
		assert.equal(entries.length, 2);
		const [player, entry] = entries;
		assert.equal(player.content, spec.action);
		assert.equal(entry.parent_id, player.id);
		assert(entry.content.includes(step.continuation ?? step.prose) && !entry.content.includes('<update_world>'));
		assert(entry.metadata.gmTurnReceipt, `Missing persisted GM receipt for ${name}: ${result.result.turn.warnings.join('; ')}`);
		assert.equal(entry.metadata.gmLed.used, !step.continuation && !step.invalid);
		if (!step.update) assert.equal(entry.metadata.gmLed.operations, 0);
		const wire = calls.slice(from);
		if (positiveStance && !spec.disabled) {
			const reaction = entry.metadata.gmTurnReceipt.floor.reactions.find(row => row.id === 'su');
			assert.equal(reaction.stance, 'agree');
			assert.deepEqual(Object.keys(reaction).sort(), ['alternative', 'id', 'name', 'odds', 'stance', 'strength']);
			assert(wire.some(c => c.body.model === 'replay-narrative' && c.serialized.includes('Manner: warm. Voice: Clipped coastal vowels.')));
		}
		if (spec.disabled) assert(!wire.some(c => c.body.questions));
		else {
			assert(wire.some(c => Object.keys(c.body.questions ?? {}).some(key => key.startsWith('manner_'))));
			assert(wire.some(c => c.body.questions?.action_risk && c.body.questions.addressee));
		}
		assert(wire.some(c => c.body.model === 'replay-narrative' && c.serialized.includes(spec.action)));
		if (name.startsWith('ordinary_')) assert.equal(wire.length, 3, name);
		phase = 'worker';
		const workerStart = performance.now();
		for (const lane of [memoryJobTypes, [...historyJobTypes, ...worldJobTypes, ...backgroundJobTypes]]) {
			for (let i = 0; ; i++) {
				assert(i < 50, 'Worker failed to drain');
				const batch = await runDueBackendJobs('lifecycle', 1, storyId, lane);
				if (!batch.claimed) break;
				assert.equal(batch.completed, 1, JSON.stringify(batch));
			}
		}
		const workerMs = performance.now() - workerStart;
		const [{ checkpoint }] = await sql`select metadata->'sceneCheckpoint' as checkpoint from stories where id=${storyId}`;
		assert.equal(checkpoint.projection.handoff.sourceEntryId, entry.id);
		if (failures.length) throw failures[0];
		// Count fetches, not receipts. Use fresh SQL logs only for operation names. Parallel floor requests
		// can finish in either order; distinguish Decisions payloads by their serialized length.
		const logs = (await sql`select id, operation, model, prompt_chars from api_call_logs order by created_at`).filter(row => !seenLogIds.has(row.id));
		const sent = calls.slice(from);
		const verifies = sent.filter(supplemental);
		assert.equal(verifies.length, ['mixed', 'roll', 'handoff'].includes(name) || step.failure ? 1 : 0, name);
		if (verifies.length) {
			assert.equal(verifies[0].phase, 'turn');
			assert.equal(wire.at(-1), verifies[0]);
			assert(!verifies[0].serialized.includes('<update_world>'));
		}
		if (name === 'mixed') assert.equal(sent.length, 4);
		if (name === 'roll') assert.equal(sent.length, 6);
		assert.equal(sent.filter(c => c.body.model === 'replay-classifier').length, step.continuation || step.invalid ? 1 : 0);
		assert.equal(logs.length, sent.length, `Unmatched transport/log count for ${name}`);
		for (const call of sent) {
			const index = logs.findIndex(row => row.model === call.body.model && (!call.body.questions || row.prompt_chars === call.serialized.length));
			assert.notEqual(index, -1, `Unmatched request for ${name}`);
			const [log] = logs.splice(index, 1);
			seenLogIds.add(log.id);
			call.operation = log.operation;
			assert.equal(supplemental(call), log.operation === 'turn.post_narration.verify');
			call.tokens = countTokens(call.serialized);
		}
		samples.push({ name, turnMs, workerMs });
		return { entry, turn, result, wire, checkpoint };
	}
	const dialogue = Array.from({ length: 20 }, (_, index) => {
		const i = index + 1;
		return { action: i % 2 ? `Su Lan, what is marked on page ${i}?` : `I see the inlet on page ${i}.`,
			prose: i === 20 ? 'Su Lan asks, “Will you acknowledge Valar before the court?”' : `Su Lan says, “The coast on page ${i} is drawn in blue.”` };
	});
	const ids = [];
	for (const [i, line] of dialogue.entries()) ids.push((await play(`ordinary_${i + 1}`, line)).entry.id);
	assert.equal((await sql`select id from chapters`).length, 1);
	const [chapter] = await sql`select * from chapters where number=1`;
	assert.deepEqual(chapter.metadata.sourceAccounts.map(a => a.sourceId), ids);
	const statement = 'The harbor ledger lies beneath the bronze sundial.';
	await db.insert(schema.facts).values({ storyId, id: 'ledger', subjectEntityId: 'su', title: 'Hidden ledger',
		visibility: 'secret', statement, metadata: { secret: { leak: { conditions: [{ kind: 'location', locationId: 'hall' }] } } } });
	const mixed = await play('mixed', { action: "I'll give him an island.",
		prose: 'Su Lan smooths a crease in her sleeve. “Give me three days to consider your offer.” She glances toward the sundial.',
		update: { agreements: [{ action: 'create', parties: ['Su Lan', 'Aegon'], category: 'oath', terms: 'Su Lan swore allegiance to Aegon.', secrecy: 'known' }] } });
	const gm = mixed.wire.find(c => c.body.model === 'replay-narrative');
	assert(gm.serialized.includes(statement));
	assert(gm.serialized.includes('Will you acknowledge Valar before the court?'));
	const batch = mixed.wire.find(supplemental).body;
	const keys = Object.keys(batch.questions);
	assert.deepEqual(keys.map(k => k.split('_')[0]), ['s', 'source', 'w', 'c']);
	assert.equal(batch.state.s_0.statement, statement);
	assert.equal(batch.state[keys[2]].proposal.terms, 'Su Lan swore allegiance to Aegon.');
	assert.deepEqual(batch.state[keys[3]].map(x => x.text), ['Will you acknowledge Valar before the court?', "I'll give him an island."]);
	assert.deepEqual(mixed.entry.metadata.secrets, { triggered: 1, asked: 0, verified: 0 });
	assert.deepEqual(mixed.entry.metadata.gmLed.verification, { mode: enforce ? 'enforce' : 'shadow',
		disagreements: [{ id: keys[2], path: 'agreements[0]', choice: 'unsupported' }] });
	assert.deepEqual(mixed.entry.metadata.conversationChoices, { [keys[3]]: 'evaded' });
	const exchange = checkpoint => checkpoint.exchanges.find(x => x.question.sourceEntryId === ids.at(-1));
	assert.equal(exchange(mixed.checkpoint).status, 'evaded');
	assert.equal(exchange(mixed.checkpoint).response.sourceEntryId, mixed.entry.parent_id);
	assert.equal(exchange(mixed.checkpoint).reaction.sourceEntryId, mixed.entry.id);
	assert(!mixed.entry.content.includes(statement));
	const before = calls.length;
	const { processTurn } = await load('turn/orchestrator');
	const replayStart = performance.now();
	const again = await startAgentRun({ turn: mixed.turn, wait: true }, storyId);
	assert.equal(again.id, mixed.result.id);
	const cached = await processTurn(mixed.turn);
	const replayMs = performance.now() - replayStart;
	const replayCalls = calls.length - before;
	assert.equal(cached.serverVersion, mixed.result.result.turn.serverVersion);
	assert.equal(replayCalls, 0);
	assert.equal((await sql`select id from story_entries where metadata->>'clientTurnId'='mixed'`).length, 2);
	const [fact] = await sql`select visibility from facts where id='ledger'`;
	const afterHint = { visibility: fact.visibility, reveals: (await sql`select id from story_events where type='secret_revealed'`).length,
		agreements: (await sql`select id from agreements`).length, gmOperations: mixed.entry.metadata.gmLed.operations };
	const rolled = await play('roll', { action: 'I inspect the map.',
		prose: 'Su Lan raises the map. {{roll:1d1:0:Wisdom:Check the seal}}', continuation: `The seal is intact. Su Lan says, “${statement}”` });
	assert.equal(rolled.entry.metadata.stateExtraction.mode, 'deferred');
	assert.equal(rolled.entry.metadata.gmTurnReceipt.stateExtractionStatus, 'queued');
	assert(rolled.entry.content.includes('Su Lan raises the map.') && !rolled.entry.content.includes('{{roll:'));
	assert(rolled.wire.some(c => c.operation === 'turn.pi.narration'));
	assert(calls.some(c => c.phase === 'worker' && c.operation === 'turn.state_extraction' && c.serialized.includes(statement)));
	const [done] = await sql`select metadata->'gmTurnReceipt' as receipt from story_entries where id=${rolled.entry.id}`;
	assert.equal(done.receipt.stateExtractionStatus, 'succeeded');
	const proof = rolled.wire.find(supplemental).body;
	assert.deepEqual(Object.keys(proof.questions), ['s_0', 'source_0']);
	assert(Object.values(proof.state.s_0.sentences).some(s => s.includes(statement) && rolled.entry.content.includes(s)));
	assert.equal(rolled.entry.metadata.secrets.verified, 1);
	const beforeReplay = calls.length;
	assert.equal((await startAgentRun({ turn: rolled.turn, wait: true }, storyId)).id, rolled.result.id);
	await processTurn(rolled.turn);
	assert.equal(calls.length, beforeReplay);
	const [known] = await sql`select visibility, metadata from facts where id='ledger'`;
	assert.equal(known.visibility, 'player_known');
	assert.equal(known.metadata.secret.revealed.entryId, rolled.entry.id);
	assert.deepEqual(Array.from(await sql`select id from story_events where type='secret_revealed'`), [{ id: known.metadata.secret.revealed.eventId }]);
	assert.equal((await sql`select id from backend_jobs where status <> 'complete'`).length, 0);
	assert.equal((await sql`select id from api_call_logs`).length, calls.length);
	assert.equal(failures.length, 0);
	const ordinary = calls.filter(c => c.scenario.startsWith('ordinary_'));
	assert.equal(ordinary.filter(c => c.phase === 'turn').length, 60);
	assert.equal(ordinary.filter(c => c.operation === 'chapter.summary').length, 1);
	assert.equal(ordinary.filter(c => c.operation === 'turn.scene_floor').length, 40);
	assert.equal(ordinary.filter(c => c.operation === 'turn.pi.investigation').length, 20);
	assert.equal(ordinary.length, 65);
	assert.equal(ordinary.filter(c => c.operation === 'plot-gardener').length, 4);
	assert.equal(ordinary.filter(supplemental).length, 0);
	assert.deepEqual(afterHint, { visibility: 'secret', reveals: 0, agreements: enforce ? 0 : 1, gmOperations: enforce ? 0 : 1 });
	const report = { afterHint, afterRoll: known.visibility, replay: { calls: replayCalls, elapsedMs: Math.round(replayMs) } };
	for (const group of ['ordinary', 'mixed', 'roll', 'all']) {
		const matches = name => group === 'all' || name.startsWith(group);
		const sent = calls.filter(c => matches(c.scenario));
		const timings = samples.filter(s => matches(s.name));
		const operations = {};
		for (const call of sent) {
			const row = operations[`${call.phase}:${call.operation}`] ??= { calls: 0, tokens: 0 };
			row.calls++;
			row.tokens += call.tokens;
		}
		const sumMs = key => Math.round(timings.reduce((total, s) => total + s[key], 0));
		report[group] = { turns: timings.length, calls: sent.length, tokens: sent.reduce((n, c) => n + c.tokens, 0),
			turnMs: sumMs('turnMs'), workerMs: sumMs('workerMs'), operations };
	}
	// Further controls are deliberately excluded from the matched 22-turn measurements.
	for (let i = 0; i < 7; i++) await play(`bridge_${i}`, { action: `Page ${i} is clear.`, prose: 'Su Lan turns the page.' });
	const answer = await play('answer', { action: 'I will acknowledge Valar before the court.', prose: 'Su Lan lowers the book.' });
	const recall = answer.wire.find(c => c.body.model === 'replay-narrative');
	for (const text of ['Earlier exchange (evaded)', 'Will you acknowledge Valar before the court?', "I'll give him an island.", 'Su Lan smooths a crease in her sleeve.']) {
		assert(recall.serialized.includes(text), `Missing compressed evidence: ${text}`);
	}
	assert.equal(exchange(answer.checkpoint).status, 'answered');
	assert.equal(exchange(answer.checkpoint).resolution.sourceEntryId, answer.entry.parent_id);
	const closed = await play('closed', { action: 'Su Lan, let us discuss Valar.', prose: 'Su Lan nods.' });
	assert(!closed.wire.find(c => c.body.model === 'replay-narrative').serialized.includes("I'll give him an island."));
	await db.insert(schema.entities).values(['Key', 'Ring'].map(name => ({ storyId, id: name.toLowerCase(), name,
		type: 'item', status: 'active', visibility: 'player_known', state: { type: 'item', ownerId: 'su', quantity: 1 } })));
	const offer = 'Su Lan offers Aegon the ring.';
	const accept = 'Su Lan hands Aegon the key.';
	const handoff = await play('handoff', { action: 'Only the key, please.',
		prose: `Su Lan says, “If the tide turns I will swear an oath.” ${offer} Aegon refuses it. ${accept}`,
		update: { agreements: [{ action: 'create', parties: ['Su Lan', 'Aegon'], category: 'oath', terms: 'Su Lan swore an oath of service.', evidence: 'If the tide turns I will swear an oath.', secrecy: 'known' }],
			effects: ['Ring', 'Key'].map((item, i) => ({ op: 'item_transfer', target: 'Su Lan', to: 'Aegon', item, quantity: 1,
				source: { quote: i ? accept : offer }, note: 'PRIVATE_FLAVOR' })) } });
	const disputed = handoff.wire.find(supplemental);
	assert(!disputed.serialized.includes('PRIVATE_FLAVOR'));
	assert.deepEqual(Object.values(disputed.body.state).map(q => q.collection), ['agreements', 'effects']);
	assert.equal(handoff.entry.metadata.gmLed.operations, enforce ? 1 : 3);
	const owner = async id => (await sql`select state->>'ownerId' as owner from entities where id=${id}`)[0].owner;
	assert.equal(await owner('key'), 'aegon');
	if (enforce) assert.equal(await owner('ring'), 'su');
	for (const failure of ['timeout', 'malformed', 'lowConfidence', 'disabled']) {
		const disabled = failure === 'disabled';
		if (disabled) await upsertLlmServiceSettings([{ serviceId: 'actorDecision', enabled: false }]);
		const terms = `Su Lan swore to guard the ${failure} tower.`;
		const fallback = await play(failure, { disabled, failure: !disabled && failure, action: `Guard the ${failure} tower?`,
			prose: 'Su Lan says, “If I survive I will swear an oath.”',
			update: { agreements: [{ action: 'create', parties: ['Su Lan', 'Aegon'], category: 'oath', terms, secrecy: 'known' }] } });
		assert.equal(fallback.entry.metadata.gmLed.verification, undefined);
		assert.equal(fallback.entry.metadata.conversationChoices, undefined);
		assert.equal(fallback.entry.metadata.gmLed.operations, 1);
		assert.equal((await sql`select id from agreements where terms=${terms}`).length, 1);
		const sent = calls.length;
		await processTurn(fallback.turn);
		assert.equal(calls.length, sent);
	}
	const invalid = await play('invalid', { invalid: true, disabled: true, action: 'Open the door.', prose: 'Su Lan opens the door.' });
	assert.equal(invalid.entry.metadata.stateExtraction.mode, 'deferred');
	assert.equal((await sql`select id from story_events where type='secret_revealed'`).length, 1);
	assert.equal((await sql`select id from api_call_logs`).length, calls.length);
	assert.equal((await sql`select id from backend_jobs where status <> 'complete'`).length, 0);
	return report;
}