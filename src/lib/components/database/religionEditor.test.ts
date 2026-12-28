import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import { religionError, type ReligionAffiliation, type ReligionView } from '$lib/contracts/religion';
import { emptyAffiliation, positionLabel, religionRecords, sameReligionLibrary } from './religionEditor';
import ReligionRecord from './ReligionRecord.svelte';

const faith = {id:'r', label:'Light of the River', kind:'religion', inUse:true, cues:[]} as const;
const definition = {...faith,cues:[]};
const publicPractice: ReligionAffiliation = {ref:faith.id, visibility:'public', role:'public', status:'participant', observance:'Lights a reed candle.'};
const privateDoubt: ReligionAffiliation = {...emptyAffiliation(faith.id), status:'doubt', from:2, until:7, observance:'Doubts the shrine.'};

it('keeps the private record and public practice independent across date changes, removals and unknown affiliation', () => {
	const saved = [publicPractice, privateDoubt];
	const draft = religionRecords(saved);
	draft[1].status = 'unknown';
	const edit = religionRecords(draft);
	expect(edit[1]).toEqual({role:'private',status:'unknown',visibility:'holder_only',from:2,until:7});
	expect(edit[0]).toEqual(publicPractice);
	expect(privateDoubt.status).toBe('doubt');
	draft[1].status = 'doubt';
	expect(religionRecords(draft)).toEqual(saved);
	draft.splice(0,1);
	expect(religionRecords(draft)).toEqual([privateDoubt]);
	expect(saved[0]).toEqual(publicPractice);
});

it('checks the end-exclusive boundary for a conversion and preserves a public observance', () => {
	const changed: ReligionAffiliation = {...privateDoubt, status:'converted', from:7, until:undefined};
	expect(religionError([publicPractice, privateDoubt, changed],[])).toBe('');
	expect(positionLabel(privateDoubt,1)).toBe('Future · 2 to 6');
	expect(positionLabel(privateDoubt,6)).toBe('Current · 2 to 6');
	expect(positionLabel(privateDoubt,7)).toBe('Past · 2 to 6');
	expect(positionLabel(changed,7)).toBe('Current · from 7');
	expect(religionError([privateDoubt, {...changed,from:6}],[])).toContain('overlap');
	expect(religionError([{...privateDoubt,role:undefined}, {...changed,from:6}],[])).toContain('overlap');
	expect(religionError([{...publicPractice,role:undefined}, privateDoubt],[])).toBe('');
	expect(religionError([{...publicPractice,observance:'<rite>'}],[])).toContain('angle brackets');
	expect(religionError([privateDoubt, {...changed,from:0.25}],[])).toContain('whole');
	expect(religionError([],['r'])).toContain('exceptions');
});

it('keeps the author’s visibility and practice clear, hides the previous religion and practice in an unknown draft', () => {
	const content = (row: ReligionAffiliation) => render(ReligionRecord, {props:{
		row, index:0, definitions:[definition], position:4, onRemove:vi.fn(),
	}}).body;
	expect(content(publicPractice)).toContain('Lights a reed candle.');
	expect(content(publicPractice)).toContain('This is public.');
	expect(content(privateDoubt)).toContain('Doubts the shrine.');
	expect(content(privateDoubt)).toContain('Current · 2 to 6');
	expect(content({...privateDoubt,status:'unknown'})).not.toMatch(/Light of the River|Doubts the shrine/);
});

it('refreshes advancing positions only when previously loaded definitions and assignments are unchanged', () => {
	const before: ReligionView = {enabled:true,revision:8,position:2,definitions:[definition],
		characters:[{id:'a',name:'Nera'}],character:{id:'a',name:'Nera',affiliations:[publicPractice],protectedRefs:[]}};
	const later = {...before,revision:9,position:3};
	expect(sameReligionLibrary(before,later)).toBe(true);
	expect(sameReligionLibrary(before,{...later,definitions:[{...definition,label:'Another name'}]})).toBe(false);
	expect(sameReligionLibrary(before,{...later,character:{...before.character!,affiliations:[privateDoubt]}})).toBe(false);
});
