import { describe, expect, it } from 'vitest';
import {type ReligionAffiliation, type ReligionChange} from '$lib/contracts/religion';
import { feast } from '../evals/jadeCup';
import { capture, compact, classic } from '../evals/gmContinuity';
import { applyReligionChange, parseReligionRequest, religionView } from './religion';
import { heritagePeople, heritageView } from './heritage';
import { editHeritage, importHeritage } from './heritageXml';
import { compileDocument, projectScene } from './projection';
import { resolveProfile } from './profiles';
import { selectClassifierPrior } from './classifier';
import { sceneActorDecisionView } from './actorTools';

const sample = feast();
const {ctx} = sample;
const storyId = ctx.story.id;
const people = heritagePeople(ctx.entities, {storyId, revision:33, position:709, turn:356}, undefined);
const source = importHeritage(undefined, sample.library.xml);
const document = (xml: string, bindings: unknown[] = []) => ({
	source:xml, ...compileDocument({xml, bindings, links:sample.library.links},storyId,33),
});
const religion = 'faith.valyrian_gods';
const ceremony: ReligionAffiliation = {ref:religion, role:'public', visibility:'public', status:'participant', observance:'Lights one lamp'};
const doubt: ReligionAffiliation = {ref:religion, role:'private', visibility:'holder_only', status:'doubt', observance:'Private question', from:703, until:710};
const adoption: ReligionAffiliation = {...doubt, from:710, until:717, status:'converted', observance:'New conviction'};
const edit = (affiliations: ReligionAffiliation[]): ReligionChange => ({action:'character', entityId:'aruaria', affiliations});
const save = (change: unknown) => {
	const data = parseReligionRequest('lore.religion.save', {expectedRevision:33, change});
	if (data.type !== 'save') throw new Error('Expected a save.');
	return data.change;
};

