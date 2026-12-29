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

async function save(narration:string, current:Awaited<ReturnType<typeof frame>>) {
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
	});
	return {storyId,playerEntryId,assistantEntryId,narration,serverVersion:turnVersion,sceneEvidence:true,
		retrievedMemoryIds:[],parseWarnings:[]};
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

	const deferred = await save(quote, await frame());
	await applyValidatedTurnUpdate({...deferred,update:worldStateUpdateSchema.parse({})});
	assert.equal((await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote))?.revision,deferred.serverVersion-1);
	assert.equal(await loadScenePrior(db,'another_story',deferred.assistantEntryId,question,quote),undefined);
	assert.equal(await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote+' Changed.'),undefined);
	await command('scene.library.save',{expectedRevision:await revision(),bindings:[]});
	assert.equal(await loadScenePrior(db,storyId,deferred.assistantEntryId,question,quote),undefined);
	console.log('Scene packet refused changed input, another story and an intervening author revision.');
	process.env.MYTHENGINE_SCENE_EVIDENCE='0';
	await assert.rejects(command('scene.graph.rebuild',{revision:await revision()}),/disabled/);
	assert.equal((await loadTurnContext(storyId)).sceneEvidence,undefined);
}
