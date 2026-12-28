import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { lorePredicates, type LoreRelationshipLink, type LoreRelationshipView } from '$lib/contracts/loreRelationships';
import { editRelationship, parseRelationshipRequest } from '$lib/server/scene/loreRelationshipEdits';
import {
	acceptsReference, changeEndpoints, draftFor, namesFor, quoteMatches, relationshipError, relationshipGroups,
	relationshipLists, relationshipTitle, sameRelationshipView, saveRelationship,
} from './relationshipEditor';
import RelationshipEditor from './RelationshipEditor.svelte';

const people = [
	{id:'user',name:'Kai',isPlayer:true},
	{id:'cousin',name:'Rill',role:'Guard',isPlayer:false},
	{id:'another',name:'Rill',role:'Guard',isPlayer:false},
];
const relationship: LoreRelationshipLink = {
	id:'old', mode:'author', status:'active', recordedRevision:5, visibility:'audience', audienceIds:['user'],
	sourceId:'cousin', predicate:'parent', targetId:'user', fromPosition:0, note:'A private adoption.',topics:['family'],
};
const view: LoreRelationshipView = {
	enabled:true, revision:8, position:12, people, links:[relationship], derived:[], review:[],
	targets:[...people.map(({id,name}) => ({id,name,type:'character'})), {id:'accord',name:'The Accord',type:'agreement'},
		{id:'bay',name:'Blue Bay',type:'location'}, {id:'house',name:'House Reed',type:'faction'}],
};

