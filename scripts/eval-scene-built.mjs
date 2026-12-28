// Companion to eval-scene-db.mjs --built. Only the compiled server and the
// HTTP boundary differ from the in-process replay. The game stays synthetic.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { Socket } from 'node:net';
import { basename, dirname, resolve } from 'node:path';
import { resolveRuntimeOptions } from './runtime-config.mjs';
import { checkLoreEditors } from './eval-lore-editors.mjs';
import { checkMcpAuthoring } from './eval-mcp-authoring.mjs';

const host = '127.0.0.1';
const storyId = 'fixture_feast';
const database = 'mythengine_scene_eval';

// Preloaded only in the child. Even if a default changes, no provider,
// embedding client or background task can connect to a non-fixture service.
if (import.meta.url.endsWith('?loopback')) {
	const allowed = new Set([new URL(process.env.DATABASE_URL).port, new URL(process.env.QDRANT_URL).port]);
	const connect = Socket.prototype.connect;
	Socket.prototype.connect = function (...args) {
		const [first, second] = Array.isArray(args[0]) ? args[0] : args;
		const options = typeof first === 'object' ? first : { port:first, host:second };
		if (options?.host !== host || !allowed.has(String(options.port))) {
			throw new Error('Built scene lab blocked a connection outside the fixture.');
		}
		return connect.apply(this, args);
	};
}

async function listen(server) {
	server.listen(0, host);
	await once(server, 'listening');
	return server.address().port;
}

function labEnv(scratch, url, port, stub) {
	// Intentionally do not inherit NODE_OPTIONS, API credentials, app paths,
	// proxy settings or any other application overrides from the live shell.
	const env = {
		...(process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR} : {}),
		HOME:scratch, USERPROFILE:scratch, TEMP:scratch, TMP:scratch, TMPDIR:scratch,
		HOST:host, PORT:String(port), DATABASE_URL:url, NODE_ENV:'production',
		MYTHENGINE_CONFIG:resolve(scratch,'built.json'), MYTHENGINE_DATA_ROOT:resolve(scratch,'built-data'),
		MYTHENGINE_TURN_JOBS:'false', MYTHENGINE_TEST_LOCAL_ONLY:'true', MYTHENGINE_SCENE_EVIDENCE:'1',
		QDRANT_URL:stub, OLLAMA_URL:stub, WIKI_EMBED_PROVIDER:'disabled', WIKI_EMBED_BASE_URL:stub,
	};
	const options = resolveRuntimeOptions([], {cwd:scratch,env});
	assert(options.databaseUrl === url && options.configPath === env.MYTHENGINE_CONFIG && options.dataRoot === env.MYTHENGINE_DATA_ROOT);
	assert(options.host === host && options.port === port && options.qdrantUrl === stub && options.ollamaUrl === stub);
	assert(!options.turnJobs && !options.chapterRunnerEnabled && !options.localKevEnabled && !options.localEmbeddingsEnabled);
	return env;
}

