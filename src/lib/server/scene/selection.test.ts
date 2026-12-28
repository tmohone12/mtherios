import { describe, expect, it } from 'vitest';
import { capture, classic, compact } from '../evals/gmContinuity';
import { feast, prose, question } from '../evals/jadeCup';
import { buildStateExtractionResponseSchema } from '../turn/classifierExtraction';
import { buildStateExtractionPrompt } from '../turn/promptPacket';
import { sceneActorDecisionView, sceneFloorActors, sceneGmLookup } from './actorTools';
import { selectClassifierPrior } from './classifier';
import { compileDocument, projectScene } from './projection';
import { focusScene, sceneAccessKey, sceneScope, visibleMetadata, visibleSource } from './selection';

async function inspectActor(change: (game: ReturnType<typeof feast>) => void, action = question) {
	const game = feast();
	const { ctx, library, memory } = game;
	const actor = ctx.entities.find(row => row.id === 'aruaria')!;
	actor.state.knownFacts = ['SENTINEL glass candle evidence'];
	actor.state.rank = 'SENTINEL';
	change(game);
	const document = compileDocument(library, ctx.story.id, ctx.story.serverVersion);
	const frame = projectScene({ ctx, position: 709, document, action });
	const prior = selectClassifierPrior(frame.registry, action, prose);
	const prompt = buildStateExtractionPrompt(action, prose, buildStateExtractionResponseSchema(true).schema,
		prior.characters, prior.agreements, prior.locations, prior.factions, prior.campaignMetadata, [], prior.items, [], prior);
	const gm = await capture(frame.ctx, { ...compact, presentNpcIds: [] }, action, memory(action));
	return {
		gm: gm.text.includes('SENTINEL'), classifier: prompt.includes('SENTINEL'),
		graph: frame.graph.links.some(row => row.sourceId === actor.id || row.targetId === actor.id),
		addressed: frame.view.focus.addressed, floor: sceneFloorActors(frame.ctx).map(row => row.id),
		lookup: JSON.stringify(sceneGmLookup(frame.ctx, 'world.record.get', {recordId:actor.id})).includes('SENTINEL'),
	};
}

describe('one disclosure boundary before ranking and serialization', () => {
	const withheld = { gm: false, classifier: false, graph: false, addressed: [], floor: [], lookup: false };
	it.each([
		{ sealed: true }, { branchId: 'other' }, { audienceIds: ['queen'] }, { fromPosition: 723 },
		{ untilPosition: 709 }, { nonCanon: true }, { revoked: true }, { povCharacter: 'queen' },
		{ validFromTurn: 357 }, { validToTurn: 356 }, { retracted: true }, { retired: true },
		{ effectiveFromPosition: 850 }, { effectiveToPosition: 500 }, { effectiveFromTurn: 362 },
		{ originalMetadata: { private: true } }, { originalMetadata: { branch_id: 'other' } },
		{ originalMetadata: { narrativeMode: 'parallel_pov' } }, { fromPosition: 'invalid' },
	])('withholds a named but out-of-scope actor from both model requests and tools ($0)', async metadata => {
		expect(await inspectActor(({ ctx }) => { ctx.entities[1].metadata = metadata; })).toEqual(withheld);
	});

	it('also withholds a retracted source and a correction whose own text is private', async () => {
		expect(await inspectActor(({ ctx }) => {
			ctx.entities[1].sourcePatchIds = ['retired-patch'];
			ctx.retractedSourceIds = ['retired-patch'];
		})).toEqual(withheld);
		expect(await inspectActor(({ ctx }) => {
			ctx.events.push({ ...ctx.events[0], id: 'fix', type: 'correction', visibility: 'secret',
				metadata: { private: true, supersedesIds: ['aruaria'] } });
		})).toEqual(withheld);
	});

	it.each(['public', 'player_known'])('keeps ordinary %s rows at both lower bounds', async visibility => {
		expect(await inspectActor(({ ctx }) => {
			ctx.entities[1].visibility = visibility;
			ctx.entities[1].metadata = { branchId: 'main', validFromTurn: 356, fromPosition: 709, untilPosition: 710 };
		})).toEqual({ gm: true, classifier: true, graph: true, addressed: ['aruaria'], floor: ['aruaria'], lookup: true });
	});

	it('requires explicit time and matching outer and imported branches', () => {
		const { ctx } = feast();
		const scope = { ...sceneScope(ctx, 709), branchId: 'east' };
		expect(visibleMetadata({ fromPosition: 702 })).toBe(false);
		expect(visibleMetadata({ branchId: 'east', originalMetadata: { branchId: 'west' } }, scope)).toBe(false);
		expect(visibleSource({ ...ctx.recentEntries[0], branchId: 'east' }, scope)).toBe(true);
		expect(visibleSource({ ...ctx.recentEntries[0], branchId: 'west' }, scope)).toBe(false);
		expect(visibleSource({ ...ctx.recentEntries[0], position: 710 }, scope)).toBe(false);
	});
});

