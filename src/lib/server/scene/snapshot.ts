import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import { agreements, chapters, entities, entityAliases, npcBeliefs, relationships, stories, storyEntries, storyEvents, worldClocks } from '../db/schema';
import { readCampaignState } from '$lib/contracts/campaignState';
import { attachEntityAliases, type TurnContext } from '../turn/context';
import { asStringArray } from '../values';
import { routeScene } from './routeScene';
import { compileDocument, graphInput, type DocumentBuild, type SceneInput } from './projection';
import { scopeDueEvents } from './due';
import { sceneGraphSourceEntryIds } from './graph';
import { focusScene, type SceneRegistry } from './selection';

type Reader = Pick<ReturnType<typeof getDb>,'select'|'execute'>;
type Brief = NonNullable<TurnContext['gmBrief']>;

export async function loadDocument(db:Reader, storyId:string, revision:number) {
	const [saved] = await db.execute(sql`select revision, content_hash, xml_source, bindings, links
		from scene_libraries where story_id=${storyId} and revision <= ${revision} order by revision desc limit 1`);
	if (!saved) return;
	const document = compileDocument({xml:String(saved.xml_source),bindings:saved.bindings as unknown[],links:saved.links as unknown[]},storyId,revision);
	if (document.library.mode !== 'library' || document.library.examples.length) throw new Error('Example definitions cannot be used in a saved campaign.');
	if (document.library.hash !== saved.content_hash) throw new Error('Library content differs from the reviewed source.');
	return { ...document, revision:Number(saved.revision), source:String(saved.xml_source) };
}

// Reuse the turn roster and fetch only the missing tail for large campaigns.
// All registries are server-only, independently of prompt budgets.
export async function readRegistry(db:Reader,ctx:TurnContext):Promise<SceneRegistry> {
	const storyId = ctx.story.id;
	const [extra,aliases,terms] = await Promise.all([
		db.select().from(entities).where(and(eq(entities.storyId,storyId),
			inArray(entities.type,['character','item','location','faction']),
			sql`not (${entities.id} = any(array(select jsonb_array_elements_text(${JSON.stringify(ctx.entities.map(e=>e.id))}::jsonb))))`)),
		db.select().from(entityAliases).where(eq(entityAliases.storyId,storyId)).orderBy(asc(entityAliases.id)),
		db.select().from(agreements).where(eq(agreements.storyId,storyId)).orderBy(asc(agreements.id)),
	]);
	return {entities:attachEntityAliases([...ctx.entities,...extra],aliases).sort((a,b)=>a.id.localeCompare(b.id)),
		agreements:terms,factions:ctx.factions};
}

