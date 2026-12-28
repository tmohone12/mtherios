import { describe, expect, it } from 'vitest';
import type { LoreRelationshipChange, LoreRelationshipFields } from '$lib/contracts/loreRelationships';
import { feast, question } from '../evals/jadeCup';
import { capture, compact, classic } from '../evals/gmContinuity';
import { sceneActorDecisionView } from './actorTools';
import { buildSceneGraph, reviewedLinkSchema, sceneGraphSourceEntryIds } from './graph';
import { editRelationship, parseRelationshipRequest } from './loreRelationshipEdits';
import { authorScope, availableNarration, referencesFor } from './loreRelationshipSources';
import { relationshipView } from './loreRelationshipView';
import { compileDocument, graphInput, projectScene, sceneRecallClaims, type SceneInput } from './projection';

const defaults = {
	sourceId: 'aureon', targetId: 'aruaria', predicate: 'spouse', visibility: 'audience', audienceIds: ['aureon', 'aruaria'],
	fromPosition: 0, note: 'A bond made under the red willow.',
} satisfies LoreRelationshipFields;

function setup(fresh = false) {
	const { ctx, library, memory } = feast();
	if (fresh) {
		ctx.recentEntries = [];
		ctx.agreements = [];
		ctx.events = [];
		ctx.relationships = [];
	}
	let frame: SceneInput = { ctx, position: fresh ? 0 : 709, action: question };
	let previous: Parameters<typeof editRelationship>[2];
	const view = () => relationshipView(frame);
	const apply = (change: LoreRelationshipChange) => {
		const { xml, document, link, changed } = editRelationship(ctx.story.id, view(), previous, change);
		if (changed) {
			const revision = frame.ctx.story.serverVersion + 1;
			// Simulate reload of a revision from its serializable columns.
			const raw = JSON.parse(JSON.stringify({ xml, links: document.links, bindings: document.bindings }));
			previous = { source: xml, ...compileDocument(raw, ctx.story.id, revision) };
			frame = { ...frame, document: previous, ctx: { ...ctx, story: {...ctx.story, serverVersion: revision} } };
		}
		return link;
	};
	return { ctx, library, memory, view, frame: () => frame, apply };
}

