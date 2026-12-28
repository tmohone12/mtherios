import { expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import type { HeritageDefinition, HeritageView } from '$lib/contracts/heritage';
import { assignmentError, assignmentSummary, characterEdit, characterOptions, definitionDraft, definitionEdit, definitionError, parentOptions } from './heritageEditor';
import HeritageWorkspace from './HeritageWorkspace.svelte';

const common = { inUse: false, cues: [] };
const definitions: HeritageDefinition[] = [
	{ ...common, kind: 'ancestry', label: 'Riverfolk', id: 'folk' },
	{ ...common, kind: 'bloodline', label: 'House of Ash', id: 'ash' },
	{ ...common, kind: 'culture', label: 'Harbor', id: 'port', cues: [
		{ id: 'vow', text: 'One witness is customary.', topics: ['oath'], originId: 'port' }
	] },
	{ ...common, kind: 'culture', label: 'Boatmen', id: 'boats', extends: 'port', cues: [
		{ id: 'vow', text: 'One witness is customary.', topics: ['oath'], originId: 'port' },
		{ id: 'welcome', text: 'Make room at the table.', topics: ['arrival'], originId: 'boats' },
	] },
	{ ...common, kind: 'culture', label: 'Pilots', id: 'pilot', extends: 'boats' },
];
const view: HeritageView = {
	enabled:true, revision:10, definitions,
	presets:[{id:'all',label:'Riverfolk of Ash',ancestry:'folk',bloodline:'ash'}],
	characters:[
		{id:'pc',name:'Lua',isPlayer:true,ancestry:null,bloodline:null,cultures:[],locked:[]},
		{id:'b',name:'Mae',ancestry:'folk',bloodline:null,cultures:[{ref:'boats',role:'household'}],locked:[]},
		{id:'c',name:'Mae',ancestry:null,bloodline:null,cultures:[],locked:['culture']},
	],
};

it('shows the saved choices for the requested person, including distinct same-name records', () => {
	const choices = characterOptions(view);
	expect(new Set(choices.map(row => row.name)).size).toBe(3);
	const renderFor = (focusId: string) => render(HeritageWorkspace, {props:{
		view, focusId, onDirty: vi.fn(), onPreview: vi.fn(), onSave: vi.fn(), onRefresh: vi.fn(), onOpen: vi.fn(),
		onSelect: vi.fn(), onPersonal: vi.fn(),
	}}).body;
	const npc = renderFor('b');
	expect(npc).toContain('Riverfolk of Ash');
	expect(npc).toContain('Cultural influences');
	expect(npc).toContain('Remove culture 1');
	expect(npc).toContain('Save character');
	expect(npc).not.toContain('Edit in Personal lore');
	expect(renderFor('c')).toContain('Edit in Personal lore');
	const hidden = renderFor('missing');
	expect(hidden).toContain('available for public assignments');
	expect(hidden).not.toContain('Save character');
	expect(assignmentSummary(view, 'b')).toBe('Riverfolk · Boatmen (household)');
	expect(assignmentSummary(view, 'pc')).toBe('Unassigned');
});

it('allows multiple distinct influences while preserving unassigned axes, and clear affects only the draft', () => {
	const draft = characterEdit(view.characters[1]);
	draft.cultures.push({ref:'boats',role:'adopted'});
	expect(assignmentError(draft)).toBe('');
	draft.cultures.push({ref:'boats',role:'household'});
	expect(assignmentError(draft)).toContain('different role');
	draft.cultures[2].ref = '';
	expect(assignmentError(draft)).toContain('Choose a culture');
	draft.ancestry = null;
	draft.cultures = [];
	expect(draft).toEqual({action:'character',entityId:'b',ancestry:null,bloodline:null,cultures:[]});
	expect(view.characters[1].cultures).toEqual([{ref:'boats',role:'household'}]);
});

it('keeps inherited notes live when renaming, and sends an override once with the original key', () => {
	const draft = definitionDraft(definitions[3]);
	draft.label = 'Oarsmen';
	expect(parentOptions(definitions, 'culture','boats').map(row => row.id)).toEqual(['port']);
	expect(parentOptions(definitions, 'culture','port')).toHaveLength(0);
	const rename = definitionEdit(draft,'culture','boats');
	expect(rename).toEqual({action:'definition',id:'boats',kind:'culture',label:'Oarsmen',extends:'port',
		cues:[{id:'welcome',topics:['arrival'],text:'Make room at the table.'}]});
	draft.cues.push({id:'vow',topics:'oath, treaty, oath',text:'Two witnesses may be asked to sign.'});
	const change = definitionEdit(draft, 'culture','boats');
	expect(change.cues[1]).toEqual({id:'vow',topics:['oath','treaty'],text:'Two witnesses may be asked to sign.'});
	expect(definitionError(change,definitions)).toBe('');
	expect(definitionError({...change,label:' harbor '},definitions)).toContain('already in use');
	expect(definitions[3].cues[0].text).toBe('One witness is customary.');
});