export async function resolveSceneInput(db:Reader, ctx:TurnContext, action:string, options:{
	document?:DocumentBuild; registry?:SceneRegistry; brief?:Brief; rebuild?:boolean;
} = {}):Promise<SceneInput> {
	const {id:storyId,serverVersion:revision} = ctx.story;
	const [story] = await db.select({revision:stories.serverVersion,clock:stories.currentWorldTime,turn:stories.currentTurn})
		.from(stories).where(eq(stories.id,storyId));
	if (!story || revision !== story.revision || story.turn !== ctx.story.currentTurn || story.clock !== ctx.story.currentWorldTime) {
		throw new Error('The story changed while preparing this scene. Prepare again.');
	}
	const registry = options.registry ?? await readRegistry(db,ctx);
	const document = options.document ?? await loadDocument(db,storyId,revision);
	const brief = options.brief;
	const [latest] = await db.select({position:storyEntries.position}).from(storyEntries)
		.where(eq(storyEntries.storyId,storyId)).orderBy(desc(storyEntries.position)).limit(1);
	const position = latest?.position ?? 0;
	const focus = focusScene(ctx,action,registry,position);
	const audienceIds = [...new Set([...focus.addressed,focus.playerId,focus.povId,
		...ctx.beliefs.map(b=>b.believerEntityId)].filter((id):id is string => !!id))];
	const eventIds = [...new Set([...(document?.links ?? []).filter(link=>link.evidence.kind === 'event').map(l=>l.evidence.id),
		...(brief?.dueEvents ?? []).map(e=>e.id),...(brief?.scheduledEvents ?? []).map(e=>e.id),
		...(brief?.recentEvents ?? []).map(e=>e.id),...(brief?.npcEvents ?? []).flatMap(e=>e.eventIds)])];
	const claims = options.rebuild ? sql`${storyEvents.metadata} ? 'actorClaims'` : sql`
		${storyEvents.metadata} ? 'actorClaims' and exists (
			select 1 from jsonb_array_elements(case when jsonb_typeof(${storyEvents.metadata}->'actorClaims')='array'
			then ${storyEvents.metadata}->'actorClaims' else '[]'::jsonb end) as claim
			where (claim->'knownBy') ?| array(select jsonb_array_elements_text(${JSON.stringify(audienceIds)}::jsonb)))`;
	const [relations,events,clocks] = await Promise.all([
		db.select().from(relationships).where(eq(relationships.storyId,storyId)).orderBy(asc(relationships.id)),
		db.select().from(storyEvents).where(and(eq(storyEvents.storyId,storyId),or(
			inArray(storyEvents.id,eventIds),eq(storyEvents.type,'correction'),claims,
			options.rebuild ? eq(storyEvents.type,'marriage') : undefined,
		))).orderBy(asc(storyEvents.id)),
		brief ? db.select().from(worldClocks).where(and(eq(worldClocks.storyId,storyId),eq(worldClocks.branch,'primary'))) : [],
	]);
	const eventSet = new Set(events.map(e => e.id));
	const prereqs = [...new Set(events.flatMap(e=>asStringArray(e.metadata.prerequisiteEventIds)))];
	const missingPrereqs = prereqs.filter(id=>!eventSet.has(id));
	if (missingPrereqs.length) events.push(...await db.select().from(storyEvents).where(and(eq(storyEvents.storyId,storyId),inArray(storyEvents.id,missingPrereqs))));
	const input = {ctx,action,document,position,registry,events,relationships:relations};
	const dueAgreements = new Set(events.map(e=>e.metadata.agreementId).filter(id=>typeof id==='string'));
	const needed = new Set([...sceneGraphSourceEntryIds(graphInput(input)),
		...registry.agreements.filter(a=>dueAgreements.has(a.id)).flatMap(a=>a.sourceEntryIds),
		...readCampaignState(ctx.story.metadata).map(f=>f.sourceEntryId),
		...events.filter(row=>eventIds.includes(row.id) || prereqs.includes(row.id)).flatMap(e=>e.sourceEntryIds)]);
	const loaded = new Set(ctx.recentEntries.map(e=>e.id));
	const missing = [...needed].filter(id=>!loaded.has(id));
	const readEntries = (ids:string[]) => db.select({
		storyId:storyEntries.storyId,id:storyEntries.id,type:storyEntries.type,content:storyEntries.content,
		position:storyEntries.position,parentId:storyEntries.parentId,branchId:storyEntries.branchId,
		serverVersion:storyEntries.serverVersion,createdAt:storyEntries.createdAt,updatedAt:storyEntries.updatedAt,
		metadata:sql<Record<string,unknown>>`coalesce(${storyEntries.metadata},'{}'::jsonb)
			- array['contextReceipt','gmTurnReceipt','generationTimings','performance','wikiContextCitations']::text[]`,
	}).from(storyEntries).where(and(eq(storyEntries.storyId,storyId),
		sql`${storyEntries.id} = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`));
	const extra = missing.length ? await readEntries(missing) : [];
	for (const row of extra) loaded.add(row.id);
	// An older proof may cite only the reply. Without the parent we cannot
	// establish whether this was a cutaway, withdrawn or sealed exchange.
	const parents = [...new Set([...ctx.recentEntries,...extra].flatMap(row=>
		row.parentId && !loaded.has(row.parentId) ? [row.parentId] : []))];
	const additional = parents.length ? await readEntries(parents) : [];
	for (const row of additional) loaded.add(row.id);
	const entries = [...additional,...extra,...ctx.recentEntries];
	const orphaned = entries.filter(e=>e.parentId && !loaded.has(e.parentId)).map(e=>e.id);
	// Include the sources of older claims and their parents, even for a
	// private event whose contents this actor may never retrieve.
	const ids = sql`array(select jsonb_array_elements_text(${JSON.stringify([...loaded])}::jsonb))`;
	const [privateEvents,privateBeliefs] = await Promise.all([
		db.select({ids:storyEvents.sourceEntryIds}).from(storyEvents).where(and(eq(storyEvents.storyId,storyId),
			sql`${storyEvents.visibility} not in ('public','player_known') and ${storyEvents.sourceEntryIds} ?| ${ids}`)),
		db.select({ids:npcBeliefs.sourceEntryIds}).from(npcBeliefs).where(and(eq(npcBeliefs.storyId,storyId),
			sql`${npcBeliefs.visibility} not in ('public','player_known') and ${npcBeliefs.sourceEntryIds} ?| ${ids}`)),
	]);
	const privateSourceIds = [...new Set([...privateEvents,...privateBeliefs].flatMap(row=>row.ids))];
	// Only summaries that cite a candidate proof can be followed from recall.
	// Fetch privately by source handle. A chapter is never ranked by its title.
	const archive = !ctx.scenePov && !options.rebuild && needed.size
		? await db.select().from(chapters).where(and(eq(chapters.storyId,storyId),
			sql`${chapters.sourceEntryIds} ?| array(select jsonb_array_elements_text(${JSON.stringify([...needed])}::jsonb))`))
			.orderBy(desc(chapters.number),asc(chapters.id)) : ctx.chapters;
	const gmBrief = brief ? scopeDueEvents({...ctx,...registry,events,recentEntries:entries},brief,clocks[0],position) : ctx.gmBrief;
	return {...input,entries,privateSourceIds,ctx:{...ctx,chapters:archive,gmBrief,
		retractedSourceIds:[...ctx.retractedSourceIds ?? [],...orphaned]}};
}

export async function loadSceneFrame(ctx:TurnContext, action:string, brief:Brief, allowRouting = false) {
	const input = await getDb().transaction(tx => resolveSceneInput(tx,ctx,action,{brief}),
		{isolationLevel:'repeatable read',accessMode:'read only'});
	return routeScene(input, allowRouting);
}

export async function assertSceneRevision(storyId: string, revision: number) {
	const [story] = await getDb().select({revision:stories.serverVersion}).from(stories).where(eq(stories.id,storyId));
	if (story?.revision !== revision) throw new Error('The scene changed. Prepare the turn again.');
}
