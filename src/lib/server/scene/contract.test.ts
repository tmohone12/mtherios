import { expect, it } from 'vitest';
import { minimal, prose, repeatClaim, voyage } from '../evals/jadeCup';
import { buildStateExtractionResponseSchema, parseStateExtractionResult } from '../turn/classifierExtraction';
import { checkSceneEnvelope, sceneFieldGuide, sceneResponseSchema } from './contract';
import { asRecord } from '../values';

const parse = (data:unknown) => parseStateExtractionResult(JSON.stringify(data),{dueEventCandidates:[voyage],narration:prose});

it('derives its allowed fields and usable example from the same wire schema',()=>{
	const wire=buildStateExtractionResponseSchema(true);
	expect(wire.schema).toBe(sceneResponseSchema());
	const fields=asRecord(sceneResponseSchema().properties.update.properties);
	const guide=sceneFieldGuide();
	expect(guide).toContain('Allowed update fields: '+Object.keys(fields).join(', '));
	expect(fields).not.toHaveProperty('threads');
	const example=guide.split('Example of shape only (never copy): ')[1].split('\n')[0];
	const parsed=parseStateExtractionResult(example,{dueEventCandidates:[],narration:'Nara swears into the Watch.'});
	expect(parsed.update.relationships).toMatchObject([{sourceName:'Nara',targetName:'Watch',type:'member-of'}]);
	expect(parse(minimal)).toMatchObject({operationCount:0,warnings:[],dueEventFeedback:minimal.dueEventFeedback});
	expect(parse(repeatClaim).update.timeline_events[0].actor_claims?.[0].known_by).toEqual(['Aruaria','Mhea']);
});

it.each([
	['root',{...minimal,debug:{}}],
	['typo',{...minimal,update:{campaignState:[]}}],
	['GM-only field',{...minimal,update:{threads:[]}}],
	['character developments',{...minimal,update:{characters:[{name:'Mhea',developments:['A guess']}]}}],
	['invented private trait',{...minimal,update:{characters:[{name:'Aruaria',religion:'inferred'}]}}],
	['relationship alias',{...minimal,update:{relationships:[{source:'Aureon',target:'Mhea'}]}}],
	['nested claim',{...minimal,update:{timeline_events:[{actor_claims:[{knownBy:['Khiara']}]}]}}],
	['nested knowledge',{...minimal,update:{characters:[{name:'Aruaria',eventMemory:{learned:['new']}}]}}],
	['nested faction',{...minimal,update:{lorebook_entries:[{faction_strength:{bogus:12}}]}}],
	['wrong effect keys',{...minimal,update:{effects:[{op:'resource_delta',value:0}]}}],
	['unvalidated effect source',{...minimal,update:{effects:[{op:'resource_delta',source:{quote:prose,rumor:true}}]}}],
	['due alias',{...minimal,dueEventFeedback:[{eventId:voyage.id,status:'deferred'}]}],
])('refuses %s before Zod can strip it',(_,value)=>{
	expect(()=>parse(value)).toThrow(/Unsupported classifier field/);
});

it('rejects missing, repeated, unrelated or unsupported feedback while accepting exact full evidence',()=>{
	const row=minimal.dueEventFeedback[0];
	for(const dueEventFeedback of [[],[row,row],[{...row,id:'new'}],[{...row,evidenceSpan:' ' }],[{...row,evidenceSpan:prose}],
		[{...row,outcome:'realized'}],[{...row,outcome:'signal',evidenceSpan:'They sail.'}]]) {
		expect(()=>parse({...minimal,dueEventFeedback})).toThrow();
	}
	expect(()=>checkSceneEnvelope({update:{},dueEventFeedback:[{...row,outcome:'realized',evidenceSpan:'They sail.'}]},[voyage],'They sail.')).not.toThrow();
	expect(()=>parse({update:{}})).toThrow();
	expect(()=>parse({})).toThrow();
});

it('does not turn an invalid strict result into a partially applied reply',()=>{
	expect(()=>parse({...repeatClaim,update:{...repeatClaim.update,characters:[{name:'Aruaria',status:'dead-ish'}]}})).toThrow();
	expect(()=>parse({...minimal,update:{campaign_state:[{key:'wedding',kind:'current',
		statement:'The second wedding remains open.', evidence:'The second wedding remains open.'}]}})).toThrow();
});
