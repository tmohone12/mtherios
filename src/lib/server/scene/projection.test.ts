import { expect, it } from 'vitest';
import { feast, prose, queries, question } from '../evals/jadeCup';
import { capture, compact, classic } from '../evals/gmContinuity';
import { selectClassifierPrior } from './classifier';
import { sceneFloorActors } from './actorTools';
import { currentPresentation, resolveCampaignFacts, resolveCurrent } from './current';
import { compileDocument, projectScene, sceneRecallClaims } from './projection';
import type { TurnContext } from '../turn/context';

function project(sample:ReturnType<typeof feast>, action=question) {
	const {ctx,library} = sample;
	const document = compileDocument(library,ctx.story.id,ctx.story.serverVersion);
	return projectScene({ctx,action,position:709,document});
}

function validationPrior(frame:ReturnType<typeof projectScene>,action:string, narration=prose) {
	const p = selectClassifierPrior(frame.registry,action,narration);
	return JSON.stringify(p);
}

it.each([classic, compact])('sends reviewed labels even without matching cues, without turning them into claims (%j)', async mode => {
	const x = feast();
	const { ctx } = x;
	const document = compileDocument({
		...x.library, links: [],
		bindings: [
			{entityId:'aureon', reviewed:true, refs:[{kind:'profile',ref:'profile.high_valyrian_dragonlord'}]},
			{entityId:'aruaria', reviewed:true, refs:[
				{kind:'ancestry',ref:'anc.lengii'}, {kind:'culture',ref:'culture.leng_court',role:'upbringing'},
				{kind:'culture',ref:'culture.valyrian',role:'adopted'},
				{kind:'culture',ref:'culture.valyrian.straits',role:'household',from:710},
				{kind:'religion',ref:'faith.valyrian_gods',role:'private'},
			]},
		],
	}, ctx.story.id, ctx.story.serverVersion);
	const action = 'I ask Aruaria how much a bowl of soup costs.';
	const frame = projectScene({ctx,document,action,position:709});
	const wire = await capture(frame.ctx, {...mode,presentNpcIds:[]}, action, x.memory(action));
	const npc = frame.view.cards.find(row => row.id === 'aruaria')!.text;
	expect(npc).toContain('Ancestry "Lengii" · Culture (upbringing) "Court of Leng" · Culture (adopted) "Valyrian"');
	expect(npc).not.toContain('Optional [');
	expect(frame.view.cards.find(row => row.id === 'aureon')!.text).toContain('Ancestry "High Valyrian" · Bloodline "Dragonlord"');
	for (const text of ['Lengii','Court of Leng','Culture (adopted)','Dragonlord']) expect(wire.text).toContain(text);
	expect(wire.text).not.toMatch(/Gods of Old Valyria|Saffron Straits|deep amethyst|<characterLibrary/);
	expect(validationPrior(frame,action)).not.toMatch(/Court of Leng|Dragonlord|Saffron Straits/);
	const typo = projectScene({ctx,document,action:'Aruria',position:709});
	expect(typo.view.focus.tentative).toEqual(['aruaria']);
	expect(typo.view.cards.find(row => row.id === 'aruaria')?.text).not.toContain('Lengii');
});

it.each([classic, compact])('keeps private background on the addressed character’s card and only on topic (%j)', async mode => {
	const x = feast();
	const {ctx, library} = x;
	const document = compileDocument({xml: library.xml,links:[],bindings:[{entityId:'aruaria',reviewed:true,refs:[
		{kind:'ancestry',ref:'anc.lengii'}, {kind:'bloodline',ref:'blood.dragonlord'},
		{kind:'culture',ref:'culture.leng_court',role:'upbringing'},
	].map(row=>({...row,visibility:'holder_only',from:709,until:710}))}]},ctx.story.id,ctx.story.serverVersion);
	const details = 'her ancestry, bloodline and culture.';
	const ask = async (action:string, position = 709) => {
		const frame = projectScene({ctx,document,action,position});
		const wire = await capture(frame.ctx,{...mode,presentNpcIds:[]},action,x.memory(action));
		return { wire: wire.text, frame };
	};
	const action = 'I ask Aruaria about ' + details;
	const { wire, frame } = await ask(action);
	const card = frame.view.cards.find(row=>row.id==='aruaria')!.text;
	for (const part of ['Ancestry "Lengii"', 'Bloodline "Dragonlord"', 'Culture (upbringing) "Court of Leng"']) {
		expect(card).toContain('Private to this character · ' + part);
		expect(wire).toContain('Private to this character · ' + JSON.stringify(part).slice(1,-1));
	}
	const markers = /Lengii|Dragonlord|Court of Leng/;
	expect(validationPrior(frame,action)).not.toMatch(markers);
	for (const prompt of ['I ask Aruaria and Mhea about ' + details, 'I ask Mhea about ' + details,
		'I ask Aruaria about the price of bread.', 'Aruria']) {
		expect((await ask(prompt)).wire).not.toMatch(markers);
	}
	expect((await ask(action,710)).wire).not.toMatch(markers);
});

