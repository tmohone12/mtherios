// Only run by scripts/eval-scene-db.mjs, never by Vitest or the live server.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { eq, sql } from 'drizzle-orm';
import { turnRequestSchema } from '$lib/contracts/memory';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { getDb } from '../db/client';
import { entities, stories } from '../db/schema';
import { executeEngineCommand } from '../engine/command';
import { claimBackendJob, markBackendJobComplete, releaseTurnStateExtractionJob } from '../jobs/outbox';
import { extractTurnState } from '../jobs/processor';
import { createTimingRecorder } from '../performance/timing';
import { selectClassifierPrior } from '../scene/classifier';
import { explainScene, projectScene } from '../scene/projection';
import { loadScenePrior } from '../scene/operation';
import { resolveSceneInput } from '../scene/snapshot';
import { loadTurnContext } from '../turn/context';
import { applyValidatedTurnUpdate } from '../turn/patchValidator';
import { persistTurnEntries } from '../turn/turnPersistence';
import { asRecord } from '../values';
import { feast, question, prose, repeatClaim, queries } from './jadeCup';

const storyId = 'fixture_feast';
function database() {
	if (process.env.NODE_ENV !== 'test' || !process.env.MYTHENGINE_DATA_ROOT?.includes('mythengine-scene-eval-')
		|| !process.env.DATABASE_URL?.endsWith('/mythengine_scene_eval')) throw new Error('Requires an isolated scene test container.');
	return getDb();
}

async function command(name:string,args:Record<string,unknown>,campaign = storyId,author = true) {
	database();
	const result = await executeEngineCommand({storyId:campaign,command:name,args,clientCommandId:randomUUID()},
		{localDeliveryAuthor:author});
	if (result.status !== 'succeeded') throw new Error(name+' failed: '+result.error);
	return asRecord(result.result);
}
async function revision() {
	const [row] = await database().select({version:stories.serverVersion}).from(stories).where(eq(stories.id,storyId));
	return row.version;
}
async function actor() {
	const [row] = await database().select().from(entities).where(eq(entities.id,'aruaria'));
	return row.state;
}

export async function seedBeforeMigration() {
	const {ctx} = feast(true);
	const chars = ctx.entities.filter(row=>row.type==='character' && !row.id.startsWith('remote_'));
	const ar = chars.find(c=>c.id==='aruaria')!;
	ar.state = {...ar.state, playerSheet:{hitPoints:{current:9,max:12}},conditions:[{id:'new-injury',name:'eye wound',severity:'moderate'}]};
	await command('story.importIndexedDb',{bundle:{story:ctx.story,storyEntries:ctx.recentEntries,characters:chars,
		locations:ctx.entities.filter(row=>row.id==='hall_ma')},options:{preserveIds:true,rebuildMemoryNodes:false}});
	assert.deepEqual((await actor()).playerSheet,ar.state.playerSheet);
	const loaded = await loadTurnContext(storyId);
	assert.equal(loaded.recentEntries.at(-1)?.position,709);
	assert(!loaded.sceneEvidence);
	await assert.rejects(command('scene.characters.audit',{dryRun:true}),/disabled/);
	// The Lore navigation checks availability even on an older, unmigrated save.
	assert.deepEqual(await command('lore.heritage.get',{}),{
		enabled:false,revision:0,characters:[],definitions:[],presets:[],
	});
	await assert.rejects(command('lore.heritage.save',{expectedRevision:loaded.story.serverVersion,
		change:{action:'definition',kind:'ancestry',label:'Disabled',cues:[]}}),/disabled/i);
	assert.equal(await revision(),loaded.story.serverVersion);
	console.log('Loaded pre-upgrade save with flag off and no scene tables.');
}

async function frame(action:string=question) {
	const ctx = await loadTurnContext(storyId,[],[],action,true);
	return projectScene(await resolveSceneInput(database(),ctx,action));
}

async function save(narration:string, current:Awaited<ReturnType<typeof frame>>, deferred=false) {
	const action = question;
	const request = turnRequestSchema.parse({storyId,clientTurnId:randomUUID(),playerText:action,actionType:'do'});
	const prior = selectClassifierPrior(current.registry,action,narration);
	const assistantEntryId='reply_'+randomUUID(), playerEntryId='action_'+randomUUID();
	const {turnVersion} = await persistTurnEntries({db:database(),recorder:createTimingRecorder({pipeline:'scene_replay',log:()=>{}}),
		assertCanCommit:async()=>{},request,effectiveActionType:'do',oocMode:false,parallelPov:null,
		playerEntryId,assistantEntryId,narration,createdAt:new Date().toISOString(),
		assistantEntryMetadata:{scenePriorRevision:prior.revision,clientTurnId:request.clientTurnId,actionType:'do'},
		secrets:null,factionPresentationUpdate:null,
		scenePacket:{prior,selection:current.view.cards.map(c=>explainScene(current.view,c.id))},
		deferredExtraction:deferred ? {timelineTurn:current.ctx.story.currentTurn,retrievedMemoryIds:[],dueEventCandidates:[],memorySettings:{}} : null,
	});
	return {storyId,playerEntryId,assistantEntryId,narration,serverVersion:turnVersion,sceneEvidence:true,
		sceneDeferred:deferred,retrievedMemoryIds:[],parseWarnings:[]};
}

