import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { gmToolDefinitions, sceneToolDefinition } from '../engine/agentRuns';
import { guardDueFeedback } from '../scene/due';
import { guardSceneUpdate } from '../scene/integrity';
import { compileDocument, explainScene, projectScene } from '../scene/projection';
import { parseStateExtractionResult } from '../turn/worldUpdate';
import { turnUpdateOperationCount } from '../turn/patchValidator';
import { capture, compact } from './gmContinuity';
import { candle, feast, minimal, prose, queries, question, repeatClaim, voyage } from './jadeCup';

export const sceneModel = 'z-ai/glm-5.3-flash';
export const digest = (text:string) => createHash('sha256').update(text).digest('hex');
const common = ['search','read','recall','gmRollDice','askPlayerToRoll','askUserQuestion'] as const;
const invalid = /unrelated_|remote_place_|remote_faction_|Jon Arryn|Khal Ogo|characterLibrary|white silk|dirk|unwed|proposed as a bride/i;

export async function examplePackets() {
	const gm=await comparison('private',true);
	// Serialized bodies only. The generation profile, auth headers, config,
	// browser state and real campaigns are deliberately outside this fixture.
	return {gm:JSON.parse(gm.text)};
}

function replay(clean:boolean) {
	const {ctx,library}=feast(clean);
	const document = compileDocument(library,ctx.story.id,ctx.story.serverVersion);
	const frame = projectScene({ctx,action:queries.private,position:709,document});
	const graph = frame.graph;
	const kin = (position:number)=>graph.query({actorId:'aureon',seedId:'aureon',position,topics:['family']})
		.paths.find(path=>path.predicate==='sibling-in-law');
	assert(!kin(706));
	assert.deepEqual(kin(707)?.edges.map(e=>e.evidence.entryId),['feast_707','feast_703']);
	const parse = (value:unknown) => parseStateExtractionResult(JSON.stringify(value),{narration:prose,dueEventCandidates:[voyage]});
	const checked = guardSceneUpdate({storyId:ctx.story.id,entities:ctx.entities,events:ctx.events,narration:prose,update:parse(repeatClaim).update});
	const known = checked.update.timeline_events.flatMap(e=>e.actor_claims ?? []).flatMap(c=>c.known_by).sort();
	assert.deepEqual(known,clean?['aruaria','mhea']:[]);
	if (!clean) assert.equal(turnUpdateOperationCount(checked.update),0);
	const deferred = guardDueFeedback([voyage],parse(minimal).dueEventFeedback,prose);
	assert.deepEqual(deferred,minimal.dueEventFeedback);
	assert(!checked.update.effects.length && !checked.update.items.length && !checked.update.relationships.length);
	return {known,deferred,edges:graph.links.length,graph:digest(JSON.stringify(graph.links)),
		operationCount:turnUpdateOperationCount(checked.update),stateDelta:digest(JSON.stringify(checked.update)),
		selection:explainScene(frame.view,'aruaria'),source:kin(709)?.edges.map(e=>e.evidence)};
}

export async function comparison(name:keyof typeof queries, scoped:boolean) {
	const {ctx,library,memory} = feast();
	const action = queries[name];
	// A later turn. These were public utterances. Their premises are still open.
	ctx.recentEntries.at(-1)!.content += ' ' + prose + ' Aruaria asks, “Was it through a candle, or did it reach your eye directly?”';
	const document = compileDocument(library,ctx.story.id,ctx.story.serverVersion);
	const frame = projectScene({ctx,action,position:709,document});
	const tools = scoped ? [...common.map(sceneToolDefinition),sceneToolDefinition('askJev')] : common.map(name=>gmToolDefinitions[name]);
	return capture(scoped ? frame.ctx : ctx,{...compact,presentNpcIds:[]},action,memory(action),tools,
		{providerType:'nanogpt',model:sceneModel});
}

export async function replayFeast() {
	const captured = replay(false), clean = replay(true);
	assert.deepEqual(captured,replay(false));
	assert.deepEqual(clean,replay(true));
	const gm = [];
	for (const name of Object.keys(queries) as Array<keyof typeof queries>) {
		const before = await comparison(name,false);
		const after = await comparison(name,true);
		assert.equal(after.text,(await comparison(name,true)).text);
		assert(!invalid.test(after.text), 'Distractor or stale identity in ' + name);
		const messages = JSON.parse(after.text).messages as Array<{content: unknown}>;
		const content = messages.flatMap(message => typeof message.content === 'string' ? [message.content]
			: Array.isArray(message.content) ? message.content.map(part => part?.text) : []).join('\n');
		assert(content.includes('Ancestry "Lengii" · Culture (upbringing) "Court of Leng"'),
			'Missing the assigned names or culture role in ' + name);
		assert(!content.includes('<characterLibrary') && !content.includes('Gods of Old Valyria'),
			'Raw library or unrelated faith in ' + name);
		const required = ['jade cup', 'injured left eye', candle, 'Khiara IV',
			...(name==='public' ? ['Formal at court','Heir to Leng','privacy of the palace'] : ['Low, precise','Crimson gown']),
			...(name==='private' ? ['Marahai','culture.leng_court/wedding'] : [])];
		for (const fact of required) assert(after.text.includes(fact),'Missing ' + name + ' fact: ' + fact);
		const withheld = [name==='public'?'Understand what the injury cost':'Protect the privacy of the palace',
			'Arrange a match for Aruaria','Jon Arryn','Khal Ogo','white silk'];
		assert(!after.text.includes('Arrange a match for Aruaria'));
		const grade = (wire:typeof after)=>({...wire.characters,toolDeclarations:JSON.stringify(JSON.parse(wire.text).tools).length,
			facts:required.filter(s=>wire.text.includes(s)).length,withheldHits:withheld.filter(s=>wire.text.includes(s)).length,
			hash:digest(wire.text)});
		assert.equal(grade(after).withheldHits,0);
		gm.push({name,required:required.length,before:grade(before),after:grade(after)});
	}
	return {fixture:'jade-cup',units:'UTF-16 code units',gm,
		captured, clean, assertions:{duplicateMutations:captured.operationCount + clean.known.length-new Set(clean.known).size,
			unexpectedHolders:clean.known.filter(id=>!['aruaria','mhea'].includes(id)).length,
			withheldHits:gm.reduce((n,item)=>n+item.after.withheldHits,0),transport:'intercepted before dispatch'}};
}