// Drive the same narrow author actions as Lore. Only the isolated fixture
// setup uses the local CLI capability. No browser call can read raw bindings.
async function verifyHeritage(origin, sql, command) {
	const browser = { origin, 'sec-fetch-site':'same-origin' };
	const get = (campaign=storyId) => command('lore.heritage.get',{},campaign,browser);
	const save = (view,change,campaign=storyId,headers=browser) =>
		command('lore.heritage.save',{expectedRevision:view.revision,change},campaign,headers);
	// Expect a deliberate engine refusal, not a broken HTTP route or database error.
	const refused = (promise,reason) => assert.rejects(promise,error =>
		error.message.includes('lore.heritage.save failed (HTTP 200)') && reason.test(error.message));
	const latest = async () => (await sql`select revision, bindings, links from scene_libraries
		where story_id=${storyId} order by revision desc limit 1`)[0];
	const actor = async () => (await sql`select state from entities where story_id=${storyId} and id='aruaria'`)[0];
	const bindingOf = (row,id) => row.bindings.find(b=>b.entityId===id);
	const original = await get();
	assert(original.enabled);
	assert.deepEqual(original.characters.map(row=>row.id).sort(),['aruaria','aureon','guard','mhea','queen']);
	assert.deepEqual(original.characters.filter(row=>row.isPlayer).map(row=>row.id),['aureon']);
	await assert.rejects(command('scene.characters.audit',{dryRun:true},storyId,browser),/local author/i);
	await assert.rejects(command('scene.library.save',{expectedRevision:original.revision,links:[]},storyId,browser),/local author/i);
	const custom = {action:'definition',kind:'ancestry',label:'Quayside',cues:[]};
	await assert.rejects(save(original,custom,storyId,{origin:'https://other.example','sec-fetch-site':'cross-site'}),/HTTP 403/);
	assert.deepEqual(await get(),original);

	// A new story has no library. Definitions can be authored from scratch or
	// imported from the supplied example without importing any of its people.
	const other = (await command('story.create',{title:'Second scene fixture',role:'test'},'__app__')).storyId;
	assert(other && other!==storyId);
	const blank = await get(other);
	assert.deepEqual(blank.characters,[]);
	assert.deepEqual(blank.definitions,[]);
	const manual = await save(blank,custom,other);
	assert.equal(manual.definitions.length,1);
	const removed = await save(manual,{action:'remove',id:manual.definitions[0].id},other);
	assert.deepEqual(removed.definitions,[]);
	const xml = readFileSync('evals/scene/Character-Definitions.xml','utf8');
	const preview = await command('lore.heritage.preview',{xml},other,browser);
	assert.deepEqual(await command('lore.heritage.preview',{sample:true},other,browser),preview);
	assert.equal(preview.excludedExamples,4);
	assert.equal(preview.definitions.length,6);
	assert.equal(preview.presets.length,1);
	assert.equal(preview.otherDefinitions,3);
	assert(!/fixture\.court_envoy|Prefers an introduction|<characterLibrary/.test(JSON.stringify(preview)));
	assert.deepEqual(await get(other),removed,'Preview mutated the campaign.');
	const imported = await save(removed,{action:'import',sample:true},other);
	assert.equal(imported.definitions.length,6);
	assert.deepEqual(imported.presets,preview.presets);
	assert.deepEqual(imported.characters,[]);
	const [installed] = await sql`select xml_source, bindings from scene_libraries where story_id=${other} order by revision desc limit 1`;
	assert(!/<examples\b|fixture\.court_envoy|Prefers an introduction/.test(installed.xml_source));
	assert.deepEqual(installed.bindings,[]);
	assert.deepEqual(await save(imported,{action:'import',xml},other),imported,'An identical file should be a no-op.');
	await refused(save(imported,{action:'import',xml:xml.replace('label="Lengii"','label="A different people"')},other),
		/conflict|already|differ|duplicate/i);
	assert.deepEqual(await get(),original,'Import crossed story boundaries.');

	// Use different text for a personal note and an observance. Leakage or
	// loss of either must be detectable independently of the other.
	const secret = 'Private vow at the old watchtower';
	const exception = 'Remembers the missing bell on the longest day.';
	await command('scene.library.save',{expectedRevision:original.revision,bindings:[
		{entityId:'aruaria',reviewed:true,refs:[{kind:'religion',ref:'faith.valyrian_gods',role:'private',observance:secret}],
			personal:[{id:'watchtower',topics:['solstice'],text:exception,visibility:'holder_only'}]},
		{entityId:'mhea',reviewed:true,refs:[{kind:'culture',ref:'culture.valyrian',from:700,visibility:'holder_only'}]},
	]});
	const before = await latest();
	const entity = await actor();
	assert(before.links.length>0);
	const start = await get();
	const mhea = start.characters.find(row=>row.id==='mhea');
	assert(mhea.locked.includes('culture') && mhea.cultures.length===0);
	for (const marker of [secret,exception]) assert(!JSON.stringify(start).includes(marker));
	const created = await save(start,custom);
	const race = created.definitions.find(row=>row.label===custom.label);
	assert(race && !race.inUse);
	const names = ['Saltwater kin','Dragonlord','Court of Leng','Lantern keepers'];
	const cue = 'An offered forearm is a customary courtesy by the quay.';
	const unrelated = 'Lanterns are lit only on the summer solstice.';
	const culture = await save(created,{action:'definition',kind:'culture',label:names[3],cues:[
		{id:'balance',topics:['steady','stumbles'],text:cue},
		{id:'summer',topics:['solstice'],text:unrelated},
	]});
	const household = culture.definitions.find(row=>row.label===names[3]);
	assert(household);
	const assignment = {action:'character',entityId:'aruaria',ancestry:race.id,bloodline:'blood.dragonlord',
		cultures:[{ref:'culture.leng_court',role:'upbringing'},{ref:household.id,role:'household'}]};
	// A valid reference in the other story still cannot identify this actor.
	await refused(save(imported,{...assignment,ancestry:'anc.lengii',cultures:[]},other),/character|roster/i);
	assert.deepEqual(await get(other),imported);
	await refused(save(culture,{...assignment,entityId:'mhea'}),/locked|private|dated|protected/i);
	const assigned = await save(culture,assignment);
	const renamed = await save(assigned,{...custom,id:race.id,label:names[0]});
	const clear = {...assignment,ancestry:null,bloodline:null,cultures:[]};
	await refused(save(assigned,clear),/stale|story changed/i);
	await refused(save(renamed,{action:'remove',id:race.id}),/in use|used|referenced|assigned/i);
	assert.deepEqual(await get(),renamed);
	const cleared = await save(renamed,clear);
	assert.deepEqual(bindingOf(await latest(),'aruaria'),bindingOf(before,'aruaria'));
	const restored = await save(cleared,assignment);
	const final = await get();
	assert.deepEqual(final,restored);
	assert.equal(final.revision,start.revision+6);
	assert(final.definitions.some(row=>row.id===race.id && row.label===names[0] && row.inUse));
	const aruaria = final.characters.find(row=>row.id==='aruaria');
	assert.equal(aruaria.ancestry,race.id);
	assert.equal(aruaria.bloodline,assignment.bloodline);
	assert.deepEqual(aruaria.cultures,assignment.cultures);
	for (const marker of [secret,exception]) assert(!JSON.stringify(final).includes(marker));
	const after = await latest();
	assert.equal(after.revision,final.revision);
	assert.deepEqual(after.links,before.links);
	assert.deepEqual(bindingOf(after,'mhea'),bindingOf(before,'mhea'));
	const target = bindingOf(after,'aruaria');
	assert.deepEqual({...target,refs:target.refs.filter(ref=>ref.kind==='religion')},bindingOf(before,'aruaria'));
	assert.deepEqual(await actor(),entity,'Heritage changed character state.');
	console.log('Lore saved and reloaded assignments, retained private data and rejected stale or cross-story changes. Example import left the second roster empty.');
	return request => {
		const messages = JSON.parse(request).messages.flatMap(({content})=>Array.isArray(content)
			? content.map(part=>part.text) : [content]).join('\n');
		for(const value of ['Ancestry "'+names[0]+'"','Bloodline "'+names[1]+'"','Culture (upbringing) "'+names[2]+'"',
			'Culture (household) "'+names[3]+'"',cue]) assert(messages.includes(value),'Missing authored GM context: '+value);
		for(const value of [unrelated,secret,exception,'<characterLibrary',custom.label]) assert(!request.includes(value),'Unexpected GM context: '+value);
		console.log('The compiled GM received the renamed race, bloodline, both cultures and one relevant custom.');
	};
}

