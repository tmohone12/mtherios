import { describe, expect, it } from 'vitest';
import { editPersonal, personalDraft, setNoteEnabled } from '$lib/components/database/personalLoreEditor';
import { personalError, type PersonalDetails } from '$lib/contracts/personalLore';
import { applyPersonalChange, inspectPersonal, parsePersonalRequest, personalView } from './personalLore';
import { reviewedDocument } from './documentWriter';
import { compileDocument } from './projection';

const people = [{ id: 'one', name: 'Dena' }, { id: 'two', name: 'Aren' }];
const xml = `<characterLibrary version="1" mode="library" namespace="story"><definitions>
<culture id="harbor" label="Harbor"><cue id="bread" topics="bread">Bread is shared at the water.</cue></culture>
<culture id="inland" label="Inland"><cue id="bread" topics="bread">Give a loaf to a neighbor.</cue></culture>
<religion id="tide" label="High Tide"><cue id="dawn" topics="sunrise">Greet the sea.</cue></religion>
<ancestry id="sea" label="Seafarer"/>
</definitions></characterLibrary>`;
const faith = { kind: 'religion', ref: 'tide', role: 'private', visibility: 'holder_only', status: 'doubt', observance: 'A secret.' };
const prior = {
	source: xml,
	...compileDocument({ xml, links: [], bindings: [
		{ entityId: 'one', reviewed: true, refs: [{kind: 'culture', ref: 'harbor'}, faith,
			{kind: 'culture', ref: 'inland'}, {kind: 'ancestry',ref: 'sea',visibility:'holder_only',from:2}] },
		{ entityId: 'two', reviewed: true, refs: [{kind: 'culture',ref: 'harbor'}],
			personal: [{ id: 'secret', topics:['bread'],text:'Other person secret',visibility:'holder_only' }] },
	] }, 'story', 7),
};
const start = personalView(7, people, prior, 5, 'one');
const base = () => personalDraft(start.character);
const save = (details: PersonalDetails) => applyPersonalChange(prior, people, {
	entityId: 'one', expectedRevision: 7, change: {action: 'character', ...details},
});
const inspect = (details: PersonalDetails, view: 'holder' | 'public', position = 4) =>
	inspectPersonal(prior, people, { entityId: 'one', change: {action:'character', ...details},
		view, position, expectedRevision: 7, topics: 'bread sunrise' });

describe('Personal lore', () => {
	it('filters by person and preview scope, retains private faith, and applies exact exceptions only', () => {
		expect(JSON.stringify(start)).not.toContain('Other person secret');
		expect(JSON.stringify(start)).not.toContain('A secret.');
		const edit = base();
		setNoteEnabled(edit, 'harbor', 'bread', false);
		setNoteEnabled(edit, 'harbor', 'bread', false);
		edit.notes.push({ id: 'choice', topics: 'bread, supper', text: 'I bake it myself.', visibility:'holder_only',from:3,until:5 });
		const details = editPersonal(edit, ['tide']);
		expect(details.suppress).toEqual([{ref:'harbor',cue:'bread'}]);
		const publicView = inspect(details, 'public');
		expect(publicView.notes).toEqual([{source:'Inland', text:'Give a loaf to a neighbor.'}]);
		expect(publicView.labels.join(' ')).not.toMatch(/Tide|Seafarer|doubt|A secret/i);
		expect(inspect(details,'holder').labels).toContain('Religion · High Tide · Character only · Doubt · A secret.');
		expect(inspect(details,'holder').labels).toContain('Race · Seafarer · Character only');
		expect(inspect(details,'holder').notes[0].source).toBe('Personal note');
		expect(inspect(details,'holder', 5).notes.map(note => note.source)).not.toContain('Personal note');
		expect(inspect(details,'holder', 1).labels.join(' ')).not.toContain('Seafarer');
		const delta = save(details)!;
		const document = reviewedDocument({expectedRevision:7, ...delta}, 'story', prior, delta.xml);
		expect(document.bindings[0].refs).toEqual(prior.bindings[0].refs);
		expect(document.bindings[0].refs).toContainEqual(faith);
		expect(document.bindings[1]).toEqual(prior.bindings[1]);
		expect(document.links).toEqual(prior.links);
		expect(personalView(8,people,document,5,'one').character?.suppress).toEqual(details.suppress);
		setNoteEnabled(edit,'harbor','bread',true);
		expect(edit.suppress).toHaveLength(0);
	});

	it('retains an exception until the last matching reference is removed, handles a no-op and guards invalid changes', () => {
		const edit = base();
		expect(save(editPersonal(edit, ['tide']))).toBeUndefined();
		setNoteEnabled(edit,'harbor','bread',false);
		edit.refs.push({kind:'culture',ref:'harbor',role:'adopted'});
		edit.refs.shift();
		expect(editPersonal(edit,[]).suppress).toHaveLength(1);
		edit.refs.pop();
		expect(editPersonal(edit,[]).suppress).toHaveLength(0);
		edit.refs.push({kind:'ancestry',ref:'sea',from:2});
		expect(personalError(editPersonal(edit,[]))).toMatch(/overlap/);
		expect(() => save(editPersonal(edit,[]))).toThrow(/overlap/);
		expect(() => personalView(7,people,prior,5,'another_story')).toThrow(/unavailable/);
		expect(() => save({refs:[{kind:'language',ref:'sea'}],personal:[],suppress:[]})).toThrow(/Check the dates/);
		expect(() => parsePersonalRequest('lore.personal.save',{entityId:'one',expectedRevision:7,
			change:{action:'character',refs:[faith],personal:[],suppress:[]}})).toThrow();
		expect(() => parsePersonalRequest('lore.personal.get',{entityId:'one',bindings:[]})).toThrow();
		expect(() => applyPersonalChange(prior,people,{expectedRevision:7,change:{action:'remove',id:'harbor'}})).toThrow();
	});

	it('works on an empty story with no XML and keeps language fluency separate from ancestry', () => {
		const res = applyPersonalChange(undefined, people, { expectedRevision: 1, change: {
			action:'definition',kind:'language',label:'High Valyrian',cues:[],
		}})!;
		const doc = reviewedDocument({expectedRevision:1,...res},'story',undefined,res.xml);
		const ref = [...doc.library.definitions.keys()][0];
		const next = applyPersonalChange({...doc,source:res.xml},people,{expectedRevision:2,entityId:'one',change:{
			action:'character',refs:[{kind:'language',ref,level:'Fluent'}],personal:[],suppress:[],
		}})!;
		const saved = reviewedDocument({expectedRevision:2,...next},'story',doc,next.xml);
		expect(saved.bindings[0].refs).toEqual([{kind:'language',ref,level:'Fluent'}]);
		const plain = applyPersonalChange(undefined,people,{expectedRevision:2,entityId:'one',change:{
			action:'character',refs:[],personal:[{id:'note',text:'Bread matters.',topics:['bread']}],suppress:[],
		}})!;
		expect(reviewedDocument({expectedRevision:2,...plain},'story',undefined,plain.xml).bindings[0].personal).toHaveLength(1);
	});
});
