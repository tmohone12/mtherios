import {expect,it} from 'vitest';
import {validScenePair} from './operation';

const player={id:'player',type:'user_action',position:9,parentId:null,content:'I ask the captain.'};
const reply={id:'reply',type:'narration',position:10,parentId:player.id,content:'She nods.',metadata:{scenePriorRevision:8}};
it('requires the original adjacent pair on the primary branch and the frozen marker',()=>{
	expect(validScenePair(player,reply,8)).toBe(true);
	for(const flags of [{sealed:true},{nonCanon:true},{revoked:true},{originalMetadata:{secret:true}},{actionType:'ooc'}]) {
		expect(validScenePair({...player,metadata:flags},reply,8)).toBe(false);
		expect(validScenePair(player,{...reply,metadata:{...reply.metadata,...flags}},8)).toBe(false);
	}
	for(const changes of [{parentId:'someone else'},{position:11},{branchId:'other'},{type:'user_action'},{metadata:{}}]) {
		expect(validScenePair(player,{...reply,...changes},8)).toBe(false);
	}
	expect(validScenePair(player,reply,7)).toBe(false);
	expect(validScenePair({...player,branchId:'other'},reply,8)).toBe(false);
});

it('finishes a private thought without treating an ordinary line as its answer',()=>{
	const p={...player,metadata:{actionType:'think'}};
	const r={...reply,metadata:{...reply.metadata,actionType:'think'}};
	expect(validScenePair(p,r,8)).toBe(true);
	expect(validScenePair(player,r,8)).toBe(false);
	expect(validScenePair(p,reply,8)).toBe(false);
});

it('binds both cutaway sources to the same character and direction',()=>{
	const pov={character:'Mhea',direction:'Watch the harbor.'};
	const metadata={narrativeMode:'parallel_pov',parallelPov:pov};
	const p={...player,content:'/pov Mhea: Watch the harbor.',metadata};
	const r={...reply,metadata:{...reply.metadata,...metadata}};
	expect(validScenePair(p,r,8)).toBe(true);
	for (const change of [{character:'Aruaria'},{direction:'Private papers.'}]) {
		const switched={...metadata,parallelPov:{...pov,...change}};
		expect(validScenePair(p,{...r,metadata:{...r.metadata,...switched}},8)).toBe(false);
		expect(validScenePair({...p,metadata:switched},{...r,metadata:{...r.metadata,...switched}},8)).toBe(false);
	}
	expect(validScenePair(p,reply,8)).toBe(false);
	expect(validScenePair(player,r,8)).toBe(false);
});
