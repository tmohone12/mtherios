#!/usr/bin/env node
// Runs the real migration runner and engine against an ephemeral, loopback-only
// PostgreSQL container. Uses an already installed image, never the application DB.
// --built also drives the current compiled server through its HTTP routes.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import { createServer } from 'vite';
import { resolveRuntimeOptions } from './runtime-config.mjs';

const name = 'mythengine-scene-eval-' + randomUUID();
const project = process.cwd();
const built = process.argv.includes('--built');
// Replay a locally captured, synthetic GLM omission only through the loopback
// stub. The command never repeats a paid request or stores a response in git.
let omitted;
if (process.argv.includes('--replay-omission')) {
	const directory = resolve(project,'.codex-run/scene/live');
	for (const file of readdirSync(directory).filter(name=>/^private-after-[0-9a-f]{12}\.json$/.test(name))) {
		const row = JSON.parse(readFileSync(resolve(directory,file),'utf8'));
		if (row.model==='z-ai/glm-5.3-flash' && row.scenario==='private' && row.name==='after' &&
			row.response && row.response===row.narration && !row.response.includes('update_world')) omitted=row.response;
	}
	assert(omitted,'No captured missing-block reply to replay.');
}
const scratch = resolve('.codex-run/scene',name);
const config = resolve(scratch,'test.json');
const database = 'mythengine_scene_eval';
const password = randomUUID();
function docker(...args) {
	const result = spawnSync('docker',args,{env:{...process.env,POSTGRES_PASSWORD:password},encoding:'utf8',windowsHide:true});
	if (result.status !== 0) throw new Error('Local Docker operation failed: '+args[0]+' '+(result.error?.code ?? result.stderr?.slice(0,350)));
	return result.stdout.trim();
}
const id = docker('run','--rm','--pull=never','--detach','--name',name,'--tmpfs','/var/lib/postgresql/data',
	'-e','POSTGRES_USER=fixture','-e','POSTGRES_DB='+database,'-e','POSTGRES_PASSWORD',
	'-p','127.0.0.1::5432','pgvector/pgvector:pg16');
assert(/^[a-f0-9]{64}$/.test(id));
let vite;
try {
	const published = docker('port',id,'5432/tcp');
	assert(/^127\.0\.0\.1:\d+$/.test(published));
	const url = 'postgresql://fixture:'+password+'@'+published+'/'+database;
	assert(!['5432','5433'].includes(new URL(url).port));
	const dir = resolve(scratch,'drizzle');
	mkdirSync(dir,{recursive:true});
	const files = readdirSync('drizzle').filter(f=>f.endsWith('.sql')).sort();
	const last = '0071_scene_evidence.sql';
	assert(files.includes(last));
	for (const file of files.filter(f=>f<last)) copyFileSync(resolve('drizzle',file),resolve(dir,file));
	for (const key of Object.keys(process.env)) {
		if (/^(MTHERIOS_|MYTHENGINE_|DATABASE_URL|QDRANT_|MEMORY_EMBEDDING_|WIKI_EMBED_|.*(_KEY|_TOKEN|_SECRET)$)/i.test(key)) delete process.env[key];
	}
	for (const prefix of ['MYTHENGINE_', 'MTHERIOS_']) Object.assign(process.env,{
		[prefix+'DATABASE_URL']:url,[prefix+'CONFIG']:config,[prefix+'DATA_ROOT']:scratch,
		[prefix+'TURN_JOBS']:'false',[prefix+'WIKI_AUTO_INDEX']:'false',[prefix+'TEST_LOCAL_ONLY']:'true',
		[prefix+'QDRANT_URL']:'http://127.0.0.1:1',[prefix+'OLLAMA_URL']:'http://127.0.0.1:1',
	});
	Object.assign(process.env,{DATABASE_URL:url,MYTHENGINE_SCENE_EVIDENCE:'0',NODE_ENV:'test'});
	for (let attempt=1; ; attempt++) {
		try { docker('exec',id,'pg_isready','-h','127.0.0.1','-U','fixture','-d',database); break; }
		catch (err) { if (attempt===30) throw err; await delay(500); }
	}
	const migrate = () => {
		const opt = resolveRuntimeOptions([],{cwd:scratch});
		assert(opt.databaseUrl===url && opt.dataRoot===scratch && opt.configPath===config,'Isolation failed before migration.');
		const result = spawnSync(process.execPath,[resolve(project,'scripts/db-migrate.mjs')],{cwd:scratch,env:process.env,windowsHide:true,encoding:'utf8'});
		if (result.status !== 0) throw new Error((result.stderr || 'Migration failed').replaceAll(password,'[redacted]').slice(-1300));
		return result.stdout.split(/\r?\n/).filter(line=>line.startsWith('apply ')).map(line=>line.slice(6));
	};
	const before = migrate();
	assert(before.length>0 && !before.includes(last));
	console.log('Applied '+before.length+' earlier migrations in an empty test database.');
	vite = await createServer({configFile:false,envFile:false,appType:'custom',logLevel:'error', optimizeDeps:{noDiscovery:true},
		server:{middlewareMode:true,hmr:false,ws:false,watch:null},resolve:{alias:{$lib:resolve('src/lib')}},
		plugins:[{name:'scene-db-env',resolveId:id=>id==='$env/dynamic/private'?'\0scene-db-env':undefined,
			load:id=>id==='\0scene-db-env'?'export const env = process.env;':undefined}],
	});
	// Runtime config resolves .env relative to cwd. Vite already owns the
	// source root, so keep the lab independent of the checkout's settings.
	if (built) {
		const xml = 'evals/scene/Character-Definitions.xml';
		mkdirSync(resolve(scratch,'evals/scene'),{recursive:true});
		copyFileSync(resolve(project,xml),resolve(scratch,xml));
		process.chdir(scratch);
	}
	const load = file => vite.ssrLoadModule('/src/lib/server/'+file+'.ts');
	const { getServerMemoryConfig } = await load('env');
	const resolved = resolveRuntimeOptions([]);
	assert(getServerMemoryConfig().databaseUrl===url && resolved.dataRoot===scratch && resolved.configPath===config,
		'Isolation failed before opening database.');
	const {closeDb,getSqlClient} = await load('db/client');
	try {
		const fixture = await load('evals/sceneDatabase');
		await fixture.seedBeforeMigration();
		for (const file of files.filter(f=>f>=last)) copyFileSync(resolve(project,'drizzle',file),resolve(dir,file));
		assert.deepEqual(migrate(),files.filter(f=>f>=last));
		assert.deepEqual(migrate(),[]);
		console.log('Applied the additive migration once. Rerunning applied zero.');
		await fixture.verifyDatabase(omitted);
		if (built) {
			const { smokeBuilt } = await import('./eval-scene-built.mjs');
			await smokeBuilt({ project, scratch, url, sql:getSqlClient() });
		}
	} finally { await closeDb(); }
} catch (error) {
	console.error(String(error?.stack ?? error).replaceAll(password,'[redacted]').slice(-1700));
	if (error?.cause) console.error('Cause: '+String(error.cause.message).replaceAll(password,'[redacted]').slice(0,320));
	process.exitCode = 1;
} finally {
	if (built) process.chdir(project);
	try { if (vite) await vite.close(); } finally {
		docker('stop','-t','2',id);
		console.log('Stopped ephemeral PostgreSQL.');
	}
}
