import { describe, expect, it } from 'vitest';
import { feast, question } from '../evals/jadeCup';
import { authorizedHistory } from './history';
import { compileDocument, projectScene, sceneRecallClaims } from './projection';
import { sceneClaimLookup } from './actorTools';

function sample() {
	const { ctx, library } = feast();
	const source = ctx.recentEntries.find(row => row.id === 'feast_707')!;
	const text = source.content;
	const chapter = {
		id:'chapter_4', number:4, title:'HIDDEN TITLE', storyId:ctx.story.id, serverVersion:25,
		createdAt:source.createdAt, updatedAt:source.updatedAt,
		sourceEntryIds:[source.id], sourceEventIds:['cup'], sceneOutcome:'HIDDEN SECRET. ' + text + ' HIDDEN AFTER.',
		irreversibleChanges:[], promisesDebtsOaths:[], discoveredClues:[], relationshipChanges:[], factionChanges:[],
		npcKnowledgeChanges:[{holder:'mhea', text:'HIDDEN KNOWLEDGE'}], openThreads:['HIDDEN REQUEST'],
		metadata:{campaignId:ctx.story.id, branchIds:['primary'],pov:'primary',startPosition:702,endPosition:707,
			completion:{state:'committed'}, secretNote:'HIDDEN METADATA'},
	};
	ctx.chapters.push(chapter);
	const prepare = (action = question) => projectScene({ctx, position:709, action,
		document:compileDocument(library, ctx.story.id, ctx.story.serverVersion)});
	return {ctx, library, chapter:ctx.chapters[0], source, text, prepare};
}

describe('history is a verified excerpt and never a grant of awareness', () => {
	it('retains one dated passage with both the chapter and canonical source present', () => {
		const {ctx, chapter, text, prepare} = sample();
		chapter.relationshipChanges = [text];
		ctx.chapters.unshift({...chapter, id:'chapter_5',number:5});
		const frame = prepare();
		const {focus} = frame.view;
		const archive = authorizedHistory(ctx, frame.graph, focus, 'aruaria');
		expect(archive).toHaveLength(1);
		expect(archive[0]).toMatchObject({chapterNumber:4,actorId:'aruaria',text,entryId:'feast_707',sourcePosition:707});
		expect(JSON.stringify(archive)).not.toContain('HIDDEN');
		expect(frame.ctx.chapters).toEqual([]);
		expect(JSON.stringify(frame.view)).not.toContain('HIDDEN');
		expect(sceneRecallClaims(frame)?.history).toEqual(archive);
		ctx.chapters.reverse();
		expect(authorizedHistory(ctx, frame.graph, focus, 'aruaria')).toEqual(archive);
		expect(authorizedHistory(ctx, frame.graph, focus, 'mhea')).toEqual([]);
	});

	it('never substitutes a title, an open plan, a quotation inside a denial or a paraphrase', () => {
		const {chapter, text, prepare} = sample();
		chapter.title = text;
		chapter.openThreads = [text];
		for (const wording of ['The couple got married.', 'No witness confirms that ' + text, text.replace('cup.', 'cup?'), '']) {
			chapter.sceneOutcome = wording;
			expect(prepare().archive, wording).toEqual([]);
		}
		chapter.irreversibleChanges = [text];
		expect(prepare().archive[0].text).toBe(text);
	});

	it('checks chapter scope and coverage before considering any chapter words', () => {
		for (const patch of [
			{storyId:'other'}, {serverVersion:34}, {serverVersion:19}, {sourceEntryIds:['feast_705']}, {sourceEventIds:['other']},
			{metadata:{branchIds:['primary','elsewhere']}}, {metadata:{campaignId:'other'}}, {metadata:{pov:'parallel_pov'}},
			{metadata:{completion:{state:'draft'}}}, {metadata:{originalMetadata:{sealed:true}}},
			{metadata:{originalMetadata:{pov:'other'}}}, {metadata:{secret:true}}, {metadata:{visibility:'secret'}},
			{metadata:{startPosition:703,endPosition:710}}, {metadata:{startPosition:708,endPosition:709}},
			{metadata:{startPosition:703,endPosition:706}}, {metadata:{startPosition:703,endPosition:'707'}},
			{metadata:{},sourceEntryIds:['feast_707','unknown']}, {metadata:{retracted:true}},
			{metadata:{audienceIds:['queen']}}, {metadata:{revoked:true}}, {metadata:{effectiveToPosition:709}},
		]) {
			const {chapter,prepare} = sample();
			Object.assign(chapter,patch);
			expect(prepare().archive, JSON.stringify(patch)).toEqual([]);
		}
	});

	it('rechecks the entry, its event and actor even if a previous graph was valid', () => {
		for (const target of ['edit','missing','future','branch','private','sealed actor','secret event',
			'scheduled','different campaign','different revision','retired chapter','retired link','retired parent','retired event']) {
			const {ctx, source, prepare} = sample();
			const frame = prepare();
			if (target === 'edit') source.content = 'This account has changed.';
			if (target === 'missing') ctx.recentEntries = [];
			if (target === 'future') source.position = 710;
			if (target === 'branch') source.branchId = 'other';
			if (target === 'private') source.metadata = {private:true};
			if (target === 'sealed actor') ctx.entities[1].metadata = {sealed:true};
			if (target === 'secret event') ctx.events[0].visibility = 'secret';
			if (target === 'scheduled') ctx.events[0].status = 'scheduled';
			if (target === 'different campaign') ctx.story.id = 'other';
			if (target === 'different revision') ctx.story.serverVersion++;
			if (target === 'retired chapter') ctx.retractedSourceIds = ['chapter_4'];
			if (target === 'retired link') ctx.retractedSourceIds = ['jade'];
			if (target === 'retired parent') ctx.retractedSourceIds = ['feast_706'];
			if (target === 'retired event') ctx.retractedSourceIds = ['cup'];
			expect(authorizedHistory(ctx, frame.graph, frame.view.focus, 'aruaria'), target).toEqual([]);
		}
	});

	it('rejects expired, withdrawn, inaccessible and cross-viewpoint proofs', () => {
		for (const patch of [{audienceIds:['aureon']},{status:'revoked'}, {status:'closed', untilPosition:709},
			{fromPosition:710}, {visibility:'public', audienceIds:['aureon']}]) {
			const {library, prepare} = sample();
			Object.assign(library.links[0], patch);
			expect(prepare().archive, JSON.stringify(patch)).toEqual([]);
		}
		const { ctx, prepare } = sample();
		ctx.scenePov = {character:'Aruaria',direction:null};
		ctx.sceneActorId = 'aruaria';
		expect(prepare().archive).toEqual([]);
	});

	it('does not let unauthorized chapter text or titles change lookup results or scores', () => {
		const { ctx, chapter, prepare } = sample();
		const search = (query:string) => {
			const frame = prepare();
			return sceneClaimLookup(frame.ctx, sceneRecallClaims(frame), 'memory.retrieve', {query});
		};
		const expected = search('jade');
		expect(expected).toMatchObject({results:[{recordType:'history'}]});
		for (let i = 0; i < 48; i++) ctx.chapters.push({ ...chapter, number:i+10, id:'private_' + i,
			title:'jade '.repeat(20), sceneOutcome:'jade '.repeat(50), metadata:{private:true} });
		expect(search('jade')).toEqual(expected);
		expect(search('hidden')).toMatchObject({results:[]});
	});
});