export async function verifyDatabase(omitted?:string) {
	const db = database();
	const {library} = feast();
	const xml = library.xml.replace('mode="example"','mode="library"').replace(/<examples\b[\s\S]*?<\/examples>/,'');
	process.env.MYTHENGINE_SCENE_EVIDENCE='1';
	const originalRevision = await revision();
	await assert.rejects(command('scene.library.save',{expectedRevision:originalRevision,xml:library.xml}),/without examples/);
	await assert.rejects(command('scene.library.save',{expectedRevision:originalRevision,xml},storyId,false),/Local author/);
	const args = {xml,expectedRevision:originalRevision,bindings:library.bindings, links:[{id:'promise',sourceId:'aruaria',
		targetId:'aureon',predicate:'promised',fromPosition:705,status:'active',visibility:'audience',audienceIds:['aruaria','aureon'],
		topics:['marahai','wedding'],evidence:{kind:'entry',id:'feast_705',entryId:'feast_705',quote:library.links[2].evidence.quote}}]};
	const attempts = await Promise.allSettled([command('scene.library.save',args),command('scene.library.save',args)]);
	assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1,String(attempts.find(a=>a.status==='rejected')?.reason));
	const v = await revision();
	assert.equal(v,originalRevision+1);
	const graph = await command('scene.graph.rebuild',{revision:v});
	assert.equal(graph.edges,1);
	assert.deepEqual(await command('scene.graph.rebuild',{revision:v}),graph);
	await assert.rejects(command('scene.library.save',{expectedRevision:v,xml:'<bad>'}));
	await assert.rejects(command('scene.library.save',{expectedRevision:v,bindings:[...args.bindings,...args.bindings]}));
	await assert.rejects(command('scene.library.save',{...args,expectedRevision:v, links:[{...args.links[0],sourceId:'unknown'}]}));
	assert.equal(await revision(),v);
	const selected = await frame(queries.private);
	assert(selected.view.cards.some(c=>c.text.includes('culture.leng_court/wedding')));
	const audit = await command('scene.characters.audit',{dryRun:true});
	assert(audit.dryRun && Array.isArray(audit.issues));
	assert.equal(await revision(),v);
	console.log('Rejected examples, bad imports, unknown sources and racing approvals. Last valid binding and deterministic graph survived.');

	const priorFrame=await frame();
	await command('scene.library.save',{expectedRevision:v,links:[]});
	await assert.rejects(save(prose,priorFrame),/Scene changed/);
	assert.equal(await revision(),v+1);
	assert.equal((await frame()).graph.links.length,0);
	assert((await frame(queries.private)).view.cards.some(c=>c.text.includes('culture.leng_court/wedding')));
	await command('scene.library.save',{expectedRevision:v+1,links:args.links});
	const current = await frame();
	const saved = await save(prose,current);
	const update = worldStateUpdateSchema.parse(repeatClaim.update);
	const source = {...saved, update};
	await assert.rejects(applyValidatedTurnUpdate({...source,narration:'Edited after saving.'}),/Stale/);
	const results = await Promise.allSettled([applyValidatedTurnUpdate(source),applyValidatedTurnUpdate(source)]);
	assert.equal(results.filter(x=>x.status==='fulfilled').length,1,String(results.find(x=>x.status==='rejected')?.reason));
	const [state] = await db.execute(sql`select count(*)::int as n from story_events where story_id=${storyId} and metadata ? 'actorClaims'`);
	assert.equal(state.n,1,'Expected exactly one supported event.');
	const result = await command('scene.context.explain',{entryId:saved.assistantEntryId,actorId:'aruaria'});
	assert.equal(result.revision,current.registry.focus.revision);
	assert(!JSON.stringify(result).includes('Crimson gown'));
	assert.equal(await loadScenePrior(db,storyId,saved.assistantEntryId,question,prose),undefined);
	const replayed = await save(prose,await frame());
	await applyValidatedTurnUpdate({...replayed,update});
	const [replay] = await db.execute(sql`select count(*)::int as n from story_events where story_id=${storyId} and metadata ? 'actorClaims'`);
	assert.equal(replay.n,1,'The repeated disclosure duplicated a committed event.');
	console.log('Serialized competing completions, rejected edited prose, verified saved diagnostics and one claim event after two turns.');

	const quote = 'Aruaria loses 2 HP.';
	const wound = 'Aruaria heals her eye wound.';
	const damage = {op:'resource_delta',resource:'HP',delta:-2,target:'Aruaria',source:{quote}};
	const before=await actor();
	const hit = await save(quote+' '+wound,await frame());
	const change = worldStateUpdateSchema.parse({effects:[damage,{...damage,target:undefined,entityId:'aruaria'},
		{op:'condition_remove',condition:'eye wound',conditionId:'old-injury',target:'Aruaria',source:{quote:wound}}]});
	const attempt = {...hit,update:change};
	await assert.rejects(applyValidatedTurnUpdate(attempt,{finalize:async()=>{throw new Error('forced rollback');}}),/forced rollback/);
	assert.deepEqual(await actor(),before);
	const applied = await applyValidatedTurnUpdate(attempt);
	assert.equal(applied.effects.filter(e=>e.status==='applied').length,1);
	assert.deepEqual((await actor()).playerSheet,{hitPoints:{current:7,max:12}});
	assert.deepEqual((await actor()).conditions,before.conditions);
	await assert.rejects(applyValidatedTurnUpdate(attempt),/already applied/);
	await command('turn.rewrite',{entryId:hit.assistantEntryId});
	assert.deepEqual(await actor(),before);
	const [remaining] = await db.execute(sql`select count(*)::int as n from scene_turn_packets where entry_id=${hit.assistantEntryId}`);
	assert.equal(remaining.n,0);
	await assert.rejects(applyValidatedTurnUpdate(attempt),/Stale/);
	console.log('Rolled back an injected failure. Duplicate damage changed 9 HP to 7, the later injury survived and rewrite restored 9 HP.');

	const deferred = await save(quote, await frame(),true);
	await applyValidatedTurnUpdate({...deferred,update:worldStateUpdateSchema.parse({})});
	assert.equal((await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote))?.revision,deferred.serverVersion-1);
	assert.equal(await loadScenePrior(db,'another_story',deferred.assistantEntryId,question,quote),undefined);
	assert.equal(await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote+' Changed.'),undefined);
	await command('scene.library.save',{expectedRevision:await revision(),bindings:[]});
	assert.equal(await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote),undefined);
	console.log('Deferred packet refused changed input, another story and an intervening author revision.');
	await exerciseServicePaths(deferred.assistantEntryId,omitted);
	process.env.MYTHENGINE_SCENE_EVIDENCE='0';
	await assert.rejects(command('scene.graph.rebuild',{revision:await revision()}),/disabled/);
	assert.equal((await loadTurnContext(storyId)).sceneEvidence,undefined);
}

