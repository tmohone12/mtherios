import { eq } from 'drizzle-orm';
import { RELATIONSHIPS_STALE, type LoreRelationshipSources, type LoreRelationshipView } from '$lib/contracts/loreRelationships';
import { getDb } from '../db/client';
import { stories } from '../db/schema';
import { loadTurnContext } from '../turn/context';
import { commitDocument } from './documentWriter';
import { HeritageError } from './heritageXml';
import { editRelationship, parseRelationshipRequest } from './loreRelationshipEdits';
import { authorScope, relationshipSources } from './loreRelationshipSources';
import { relationshipView } from './loreRelationshipView';
import { sceneEvidenceEnabled } from './selection';
import { loadDocument, resolveSceneInput } from './snapshot';

/** Human review goes through the same locked, revisioned document as the
 * character editor. No change to the played transcript, entity or turn. */
export async function runLoreRelationshipCommand(storyId: string, command: string, args: unknown):
	Promise<LoreRelationshipView | LoreRelationshipSources> {
	const request = parseRelationshipRequest(command, args);
	if (!sceneEvidenceEnabled()) {
		if (request.type === 'get') return { enabled: false, revision: 0, position: 0, people: [], targets: [], links: [], derived: [], review: [] };
		throw new HeritageError('Scene evidence is disabled.');
	}
	const ctx = await loadTurnContext(storyId, [], [], '', true);
	return getDb().transaction(async tx => {
		const [story] = await tx.select({ revision: stories.serverVersion, turn: stories.currentTurn, clock: stories.currentWorldTime })
			.from(stories).where(eq(stories.id, storyId)).for(request.type === 'save' ? 'update' : 'share');
		if (!story || storyId !== ctx.story.id || story.revision !== ctx.story.serverVersion || story.turn !== ctx.story.currentTurn
			|| story.clock !== ctx.story.currentWorldTime || request.type !== 'get' && request.expectedRevision !== story.revision) {
			throw new HeritageError(RELATIONSHIPS_STALE);
		}
		const previous = await loadDocument(tx, storyId, story.revision);
		const frame = await resolveSceneInput(tx, ctx, '', { document: previous, rebuild: true });
		if (request.type === 'sources') return relationshipSources(tx, authorScope(frame), request);
		const before = relationshipView(frame);
		if (request.type === 'get') return before;
		const { document, xml, link, changed } = editRelationship(storyId, before, previous, request.change);
		if (!changed) return before;
		const proof = link.evidence;
		if (proof.kind !== 'author' && link.status !== 'revoked') {
			const page = await relationshipSources(tx, authorScope(frame), { entryId: proof.entryId });
			const entry = page.entries[0];
			if (!entry || entry.position > link.fromPosition || !entry.references.some(ref => ref.kind === proof.kind && ref.id === proof.id
				&& ref.predicates.includes(link.predicate) && (!ref.sourceIds || ref.sourceIds.includes(link.sourceId))
				&& (!ref.targetIds || ref.targetIds.includes(link.targetId)))) {
				throw new HeritageError('Choose a visible source that supports this relationship and its start date.');
			}
		}
		// Pull any newly cited historical records from PostgreSQL before the
		// authoritative graph checks their exact span, visibility and parties.
		const next = story.revision + 1;
		const candidate = proof.kind === 'author' || link.status === 'revoked' ? { ...frame, document }
			: await resolveSceneInput(tx, ctx, '', { document, rebuild: true });
		const after = relationshipView({ ...candidate, ctx: { ...candidate.ctx, story: { ...ctx.story, serverVersion: next } } });
		const written = after.links.find(row => row.id === link.id);
		if (!written || written.issue) throw new HeritageError('Check the original quote, parties, dates and who knows. No change was saved.');
		await commitDocument(tx, storyId, next, xml, document);
		return after;
	});
}