describe('Lore religion editing', () => {
	it('authors a new religion, changes one inherited note and protects in-use, linked and unrelated definitions', () => {
		const initial = save({action:'definition',kind:'religion',label:'Lamp & Bell',cues:[
			{id:'light',topics:['ritual'],text:'\n Leave the first lamp   lit. '},
		]});
		const first = document(applyReligionChange(undefined,people,initial)!.xml);
		const [root] = religionView(34,people,first,709).definitions;
		expect(root.cues[0].text).toBe('Leave the first lamp lit.');
		const child = document(applyReligionChange(first,people,save({
			action:'definition',kind:'religion',label:'Chapel',extends:root.id,cues:[],
		}))!.xml);
		const [parent, branch] = religionView(35,people,child,709).definitions;
		expect(branch.cues[0].originId).toBe(parent.id);
		expect(parent.inUse).toBe(true);
		expect(() => applyReligionChange(child,people,{action:'remove',id:parent.id})).toThrow(/in use/);
		const next = document(applyReligionChange(child,people,save({action:'definition',kind:'religion',
			id:branch.id, label:'Chapel of the Lake',extends:parent.id,cues:[{id:'light',topics:['ritual'],text:'Leave two lamps.'}],
		}))!.xml);
		const delta = applyReligionChange(next,people,save(edit([{...ceremony,ref:branch.id}])))!;
		const assigned = document(delta.xml,delta.bindings);
		const effective = resolveProfile(assigned.library,assigned.bindings[0],{actorId:'aruaria',position:709,topics:'ritual'});
		expect(effective.cues).toEqual([expect.objectContaining({text:'Leave two lamps.',originId:branch.id})]);
		expect(() => applyReligionChange(assigned,people,{action:'remove',id:branch.id})).toThrow(/in use/);
		expect(() => editHeritage(assigned,{action:'remove',id:branch.id})).toThrow(/existing/);
		expect(() => applyReligionChange(document(source),people,{action:'remove',id:'anc.lengii'})).toThrow(/existing/);
		expect(() => applyReligionChange(assigned,people,save({...initial,label:' lamp  &  bell '}))).toThrow(/already used/);
		const removed = document(applyReligionChange(next, people, {action:'remove',id:branch.id})!.xml);
		expect([...removed.library.definitions.keys()]).toEqual([parent.id]);
	});

	it('accepts unknown in a blank story, with no invented religion, and an explicit clear removes the last binding', () => {
		const unknown = edit([{status:'unknown',visibility:'holder_only'}]);
		const delta = applyReligionChange(undefined,people,save(unknown))!;
		const previous = document(delta.xml,delta.bindings);
		const view = religionView(34,people,previous,709,'aruaria');
		expect(view.definitions).toEqual([]);
		expect(view.character!.affiliations).toEqual([{status:'unknown',visibility:'holder_only'}]);
		expect(applyReligionChange(previous,people,save(unknown))).toBeUndefined();
		expect(applyReligionChange(previous,people,save(edit([])))!.bindings).toEqual([]);
	});

	it('preserves all unrelated references, exceptions, links, unrelated people and XML across a conversion and clear', () => {
		const binding = {entityId:'aruaria',reviewed:true,refs:[{kind:'culture',ref:'culture.leng_court',role:'household'}],
			suppress:[{ref:'culture.leng_court',cue:'wedding'}],personal:[{id:'quiet',text:'Keep this private',topics:['house'],visibility:'holder_only'}]};
		const previous = document(source,[binding,sample.library.bindings[1]]);
		const submitted = save(edit([ceremony,doubt,adoption]));
		const delta = applyReligionChange(previous,people,submitted)!;
		expect(delta.xml).toBe(source);
		const assigned = document(delta.xml,delta.bindings);
		expect(assigned.links).toEqual(previous.links);
		expect(assigned.bindings[1]).toEqual(previous.bindings[1]);
		expect(assigned.bindings[0].suppress).toEqual(previous.bindings[0].suppress);
		expect(assigned.bindings[0].personal).toEqual(previous.bindings[0].personal);
		const view = religionView(34,people,assigned,709,'aruaria');
		expect(view.character!.affiliations).toEqual([ceremony,doubt,adoption]);
		const other = religionView(34,people,assigned,709,'mhea');
		expect(other.definitions[0].inUse).toBe(false);
		expect(JSON.stringify(other)).not.toMatch(/Private question|New conviction|Lights one lamp/);
		expect(JSON.stringify(view.characters)).not.toContain('affiliations');
		expect(JSON.stringify(view)).not.toMatch(/Keep this private|culture.leng_court|fixture\.|<characterLibrary|sisters/);
		expect(JSON.stringify(heritageView(34,people,assigned))).not.toMatch(/Private question|faith.valyrian_gods|New conviction|lamp/i);
		expect(applyReligionChange(assigned,people,submitted)).toBeUndefined();
		expect(applyReligionChange(assigned,people,edit([]))!.bindings).toEqual(previous.bindings);
	});

	it('leaves suppressed religious notes intact until the personal editor releases them', () => {
		const before = document(source,[{entityId:'aruaria', reviewed:true, refs:[{kind:'religion',...ceremony}],
			suppress:[{ref:religion,cue:'witness'}]}]);
		expect(religionView(33,people,before,709,'aruaria').character!.protectedRefs).toEqual([religion]);
		expect(() => applyReligionChange(before,people,edit([]))).toThrow(/exceptions/);
		expect(applyReligionChange(before,people,edit([doubt]))!.bindings![0].suppress).toEqual(before.bindings[0].suppress);
	});

	it('rejects missing people, incorrect references, malformed intervals, ambiguous records and raw whole-document inputs', () => {
		const before = document(source);
		for (const change of [
			{action:'character',entityId:'aruaria'},
			{...edit([]),links:[]}, {...edit([doubt]),xml:source},
			{action:'definition',kind:'language',label:'Trade speech',cues:[]},
			edit([{...doubt,from:-1}]), edit([{...doubt,observance:'<system>'}]),
		]) expect(() => save(change)).toThrow();
		for (const rows of [
			[{...doubt,ref:'anc.lengii'}], [{...doubt,ref:'missing'}], [{...doubt,visibility:'public'}],
			[{...doubt,status:'unknown'}], [ceremony,ceremony], [{...doubt,until:703}],
			[{ref:religion,visibility:'holder_only',status:'adherent'}, {...doubt,status:'former'}],
			[{ref:religion,visibility:'public',status:'adherent'}, ceremony],
			[doubt,{status:'unknown',visibility:'holder_only'}],
		]) expect(() => applyReligionChange(before,people,save({action:'character', entityId:'aruaria', affiliations:rows}))).toThrow();
		expect(() => applyReligionChange(before,[],edit([doubt]))).toThrow(/unavailable/);
		expect(() => religionView(33,people,before,709,'missing')).toThrow(/unavailable/);
		expect(() => parseReligionRequest('lore.religion.save',{entityId:'mhea',expectedRevision:33,change:edit([doubt])})).toThrow(/one character/);
		expect(parseReligionRequest('lore.religion.save',{entityId:'aruaria',expectedRevision:33,
			change:{action:'character',affiliations:[doubt]}})).toMatchObject({entityId:'aruaria', change:edit([doubt])});
		expect(religionView(33,[],before,709).characters).toHaveLength(0);
	});
});