async function claim(id:string) {
	const jobId=await releaseTurnStateExtractionJob(storyId,id);
	assert(jobId);
	const job=await claimBackendJob(jobId,'scene-replay');
	assert(job && job.storyId===storyId);
	return {...job,storyId};
}

/** Real commands, HTTP serialization, worker claims and receipts. Only the model
 * response is scripted here. The paired GLM evaluation is a separate opt-in. */
async function exerciseServicePaths(staleId:string,omitted?:string) {
	const seen:Array<{model:string;body:string}>=[];
	let answer:unknown={update:{},dueEventFeedback:[]};
	const header='[Day 3 | 09:42 | Hall of Ten Thousand Tigers, Leng Ma]';
	let passage=header+'\nAruaria answers in a low voice. “We have time.”\n<update_world>{}</update_world>';
	let malformedOnce=false;
	const script = createServer(async(req,res)=>{
		let body='';
		for await(const chunk of req) body+=chunk;
		const {model} = JSON.parse(body);
		seen.push({model,body});
		const content=model!=='test-classifier' ? passage : malformedOnce
			? JSON.stringify({update:{invented_actor:{hp:52}},dueEventFeedback:[]}) : JSON.stringify(answer);
		if(model==='test-classifier') malformedOnce=false;
		res.writeHead(200,{'content-type':'application/json'});
		res.end(JSON.stringify({id:randomUUID(),model,choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],
			usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}}));
	});
	script.listen(0,'127.0.0.1');
	await once(script,'listening');
	try {
		const address=script.address();
		assert(address && typeof address!=='string');
		const roles=['gameMaster','classifier'];
		await command('settings.models.save',{profiles:roles.map(role=>({
			id:role,name:'Scripted '+role,providerType:'openai-compatible',model:'test-'+role,contextWindowTokens:128000,
			capabilities:{tools:true},baseUrl:'http://127.0.0.1:'+address.port+'/v1',
		})),roles:roles.map(role=>({role,profileId:role}))},'__app__');
		const old=await claim(staleId);
		const skipped=await extractTurnState(old);
		assert.equal(skipped.reason,'stale_scene_revision');
		assert.equal(seen.length,0);
		await markBackendJobComplete(old,skipped);

		const narration='Aruaria loses 2 HP.';
		const queued=await save(narration,await frame(),true);
		await applyValidatedTurnUpdate({...queued,update:worldStateUpdateSchema.parse({})});
		const job=await claim(queued.assistantEntryId);
		answer={update:{effects:[{op:'resource_delta',resource:'hp',target:'Aruaria',delta:-2,source:{quote:narration}}]},dueEventFeedback:[]};
		process.env.MYTHENGINE_SCENE_EVIDENCE='0'; // already queued work owns its original contract
		const result=await extractTurnState(job);
		assert.equal(result.status,'applied',JSON.stringify(result));
		assert.deepEqual((await actor()).playerSheet,{hitPoints:{current:7,max:12}});
		assert.equal(seen.length,1);
		assert(seen[0].body.includes('People before this turn (revision '+(queued.serverVersion-1)+')'));
		assert(!seen[0].body.includes('unrelated_'));
		const [applied] = await database().execute(sql`select metadata from backend_jobs where id=${job.id}`);
		const receipt=await extractTurnState({...job,metadata:asRecord(applied.metadata)});
		assert.equal(receipt.status,'already_applied');
		assert.equal(seen.length,1);
		await markBackendJobComplete(job,result);
		console.log('Deferred worker made zero calls when stale, used its original pre-turn packet after flag-off and made one call across a receipt replay.');

		answer={update:{},dueEventFeedback:[]};
		for (const flag of ['0','1']) {
			process.env.MYTHENGINE_SCENE_EVIDENCE=flag;
			const start:number=seen.length;
			const input={playerText:question,actionType:'do',clientTurnId:randomUUID(),clientContext:{economyMode:true,deferStateExtraction:false}};
			const response=await command('turn.submit',input);
			assert(String(response.narration).includes('We have time.'),'No narration: '+Object.keys(response).join(','));
			assert(!String(response.narration).includes('update_world'));
			const calls=seen.slice(start);
			assert.deepEqual(calls.map(c=>c.model),['test-gameMaster']);
			assert.equal(calls[0].body.includes('Play the person in front'),flag==='1');
			if (flag==='1') {
				assert(calls[0].body.includes('Only Aruaria') && calls[0].body.includes('Crimson gown'));
				assert(!/unrelated_|characterLibrary|white silk/.test(calls[0].body));
			}
			const [packet]=await database().execute(sql`select primary_applied,state_applied from scene_turn_packets
				where story_id=${storyId} and entry_id=${'narration_'+input.clientTurnId}`);
			if(flag==='1') assert(packet?.primary_applied && packet.state_applied);
			else assert(!packet);
			assert.equal((await command('turn.submit',input)).narration,response.narration);
			assert.equal(seen.length,start+1);
			console.log('Full GM command flag '+flag+' used one dispatch and zero additional dispatches on retry.');
		}

		passage=omitted ?? header+'\nAruaria speaks of the promised second wedding on Marahai. She has not decided.';
		for (const repair of [false,true]) {
			const start:number=seen.length;
			const before=await revision();
			const input={playerText:queries.private,actionType:'do',clientTurnId:randomUUID(),clientContext:{economyMode:true,deferStateExtraction:false}};
			if (repair) {
				const quote='Aruaria loses 1 HP.';
				passage=header+'\n'+quote;
				malformedOnce=true;
				answer={update:{effects:[{op:'resource_delta',resource:'hp',target:'Aruaria',delta:-1,source:{quote}}]},dueEventFeedback:[]};
			}
			const response=await command('turn.submit',input);
			const calls=seen.slice(start);
			assert.deepEqual(calls.map(c=>c.model),['test-gameMaster','test-classifier',...repair ? ['test-classifier'] : []]);
			for(const call of calls.slice(1)) {
				assert(call.body.includes('People before this turn (revision '+before+')'));
				assert(call.body.includes(JSON.stringify(response.narration).slice(1,-1)));
				assert(!/unrelated_|characterLibrary|white silk/.test(call.body));
			}
			const [saved]=await database().execute(sql`select primary_applied,state_applied,prior_revision from scene_turn_packets
				where story_id=${storyId} and entry_id=${'narration_'+input.clientTurnId}`);
			assert(saved?.primary_applied && saved.state_applied && saved.prior_revision===before);
			assert.deepEqual((await actor()).playerSheet,{hitPoints:{current:repair ? 6 : 7,max:12}});
			assert.equal((await command('turn.submit',input)).narration,response.narration);
			assert.equal(seen.length,start+calls.length);
			console.log(repair ? 'Invalid field sent to repair once. Reused exact narration and prior. HP 7 to 6 once.'
				: (omitted ? 'Captured GLM' : 'Scripted')+' missing block used one GM and one classifier dispatch. Retry used none.');
		}
	} finally {
		script.closeAllConnections();
		script.close();
	}
}
