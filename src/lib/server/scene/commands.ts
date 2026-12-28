import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { HERITAGE_STALE } from '$lib/contracts/heritage';
import { getDb } from '../db/client';
import { entities, stories, storyEntries } from '../db/schema';
import { loadHistoryRetractions } from '../turn/chapterEvidence';
import { loadTurnContext } from '../turn/context';
import { auditCharacters } from './audit';
import { buildSceneGraph, reviewedLinkInputSchema, type ReviewedLink } from './graph';
import { compileCharacterLibrary, resolvePreviewProfile, resolveProfile, validateReviewedBinding } from './profiles';
import { compileDocument, graphInput, type DocumentBuild, type explainScene } from './projection';
import { sceneEvidenceEnabled, visibleEntity } from './selection';
import { loadDocument, resolveSceneInput } from './snapshot';
import { applyHeritageChange, heritagePeople, heritageView, parseHeritageRequest } from './heritage';
import { HeritageError, previewHeritage } from './heritageXml';
export { HeritageError };

const id = z.string().trim().min(1).max(256);
const revision = z.number().int().nonnegative();
const xml = z.string().min(1).max(1_048_576);
const validate = z.strictObject({
	xml, topics:z.array(id).max(64).default([]), position:revision.default(0),
	actorId:id.optional(), binding:z.unknown().optional(), exampleId:id.optional(),
});
const save = z.strictObject({
	expectedRevision:revision, xml:xml.optional(),
	bindings:z.array(z.unknown()).max(10_000).optional(),
	links:z.array(reviewedLinkInputSchema).max(20_000).optional(),
}).refine(v => v.xml !== undefined || v.bindings !== undefined || v.links !== undefined, 'Nothing to review.');

export function validateProfiles(args:unknown) {
	const data = validate.parse(args);
	const library = compileCharacterLibrary(data.xml);
	if (data.binding && data.exampleId) throw new Error('Select a reviewed binding or an example.');
	const query = {actorId:data.actorId ?? '',position:data.position,topics:data.topics};
	const preview = library.examples.find(e => e.entityId === data.exampleId);
	if (data.exampleId && !preview) throw new Error('Unknown preview.');
	const effective = data.binding !== undefined
		? resolveProfile(library,validateReviewedBinding(library,data.binding),query)
		: preview ? resolvePreviewProfile(library,preview,query) : undefined;
	return {contentHash:library.hash, namespace:library.namespace, mode:library.mode,
		definitions:library.definitions.size, examples:library.examples.length, effective};
}

function reviewedDocument(data:z.infer<typeof save>, storyId:string, previous:DocumentBuild | undefined, source:string) {
	const next = data.expectedRevision + 1;
	const existing = new Map(previous?.links.map(l => [l.id,l]));
	const links = data.links?.map(row => {
		if (row.storyId && row.storyId !== storyId) throw new Error('Link belongs to another campaign.');
		const older = existing.get(row.id);
		const current = {...row,storyId,recordedRevision:next};
		// PostgreSQL jsonb may reorder object keys. Keep the original date only
		// when all reviewed values still match, including ordered audiences.
		if (older && isDeepStrictEqual({...older,recordedRevision:next},current)) return older;
		if (row.recordedRevision !== undefined && row.recordedRevision !== next) throw new Error('Cannot backdate a reviewed link.');
		return current;
	}) ?? previous?.links ?? [];
	const document = compileDocument({xml:source, bindings:data.bindings ?? previous?.bindings ?? [],links},storyId,next);
	if (document.library.mode !== 'library' || document.library.examples.length) {
		throw new Error('Only mode="library" without examples can be saved. Validate the example file separately.');
	}
	return document;
}

function graphSummary(graph:ReturnType<typeof buildSceneGraph>) {
	const hash = createHash('sha256').update(JSON.stringify(graph.links)).digest('hex');
	const review:Record<string,number> = {};
	for (const issue of graph.review) review[issue.reason] = (review[issue.reason] ?? 0) + 1;
	return {hash, edges:graph.links.length, review};
}

