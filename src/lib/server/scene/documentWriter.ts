import { isDeepStrictEqual } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { getDb } from '../db/client';
import { stories } from '../db/schema';
import { type buildSceneGraph, reviewedLinkInputSchema, type ReviewedLink } from './graph';
import { compileDocument, type DocumentBuild } from './projection';

export const EMPTY_SCENE_LIBRARY = '<characterLibrary version="1" namespace="story" mode="library">\n<definitions/>\n</characterLibrary>';

export const librarySaveSchema = z.strictObject({
	expectedRevision:z.number().int().nonnegative(), xml:z.string().min(1).max(1_048_576).optional(),
	bindings:z.array(z.unknown()).max(10_000).optional(),
	links:z.array(reviewedLinkInputSchema).max(20_000).optional(),
}).refine(v => v.xml !== undefined || v.bindings !== undefined || v.links !== undefined, 'Nothing to review.');

export function reviewedDocument(data:z.infer<typeof librarySaveSchema>, storyId:string, previous:DocumentBuild | undefined, source:string) {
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

export function requireMappedLinks(links:ReviewedLink[], graph:ReturnType<typeof buildSceneGraph>, position:number) {
	const projected = new Set(graph.links.map(l => l.id));
	for (const row of links) {
		if (row.status === 'revoked') continue;
		if (row.fromPosition > position || !projected.has(row.id)) {
			throw new Error('Unverified source, audience, endpoints or date for link ' + row.id);
		}
	}
}

type Writer = Pick<ReturnType<typeof getDb>, 'execute' | 'update'>;

/** All editors append to the same version history under a lock on the story. */
export async function commitDocument(tx: Writer, storyId: string, next: number, source: string, document: DocumentBuild) {
	await tx.execute(sql`insert into scene_libraries (story_id,revision,content_hash,xml_source,bindings,links)
		values (${storyId},${next},${document.library.hash},${source},
		${JSON.stringify(document.bindings)}::jsonb,${JSON.stringify(document.links)}::jsonb)`);
	await tx.update(stories).set({serverVersion:next,updatedAt:new Date().toISOString()}).where(eq(stories.id,storyId));
}
