import { expect, it, vi } from 'vitest';
import { feast } from '../evals/jadeCup';
import { capture, compact } from '../evals/gmContinuity';
import { compileDocument, projectScene } from './projection';
import { sceneFloorActors } from './actorTools';

function flight(action: string) {
	const {ctx,library} = feast();
	const rider = ctx.entities.find(e => e.id === 'aruaria')!;
	rider.name = 'Nerina Stone';
	rider.state = {};
	const mount = ctx.entities.find(e => e.id === 'guard')!;
	mount.name = 'Thornwing';
	mount.description = 'Dragon, bonded to Aureon.';
	mount.state = {};
	ctx.recentEntries.at(-1)!.content = 'Nerina laughs and rises into the air. Thornwing spreads his wings beneath you.';
	return {ctx,action,position:709,document:compileDocument(library,ctx.story.id,ctx.story.serverVersion)};
}

it('keeps a visible short name and mount without stale presence flags in the GM request',async () => {
	for (const action of ['I fly behind her','I dismount my dragon']) {
		const input = flight(action);
		const frame = projectScene(input);
		expect(sceneFloorActors(frame.ctx).map(c=>c.id).sort()).toEqual(['aruaria','guard']);
		expect(frame.view.focus.addressed).toEqual([]);
		for (const options of [{},compact]) {
			const {text} = await capture(frame.ctx,{...options,presentNpcIds:[]},action);
			expect(text).toContain('Only Nerina Stone');
			expect(text).toContain('Only Thornwing');
			expect(text).toContain('Dragon, bonded to Aureon.');
			expect(text).not.toContain('Only Mhea');
		}
	}
});

const hall = 'Hall of Ten Thousand Tigers, Leng Ma';
it.each([
	{ previous:'Hall of Ten Thousand Tigers, Leng Yi', current:hall, expected:['guard'] },
	{ previous:'Hall of Ten Thousand Tigers', current:hall, expected:['guard'] },
	{ previous:'North Pier', current:'South Pier', expected:['guard'] },
	{ previous:hall, current:hall, expected:['aruaria','guard'] },
	{ previous:hall, current:hall, skip:true, expected:[] },
])('bounds indirect candidates from [$previous] to [$current] (skip: $skip)', ({previous,current,skip,expected}) => {
	const input = flight('I follow her');
	const latest = input.ctx.recentEntries.at(-1)!;
	input.ctx.recentEntries = [
		{...latest,id:'first',position:705,parentId:null,content:`[${current}]\nNerina laughs.`},
		{...latest,id:'middle',position:707,parentId:null,content:`[${previous}]\nNerina waits.`},
		{...latest,content:`[${current}]\nThornwing lands.`},
	];
	if (skip) input.ctx.timeSkip = {changeId:'gap',jobId:null,span:null,days:1,appliedMinutes:1440,
		beforeLabel:null,afterLabel:null,reason:'Travel',createdAt:'2026-01-01T00:00:00Z'};
	const ids: string[] = [];
	projectScene({...input,onCandidates:route=>ids.push(...route.actors.map(actor=>actor.id))});
	expect(ids.sort()).toEqual(expected);
});

const mocks = vi.hoisted(() => ({resolve:vi.fn(), request:vi.fn()}));
vi.mock('../engine/llmSettings', async original => ({...await original<typeof import('../engine/llmSettings')>(),resolveServiceGeneration:mocks.resolve}));
vi.mock('../turn/jev', async original => ({...await original<typeof import('../turn/jev')>(),requestSceneFloorDecision:mocks.request}));
import { routeScene } from './routeScene';

it('asks Decisions before final assembly and validates the selection against visible candidates',async () => {
	const input = flight('I dismount my dragon');
	mocks.resolve.mockResolvedValue({profile:{providerType:'openrouter'},generation:{model:'liquid/d1'},provenance:{enabled:true}});
	const choice = (value:string) => ({type:'choice',choice:value,confidence:0.98,probabilities:{[value]:0.98}});
	mocks.request.mockResolvedValue({json:{model:'liquid/d1',answers:{a0:choice('exclude'),a1:choice('primary'),a2:choice('primary')}}});
	const result = await routeScene(input,true);
	expect(mocks.request).toHaveBeenCalledTimes(1);
	expect(result.view.cards.filter(c=>c.reason!=='player').map(c=>c.id)).toEqual(['guard']);
	expect(result.view.focus.addressed).toEqual([]);
	const {state} = mocks.request.mock.calls[0][0];
	expect(JSON.stringify(state)).not.toMatch(/knownFacts|dragon, bonded|characterLibrary|privateSourceIds/i);
	mocks.request.mockRejectedValue(new Error('offline'));
	expect(sceneFloorActors((await routeScene(input,true)).ctx)).toHaveLength(2);
	mocks.request.mockClear();
	await routeScene(input,false);
	await routeScene({...input, privateSourceIds:['feast_709']},true);
	await routeScene({...input,action:'I ask Mhea about the wedding.'},true);
	expect(mocks.request).not.toHaveBeenCalled();
});