function requireMappedLinks(links:ReviewedLink[], graph:ReturnType<typeof buildSceneGraph>, position:number) {
	const projected = new Set(graph.links.map(l => l.id));
	for (const row of links) {
		if (row.status === 'revoked') continue;
		if (row.fromPosition > position || !projected.has(row.id)) {
			throw new Error('Unverified source, audience, endpoints or date for link ' + row.id);
		}
	}
}

type Writer = Pick<ReturnType<typeof getDb>, 'execute' | 'update'>;

/** Both editors append to the same version history under a lock on the story. */
async function commitDocument(tx: Writer, storyId: string, next: number, source: string, document: DocumentBuild) {
	await tx.execute(sql`insert into scene_libraries (story_id,revision,content_hash,xml_source,bindings,links)
		values (${storyId},${next},${document.library.hash},${source},
		${JSON.stringify(document.bindings)}::jsonb,${JSON.stringify(document.links)}::jsonb)`);
	await tx.update(stories).set({serverVersion:next,updatedAt:new Date().toISOString()}).where(eq(stories.id,storyId));
}

/** Lore can change visible character references or vocabulary only. It cannot
 * submit a complete document, approve links, or read other profile fields. */
export async function runHeritageCommand(storyId: string, command: string, args: unknown) {
	if (!sceneEvidenceEnabled()) {
		if (command === 'lore.heritage.get') return { enabled: false, revision: 0, definitions: [], presets: [], characters: [] };
		throw new HeritageError('Scene evidence is disabled.');
	}
	const request = await parseHeritageRequest(command, args);
	const db = getDb();
	const [story] = await db.select({ revision: stories.serverVersion, turn: stories.currentTurn })
		.from(stories).where(eq(stories.id, storyId));
	if (!story) throw new HeritageError('Choose an existing story.');
	if (request.type === 'preview') return previewHeritage(request.xml);
	if (request.type === 'save' && request.expectedRevision !== story.revision) throw new HeritageError(HERITAGE_STALE);
	const retractedSourceIds = await loadHistoryRetractions(storyId, story.turn);
	return db.transaction(async tx => {
		const [current] = await tx.select({ revision: stories.serverVersion, turn: stories.currentTurn, settings: stories.settings })
			.from(stories).where(eq(stories.id, storyId)).for(request.type === 'save' ? 'update' : 'share');
		if (!current || current.revision !== story.revision || current.turn !== story.turn) throw new HeritageError(HERITAGE_STALE);
		const previous = await loadDocument(tx, storyId, story.revision);
		const [latest] = await tx.select({ position: storyEntries.position }).from(storyEntries)
			.where(eq(storyEntries.storyId, storyId)).orderBy(desc(storyEntries.position)).limit(1);
		const rows = await tx.select().from(entities).where(and(eq(entities.storyId, storyId),
			eq(entities.type, 'character'), eq(entities.status, 'active'))).orderBy(asc(entities.name), asc(entities.id));
		const people = heritagePeople(rows, { storyId, ...story, retractedSourceIds, position: latest?.position ?? 0 },
			current.settings?.playerEntityId);
		if (request.type === 'get') return heritageView(story.revision, people, previous);
		const delta = applyHeritageChange(previous, people, request.change);
		if (!delta) return heritageView(story.revision, people, previous);
		let document: DocumentBuild;
		try {
			document = reviewedDocument({ expectedRevision: story.revision, ...delta }, storyId, previous, delta.xml);
		} catch {
			// Source paths and validation details can contain private character IDs.
			throw new HeritageError('Check for circular inheritance or a reference that still needs this cue. Your previous settings are intact.');
		}
		const next = story.revision + 1;
		await commitDocument(tx, storyId, next, delta.xml, document);
		return heritageView(next, people, document);
	});
}

