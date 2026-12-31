import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRuntimeOptions, buildRuntimeEnv, safeRuntimeSummary, assertLocalPath } from './runtime-config.mjs';
import { composeCommand } from './backend.mjs';

function fixture(t) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mythengine-config-'));
	t.after(() => removeFixture(cwd));
	return { cwd, env: {} };
}

function removeFixture(directory) {
	assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
	assert.ok(path.basename(directory).startsWith('mythengine-'));
	fs.rmSync(directory, { recursive: true, force: true });
}

test('fresh install has independent targets and no automatic background work', t => {
	const context = fixture(t);
	const config = resolveRuntimeOptions([], context);
	assert.equal(config.port, 5174);
	assert.equal(config.appUrl, 'http://127.0.0.1:5174');
	assert.equal(config.databaseUrl, 'postgres://mythengine:mythengine@127.0.0.1:5433/mythengine');
	assert.equal('qdrantUrl' in config, false);
	assert.equal('qdrantCollection' in config, false);
	assert.equal(config.vaultRoot, path.join(context.cwd, 'data', 'vaults'));
	assert.equal(config.defaultVault, path.join(config.vaultRoot, 'default'));
	assert.equal(config.turnJobs, true);
	assert.equal(config.wikiAutoIndexStoryVaults, false);
	assert.equal(config.localKevEnabled, false);
	assert.equal(config.localEmbeddingsEnabled, false);
	assert.equal(config.chapterThreshold, 20);
	assert.equal(config.chaptersPerArc, 10);
	assert.deepEqual(fs.readdirSync(context.cwd), []);
});

test('the scene switch reaches the server from .env.local and an explicit zero rolls back without touching the file', t => {
	const context = fixture(t);
	const serverFlag = () => buildRuntimeEnv(resolveRuntimeOptions([],context),context.env).MYTHENGINE_SCENE_EVIDENCE;
	assert.equal(serverFlag(),'0');
	const source=path.join(context.cwd,'.env.local');
	fs.writeFileSync(source,'MYTHENGINE_SCENE_EVIDENCE=1\n');
	assert.equal(serverFlag(),'1');
	context.env.MYTHENGINE_SCENE_EVIDENCE='0';
	assert.equal(serverFlag(),'0');
	assert.equal(fs.readFileSync(source,'utf8'),'MYTHENGINE_SCENE_EVIDENCE=1\n');
});

test('local AI opt-in keeps off-mode away from Ollama and round-trips through runtime env', t => {
	const context = fixture(t);
	fs.writeFileSync(path.join(context.cwd, 'mythengine.config.json'), JSON.stringify({
		wikiEmbedProvider: 'ollama', memoryEmbeddingProvider: 'ollama', memoryEmbeddingModel: 'nomic-embed-text',
	}));
	const off = resolveRuntimeOptions([], context);
	assert.equal(off.wikiEmbedProvider, 'disabled');
	assert.equal(off.memoryEmbeddingProvider, '');
	const on = resolveRuntimeOptions(['--local-kev', '--local-embeddings'], context);
	assert.equal(on.wikiEmbedProvider, 'ollama');
	assert.equal(on.memoryEmbeddingProvider, 'ollama');
	const roundTrip = resolveRuntimeOptions([], { ...context, env: buildRuntimeEnv(on, {}) });
	assert.equal(roundTrip.localKevEnabled, true);
	assert.equal(roundTrip.localEmbeddingsEnabled, true);
	assert.equal(resolveRuntimeOptions(['--no-local-kev'], { ...context, env: buildRuntimeEnv(on, {}) }).localKevEnabled, false);
});

test('local AI off leaves remote embedding providers intact', t => {
	const context = fixture(t);
	const remote = resolveRuntimeOptions(['--memory-embedding-provider', 'openrouter'], context);
	assert.equal(remote.wikiEmbedProvider, 'openrouter');
	assert.equal(remote.memoryEmbeddingProvider, 'openrouter');
});

