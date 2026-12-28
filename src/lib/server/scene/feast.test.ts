import { expect, it } from 'vitest';
import { feast, question, prose, candle, voyage, minimal, repeatClaim, queries } from '../evals/jadeCup';
import { capture, compact } from '../evals/gmContinuity';
import { compileDocument, projectScene } from './projection';
import { guardSceneUpdate } from './integrity';
import { parseStateExtractionResult } from '../turn/classifierExtraction';
import { buildStateExtractionPrompt } from '../turn/promptPacket';
import { buildStateExtractionResponseSchema } from '../turn/classifierExtraction';
import { focusScene } from './selection';
import { selectClassifierPrior } from './classifier';

it('the classifier sees the existing holders, not every known agreement', () => {
	const {ctx} = feast();
	const prior = selectClassifierPrior({...ctx,focus:focusScene(ctx,question,ctx,709),campaignMetadata:{}}, question, prose);
	const prompt = buildStateExtractionPrompt(question, prose, buildStateExtractionResponseSchema(true).schema,
		prior.characters, prior.agreements, prior.locations, prior.factions, prior.campaignMetadata, [voyage], prior.items, [], prior);
	expect(prior.characters.map(c => c.name)).toEqual(['Aureon','Aruaria','Mhea','Khiara IV','Vaeraerion']);
	expect(prior.locations.map(l => l.id)).toEqual(['hall_ma']);
	expect(prompt.includes('unrelated_')).toBe(false);
	expect(prompt.split(candle).length - 1).toBeGreaterThanOrEqual(3);
});

it('walks the dated wedding and renders only the addressed evidence in the serialized provider request',async () => {
	const {ctx,library,memory} = feast();
	const document = compileDocument(library,ctx.story.id,ctx.story.serverVersion);
	const emitted = async () => {
		const result = projectScene({ctx,action:queries.private,position:709,document});
		const kin = result.graph.query({actorId:'aureon',seedId:'aureon',topics:['family'],position:709});
		expect(kin.paths.find(p => p.label === 'sister-in-law')?.edges.map(e=>e.evidence.entryId)).toEqual(['feast_707','feast_703']);
		const wire = await capture(result.ctx,{...compact,presentNpcIds:[]},queries.private,memory(queries.private));
		expect(wire.text).toContain('Low, precise');
		expect(wire.text).toContain('culture.leng_court/wedding');
		expect(wire.text).toContain('Marahai');
		expect(wire.text).toContain('Crimson gown');
		expect(wire.text).not.toMatch(/white silk|Khal Ogo|Jon Arryn|unrelated_|characterLibrary|Protect the privacy/);
		return {view:result.view, links:result.graph.links, text:wire.text};
	};
	expect(await emitted()).toEqual(await emitted());
});

it('replaying the disclosure cannot teach witnesses by proximity or duplicate a captured fact', () => {
	for (const clean of [false,true]) {
		const {ctx}=feast(clean);
		const parsed = parseStateExtractionResult(JSON.stringify(repeatClaim),{dueEventCandidates:[voyage],narration:prose});
		const checked = guardSceneUpdate({storyId:ctx.story.id,narration:prose,update:parsed.update,entities:ctx.entities,events:ctx.events});
		const claims = checked.update.timeline_events.flatMap(e=>e.actor_claims ?? []);
		expect(claims.flatMap(c=>c.known_by).sort()).toEqual(clean ? ['aruaria','mhea'] : []);
		expect(checked.update.items).toEqual([]);
		expect(checked.update.effects).toEqual([]);
		expect(parsed.dueEventFeedback).toEqual(minimal.dueEventFeedback);
		if (!clean) expect(checked.update.timeline_events).toEqual([]);
	}
});