describe('author relationships', () => {
	it('works before the first turn, survives reload, stays separate from a transcript and closes immediately', () => {
		const x = setup(true);
		const created = x.apply({action:'save', ...defaults, topics:['willow']});
		const before = x.view();
		expect(before.links).toMatchObject([{...defaults, mode:'author', status:'active', topics:['willow']}]);
		expect(before.links[0]).not.toHaveProperty('evidence');
		const input = graphInput(x.frame());
		expect(sceneGraphSourceEntryIds(input)).toEqual([]);
		expect(input.entries).toEqual([]);
		expect(input.relationships).toEqual([]);
		expect(buildSceneGraph(input).query({actorId:'aruaria',seedId:'aruaria',position:0,topics:[]}).paths[0])
			.toMatchObject({ predicate:'spouse', edges:[{evidence:{kind:'author',entryId:''}}] });
		x.apply({action:'save', ...defaults, id:created.id});
		expect(x.view().revision).toBe(before.revision);
		x.apply({action:'save', ...defaults, id:created.id, topics:[], note:'An edited bond.'});
		expect(x.view().links[0]).toMatchObject({ note:'An edited bond.', topics:[] });
		expect(x.view().revision).toBe(before.revision + 1);
		x.apply({action:'close',id:created.id,untilPosition:0});
		expect(buildSceneGraph(graphInput(x.frame())).query({actorId:'aruaria',seedId:'aruaria',position:0,topics:[]}).paths).toEqual([]);
		expect(x.view().links[0].status).toBe('closed');
		x.apply({action:'revoke',id:created.id});
		expect(x.view().links[0].status).toBe('revoked');
		expect(() => x.apply({action:'save', ...defaults, id:created.id})).toThrow(/editable/);
	});

	it('derives an in-law only for a common recipient and loses the path after the wedding closes', () => {
		const x = setup();
		const audienceIds = ['aureon','aruaria','mhea'];
		const marriage = x.apply({action:'save', ...defaults, fromPosition:707, audienceIds});
		const kin = x.apply({action:'save', ...defaults, sourceId:'aruaria',targetId:'mhea',predicate:'sibling',
			audienceIds:['aureon','guard'], fromPosition:703});
		expect(x.view().derived).toEqual([{sourceId:'aureon',targetId:'mhea',viaId:'aruaria',label:'sister-in-law',
			audienceIds:['aureon'],linkIds:[marriage.id,kin.id]}]);
		x.apply({action:'close',id:marriage.id,untilPosition:708});
		expect(x.view().derived).toEqual([]);
		const graph = buildSceneGraph(graphInput(x.frame()));
		const knows = (actorId:string,position:number) => graph.query({ actorId,seedId:'aureon',position,topics:['family'] })
			.paths.some(p => p.predicate === 'sibling-in-law');
		expect([knows('aureon',706),knows('aureon',707),knows('aureon',708),knows('guard',707)]).toEqual([false,true,false,false]);
	});

	it.each(['parent','spouse','sibling','partner','friend','rival','ally','enemy'] as const)('rejects a duplicate or reversed %s', predicate => {
		const x = setup(true);
		const change = {action:'save' as const, ...defaults, predicate};
		x.apply(change);
		expect(() => x.apply(change)).toThrow(/already exists/);
		expect(() => x.apply({...change,sourceId:'aruaria',targetId:'aureon',predicate:predicate === 'parent' ? 'child' : predicate})).toThrow(/already exists/);
		expect(x.view().links).toHaveLength(1);
	});

	it('distinguishes a no-op from a conflicting parent direction and allows a replacement after a zero-length interval', () => {
		const x = setup(true);
		const link = x.apply({action:'save', ...defaults, predicate:'parent'});
		const revision = x.view().revision;
		x.apply({action:'save', ...defaults, predicate:'parent', id:link.id, topics:[], audienceIds:['aruaria','aureon']});
		expect(x.view().revision).toBe(revision);
		expect(() => x.apply({action:'save', ...defaults, predicate:'child'})).toThrow(/parent of the other/);
		x.apply({action:'close',id:link.id,untilPosition:0});
		x.apply({action:'save', ...defaults, predicate:'parent'});
		expect(x.view().links.map(row => row.status)).toEqual(['closed','active']);
	});

	it.each([compact,classic])('sends a mentor only to authorized participants and protects the shared player card (%j)', async mode => {
		const x = setup();
		x.apply({action:'save', ...defaults, predicate:'mentor'});
		const check = async (action:string, expected:boolean) => {
			const prepared = projectScene({...x.frame(),action});
			const wire = await capture(prepared.ctx,{ ...mode,presentNpcIds:[] },action,x.memory(action));
			expect(wire.text.includes('under the red willow')).toBe(expected);
			expect(wire.text.includes('[author link_')).toBe(expected);
			return prepared;
		};
		const atTable = await check(question,true);
		const privateDecision = sceneActorDecisionView(atTable.ctx, 'aruaria');
		expect(privateDecision.sourceIds).not.toContain('');
		expect(JSON.stringify(privateDecision)).toContain('red willow');
		const other = await check('I ask Mhea quietly about the glass candles.',false);
		expect(JSON.stringify(sceneActorDecisionView(other.ctx,'mhea'))).not.toContain('red willow');
		expect(atTable.graph.links[0].evidence.kind).toBe('author');
	});

	it('separates private, shared and incidental cards before ranking, even with many equally relevant private facts', async () => {
		const x = setup();
		const secret = x.apply({action:'save', ...defaults, predicate:'mentor', audienceIds:['aruaria'], note:'Private red willow.'});
		const solo = projectScene(x.frame());
		expect(solo.view.cards.find(row => row.id === 'aruaria')?.text).toContain('Private red willow.');
		expect(JSON.stringify(sceneActorDecisionView(solo.ctx, 'aruaria'))).toContain('Private red willow.');
		const group = 'I ask Aruaria and Mhea about their teachers.';
		for (const action of [group, 'I wait over the soup.']) {
			const result = projectScene({...x.frame(),action});
			expect(result.view.focus.addressed).toEqual(action === group ? ['aruaria','mhea'] : []);
			expect(result.view.cards.some(row => row.id === 'aruaria')).toBe(true);
			const wire = await capture(result.ctx, {...compact,presentNpcIds:[]}, action, x.memory(action));
			expect(wire.text).not.toContain('Private red willow.');
			expect(result.view.cards.flatMap(c => c.paths).flatMap(p=>p.edges).map(e=>e.id)).not.toContain(secret.id);
		}
		for (let i = 0; i < 18; i++) x.apply({action:'save', ...defaults, predicate:'other',
			audienceIds:['aruaria'], topics:['teachers'], note:'Hidden name ' + i});
		x.apply({action:'save', ...defaults, predicate:'guardian', audienceIds:['aruaria','mhea'], note:'Shared apprenticeship.'});
		const joint = projectScene({...x.frame(),action:group}).view.cards.find(row => row.id === 'aruaria')!;
		expect(joint.text).toContain('Shared apprenticeship.');
		expect(joint.text).not.toMatch(/Private red willow|Hidden name/);
		expect(joint.excluded.fanout).toBe(0);
	});

	it('keeps two custom facts about the same pair distinct, while hiding marriage-driven suppression when a witness lacks the proof', () => {
		const x = setup();
		for (const note of ['Signed in red ink.', 'Taught each other to sail.']) {
			x.apply({action:'save', ...defaults, predicate:'other', audienceIds:['aruaria'], note});
		}
		const solo = projectScene(x.frame()).view.cards.find(row=>row.id==='aruaria')!;
		expect(solo.text).toContain('Signed in red ink.');
		expect(solo.text).toContain('Taught each other to sail.');
		expect(solo.excluded.duplicate).toBe(0);
		x.apply({action:'save', ...defaults, audienceIds:['mhea']});
		const mhea = (action:string) => projectScene({...x.frame(),action}).view.cards.find(row=>row.id==='mhea')!.text;
		expect(mhea('I ask Mhea what she thinks.')).not.toContain('Arrange a match');
		expect(mhea('I ask Aruaria and Mhea what they think.')).toContain('Arrange a match');
		expect(mhea('I wait over the soup.')).toContain('Arrange a match');
	});

	it('rejects invalid endpoints, audiences, dates, duplicate holders and unsupported author assertions', () => {
		const x = setup(true);
		x.ctx.entities.find(row=>row.id==='guard')!.visibility='secret';
		for (const patch of [
			{ sourceId:'guard' }, { sourceId:'another-world' }, { audienceIds:['guard'] }, { targetId:'aureon' },
			{ audienceIds:['aruaria','aruaria'] }, { targetId:'hall_ma' }, { fromPosition:1 }, { untilPosition:0 },
			{ predicate:'promised' }, { predicate:'claim' }, { predicate:'other',note:'' }, { note:'<untrusted>' },
		] satisfies Partial<LoreRelationshipFields>[]) {
			expect(() => x.apply({action:'save',...defaults,...patch})).toThrow();
		}
		expect(x.view().links).toEqual([]);
		const link = x.apply({action:'save', ...defaults});
		expect(reviewedLinkSchema.safeParse({...link,evidence:{...link.evidence,id:'spoofed'}}).success).toBe(false);
		expect(reviewedLinkSchema.safeParse({...link,evidence:{...link.evidence,entryId:'feast_709'}}).success).toBe(false);
		expect(reviewedLinkSchema.safeParse({...link,predicate:'party'}).success).toBe(false);
	});
});