test('disabled or explicitly requested Ollama wiki embeddings cannot fetch without opt-in', async t => {
	const { embedMany } = await import('./wiki-core/lib/embeddings.mjs');
	const previousFetch = globalThis.fetch;
	const previousNew = process.env.MYTHENGINE_LOCAL_EMBEDDINGS;
	const previousOld = process.env.MTHERIOS_LOCAL_EMBEDDINGS;
	process.env.MYTHENGINE_LOCAL_EMBEDDINGS = 'false';
	process.env.MTHERIOS_LOCAL_EMBEDDINGS = 'false';
	let requests = 0;
	globalThis.fetch = async () => { requests++; throw Error('Unexpected model request'); };
	t.after(() => {
		globalThis.fetch = previousFetch;
		for (const [key, value] of [['MYTHENGINE_LOCAL_EMBEDDINGS', previousNew], ['MTHERIOS_LOCAL_EMBEDDINGS', previousOld]]) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	});
	await assert.rejects(embedMany(['query'], { provider: 'disabled' }), /Local embeddings are off/);
	await assert.rejects(embedMany(['query'], { provider: 'ollama' }), /Local embeddings are off/);
	assert.equal(requests, 0);
});

test('CLI beats new env, legacy env and preferred config; no config secret merging', t => {
	const context = fixture(t);
	fs.writeFileSync(path.join(context.cwd, 'mtherios.config.json'), JSON.stringify({port: 5200, wikiEmbedApiKey: 'legacy-secret'}));
	assert.equal(resolveRuntimeOptions([], context).port, 5200);
	fs.writeFileSync(path.join(context.cwd, 'mythengine.config.json'), JSON.stringify({port: 5201}));
	assert.equal(resolveRuntimeOptions([], context).port, 5201);
	assert.equal(resolveRuntimeOptions([], context).wikiEmbedApiKey, '');
	context.env = { PORT: '5202', MTHERIOS_PORT: '5203', MYTHENGINE_PORT: '5204' };
	assert.equal(resolveRuntimeOptions([], context).port, 5204);
	assert.equal(resolveRuntimeOptions(['--port', '5205'], context).port, 5205);
	assert.equal(resolveRuntimeOptions(['--config', 'mtherios.config.json', '--port', '5206'], context).wikiEmbedApiKey, 'legacy-secret');
	assert.deepEqual(context.env, { PORT: '5202', MTHERIOS_PORT: '5203', MYTHENGINE_PORT: '5204' });
});

test('inherited env cannot silently connect to Mtherios or its data', t => {
	const context = fixture(t);
	for (const env of [
		{DATABASE_URL:'postgres://mtherios:private@127.0.0.1:5432/mtherios'},
		{MTHERIOS_DATA_ROOT:path.dirname(context.cwd)},
	]) assert.throws(() => resolveRuntimeOptions([], {...context, env}), /MythEngine isolation/);
	const shared = resolveRuntimeOptions(['--allow-shared-runtime'], {...context, env:{PORT:'5173'}});
	assert.equal(shared.port, 5173);
	assert.equal(shared.allowSharedRuntime, true);
	const replacement = resolveRuntimeOptions(['--port', '5173'], context);
	assert.equal(replacement.appUrl, 'http://127.0.0.1:5173');
	assert.equal(replacement.allowSharedRuntime, false);
	assert.equal(new URL(replacement.databaseUrl).port, '5433');
	assert.throws(() => resolveRuntimeOptions(['--port', 'NaN'], context), /Invalid application port/);
});

test('legacy Qdrant settings are ignored without breaking startup', t => {
	const context = fixture(t);
	fs.writeFileSync(path.join(context.cwd, 'mythengine.config.json'), JSON.stringify({
		qdrantUrl: 'http://localhost:6333', qdrantCollection: 'legacy_wiki', port: 5200,
	}));
	const config = resolveRuntimeOptions([], { ...context, env: { QDRANT_URL: 'http://localhost:6333', QDRANT_COLLECTION: 'legacy_wiki' } });
	assert.equal(config.port, 5200);
	assert.equal('qdrantUrl' in config, false);
	assert.equal('qdrantCollection' in config, false);
	const env = buildRuntimeEnv(config, {});
	assert.equal('QDRANT_URL' in env, false);
	assert.equal('QDRANT_COLLECTION' in env, false);
});

test('path isolation follows junctions and accepts nonexistent descendants', t => {
	const context = fixture(t);
	assert.doesNotThrow(() => assertLocalPath(path.join(context.cwd,'data','new'),context.cwd));
	assert.throws(() => assertLocalPath(path.join(context.cwd,'..','other'),context.cwd), /isolation/);
	const outside=fs.mkdtempSync(path.join(os.tmpdir(),'mythengine-outside-'));
	t.after(() => removeFixture(outside));
	fs.symlinkSync(outside,path.join(context.cwd,'linked'),process.platform==='win32'?'junction':'dir');
	assert.throws(() => assertLocalPath(path.join(context.cwd,'linked','new'),context.cwd), /isolation/);
});