describe('relationship authoring', () => {
	it('labels every supported kind once and previews the actual direction even with two identically named people', () => {
		const names = namesFor(view);
		expect(relationshipGroups.flatMap(group => group.types)).toEqual([...lorePredicates]);
		expect(names.get('cousin')).not.toEqual(names.get('another'));
		expect(relationshipTitle(names,relationship)).toBe('Rill · Guard (1) is a parent of Kai · Player');
		const {body} = render(RelationshipEditor,{props:{storyId:'story',view,names,seed:{link:relationship},busy:false,error:'',
			blocked:false,onClose:vi.fn(),onSave:vi.fn(),onStale:vi.fn()}});
		expect(body).toContain('Rill · Guard (1) is a parent of Kai');
		expect(body).toContain('Rill · Guard (2)');
		expect(body).toContain('A private adoption.');
		expect(body).toContain('Remove Kai · Player');
		expect(body).toContain('Save relationship');
	});

	it('requires a named recipient even in public, then round-trips an author fact through the actual server parser and document', () => {
		const draft = changeEndpoints(draftFor(view, {focusId:'user'}), {predicate:'friend',targetId:'cousin'}, view.targets);
		draft.visibility = 'public';
		expect(() => saveRelationship(view,draft)).toThrow(/knows/);
		draft.audienceIds = ['another'];
		draft.topics = 'harvest, grain, harvest';
		draft.note = 'A school friendship.';
		const change = saveRelationship(view,draft);
		const request = parseRelationshipRequest('lore.relationships.save',{expectedRevision:view.revision,change});
		if (request.type !== 'save') throw new Error('Expected a save');
		const result = editRelationship('story',view,undefined,request.change);
		expect(result.link).toMatchObject({predicate:'friend',sourceId:'user',targetId:'cousin',audienceIds:['another'],
			fromPosition:12,topics:['harvest','grain'],evidence:{kind:'author',quote:'A school friendship.'}});
		expect(result.document.links).toHaveLength(1);
	});

	it('preserves the edited record, explicitly clears topics and drops its proof and recipients when identities change', () => {
		const draft = draftFor(view,{link:relationship});
		draft.topics = '';
		expect(saveRelationship(view,draft,relationship.id)).toMatchObject({id:'old',topics:[],note:'A private adoption.'});
		draft.mode = 'reviewed';
		draft.proof = {evidence:{kind:'entry',id:'past',entryId:'past',quote:'A private adoption.',start:0}};
		const switched = changeEndpoints(draft,{targetId:'another'},view.targets);
		expect(switched.proof).toBeUndefined();
		expect(switched.audienceIds).toEqual([]);
		expect(relationship.audienceIds).toEqual(['user']);
		expect(relationship.topics).toEqual(['family']);
	});

	it('never rewrites imported topics containing commas during an unrelated edit', () => {
		const link = {...relationship,topics:['rites, south coast','trial']};
		const source = {...view,links:[link]};
		const draft = draftFor(source,{link});
		draft.note = 'Part of the household.';
		expect(saveRelationship(source,draft,link.id)).not.toHaveProperty('topics');
		draft.topics = 'kinship, marriage';
		expect(saveRelationship(source,draft,link.id)).toMatchObject({topics:['kinship','marriage']});
	});

	it('requires a valid passage for a promise and ties a reviewed edit to the right record', () => {
		const review = {id:'source',sourceId:'user',targetId:'another',label:'promised',entryIds:['entry'],reason:'check'};
		const draft = draftFor(view,{review});
		expect(draft.mode).toBe('reviewed');
		draft.audienceIds = ['user'];
		expect(relationshipError(view,draft)).toContain('exact passage');
		const evidence = {kind:'relationship' as const,id:'source',entryId:'entry',quote:'Kai promised.',start:0};
		const ref = {kind:'relationship' as const,id:'source',label:'Promise',predicates:['promised' as const],sourceIds:['user'],targetIds:['another']};
		expect(acceptsReference(ref, draft, evidence)).toBe(true);
		expect(acceptsReference({...ref,id:'different'}, draft, evidence)).toBe(false);
		expect(acceptsReference({...ref,targetIds:['cousin']}, draft)).toBe(false);
		expect(acceptsReference({...ref,kind:'entry'}, draft, evidence)).toBe(false);
	});

	it('distinguishes a transcript position from a turn, rejects backdating and human input outside the story', () => {
		const draft = draftFor(view,{link:relationship});
		draft.fromPosition = 13;
		expect(relationshipError(view,draft)).toContain('0 to 12');
		draft.fromPosition = 8;
		draft.untilPosition = 8;
		expect(relationshipError(view,draft)).toContain('end after');
		draft.untilPosition = 11;
		draft.mode = 'reviewed';
		draft.proof = {position:9,evidence:{kind:'relationship',id:'proof',entryId:'past',quote:'A private adoption.',start:0}};
		expect(relationshipError(view,draft)).toContain('selected passage');
		draft.fromPosition = 9;
		const change = saveRelationship(view,draft);
		expect(change).toMatchObject({fromPosition:9,untilPosition:11,evidence:draft.proof.evidence});
		expect(change).not.toHaveProperty('note');
		draft.audienceIds.push('not-in-this-story');
		expect(() => saveRelationship(view,draft)).toThrow(/unavailable/);
	});

	it('preserves exact UTF-16 offsets and raw CRLF for repeated, overlapping and multiline quotations', () => {
		const content = '𐐀rya\r\nKeep it.\r\nStill.\r\nKeep it.\r\nStill.';
		const clips = quoteMatches(content,'Keep it.\nStill.');
		expect(clips).toEqual([
			{offset:6,start:7,quote:'Keep it.\r\nStill.'},
			{offset:22,start:25,quote:'Keep it.\r\nStill.'},
		]);
		expect(quoteMatches('aaa','aa').map(c => c.start)).toEqual([0,1]);
		expect(quoteMatches('abc','')).toEqual([]);
		expect(quoteMatches(content,'Keep it!')).toEqual([]);
		expect(quoteMatches(content,'\n')).toEqual([]);
		expect(quoteMatches('a'.repeat(1201),'a'.repeat(1201))).toEqual([]);
	});

	it('does not turn a person into an agreement and preserves only the chosen agreement excerpt', () => {
		const draft = changeEndpoints(draftFor(view,{link:relationship}),{predicate:'covers'},view.targets);
		expect(draft.sourceId).toBe('');
		expect(draft.targetId).toBe('');
		expect(draft.mode).toBe('reviewed');
		const selected = changeEndpoints(draft,{sourceId:'accord',targetId:'bay'},view.targets);
		selected.audienceIds = ['another'];
		const ref = {kind:'agreement' as const,id:'accord',label:'Treaty',predicates:['covers' as const],sourceIds:['accord']};
		expect(acceptsReference(ref,selected)).toBe(true);
		selected.proof = {evidence:{kind:'agreement',id:'accord',entryId:'e',quote:'They signed.',start:8},clause:'Blue Bay only.'};
		const change = saveRelationship(view,selected);
		expect(change).toMatchObject({predicate:'covers',sourceId:'accord',targetId:'bay',clause:'Blue Bay only.'});
		expect(change).not.toHaveProperty('note');
	});

	it('separates revoked links, unresolved citations and current family by person, including the second endpoint', () => {
		const sample: LoreRelationshipView = {...view,links:[relationship,
			{...relationship,id:'former',status:'closed',untilPosition:3},
			{...relationship,id:'invalid',status:'revoked'},
			{...relationship,id:'issue',issue:'Check the source.'}],
			derived:[{sourceId:'another',targetId:'user',viaId:'cousin',linkIds:['wedding','sibling'],label:'sibling-in-law',audienceIds:['user']}],
		};
		const names = namesFor(sample);
		const rows = relationshipLists(sample,names,'user','');
		expect(rows.current).toEqual([relationship]);
		expect(rows.past.map(row => row.id)).toEqual(['former','invalid']);
		expect(rows.issues.map(row => row.id)).toEqual(['issue']);
		expect(rows.derived).toHaveLength(1);
		expect(relationshipLists(sample,names,'another','family').current).toHaveLength(0);
		expect(relationshipLists(sample,names,'user','law').derived).toHaveLength(1);
	});

	it('permits an explicit retry only when the roster, facts and proofs have not changed', () => {
		expect(sameRelationshipView(view,{...view,revision:9,position:13})).toBe(true);
		expect(sameRelationshipView(view,{...view,revision:9,links:[{...relationship,audienceIds:['user','cousin']}]})).toBe(false);
		expect(sameRelationshipView(view,{...view,people:view.people.slice(1)})).toBe(false);
	});
});