/** Only the direct local author route may call this. No command/event log contains submitted XML. */
export async function runSceneCommand(storyId:string, command:string, args:unknown) {
	if (!sceneEvidenceEnabled()) throw new Error('Scene evidence is disabled.');
	if (command === 'scene.profiles.validate') return validateProfiles(args);
	const data = command === 'scene.library.save' ? save.parse(args) : undefined;
	const ctx = await loadTurnContext(storyId);
	if (ctx.story.id !== storyId) throw new Error('Exact campaign ID required.');
	return getDb().transaction(async tx => {
		const [story] = await tx.select({revision:stories.serverVersion}).from(stories).where(eq(stories.id,storyId)).for('update');
		if (!story || story.revision !== ctx.story.serverVersion) throw new Error('The campaign changed. Reload before review.');
		const revisionNow = story.revision;
		if (data && data.expectedRevision !== revisionNow) throw new Error('Stale campaign revision.');
		const previous = await loadDocument(tx, storyId, revisionNow);
		const source = data?.xml ?? previous?.source;
		if (data && !source) throw new Error('The initial review needs an XML library.');
		const document = data && source ? reviewedDocument(data,storyId,previous,source) : previous;
		const frame = await resolveSceneInput(tx, ctx, '', {document, rebuild:true});
		const registry = frame.registry!;
		const actors = new Set(registry.entities.filter(row=>row.type==='character' && visibleEntity(row,storyId,revisionNow,
			{position:frame.position,turn:ctx.story.currentTurn,retractedSourceIds:ctx.retractedSourceIds})).map(row=>row.id));
		if (command === 'scene.characters.audit') {
			z.strictObject({dryRun:z.literal(true)}).parse(args);
			return auditCharacters({...ctx,...registry,events:frame.events as typeof ctx.events,
				recentEntries:frame.entries as typeof ctx.recentEntries},document?.bindings);
		}
		const input = graphInput(frame);
		const graph = buildSceneGraph(data ? {...input,revision:revisionNow+1} : input);
		if (data && document && source) {
			for (const binding of document.bindings) if (!actors.has(binding.entityId)) {
				throw new Error('Unresolved character binding. Review the roster before saving.');
			}
			requireMappedLinks(document.links,graph,frame.position);
			const next = revisionNow+1;
			await commitDocument(tx, storyId, next, source, document);
			return {revision:next,contentHash:document.library.hash,bindings:document.bindings.length,links:document.links.length};
		}
		if (command === 'scene.graph.rebuild') {
			const requested = z.strictObject({revision}).parse(args);
			if (requested.revision !== revisionNow) throw new Error('Restore that revision in a separate workspace before rebuilding it.');
			const first = graphSummary(graph);
			const second = graphSummary(buildSceneGraph(input));
			if (first.hash !== second.hash) throw new Error('Inconsistent graph rebuild.');
			return {revision:revisionNow, ...first, deterministic:true};
		}
		if (command === 'scene.context.explain') {
			const {entryId,actorId} = z.strictObject({entryId:id, actorId:id}).parse(args);
			const [packet] = await tx.execute(sql`select selection from scene_turn_packets
				where story_id=${storyId} and entry_id=${entryId}`);
			const saved = (packet?.selection as ReturnType<typeof explainScene>[] | undefined)?.find(row => row.actorId === actorId);
			if (!saved || !actors.has(actorId)) throw new Error('No selected card available.');
			const visible = graph.links.filter(link => link.audienceIds.includes(actorId)
				&& link.fromPosition <= saved.position && (link.untilPosition == null || saved.position < link.untilPosition));
			const paths = saved.paths.filter(path => path.sources.every(source => visible.some(l =>
				l.id === source.linkId && l.evidence.id === source.id && l.evidence.kind === source.kind && l.evidence.entryId === source.entryId
				&& l.evidence.start === source.start && l.evidence.end === source.end)));
			return {...saved,paths};
		}
		throw new Error('Unknown scene command.');
	});
}