async function verifyTurn(origin, stub, sql, calls) {
	async function command(command, args, campaign = storyId, headers = {}) {
		const reply = await fetch(origin+'/api/engine/command', {
			method:'POST', headers:{'content-type':'application/json',...headers}, redirect:'error', signal:AbortSignal.timeout(60000),
			body:JSON.stringify({storyId:campaign,command,args,clientCommandId:randomUUID()}),
		});
		const result = await reply.json().catch(()=>({}));
		assert(reply.ok && result.status === 'succeeded', command+' failed (HTTP '+reply.status+'): '+result.error);
		if (command.startsWith('lore.')) assert.match(reply.headers.get('cache-control') ?? '',/no-store/i);
		return result.result;
	}
	const roles = ['gameMaster','classifier'];
	await command('settings.models.save', {
		profiles:roles.map(id => ({id,name:'Built lab '+id,providerType:'openai-compatible',model:'test-'+id,
			contextWindowTokens:128000,capabilities:{tools:true},baseUrl:stub+'/v1'})),
		roles:roles.map(role => ({role,profileId:role})),
	}, '__app__');
	const checkHeritage = await verifyHeritage(origin,sql,command);
	const checkEditors = await checkLoreEditors({origin,sql,command,storyId});
	assert.equal(calls.length,0,'Editing Lore unexpectedly invoked a model.');
	const clientTurnId = randomUUID();
	const args = {playerText:'I reach out to steady Aruaria as she stumbles.',actionType:'do',clientTurnId,
		clientContext:{economyMode:true,deferStateExtraction:false}};
	const entry = 'narration_'+clientTurnId;
	const state = async () => (await sql`select s.server_version, (e.state #>> '{playerSheet,hitPoints,current}')::int as hp,
		(select count(*)::int from story_entries where story_id=s.id) as entries,
		(select count(*)::int from gameplay_effects where story_id=s.id and source_entry_id=${entry}
			and target_id='aruaria' and status='applied' and op='resource_delta') as hits
		from stories s join entities e on e.story_id=s.id and e.id='aruaria' where s.id=${storyId}`)[0];
	const packet = async () => (await sql`select p.*, a.content as action, n.content as narration from scene_turn_packets p
		join story_entries a on a.id=p.player_id and a.story_id=p.story_id and a.position=p.source_position
		join story_entries n on n.id=p.entry_id and n.story_id=p.story_id and n.position=a.position+1 and n.parent_id=a.id
		where p.story_id=${storyId} and p.entry_id=${entry}`)[0];
	const before = await state();
	assert(before.hp > 1 && before.hits === 0);
	const first = await command('turn.submit',args);
	assert(first.narration.includes('Aruaria loses 1 HP.') && !first.narration.includes('update_world'));
	assert.equal(calls.length,1);
	assert(calls[0].includes('Play the person in front') && calls[0].includes(args.playerText));
	checkHeritage(calls[0]);
	checkEditors(calls[0]);
	const saved = await packet();
	assert(saved?.primary_applied && saved.state_applied, 'The built turn did not finalize the scene packet.');
	assert.equal(saved.action,args.playerText);
	assert.equal(saved.narration,first.narration);
	assert.equal(saved.source_hash,createHash('sha256').update(JSON.stringify([saved.action,saved.narration])).digest('hex'));
	assert.equal(saved.prior_revision,before.server_version);
	assert.equal(saved.prior_values.storyId,storyId);
	assert.equal(saved.prior_values.revision,before.server_version);
	assert.equal(saved.prior_values.characters.find(c=>c.id==='aruaria')?.state.playerSheet.hitPoints.current,before.hp);
	const selected = saved.selection.find(c=>c.actorId==='aruaria');
	assert(selected?.revision===before.server_version && selected.reason==='addressed' && selected.chars > 0,
		'Direct participant missing from the frozen GM selection.');
	assert(calls[0].includes('Only Aruaria') && calls[0].includes('[aruaria@'), 'Actor card omitted from the compiled GM request.');
	const after = await state();
	assert.deepEqual(after,{server_version:before.server_version+1,hp:before.hp-1,entries:before.entries+2,hits:1});
	// Re-submit under a new command id so a cached command cannot mask a second turn.
	assert.equal((await command('turn.submit',args)).narration,first.narration);
	assert.equal(calls.length,1);
	assert.deepEqual(await state(),after);
	assert.deepEqual(await packet(),saved);
	console.log('HTTP turn finalized its pre-turn scene packet and applied one HP loss. Retry preserved packet, revision, entries and HP without a second dispatch.');
}