it('never reintroduces private or expired ancestry as a public label, and ranks the relevant culture inside the cap', () => {
	const {ctx, library} = feast();
	const xml = library.xml.replace('</definitions>', Array.from({length:5}, (_, i) =>
		'<culture id="port' + i + '" label="Port ' + i + '"/>' ).join('') + '</definitions>');
	const document = compileDocument({xml,links:[],bindings:[{entityId:'aruaria',reviewed:true,refs:[
		{kind:'ancestry',ref:'anc.high_valyrian',until:709}, {kind:'ancestry',ref:'anc.lengii',from:709,visibility:'holder_only'},
		...Array.from({length:5}, (_, i) => ({kind:'culture',ref:'port'+i})),
		{kind:'culture',ref:'culture.leng_court',role:'household'},
	]}]}, ctx.story.id, ctx.story.serverVersion);
	const frame = projectScene({ctx,document,action:'I ask Aruaria about the wedding.',position:709});
	const card = frame.view.cards.find(row => row.id === 'aruaria')!.text;
	expect(card).toContain('Culture (household) "Court of Leng"');
	expect(card).not.toMatch(/High Valyrian|Lengii|Port [34]/);
	expect(card.match(/Culture (?:\(household\) )?"/g)).toHaveLength(4);
});

it.each(['sealed','revoked','future','other branch','retracted','sealed parent','secret event','retired before dialogue'])(
	'withholds both sides of a %s exchange before routing, recall and rendering', async kind => {
		const x=feast();
		const {ctx}=x;
		const parent=ctx.recentEntries.at(-2)!;
		const child=ctx.recentEntries.at(-1)!;
		parent.content='I whisper PARENT_ONLY to Mhea.';
		child.content='Mhea asks, “Did you see CHILD_ONLY?”';
		if (kind==='other branch') child.branchId='other';
		else if (kind==='future') child.metadata={fromPosition:710};
		else if (kind==='sealed parent') parent.metadata={sealed:true};
		else if (kind==='secret event') ctx.events.push({...ctx.events[0],id:'sealed',visibility:'secret',sourceEntryIds:[child.id]});
		else if (kind==='retracted') ctx.retractedSourceIds=[child.id];
		else if (kind==='retired before dialogue') {
			ctx.sceneSourceRows=[...ctx.recentEntries];
			ctx.retractedSourceIds=[child.id];
			ctx.recentEntries.pop();
		} else child.metadata={[kind]:true};
		const frame=project(x);
		expect(frame.ctx.recentEntries.some(row=>[child.id,parent.id].includes(row.id))).toBe(false);
		expect(frame.view.focus.open).toEqual([]);
		expect(frame.ctx.sceneSourceRows).toBeUndefined();
		const wire = await capture(frame.ctx,{...compact,presentNpcIds:[]},question,x.memory(question));
		expect(wire.text).not.toMatch(/PARENT_ONLY|CHILD_ONLY/);
	});

it.each([compact,classic])('continues an unregistered cutaway from the last visible narration, not a fresh choice (%j)', async mode=>{
 const x=feast();
 const {ctx}=x;
 const parent=ctx.recentEntries.at(-2)!;
 const prior=ctx.recentEntries.at(-1)!;
 parent.content='/pov Rina: approaching the harbor';
 prior.content='[22:30 | Harbor]\n### Parallel POV — Rina Vale\nRina hears the HARBOR_BELL.';
 parent.metadata=prior.metadata={parallelPov:{character:'Rina',direction:'approaching the harbor'},actionType:'pov',narrativeMode:'parallel_pov'};
 ctx.sceneActorId=null;
 ctx.sceneLocationId=null;
 ctx.scenePov={character:"GM's choice",direction:'continue the latest parallel POV'};
 const action='/pov Continue';
 const run=async()=> (await capture(project(x,action).ctx,mode,action,x.memory(action))).text;
 const text=await run();
 expect(text.match(/HARBOR_BELL/g)??[]).toHaveLength(1);
 expect(text).toContain('Rina Vale');
 expect(text).not.toContain('none named. Choose');
 expect(validationPrior(project(x,action),action)).not.toContain('HARBOR_BELL');
 ctx.retractedSourceIds=[parent.id];
 expect(await run()).not.toContain('HARBOR_BELL');
 ctx.retractedSourceIds=[];
 parent.metadata={...parent.metadata,private:true};
 expect(await run()).not.toContain('HARBOR_BELL');
 parent.metadata=prior.metadata;
 ctx.scenePov={character:"GM's choice",direction:'show the coast'};
 expect((await capture(project(x,'/pov show the coast').ctx,mode,'/pov show the coast')).text).not.toContain('HARBOR_BELL');
});

it('reopens an unregistered named thread without the intervening cutaway', async () => {
	const x=feast();
	const {ctx}=x;
	const parent=ctx.recentEntries.at(-2)!;
	const prior=ctx.recentEntries.at(-1)!;
	parent.content='/pov Rina: approach';
	prior.content='[Harbor]\n### Parallel POV — Rina Vale\nOLD_HARBOR';
	parent.metadata=prior.metadata={parallelPov:{character:'Rina',direction:'approach'},narrativeMode:'parallel_pov'};
	const metadata={parallelPov:{character:'Orin',direction:null},narrativeMode:'parallel_pov'};
	ctx.recentEntries.push({...parent,id:'other',content:'/pov Orin',metadata,position:707},
		{...prior,id:'other-answer',parentId:'other',metadata,position:708,content:'### Parallel POV — Orin\nNOT_HIS_SCENE'});
	ctx.scenePov={character:'Rina',direction:'open the gates'};
	ctx.sceneActorId=null;
	ctx.sceneLocationId=null;
	const action='/pov Rina: open the gates';
	const wire=await capture(project(x,action).ctx,compact,action,x.memory(action));
	expect(wire.text.match(/OLD_HARBOR/g)??[]).toHaveLength(1);
	expect(wire.text).not.toContain('NOT_HIS_SCENE');
});

it('does not jump back to the first named cutaway on a second Continue', async () => {
 const x=feast();
 const {ctx}=x;
 const parent=ctx.recentEntries.at(-2)!;
 const prior=ctx.recentEntries.at(-1)!;
 const action='/pov Continue';
 ctx.scenePov={character:"GM's choice",direction:'continue the latest parallel POV'};
 ctx.sceneActorId='mhea';
 ctx.sceneLocationId=null;
 parent.content='/pov Mhea';
 prior.content='### Parallel POV — Mhea\nFIRST_BEAT';
 parent.metadata=prior.metadata={parallelPov:{character:'Mhea',direction:null},narrativeMode:'parallel_pov'};
 const metadata={parallelPov:ctx.scenePov,narrativeMode:'parallel_pov'};
 ctx.recentEntries.push({...parent,id:'second',content:action,metadata,position:707},
  {...prior,id:'second-answer',parentId:'second',metadata,position:708,content:'### Parallel POV — Mhea\nNEXT_BEAT'});
 const wire=await capture(project(x,action).ctx,compact,action,x.memory(action));
 expect(wire.text.match(/NEXT_BEAT/g)??[]).toHaveLength(1);
 expect(wire.text).not.toContain('FIRST_BEAT');
});

it.each([compact,classic])('keeps a returning POV inside its own scene in the final messages (%j)', async mode=>{
	const x=feast();
	const {ctx}=x;
	const actor=ctx.entities.find(e=>e.id==='mhea')!;
	const other=ctx.entities.find(e=>e.id==='aruaria')!;
	actor.state.currentGoal='FOCAL_GOAL about the candles';
	Object.assign(other.state,{currentGoal:'PRIVATE_GOAL',presentation:'PRIVATE_GOWN',currentAction:'PRIVATE_ACTION',
		knownFacts:['PRIVATE_RECALL about candles'],conditions:[{id:'secret',name:'PRIVATE_WOUND',severity:'mild'}]});
	ctx.scenePov={character:'Mhea',direction:null};
	ctx.sceneActorId=actor.id;
	const parent=ctx.recentEntries.at(-2)!;
	const narration=ctx.recentEntries.at(-1)!;
	parent.content='/pov Mhea';
	narration.content='[Hall of Ten Thousand Tigers, Leng Ma]\nMhea lights the PRIVATE_LANTERN.';
	parent.metadata=narration.metadata={parallelPov:ctx.scenePov,narrativeMode:'parallel_pov'};
	const action='/pov Mhea considers Aruaria and the two glass candles.';
	const frame=project(x,action);
	const wire=await capture({...frame.ctx,povWiki:'PUBLIC_HARBOR_RECORD'},{...mode,presentNpcIds:[]},action,x.memory(action));
	expect(wire.text.match(/PUBLIC_HARBOR_RECORD/g)??[]).toHaveLength(1);
	expect(wire.text).toContain('FOCAL_GOAL');
	expect(wire.text).toContain('PRIVATE_LANTERN');
	expect(sceneFloorActors(frame.ctx)).toEqual([]);
	for (const body of [wire.text,validationPrior(frame,action)]) {
		expect(body).not.toMatch(/PRIVATE_(?:GOAL|GOWN|ACTION|RECALL|WOUND)|Marahai/);
	}
	narration.content=narration.content.replace('Leng Ma','Leng Yi');
	const away=await capture(project(x,action).ctx,{...mode,presentNpcIds:[]},action,x.memory(action));
	expect(away.text).not.toContain('PRIVATE_LANTERN');
	narration.content=narration.content.replace('Leng Yi','Leng Ma');
	ctx.scenePov={character:'Aruaria',direction:null};
	ctx.sceneActorId=other.id;
	const next=project(x,'/pov Aruaria');
	expect(next.ctx.recentEntries.some(row=>row.id===narration.id)).toBe(false);
	ctx.scenePov={character:"GM's choice",direction:null};
	ctx.sceneActorId=null;
	const unknown=project(x,'/pov Continue');
	expect(sceneRecallClaims(unknown)).toBeUndefined();
	expect(validationPrior(unknown,'/pov Continue')).not.toMatch(/PRIVATE_|FOCAL_GOAL/);
});

it('protects offstage values in a direction and only sends current facts for a supported subject',()=>{
	const x=feast();
	const remote=x.ctx.entities.find(e=>e.id==='remote_0')!;
	remote.state.currentPlan='UNSENT_PLAN';
	const action='I ask Aruaria if she has heard of Jon Arryn.';
	const frame=project(x,action);
	expect(validationPrior(frame,action)).toContain('Jon Arryn');
	expect(validationPrior(frame,action)).not.toContain('UNSENT_PLAN');
	expect(validationPrior(frame,action,'A letter from Jon Arryn reaches Aruaria.')).toContain('UNSENT_PLAN');
});

it('keeps authored goals and makes no assumption about an unrelated match',()=>{
	const x=feast();
	const mhea=x.ctx.entities.find(e=>e.id==='mhea')!;
	mhea.state.goals=['Arrange a match for Aruaria.','Arrange a match for Vaeraerion.'];
	mhea.state.currentPlan='Arrange a match for Aruaria.';
	mhea.state.constraint='A herald must open the audience.';
	const view=project(x,queries.public).view;
	const card=view.cards.find(c=>c.id==='mhea')!.text;
	expect(card).toContain('Arrange a match for Vaeraerion');
	expect(card).toContain('A herald must open');
	expect(card).not.toContain('Arrange a match for Aruaria');
	expect(mhea.state.currentPlan).toBe('Arrange a match for Aruaria.');
	expect(project(x,'I turn away and finish my soup.').view.cards.some(c=>c.id==='mhea')).toBe(false);
});

it('recovers two separate live questions while the checkpoint worker catches up',()=>{
	const x=feast();
	x.ctx.recentEntries.at(-1)!.content += ' Mhea asks, “How long did you watch Leng Ma?” Aruaria asks, “Was it the injured eye?”';
	const frame=project(x,'I turn to Aruaria. “Yes.”');
	expect(frame.view.focus.addressed).toEqual(['aruaria']);
	expect(frame.view.focus.open.map(q=>q.speakerId)).toEqual(['mhea','aruaria']);
	expect(frame.view.cards[0].text).toContain('Was it the injured eye?');
	expect(frame.view.cards[0].text).not.toContain('How long did you watch');
	expect(project(x,'I nod.').view.focus.addressed).toEqual([]);
});

it('uses the latest literal wardrobe evidence, withholds conflicts, and never turns a description into an item',()=>{
	const {ctx}=feast();
	const actor=ctx.entities.find(e=>e.id==='aruaria')!;
	actor.metadata.presentation='Old pale dress';
	const latest=ctx.recentEntries.at(-1)!;
	const resolve=(content:string)=>currentPresentation(actor,ctx.entities,{...latest,content});
	for (const unsupported of ['Aruaria wore white yesterday.','Mhea asks, “Aruaria wears white?”','If Aruaria wears white, I will leave.',
		'Aruaria is wearing nothing now.','Aruaria wears no longer the white dress.']) {
		expect(resolve(unsupported)).toMatchObject({row:{value:'Crimson gown'}});
	}
	expect(resolve('Aruaria is wearing a blue mantle.')).toMatchObject({row:{value:'a blue mantle',source:latest.id}});
	expect(resolve('Aruaria wears blue. Aruaria wears red.')).toEqual({status:'unresolved'});
	expect(ctx.entities.filter(e=>e.type==='item')).toEqual([]);
	expect(actor.state.presentation).toBe('Crimson gown');
});

it('does not break ties with order, biography, a summary, or repeated lower-authority observations',()=>{
	const choices=(['scene','state','timeline','canon','summary'] as const)
		.map((tier,i)=>({tier,value:'value '+i,position:100+i,source:'id_'+i}));
	for (const row of choices) {
		expect(resolveCurrent(choices.slice(choices.indexOf(row)).reverse())).toMatchObject({row});
	}
	expect(resolveCurrent([...choices,{...choices[0],value:'another'}])).toEqual({status:'unresolved'});
	const fact={key:'rite',kind:'current' as const,sourceEntryId:'s1',sourcePosition:5,evidence:'The rite is planned.',statement:'The rite is planned.'};
	const recent={...fact,sourceEntryId:'s2',sourcePosition:7,statement:'The rite is over.'};
	expect(resolveCampaignFacts([recent,fact])).toEqual([recent]);
	expect(resolveCampaignFacts([fact,recent,{...recent,statement:'The rite is postponed.'}])).toEqual([]);
});

it('rechecks supporting narration when only the final prose mentions an existing campaign fact',()=>{
	const x=feast();
	const {ctx}=x;
	const source=ctx.recentEntries.find(e=>e.position===705)!;
	const existing={key:'second_rite',kind:'open_thread',statement:'The second wedding on Marahai is pending.',
		evidence:source.content,sourceEntryId:source.id,sourcePosition:705};
	ctx.story.metadata={campaignState:[existing]};
	const text='Aruaria asks about the second wedding on Marahai.';
	const turn = (context:TurnContext) => projectScene({ctx:context,position:709,action:'I nod.'});
	expect(validationPrior(turn(ctx),'I nod.',text)).toContain('"sourceEntryId":"feast_705"');
	expect(validationPrior(turn({...ctx,retractedSourceIds:[source.id]}),'I nod.',text)).not.toContain('second_rite');
	source.content='The herald falls silent.';
	expect(validationPrior(turn(ctx),'I nod.',text)).not.toContain('second_rite');
});