test('the daemon forwards the exact GM verification opt-in, defaulting to shadow', t => {
	const context = fixture(t);
	for (const value of ['enforce', 'ENFORCE', undefined]) {
		const options = resolveRuntimeOptions([], { ...context, env: { MYTHENGINE_GM_VERIFICATION: value } });
		assert.equal(buildRuntimeEnv(options, {}).MYTHENGINE_GM_VERIFICATION, value === 'enforce' ? 'enforce' : 'shadow');
	}
});

test('resolved env aliases agree and config diagnostics cannot disclose credentials', t => {
	const context = fixture(t);
	const config = resolveRuntimeOptions([], {...context,env:{MYTHENGINE_TURN_JOBS:'false',WIKI_EMBED_API_KEY:'private-key'}});
	const env = buildRuntimeEnv(config, {});
	assert.equal(env.MYTHENGINE_DATA_ROOT,env.MTHERIOS_DATA_ROOT);
	assert.equal(env.MYTHENGINE_DATABASE_URL,env.DATABASE_URL);
	assert.equal(env.MYTHENGINE_TURN_JOBS,'false');
	assert.equal(env.MTHERIOS_TURN_JOBS,'false');
	assert.equal(JSON.stringify(safeRuntimeSummary(config)).includes('private-key'),false);
});

test('Compose owns only MythEngine resources and never drops volumes on down', t => {
	const config=resolveRuntimeOptions([],fixture(t));
	const command=composeCommand('up',config);
	assert.deepEqual(command.args.slice(0,3),['compose','--project-name','mythengine']);
	assert.ok(command.args.includes('mythengine-db'));
	assert.ok(!command.args.some(x=>x.includes('mtherios')));
	assert.equal(command.env.MYTHENGINE_DB_PORT,'5433');
	assert.equal(command.env.MYTHENGINE_DB_NAME,'mythengine');
	assert.equal('MYTHENGINE_QDRANT_PORT' in command.env, false);
	assert.ok(!command.args.includes('qdrant'));
	assert.ok(!composeCommand('down',config).args.includes('--volumes'));
	assert.throws(()=>composeCommand('prune',config),/Use backend/);
	const localCompose=fs.readFileSync(new URL('../docker-compose.yml',import.meta.url),'utf8');
	const vpsCompose=fs.readFileSync(new URL('../deploy/vps/compose.yaml',import.meta.url),'utf8');
	for (const compose of [localCompose, vpsCompose]) assert.doesNotMatch(compose, /qdrant|vectors/i);
	assert.match(localCompose, /mythengine-db/);
});

test('the transformers provider defaults to the local bekko model at its native width', t => {
	const context = fixture(t);
	fs.writeFileSync(path.join(context.cwd, 'mythengine.config.json'), JSON.stringify({
		memoryEmbeddingProvider: 'transformers', wikiEmbedProvider: 'transformers',
	}));
	const config = resolveRuntimeOptions([], context);
	assert.equal(config.memoryEmbeddingProvider, 'transformers');
	assert.equal(config.memoryEmbeddingModel, 'hotchpotch/bekko-embedding-v1-a25m');
	assert.equal(config.memoryEmbeddingDimensions, 384);
	assert.equal(config.wikiEmbedModel, 'hotchpotch/bekko-embedding-v1-a25m');
	assert.equal(config.wikiEmbedDimensions, 384);
	assert.equal(config.modelCacheDir, path.join(context.cwd, 'data', 'models'));
	const env = buildRuntimeEnv(config);
	assert.equal(env.MEMORY_EMBEDDING_DIMENSIONS, '384');
	assert.equal(env.WIKI_EMBED_DIMENSIONS, '384');
	assert.equal(env.MYTHENGINE_MODEL_CACHE_DIR, config.modelCacheDir);
	// The in-process provider is not the Ollama opt-in: it stays configured without --local-embeddings.
	assert.equal(config.localEmbeddingsEnabled, false);
	assert.equal(config.wikiEmbedProvider, 'transformers');
});

test('other providers keep their previous model and width defaults', t => {
	const context = fixture(t);
	const config = resolveRuntimeOptions([], context);
	assert.equal(config.wikiEmbedModel, 'openai/text-embedding-3-small');
	assert.equal(config.wikiEmbedDimensions, 768);
	assert.equal(config.memoryEmbeddingModel, '');
	assert.equal(config.memoryEmbeddingDimensions, 1536);
});