export async function smokeBuilt({project,scratch,url,sql}) {
	const db = new URL(url);
	assert(db.hostname===host && db.pathname==='/'+database && !['','5432','5433'].includes(db.port));
	assert(scratch===process.cwd() && dirname(scratch)===resolve(project,'.codex-run/scene'));
	assert.match(basename(scratch),/^mythengine-scene-eval-[0-9a-f-]{36}$/);
	const buildCopy = resolve(scratch,'build');
	const stamp = JSON.parse(readFileSync(resolve(project,'build/mythengine-build.json'),'utf8'));
	const calls = [];
	const stub = createServer(async (req,res) => {
		if (req.method!=='POST' || req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
		let body = '';
		for await (const chunk of req) body+=chunk;
		calls.push(body);
		if (!body.includes('"test-gameMaster"')) { res.writeHead(400).end(); return; }
		const quote='Aruaria loses 1 HP.';
		const changes={effects:[{op:'resource_delta',resource:'hp',target:'Aruaria',delta:-1,source:{quote}}]};
		const content=body.includes('I ask Ellis about the bell at the quay.')
			? '[Day 1 | 09:00 | Port Vale]\nEllis points to the tower.\n<update_world>{}</update_world>'
			: '[Day 3 | 09:43 | Hall of Ten Thousand Tigers, Leng Ma]\n'+quote+'\n<update_world>'+JSON.stringify(changes)+'</update_world>';
		res.writeHead(200,{'content-type':'application/json'});
		res.end(JSON.stringify({id:randomUUID(),model:'test-gameMaster',choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],
			usage:{prompt_tokens:100,completion_tokens:40,total_tokens:140}}));
	});
	// The daemon checks the build fingerprint and imports cwd/build/handler.js.
	// Copy only generated artifacts. No junction privileges, .env or live data.
	mkdirSync(buildCopy);
	try {
		cpSync(resolve(project,'build'),buildCopy,{recursive:true,filter:source=>{
			assert(!lstatSync(source).isSymbolicLink() && !/^(\.env|m(?:ythengine|therios)\.config\.json)/i.test(basename(source)));
			return true;
		}});
		const endpoint = 'http://'+host+':'+await listen(stub);
		const reservation = createServer();
		const port = await listen(reservation);
		await new Promise(resolve=>reservation.close(resolve));
		assert(![5173,5174].includes(port));
		const origin = 'http://'+host+':'+port;
		const env = labEnv(scratch,url,port,endpoint);
		const child = spawn(process.execPath,['--import',import.meta.url+'?loopback',resolve(project,'server.js')],
			{cwd:scratch,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
		let log = '';
		const closed = new Promise(resolve=>child.once('close',resolve));
		try {
			await new Promise((ready,failed) => {
				const timer = setTimeout(()=>failed(new Error('Built server startup timed out.')),30000);
				child.once('error',failed);
				child.once('close',code=>{clearTimeout(timer);failed(new Error('Built server exited with '+code));});
				child.stderr.on('data',data=>{log=(log+data).slice(-2000);});
				child.stdout.on('data',data=>{
					log=(log+data).slice(-2000);
					if(log.includes('MythEngine is listening on '+origin)){clearTimeout(timer);ready();}
				});
			});
			const read = async route => {
				const res = await fetch(origin+route,{redirect:'error',signal:AbortSignal.timeout(15000)});
				assert(res.ok,route+' returned '+res.status);
				return res.json();
			};
			const health = await read('/api/health');
			assert(health.ok && health.configured && health.database===database);
			const status = await read('/api/app/status');
			assert.equal(status.runtime.pid, child.pid);
			assert.equal(status.build.artifact,stamp.artifactSha256);
			assert.equal(status.config.dataRoot,env.MYTHENGINE_DATA_ROOT);
			assert(!status.config.turnJobsEnabled && !status.config.memoryEmbeddingsConfigured);
			console.log('Built server '+status.build.artifact.slice(0,12)+' healthy on isolated loopback with '+health.database+'.');
			await verifyTurn(origin,endpoint,sql,calls);
			await checkMcpAuthoring({ project, origin, sql, calls });
		} catch (error) {
			console.error((db.password ? log.replaceAll(db.password,'[redacted]') : log).slice(-1200));
			throw error;
		} finally {
			if(child.pid && child.exitCode===null && child.signalCode===null) child.kill();
			await closed;
		}
	} finally {
		stub.closeAllConnections();
		stub.close();
		if (dirname(buildCopy)===scratch && lstatSync(buildCopy).isDirectory()) rmSync(buildCopy,{recursive:true});
	}
}