describe('routing the subject of a question separately from its addressee', () => {
	function unanswered() {
		const { ctx } = feast();
		const source = ctx.recentEntries.at(-1)!;
		source.content += ' ' + prose;
		ctx.sceneCheckpoint = {
			version:1, id:'current', storyId:ctx.story.id, locationId:'hall_ma', scene:'The feast', branchId:null, pov:'primary',
			sourceStart:708, sourceEnd:709, sourceEntryIds:['feast_708', source.id], sourceHash:'0'.repeat(32), notes:[],
			createdAt:source.createdAt, exchanges:[{ status:'unanswered', question:{
				speaker:'Mhea', addressee:'Aureon', text:'Have you been watching Leng Ma?', sourceEntryId: source.id, position:709,
			} }],
		};
		return ctx;
	}

	it.each([
		['I face Aruaria. “What happened to my eye?”', ['aruaria']],
		['Aruaria and Mhea, why are you both concerned?', ['aruaria', 'mhea']],
		['I ask Mhea, then Aruaria about the candles.', ['mhea', 'aruaria']],
		['I talk to Aruaria about Mhea.', ['aruaria']],
		['I tell Aruaria Mhea has arrived.', ['aruaria']],
		['I tell her that it was a single eye.', ['mhea']],
		['I shake my head.', ['mhea']],
		['No.', ['mhea']],
		['I turn away and finish my soup.', []],
		['I watch Aruaria from the dais.', []],
		['I steady an unknown visitor.', []],
		['I steady her.', ['mhea']],
	] as const)('allows a short reply but never lets an open question redirect "%s"', (action, ids) => {
		const ctx = unanswered();
		const frame = projectScene({ ctx, action, position: 709 });
		expect(frame.view.focus.open.map(q => q.speakerId)).toEqual(['mhea']);
		expect(frame.view.focus.addressed).toEqual(ids);
		expect(sceneFloorActors(frame.ctx).map(row => row.id)).toEqual(ids);
	});

	it('does not borrow a question addressed to somebody else, an unverified source or a different scene', () => {
		for (const change of ['other-campaign', 'other-place', 'sealed', 'retracted', 'answered', 'other-listener']) {
			const ctx = unanswered();
			const checkpoint = ctx.sceneCheckpoint!;
			const exchange = checkpoint.exchanges![0];
			if (change === 'other-campaign') checkpoint.storyId = 'other';
			if (change === 'other-place') checkpoint.locationId = 'hall_yi';
			if (change === 'sealed') ctx.recentEntries.at(-1)!.metadata = {sealed:true};
			if (change === 'retracted') ctx.retractedSourceIds = ['feast_709'];
			if (change === 'answered') exchange.status = 'answered';
			if (change === 'other-listener') exchange.question.addressee = 'Aruaria';
			expect(focusScene(ctx, 'I tell her that it was a single eye.', ctx, 709).addressed, change).toEqual([]);
		}
	});

	it('keeps the discussed sister off the floor and her private state out of the GM request', async () => {
		const result = await inspectActor(() => {}, 'I ask Mhea to tell me about Aruaria and her candles.');
		expect(result).toMatchObject({ gm: false, addressed: ['mhea'], floor: ['mhea'] });
	});

	it.each([
		['I ask Aruaria about Mhea and her faith.', false],
		['I ask Aruaria, “What do Mhea and her sister think of faith?”', false],
		['I tell Aruaria quietly, “It was a question of faith.” I wait.', false],
		['I tell Aruaria quietly, “It was a question of faith.” I ask the priestess too.', true],
		['I ask Aruaria and Mha about faith.', true],
		['I ask Aruaria and everyone at the table about faith.', true],
		['I ask Aruaria and her sister about faith.', true],
		['I ask Aruaria and Aruaria’s sister about faith.', true],
		['I approach Aruaria and her sister to discuss faith.', true],
		['Aruaria and her sister, what is your faith?', true],
		['“Aruaria, Mha, do you share the same faith?”', true],
		['I ask the priestess and Aruaria about faith.', true],
		['I ask Aruaria, then her sister, about faith.', true],
		['I ask Aruaria about faith. I ask the priestess about faith.', true],
		['I ask Aruaria about faith in front of Mhea.', true],
		['I ask Aruaria about faith, then Mhea.', true],
	] as const)('limits private material to a resolved audience for "%s"', async (action, unresolved) => {
		const { ctx, library, memory } = feast();
		const religion = { kind:'religion', ref:'faith.valyrian_gods' };
		const document = compileDocument({
			xml: library.xml,
			bindings: [{ entityId:'aruaria', reviewed:true, refs:[
				{ ...religion, role:'public', status:'participant', visibility:'public', observance:'Lights a lamp' },
				{ ...religion, role:'private', status:'doubt', visibility:'holder_only', observance:'Doubts the oracle' },
			], personal:[{ id:'vow', topics:['faith'], text:'Secret vow', visibility:'holder_only' }] }],
			links: [{ id:'teacher', storyId:ctx.story.id, sourceId:'aureon', targetId:'aruaria', predicate:'mentor',
				recordedRevision:32, fromPosition:0, status:'active', visibility:'audience', audienceIds:['aruaria'],
				evidence:{kind:'author', id:'teacher', entryId:'', quote:'Taught under a willow'}, topics:['faith'] }],
		}, ctx.story.id, ctx.story.serverVersion);
		const frame = projectScene({ctx, action, document, position:709});
		const {focus} = frame.view;
		expect(focus.addressed).toEqual(['aruaria']);
		expect(focus.tentative).toEqual([]);
		expect(sceneFloorActors(frame.ctx).map(row => row.id)).toEqual(['aruaria']);
		const decision = sceneActorDecisionView(frame.ctx, 'aruaria');
		const views = [JSON.stringify(decision)];
		for (const mode of [classic, compact]) {
			const wire = await capture(frame.ctx, { ...mode, presentNpcIds:[] }, action, memory(action));
			views.push(wire.text);
		}
		for (const text of views) {
			expect(text).toContain('Lights a lamp');
			for (const privateText of ['Doubts the oracle','Secret vow','Taught under a willow']) {
				expect(text.includes(privateText), privateText).toBe(!unresolved);
			}
		}
		expect(decision.sourceIds.includes('teacher')).toBe(!unresolved);
		expect(!!focus.unresolvedAudience).toBe(unresolved);
		const solo = focusScene(ctx, 'I ask Aruaria about faith.', ctx, 709);
		expect(sceneAccessKey(focus) === sceneAccessKey(solo)).toBe(!unresolved);
	});

	it('keeps all resolved recipients but fails closed on a partial audience', () => {
		const {ctx} = feast();
		const ask = (names:string) => focusScene(ctx, 'I ask ' + names + ' about faith.', ctx, 709);
		const both = ask('Aruaria and Mhea');
		expect(both.addressed).toEqual(['aruaria','mhea']);
		expect(both.unresolvedAudience).toBeFalsy();
		expect(ask('Aruaria, Mhea and the priestess')).toMatchObject({addressed:both.addressed, unresolvedAudience:true});
		const crowd = ask('Aruaria, Mhea, Khiara IV and Vaeraerion');
		expect(crowd.addressed.sort()).toEqual(['aruaria','guard','mhea','queen']);
		expect(crowd.unresolvedAudience).toBeFalsy();
	});

	it('puts the direct participant in a physical action into the serialized GM request', async () => {
		const action = 'I reach out to steady Aruaria as she stumbles.';
		expect(await inspectActor(() => {}, action)).toMatchObject({gm:true, addressed:['aruaria'], floor:['aruaria']});
		expect(await inspectActor(({ctx}) => {ctx.entities[1].metadata = {sealed:true};}, action))
			.toMatchObject({gm:false, addressed:[], floor:[]});
	});

	it('keeps the spoken request after an action without inviting the person it discusses', async () => {
		const action = 'I steady myself and ask Mhea about Aruaria.';
		expect(await inspectActor(() => {}, action)).toMatchObject({gm:false, addressed:['mhea'], floor:['mhea']});
	});

	it('does not treat a longer unknown name as the exact direct object, even if a sealed actor has that name', async () => {
		const action = 'I reach out to steady Aruaria Velaryon as she stumbles.';
		for (const sealed of [false,true]) {
			const result = await inspectActor(({ctx}) => {
				if (sealed) ctx.entities.push({...ctx.entities[1],id:'sealed-person',name:'Aruaria Velaryon',metadata:{sealed:true}});
			}, action);
			expect(result).toMatchObject({gm:false, addressed:[], floor:[]});
		}
	});

	it.each([
		['I tell Mhea that Aruaria knows.', ['mhea']],
		['I ask Mhea if Aruaria is ready.', ['mhea']],
		['Mhea, did Aruaria leave?', ['mhea']],
		['I turn to Mhea. “Tell Aruaria we are ready.”', ['mhea']],
		['“Mhea, please tell Aruaria we are ready.”', ['mhea']],
		['I watch Mhea ask Aruaria about the wedding.', []],
		['I steady Aruaria before Mhea can catch her.', ['aruaria']],
		['I steady Aruaria and Mhea as they stumble.', ['aruaria','mhea']],
		['I steady Aruaria and ask Mhea to summon the healer.', ['mhea','aruaria']],
		['I approach Aruaria and tell Mhea to stay back.', ['mhea','aruaria']],
		['I steady the table and tell Aruaria to sit down.', ['aruaria']],
		['I help a servant and then ask Mhea for water.', ['mhea']],
		['I catch the cup, then ask Mhea why.', ['mhea']],
		['I steady Aruaria and Mhea moves away.', ['aruaria']],
		['I do not ask Aruaria to help.', []],
		['I never ask Aruaria what happened.', []],
		['I don’t tell Aruaria the truth.', []],
		['I cannot tell Aruaria the truth.', []],
		['I do not catch the cup, but I ask Mhea for help.', ['mhea']],
		['I do not ask Aruaria to help, but I ask Mhea to wait.', ['mhea']],
		['I steady the table, but I ask Aruaria to sit down.', ['aruaria']],
		['I don’t help the servant, instead I ask Mhea what happened.', ['mhea']],
		['I do not ask Aruaria to help, but Mhea tells Khiara.', []],
		['I watch Mhea steady Aruaria and ask Khiara for help.', []],
		['I tell Mhea to steady Aruaria and ask Khiara for help.', ['mhea']],
		['I catch the cup that Mhea drops.', []],
		['I catch Mhea’s cup.', []],
		['I tell Mhea to steady Aruaria.', ['mhea']],
		['I watch Mhea steady Aruaria.', []],
		['I do not touch Aruaria.', []],
		['“I helped Aruaria yesterday,” I tell Mhea.', ['mhea']],
		['I ask Aruaria and Mhea about the wedding.', ['aruaria', 'mhea']],
		['I ask Mhea about Aruaria, then I ask Aruaria about Mhea.', ['mhea', 'aruaria']],
		['What does that make Mhea to me?', []],
		['I recall Aruaria’s question.', []],
	] as const)('resolves "%s"', (text, expected) => {
		const {ctx} = feast();
		expect(focusScene(ctx, text, ctx, 709).addressed).toEqual(expected);
	});

	it('keeps a supported misspelling tentative and does not use topic words to guess a speaker', () => {
		const {ctx} = feast();
		expect(focusScene(ctx, 'Aruria', ctx, 709)).toMatchObject({ addressed: [], tentative: ['aruaria'] });
		expect(focusScene(ctx, 'A thought about Aruria.', ctx, 709)).toMatchObject({ addressed: [], tentative: [] });
	});
});
