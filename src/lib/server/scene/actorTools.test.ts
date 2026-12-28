import { describe, expect, it } from 'vitest';
import { feast } from '../evals/jadeCup';
import { compileDocument, projectScene, sceneRecallClaims } from './projection';
import { sceneAccessKey } from './selection';
import { sceneActionTopics, sceneActorDecisionView, sceneClaimLookup, sceneFloorActors, sceneGmLookup, scopedJevChoice } from './actorTools';

const action = 'I ask Aruaria and Mhea about the wedding, the candle and the Marahai rite.';
function frame() {
	const {ctx, library} = feast();
	return projectScene({ctx, action, position: 709, document: compileDocument(library, ctx.story.id, ctx.story.serverVersion)}).ctx;
}

describe('scene-scoped actor decisions and GM gaps', () => {
	it('isolates the sisters on the same turn and denies a choice based on an inaccessible agreement', () => {
		const ctx = frame();
		const a = sceneActorDecisionView(ctx, 'aruaria');
		const b = sceneActorDecisionView(ctx, 'mhea');
		expect(sceneFloorActors(ctx).map(actor => actor.id).sort()).toEqual(['aruaria','mhea']);
		expect(a.sourceIds).toContain('fire');
		expect(JSON.stringify(b)).not.toMatch(/Marahai|fire|crimson|injury|excluded/i);
		expect(sceneActionTopics(String(b.data.card), action)).not.toContain('marahai');
		const options = [{ id: 'one', description: 'Explain the Marahai rite.' }, { id: 'two', description: 'Remain silent.' }];
		expect(scopedJevChoice(String(a.data.card), 'How does Aruaria respond?', options)).toHaveLength(2);
		expect(scopedJevChoice(String(b.data.card), 'How does Mhea respond?', options)).toBeNull();
		const neutral = [{ id: 'marahai', description: 'Ask for more time.' }, options[1]];
		expect(scopedJevChoice(String(b.data.card), 'How does Mhea respond?', neutral)).toEqual([
			{ id: 'action_1', description: 'Ask for more time.' }, { id: 'action_2', description: 'Remain silent.' },
		]);
		expect(scopedJevChoice(String(b.data.card), 'What about Marahai?', neutral)).toBeNull();
		expect(scopedJevChoice(String(b.data.card), 'How does Mhea respond?', [options[1], options[1]])).toBeNull();
	});

	it('excludes the player, off-stage actors, ambiguous candidates and parallel POV from an ordinary decision', () => {
		const ctx = frame();
		for (const actor of ['aureon','guard','remote_0','unknown']) {
			expect(sceneActorDecisionView(ctx, actor)).toMatchObject({ data: {}, sourceIds: [], unresolved: [expect.any(String)] });
		}
		ctx.sceneEvidence!.focus.tentative.push('aruaria');
		expect(sceneActorDecisionView(ctx, 'aruaria').data).toEqual({});
		ctx.sceneEvidence!.focus.povId = 'mhea';
		expect(sceneFloorActors(ctx)).toEqual([]);
		expect(sceneGmLookup(ctx, 'world.search', {query: 'Mhea'})).toMatchObject({ status: 'unavailable' });
	});

	it('verifies public identity at source without indexing or echoing a biography, metadata or actor state', () => {
		const ctx = frame();
		const actor = ctx.entities.find(e => e.id === 'aruaria')!;
		actor.description = 'hiddenword';
		actor.metadata.draft = 'hiddenword';
		actor.state.knownFacts = ['hiddenword'];
		const byName = sceneGmLookup(ctx, 'world.search', { query: 'Aruaria' });
		const publicRecord = sceneGmLookup(ctx, 'world.record.get', { recordId: actor.id });
		expect(byName).toMatchObject({ results: [{ recordId: actor.id, title: actor.name }] });
		expect(publicRecord).toMatchObject({record: {id: actor.id, revision: actor.serverVersion, role: 'Princess'}});
		expect(sceneGmLookup(ctx, 'world.actor.brief', {actorId: actor.id})).toEqual(publicRecord);
		expect(JSON.stringify([publicRecord, byName])).not.toMatch(/hiddenword|crimson|marahai|voice|goals|knowledge/i);
		expect(sceneGmLookup(ctx, 'world.search', { query: 'hiddenword' })).toMatchObject({ resultCount: 0, results: [] });
	});

	it('reads only a verified claim span after lookup, excluding private surroundings, unsupported recipients and stale evidence', () => {
		const {ctx} = feast();
		const entry = ctx.recentEntries.at(-1)!;
		const evidence = 'Mhea heard that two candles work.';
		const text = 'two candles work';
		const claim = {text, evidence, kind:'learned', knownBy:['mhea','guard'], sourceEntryIds:[entry.id]};
		entry.content += ' ' + evidence + ' SECRET SURROUNDINGS';
		ctx.events.push({...ctx.events[0], id:'notice', type:'reveal', title:'SECRET TITLE', body:'SECRET BODY',
			sourceEntryIds:[entry.id], metadata:{actorClaims:[claim, {...claim, kind:'private_thought', text:'SECRET'}]}});
		const build = (name:string) => projectScene({ctx,action:'I question ' + name,position:709});
		const view = build('Mhea');
		const scope = sceneRecallClaims(view)!;
		const result = sceneClaimLookup(view.ctx, scope, 'memory.retrieve', {query:'candles'});
		expect(result).toMatchObject({actorId:'mhea',results:[{snippet:text}]});
		const recordId = scope.claims.find(c => c.text === text)!.id;
		const read = sceneClaimLookup(view.ctx,scope,'world.record.get',{recordType:'claim',recordId});
		expect(read).toMatchObject({record:{entryId:entry.id,id:recordId,text}});
		expect(JSON.stringify([result,read])).not.toMatch(/SECRET|guard|Mhea heard/);
		for (const changed of [
			{branchId:'west'}, {turn:1}, {retractedSourceIds:[entry.id]}, {retractedSourceIds:[entry.parentId!]},
			{retractedSourceIds:['notice']}, {retractedSourceIds:[recordId]}, {locationId:'hall_yi'}, {addressed:['mhea','aruaria']},
		]) {
			const revised = {...view.ctx, sceneEvidence:{...view.view,focus:{...view.view.focus,...changed}}};
			expect(sceneClaimLookup(revised,scope,'memory.retrieve',{query:'candles'})).toMatchObject({status:'unavailable'});
			expect(sceneClaimLookup(revised,scope,'world.record.get',{recordType:'claim',recordId})).toMatchObject({status:'unavailable'});
		}
		for (const other of ['Aruaria', 'Vaeraerion']) {
			const next = build(other);
			const lookup = sceneClaimLookup(next.ctx,sceneRecallClaims(next),'memory.retrieve',{query:'candles'});
			expect(JSON.stringify(lookup)).not.toContain(text);
			expect(sceneClaimLookup(next.ctx,scope,'memory.retrieve',{query:'candles'})).toMatchObject({status:'unavailable'});
		}
		ctx.retractedSourceIds = [entry.id];
		expect(JSON.stringify(sceneRecallClaims(build('Mhea')))).not.toContain(text);
	});

	it('pins POV to a single actor, returns a text-only packet, and rejects attempts to switch actors or expose a raw record', () => {
		const ctx = frame();
		ctx.sceneEvidence!.focus.povId = 'mhea';
		const scope = {storyId:ctx.story.id,revision:ctx.story.serverVersion,position:709,actorId:'mhea',access:sceneAccessKey(ctx.sceneEvidence!.focus),
			claims:[{id:'link',entryId:'source',text:'The lantern is blue.'}]};
		const query = {query:'lantern'};
		expect(sceneClaimLookup(ctx,scope,'memory.retrieve',query,'mhea')).toEqual({packet:'The lantern is blue.'});
		for (const result of [
			sceneClaimLookup(ctx,{...scope,access:''},'memory.retrieve',query,'mhea'),
			sceneClaimLookup(ctx,{...scope,storyId:'other'},'memory.retrieve',query,'mhea'),
			sceneClaimLookup(ctx,{...scope,revision:scope.revision+1},'memory.retrieve',query,'mhea'),
			sceneClaimLookup(ctx,{...scope,position:710},'memory.retrieve',query,'mhea'),
			sceneClaimLookup(ctx,scope,'memory.retrieve',query,'aruaria'),
			sceneClaimLookup(ctx,scope,'memory.retrieve',{...query,actorId:'aruaria'},'mhea'),
			sceneClaimLookup(ctx,scope,'memory.retrieve',{...query,includeSecret:true},'mhea'),
			sceneClaimLookup(ctx,scope,'world.record.get',{recordType:'claim',recordId:'link'},'mhea'),
		]) expect(result).toMatchObject({status:'unavailable'});
	});

	it('cannot fall back to the player, a GM read or an actor decision during an unresolved cutaway', () => {
		const {ctx} = feast();
		ctx.scenePov = { character: "GM's choice", direction: 'Continue elsewhere.' };
		ctx.sceneActorId = null;
		const view = projectScene({ctx, action:'/pov Continue', position:709});
		expect(view.view.focus).toMatchObject({cutaway:true, povId:null, addressed:[]});
		const unresolved = view.ctx;
		const scope = {storyId:ctx.story.id, revision:ctx.story.serverVersion, position:709, actorId:'aureon',access:sceneAccessKey(view.view.focus),
			claims:[{id:'link',entryId:'source',text:'The lantern is blue.'}]};
		expect(sceneFloorActors(unresolved)).toEqual([]);
		expect(sceneActorDecisionView(unresolved, 'mhea').data).toEqual({});
		for (const result of [
			sceneGmLookup(unresolved, 'world.search', {query:'Mhea'}),
			sceneGmLookup(unresolved, 'world.record.get', {recordId:'aureon'}),
			sceneClaimLookup(unresolved, scope, 'memory.retrieve', {query:'lantern'}),
			sceneClaimLookup(unresolved, scope, 'memory.retrieve', {query:'lantern'}, 'aureon'),
		]) expect(result).toMatchObject({status:'unavailable'});
	});

	it('follows an approved historical hit and denies guessed chapter, foreign actor and stale reads', () => {
		const {ctx, library} = feast();
		const source = ctx.recentEntries.find(row => row.id === 'feast_705')!;
		const text = source.content;
		ctx.chapters.push({
			id:'chapter_12', storyId:ctx.story.id, serverVersion:29, number:12, title:'PRIVATE TITLE',
			sceneOutcome:'PRIVATE PRELUDE. ' + text + ' PRIVATE END.', metadata:{startPosition:702,endPosition:706},
			irreversibleChanges:[], npcKnowledgeChanges:[], promisesDebtsOaths:[], discoveredClues:[], relationshipChanges:[],
			factionChanges:[], openThreads:[], sourceEntryIds:[source.id], sourceEventIds:[],
			createdAt:source.createdAt, updatedAt:source.updatedAt,
		});
		const document = compileDocument(library,ctx.story.id,ctx.story.serverVersion);
		const prepare = (name:string) => projectScene({ctx,action:'I ask ' + name + ' about the feast.',position:709,document});
		const view = prepare('Aruaria');
		const scope = sceneRecallClaims(view)!;
		const id = scope.history![0].id;
		const search = (query:string) => sceneClaimLookup(view.ctx, scope, 'memory.retrieve',{query});
		const request = {recordType:'history', recordId:id};
		const read = () => sceneClaimLookup(view.ctx,scope,'world.record.get',request);
		expect(id).toMatch(/^history_[0-9a-f]+$/);
		expect(search('Marahai')).toEqual({scope:'Only this actor',actorId:'aruaria',
			results:[{recordType:'history', recordId:id, snippet:text}]});
		expect(search('Chapter 12')).toEqual(search('Marahai'));
		expect(search('Chapter 11 Marahai')).toMatchObject({results:[]});
		expect(search('Chapter 12 PRIVATE')).toMatchObject({results:[]});
		expect(read()).toEqual({scope:'Only this actor',actorId:'aruaria',
			record:{id,chapter:12,entryId:source.id,position:705,text}});
		const other = prepare('Mhea');
		const otherScope = sceneRecallClaims(other)!;
		const unavailable = {status:'unavailable'};
		for (const result of [
			sceneGmLookup(view.ctx,'world.record.get',request),
			sceneClaimLookup(view.ctx,scope,'world.record.get',{...request,recordType:'claim'}),
			sceneClaimLookup(view.ctx,scope,'world.record.get',{...request,recordId:'chapter_12'}),
			sceneClaimLookup(view.ctx,scope,'world.record.get',{...request,actorId:'mhea'}),
			sceneClaimLookup(other.ctx,otherScope,'world.record.get',request),
			sceneClaimLookup(other.ctx,{...otherScope,history:scope.history},'world.record.get',request),
		]) expect(result).toMatchObject(unavailable);
		view.view.focus.branchId = 'elsewhere';
		expect(read()).toMatchObject(unavailable);
		view.view.focus.branchId = undefined;
		view.view.focus.addressed.push('mhea');
		expect(read()).toMatchObject(unavailable);
		view.view.focus.addressed.pop();
		expect(read()).toMatchObject({record:{text}});
		view.view.focus.retractedSourceIds = ['second'];
		expect(read()).toMatchObject(unavailable);
		expect(search('Marahai')).toMatchObject(unavailable);
		view.view.focus.retractedSourceIds = [];
		view.view.focus.cutaway = true;
		view.view.focus.povId = 'aruaria';
		expect(sceneClaimLookup(view.ctx,scope,'memory.retrieve',{query:'Marahai'},'aruaria')).toMatchObject(unavailable);
		expect(sceneClaimLookup(view.ctx,scope,'world.record.get',request,'aruaria')).toMatchObject(unavailable);
	});

	it.each([
		{storyId:'other'}, {serverVersion:34}, {status:'inactive'}, {visibility:'secret'}, {metadata:{sealed:true}},
		{metadata:{revoked:true}}, {metadata:{branchId:'different'}}, {metadata:{povCharacter:'queen'}},
		{metadata:{fromPosition:710}}, {metadata:{untilPosition:709}}, {metadata:{audienceIds:['queen']}},
	])('never gives an inaccessible source a rank, label, count or distinguishable read ($0)', patch => {
		const ctx = frame();
		const clean = sceneGmLookup(ctx, 'world.search', {query:'Princess'});
		const base = ctx.entities.find(e => e.id === 'aruaria')!;
		ctx.entities.unshift({...base, name: 'Princess', id: 'forbidden', ...patch});
		expect(sceneGmLookup(ctx, 'world.search', {query:'Princess'})).toEqual(clean);
		expect(sceneGmLookup(ctx, 'world.record.get', {recordId:'forbidden'}))
			.toEqual(sceneGmLookup(ctx, 'world.record.get', {recordId:'missing'}));
	});
});
