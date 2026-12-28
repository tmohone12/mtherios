import { and, eq, sql } from 'drizzle-orm';
import type { getDb } from '../db/client';
import { agreements, entities, entityAliases, npcBeliefs, storyEvents } from '../db/schema';
import { visibleSource, withRetractions } from './selection';
import { guardSceneUpdate, type SceneUpdateInput } from './integrity';

/** Re-resolve against source rows under the story lock, including offstage and
 * retired identities. Never use the prompt shortlist as proof that a name is new. */
export async function guardStoredScene(
	tx: Pick<ReturnType<typeof getDb>, 'select'>,
	input: Omit<SceneUpdateInput, 'entities' | 'aliases' | 'events' | 'beliefs' | 'agreements'>,
) {
	const { storyId, update } = input;
	const needsClaims = update.timeline_events.some(event => event.actor_claims?.length)
		|| update.characters.some(actor => actor.eventMemory) || update.conversations.length > 0;
	const rows = await tx.select({
		storyId: entities.storyId, id: entities.id, name: entities.name, type: entities.type,
		status: entities.status, visibility: entities.visibility, serverVersion: entities.serverVersion,
		sourceEntryIds: entities.sourceEntryIds, sourceEventIds: entities.sourceEventIds, sourcePatchIds: entities.sourcePatchIds,
		description: sql<string | null>`case when ${entities.type}='character' then ${entities.description} end`,
		state: sql<Record<string, unknown>>`case when ${entities.type}='character' then ${entities.state} else jsonb_build_object('aliases', ${entities.state}->'aliases', 'region', ${entities.state}->'region') end`,
		metadata: entities.metadata,
	}).from(entities).where(eq(entities.storyId, storyId));
	const aliases = await tx.select({
		id: entityAliases.id, serverVersion: entityAliases.serverVersion, sourceEntryIds: entityAliases.sourceEntryIds,
		storyId: entityAliases.storyId, entityId: entityAliases.entityId, alias: entityAliases.alias,
	}).from(entityAliases).where(eq(entityAliases.storyId, storyId));
	const events = await tx.select({
		id: storyEvents.id, type: storyEvents.type, storyId: storyEvents.storyId, serverVersion: storyEvents.serverVersion,
		status: storyEvents.status, visibility: storyEvents.visibility, metadata: storyEvents.metadata,
		createdTurn: storyEvents.createdTurn, occurredTurn: storyEvents.occurredTurn,
		sourceEntryIds: storyEvents.sourceEntryIds, sourcePatchIds: storyEvents.sourcePatchIds,
	}).from(storyEvents).where(and(eq(storyEvents.storyId, storyId), eq(storyEvents.status, 'committed'),
		needsClaims ? sql`(${storyEvents.type} = 'correction' or (${storyEvents.metadata} ? 'actorClaims' and (${storyEvents.metadata}->'actorClaims') <> '[]'::jsonb))`
			: eq(storyEvents.type, 'correction')));
	const scope = withRetractions(input.scope ?? { storyId, revision: Number.MAX_SAFE_INTEGER }, events);
	const beliefs = needsClaims ? await tx.select({
		id: npcBeliefs.id, serverVersion: npcBeliefs.serverVersion, storyId: npcBeliefs.storyId,
		believerEntityId: npcBeliefs.believerEntityId, belief: npcBeliefs.belief, evidenceEventIds: npcBeliefs.evidenceEventIds,
		sourceEntryIds: npcBeliefs.sourceEntryIds, sourceEventIds: npcBeliefs.sourceEventIds, sourcePatchIds: npcBeliefs.sourcePatchIds,
	}).from(npcBeliefs).where(eq(npcBeliefs.storyId, storyId)) : [];
	const commitments = update.agreements.some(change => change.action !== 'create') ?
		await tx.select().from(agreements).where(eq(agreements.storyId, storyId)) : [];
	const guarded = guardSceneUpdate({ ...input, scope, entities: rows, events, agreements: commitments,
		aliases: aliases.filter(row => visibleSource(row, scope)), beliefs: beliefs.filter(row => visibleSource(row, scope)) });
	return { ...guarded, scope };
}