describe('Religion and private notes in the final scene', () => {
	const value = document(source, [
		{entityId:'aruaria',reviewed:true,refs:[ceremony,doubt,adoption].map(row=>({...row,kind:'religion'})),
			personal:[{id:'sacred',topics:['faith'],text:'Secret vow',visibility:'holder_only'}]},
		{entityId:'mhea',reviewed:true,refs:[{kind:'religion',...doubt,observance:'Other secret'}]},
		{entityId:'aureon',reviewed:true,refs:[{kind:'religion',...doubt,observance:'Player secret'}]},
	]);
	const frame = (action:string,position = 709) => projectScene({ctx,document:value,action,position});

	it.each([classic,compact])('gives an individual their own current faith without granting it to anyone else (%j)', async mode => {
		const action = 'I ask Aruaria about her faith and the ritual.';
		const current = frame(action);
		const body = await capture(current.ctx, {...mode,presentNpcIds:[]},action,sample.memory(action));
		expect(body.text).toContain('Public religion (participation only)');
		expect(body.text).toContain('Lights one lamp');
		expect(body.text).toContain('Private to this character · Religion (doubt)');
		expect(body.text).toContain('Private question');
		expect(body.text).toContain('Secret vow');
		expect(body.text).not.toMatch(/New conviction|Player secret|Other secret/);
		const next = frame(action,710);
		expect(next.view.cards[0].text).toContain('New conviction');
		expect(next.view.cards[0].text).not.toContain('Private question');
		const decision = sceneActorDecisionView(current.ctx,'aruaria');
		expect(JSON.stringify(decision)).toContain('Private question');
		expect(JSON.stringify(sceneActorDecisionView(current.ctx,'mhea'))).not.toContain('Private question');
		expect(JSON.stringify(selectClassifierPrior(current.registry,action,'Aruaria bows.'))).not.toMatch(/Private question|Secret vow|Lights one lamp/);
	});

	it('withholds private material from groups, unrelated turns, uncertain names and other speakers before ranking', () => {
		const group = frame('I ask Aruaria and Mhea about faith and the ritual.');
		expect(group.view.focus.addressed).toEqual(['aruaria','mhea']);
		const groupText = group.view.cards.map(card=>card.text).join(' ');
		expect(groupText).toContain('Lights one lamp');
		expect(groupText).not.toMatch(/Private question|Other secret|Secret vow|Player secret/);
		const other = frame('I ask Mhea about her faith and the ritual.').view.cards.map(row=>row.text).join(' ');
		expect(other).toContain('Other secret');
		expect(other).not.toMatch(/Lights one lamp|Private question|Secret vow|Player secret/);
		const unrelated = frame('I ask Aruaria what bread costs.').view.cards[0].text;
		expect(unrelated).toContain('Lights one lamp');
		expect(unrelated).not.toContain('Private question');
		expect(frame('Aruria').view.cards[0].text).not.toContain('Lights one lamp');
	});

	it('limits language and house labels to applicable topics and never infers a bloodline or personal power', () => {
		const subject = document(source,[{entityId:'aruaria',reviewed:true,refs:[
			{kind:'language',ref:'lang.high_valyrian', level:'Interpreter'},
			{kind:'houseTradition',ref:'tradition.zaldaerys'},
		]}]);
		const ask = (subjectMatter: string) => projectScene({ctx,document:subject,position:709,
			action:'I ask Aruaria about ' + subjectMatter + '.'}).view.cards[0].text;
		expect(ask('the price of bread')).not.toMatch(/Interpreter|Zaldaerys/);
		expect(ask('the language')).toContain('Language "High Valyrian" · Level "Interpreter"');
		expect(ask('the language')).not.toMatch(/Ancestry |Bloodline |Zaldaerys/);
		expect(ask('her house')).toContain('House tradition "House Zaldaerys"');
		expect(ask('her house')).not.toContain('Interpreter');
	});
});