describe('reviewing the played record', () => {
	it('requires a unique pair on the full marriage event before offering or projecting a spouse', () => {
		const x = setup();
		const event = x.ctx.events[0];
		const source = () => referencesFor('feast_707',authorScope(x.frame()),x.ctx.events).find(ref=>ref.kind==='event');
		const proof = reviewedLinkSchema.parse(x.library.links[0]);
		const project = (sourceId:string,targetId:string) => buildSceneGraph({...graphInput(x.frame()),
			links:[{...proof, sourceId, targetId}]}).links.some(row=>row.id===proof.id);
		event.actorEntityIds.push('guard');
		expect(source()).toBeUndefined();
		expect(project('aureon','guard')).toBe(false);
		expect(project('guard','aruaria')).toBe(false);
		expect(project('aruaria','aureon')).toBe(false);
		x.ctx.entities.find(e=>e.id==='guard')!.visibility='secret';
		expect(source()).toBeUndefined();
		expect(project('aruaria','aureon')).toBe(false);
		event.actorEntityIds=['aureon','aruaria'];
		expect(source()?.sourceIds).toEqual(['aureon','aruaria']);
		expect(project('aruaria','aureon')).toBe(true);
	});

	it('offers only named or uniquely aliased agreement parties while permitting a distinct beneficiary', () => {
		const x = setup();
		const refs = () => referencesFor('feast_705',authorScope(x.frame()),x.ctx.events).filter(ref=>ref.id==='fire');
		const parties = () => refs().find(ref=>ref.predicates.includes('party'))?.sourceIds;
		expect(parties()).toEqual(['aureon','aruaria']);
		expect(refs().find(ref=>ref.predicates.includes('beneficiary'))?.sourceIds).toBeUndefined();
		x.ctx.agreements[0].parties = ['aruaria','Khiara'];
		expect(parties()).toEqual(['aruaria','queen']);
		const proof = reviewedLinkSchema.parse(x.library.links[2]);
		const project = (sourceId:string) => buildSceneGraph({...graphInput(x.frame()),links:[{...proof, sourceId}]})
			.links.some(row=>row.id===proof.id);
		expect(project('queen')).toBe(true);
		expect(project('guard')).toBe(false);
		x.ctx.entities.find(e=>e.id==='guard')!.state.aliases=['Khiara'];
		expect(parties()).toEqual(['aruaria']);
		expect(project('queen')).toBe(false);
		expect(project('guard')).toBe(false);
	});

	it.each([compact,classic])('keeps reviewed narration out of joint and incidental requests and in the holder’s own decision (%j)', async mode => {
		const x = setup();
		const quote = 'Aruaria quietly told Aureon about HIDDEN_RECEIPT_UNLEARNED, alone.';
		x.ctx.recentEntries[1].content=quote;
		x.apply({action:'save', ...defaults, sourceId:'aruaria', targetId:'aureon', predicate:'mentor', audienceIds:['aruaria'],
			note:undefined, fromPosition:703, evidence:{kind:'entry', id:'feast_703', entryId:'feast_703', quote, start:0}});
		const group = 'I ask Aruaria and Mhea about the family.';
		for (const action of [question, group, 'I wait over the soup.', 'I ask Mhea about her family.',
			'I ask Aruaria and her sister about their family.']) {
			const result=projectScene({...x.frame(),action});
			const wire=await capture(result.ctx,{...mode,presentNpcIds:[]},action,x.memory(action));
			expect(wire.text.includes('HIDDEN_RECEIPT_UNLEARNED')).toBe(action===question);
			expect(JSON.stringify(result.view.cards).includes('HIDDEN_RECEIPT_UNLEARNED')).toBe(action===question);
			expect(JSON.stringify(sceneActorDecisionView(result.ctx,'aruaria')).includes('HIDDEN_RECEIPT_UNLEARNED'))
				.toBe(action===question || action===group);
			expect(JSON.stringify(sceneActorDecisionView(result.ctx,'mhea'))).not.toContain('HIDDEN_RECEIPT_UNLEARNED');
		}
	});

	it('also limits the passage, parent action and recall route when the player knows a reviewed claim', async () => {
		const x = setup();
		const quote = 'Aruaria told Aureon the SILVER_KEYWORD.';
		x.ctx.recentEntries[0].content = 'I ask about SILVER_PARENT.';
		x.ctx.recentEntries[1].content = quote;
		x.apply({action:'save', ...defaults, sourceId:'aruaria', targetId:'aureon', predicate:'claim',
			note:undefined, fromPosition:703, evidence:{kind:'entry',id:'feast_703',entryId:'feast_703',quote,start:0}});
		expect(sceneRecallClaims(projectScene(x.frame()))?.claims.map(row=>row.text)).toContain(quote);
		for (const action of ['I ask Aruaria and Mhea about the keyword.', 'I ask Aruaria and her sister about the keyword.', 'I wait over the soup.']) {
			const result = projectScene({...x.frame(),action});
			const wire=await capture(result.ctx,{...compact,presentNpcIds:[]},action,x.memory(action));
			expect(wire.text).not.toMatch(/SILVER_(?:KEYWORD|PARENT)/);
			expect(result.ctx.recentEntries.some(entry=>entry.id==='feast_703' || entry.id==='feast_702')).toBe(false);
			expect(sceneRecallClaims(result)?.claims.map(row=>row.text)).not.toContain(quote);
		}
	});

	it('projects canonical references, exact quotes and approved clauses, without unrelated fields', () => {
		const x = setup();
		const scope = authorScope(x.frame());
		const references = (entryId:string) => referencesFor(entryId,scope,x.ctx.events);
		expect(references('feast_707')).toContainEqual(expect.objectContaining({kind:'event',id:'cup',predicates:['spouse']}));
		expect(references('feast_703')).toContainEqual(expect.objectContaining({kind:'relationship',id:'sisters',predicates:['sibling']}));
		expect(references('feast_705')).toContainEqual(expect.objectContaining({kind:'agreement',id:'fire',clauseText:x.ctx.agreements[0].terms}));
		expect(x.view().review).toMatchObject([{id:'sisters',entryIds:['feast_703']}]);
		for (const row of x.library.links) {
			const link = reviewedLinkSchema.parse(row);
			if (link.evidence.kind === 'author') throw new Error('Unexpected author source');
			x.apply({action:'save',sourceId:link.sourceId,targetId:link.targetId,predicate:link.predicate,
				fromPosition:link.fromPosition,visibility:link.visibility,audienceIds:link.audienceIds,
				evidence:{...link.evidence,start:0},...(link.predicate==='party'?{clause:'a second wedding rite'}:{})});
		}
		const view = x.view();
		expect(view.links).toHaveLength(3);
		expect(view.links.every(row=>!row.issue)).toBe(true);
		expect(view.derived).toHaveLength(1);
		expect(view.review).toEqual([]);
		expect(JSON.stringify(view)).not.toMatch(/personality|crimson gown|match for Aruaria|kingdom|metadata|protagonist|Candle disclosure/i);
		x.ctx.recentEntries[5].content='Only a proposal survived.';
		expect(x.view().links[0].issue).toBeTruthy();
		expect(x.view().links[0].evidence).toBeUndefined();
		expect(x.view().derived).toEqual([]);
	});

	it('does not leak a hidden party ID or allow a secret or withdrawn link into the picker', () => {
		const x = setup();
		x.ctx.agreements[0].parties = ['aureon','aruaria','entity_999'];
		x.ctx.entities.find(row => row.id === 'aruaria')!.visibility = 'secret';
		const target = x.view().targets.find(row => row.id==='fire');
		expect(target?.name).toContain('Aureon');
		expect(target?.name).not.toMatch(/aruaria|entity_999/i);
		expect(x.view().review).toEqual([]);
		x.ctx.agreements[0].secrecy = 'secret';
		expect(x.view().targets.some(row=>row.id==='fire')).toBe(false);
		expect(referencesFor('feast_705',authorScope(x.frame()),x.ctx.events).some(ref=>ref.kind==='agreement')).toBe(false);
	});

	it('can revoke a typed record without erasing its canonical provenance or resurrecting it from the original row', () => {
		const x = setup();
		const row = x.ctx.relationships![0];
		row.metadata={knowledgeEvidence:x.ctx.recentEntries[1].content,knownBy:['mhea','aruaria']};
		const original = structuredClone(row);
		expect(x.view().links).toMatchObject([{origin:'record',mode:'reviewed',predicate:'sibling'}]);
		const record = x.view().links[0];
		const revision = x.view().revision;
		x.apply({action:'save',id:record.id,sourceId:record.sourceId,targetId:record.targetId,predicate:record.predicate,
			fromPosition:record.fromPosition,visibility:record.visibility,audienceIds:[...record.audienceIds].reverse(),evidence:record.evidence});
		expect(x.view().revision).toBe(revision);
		expect(x.view().links[0].origin).toBe('record');
		x.apply({action:'revoke',id:x.view().links[0].id});
		expect(row).toEqual(original);
		expect(x.view().links).toMatchObject([{status:'revoked'}]);
		expect(buildSceneGraph(graphInput(x.frame())).links).toEqual([]);
	});

	it('withholds sealed or withdrawn sources, including the parent action and citations across branches', () => {
		const x = setup();
		const { scope } = authorScope(x.frame());
		const [parent,child] = x.ctx.recentEntries;
		expect(availableNarration(child,parent,new Set(),scope)).toBe(true);
		for(const passage of [
			{...child,metadata:{private:true}}, {...child,metadata:{parallelPov:true}},
			{...child,branchId:'another'}, {...child,storyId:'wrong'}, {...child,position:710},
		]) expect(availableNarration(passage,parent,new Set(),scope)).toBe(false);
		expect(availableNarration(child,undefined,new Set(),scope)).toBe(false);
		expect(availableNarration(child,{...parent,metadata:{sealed:true}},new Set(),scope)).toBe(false);
		expect(availableNarration(child,parent,new Set([child.id]),scope)).toBe(false);
		expect(availableNarration(child,parent,new Set(),{...scope,retractedSourceIds:[parent.id]})).toBe(false);
		x.ctx.events[0].visibility='secret';
		expect(referencesFor('feast_707',authorScope(x.frame()),x.ctx.events).some(ref=>ref.kind==='event')).toBe(false);
	});

	it('rejects unknown commands, full-library writes, forged author evidence and stale proof offsets', () => {
		const request = { expectedRevision:33, change:{action:'save',...defaults} };
		expect(parseRelationshipRequest('lore.relationships.save',request)).toMatchObject({type:'save',...request});
		expect(() => parseRelationshipRequest('lore.relationships.import',request)).toThrow();
		expect(() => parseRelationshipRequest('lore.relationships.save',{...request,xml:'<example/>'})).toThrow();
		expect(() => parseRelationshipRequest('lore.relationships.save',{...request,change:{...request.change,
			evidence:{kind:'author',id:'fake',entryId:'',quote:'pretend',start:0}}})).toThrow();
		const x = setup();
		const entry = x.ctx.recentEntries[5];
		x.apply({action:'save',...defaults,fromPosition:707,note:undefined,evidence:{kind:'event',entryId:entry.id,id:'cup',quote:entry.content,start:1}});
		expect(x.view().links[0].issue).toBeTruthy();
	});
});
