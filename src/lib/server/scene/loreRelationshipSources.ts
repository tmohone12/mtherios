import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import {
	loreDirect, loreSocial, symmetricRelationships,
	type LoreRelationshipReference, type LoreRelationshipSources,
} from '$lib/contracts/loreRelationships';
import type { getDb } from '../db/client';
import { agreements, npcBeliefs, storyEntries, storyEvents } from '../db/schema';
import { isOocControlText } from '../memory/ranking';
import { marriagePair, recordPredicates, relationshipIdentities } from './graphRecords';
import type { SceneInput } from './projection';
import { sceneScope, visibleEntity, visibleSource, type SceneScope } from './selection';

type Passage = typeof storyEntries.$inferSelect;
type Event = typeof storyEvents.$inferSelect;
type Reader = Pick<ReturnType<typeof getDb>, 'select'>;
type Page = { query?: string; before?: number; entryId?: string };

export function authorScope(frame: SceneInput) {
	const scope = sceneScope({ ...frame.ctx, events: frame.events ?? frame.ctx.events }, frame.position);
	const registry = frame.registry ?? frame.ctx;
	const entities = registry.entities.filter(row => visibleEntity(row, scope.storyId, scope.revision, scope));
	const { ids, resolveParty } = relationshipIdentities(entities);
	const names = new Map(registry.entities.map(row => [row.id, ids.has(row.id) ? row.name : 'Unlisted participant']));
	const terms = registry.agreements.filter(row => visibleSource(row, scope));
	const records = (frame.relationships ?? frame.ctx.relationships ?? []).filter(row =>
		ids.has(row.sourceEntityId) && ids.has(row.targetEntityId) && visibleSource(row, scope));
	return { scope, entities, ids, terms, records, names, resolveParty };
}

type AuthorScope = ReturnType<typeof authorScope>;
/** The source picker and write path use the same scope. A public reply can still
 * be part of a sealed exchange, a correction, or a private belief's evidence. */
export function availableNarration(row: Passage, parent: Passage | undefined, hidden: Set<string>, scope: SceneScope) {
	const available = (entry: Passage) => !hidden.has(entry.id) && visibleSource(entry, scope)
		&& entry.metadata?.actionType !== 'ooc' && entry.metadata?.narrativeMode !== 'ooc' && !isOocControlText(entry.content);
	return row.type === 'narration' && available(row)
		&& (!row.parentId || !!parent && parent.id === row.parentId && parent.type === 'user_action'
			&& parent.position < row.position && available(parent));
}

export function referencesFor(entryId: string, context: AuthorScope, events: readonly Event[]) {
	const { scope, ids, terms, records, names } = context;
	const all: LoreRelationshipReference[] = [{
		kind: 'entry', id: entryId, label: 'Narration', predicates: [...loreSocial, 'heads', ...loreDirect],
	}];
	for (const row of records) {
		if (!row.sourceEntryIds.includes(entryId)) continue;
		const predicates = recordPredicates(row.type);
		if (!predicates.length) continue;
		const pair = [row.sourceEntityId, row.targetEntityId];
		const ref = { kind: 'relationship' as const, id: row.id,
			label: (row.label || row.type) + ' · ' + pair.map(id => names.get(id)).join(' and ') };
		all.push({ ...ref, predicates, sourceIds: [row.sourceEntityId], targetIds: [row.targetEntityId] });
		const symmetric = predicates.filter(key => symmetricRelationships.has(key));
		if (symmetric.length) all.push({ ...ref, predicates: symmetric, sourceIds: [row.targetEntityId], targetIds: [row.sourceEntityId] });
	}
	for (const row of events) {
		if (!row.sourceEntryIds.includes(entryId) || row.status !== 'committed' || !visibleSource(row, scope)) continue;
		if (row.type === 'marriage') {
			const pair = marriagePair(row);
			if (!pair || !pair.every(id => ids.has(id))) continue;
			all.push({ kind: 'event', id: row.id, label: row.title || 'Marriage',
				predicates: ['spouse'], sourceIds: pair, targetIds: pair });
		} else {
			const from = row.actorEntityIds.filter(id => ids.has(id));
			const to = row.targetEntityIds.filter(id => ids.has(id));
			if (!from.length || !to.length || new Set([...from, ...to]).size < 2) continue;
			all.push({ kind: 'event', id: row.id, label: row.title || 'Event',
				predicates: [...loreDirect, ...loreSocial, 'heads'], sourceIds: from, targetIds: to });
		}
	}
	for (const row of terms) {
		if (!row.sourceEntryIds.includes(entryId)) continue;
		const common = { kind: 'agreement' as const, id: row.id, label: agreementName(row, names), clauseText: row.terms };
		const parties = [...new Set(row.parties.map(context.resolveParty).filter(id => id !== undefined))];
		if (parties.length) all.push({ ...common, predicates: ['party'], sourceIds: parties, targetIds: [row.id] });
		all.push({ ...common, predicates: ['beneficiary'], targetIds: [row.id] },
			{ ...common, predicates: ['covers'], sourceIds: [row.id] });
	}
	return all;
}

export function agreementName(row: { category: string; parties: string[] }, names: Map<string, string>) {
	const people = row.parties.map(party => names.get(party) ?? (/^(?:entity|character|faction|location)_/.test(party)
		? 'Unlisted participant' : party));
	return [row.category, people.join(', ')].filter(Boolean).join(' · ');
}

const pageSize = 12;
/** Page the literal narrative text. Query characters like % and _ have no
 * wildcard meaning. No trace, actor memory or model request crosses the wire. */
export async function relationshipSources(tx: Reader, context: AuthorScope, args: Page): Promise<LoreRelationshipSources> {
	const { scope } = context;
	const { storyId, revision } = scope;
	const fields = {
		id: storyEntries.id, storyId: storyEntries.storyId, type: storyEntries.type,
		position: storyEntries.position, content: storyEntries.content, branchId: storyEntries.branchId,
		parentId: storyEntries.parentId, createdAt: storyEntries.createdAt, updatedAt: storyEntries.updatedAt,
		serverVersion: storyEntries.serverVersion, metadata: sql<Record<string, unknown> | null>
			`${storyEntries.metadata} - array['contextReceipt','gmTurnReceipt','generationTimings','performance','wikiContextCitations']::text[]`,
	};
	const page = await tx.select(fields).from(storyEntries).where(and(eq(storyEntries.storyId, storyId),
		eq(storyEntries.type, 'narration'),
		args.entryId ? eq(storyEntries.id, args.entryId) : undefined,
		args.before == null ? undefined : lt(storyEntries.position, args.before),
		args.query ? sql`strpos(lower(${storyEntries.content}), lower(${args.query})) > 0` : undefined,
	)).orderBy(desc(storyEntries.position)).limit(pageSize + 1);
	if (!page.length) return { revision, entries: [] };
	const rows = page.slice(0, pageSize);
	const parents = rows.flatMap(row => row.parentId ? [row.parentId] : []);
	const ids = sql`array(select jsonb_array_elements_text(${JSON.stringify([...parents, ...rows.map(r => r.id)])}::jsonb))`;
	const [actions, events, beliefs, privateAgreements] = await Promise.all([
		parents.length ? tx.select(fields).from(storyEntries)
			.where(and(eq(storyEntries.storyId, storyId), inArray(storyEntries.id, parents))) : [],
		tx.select().from(storyEvents).where(and(eq(storyEvents.storyId, storyId), sql`${storyEvents.sourceEntryIds} ?| ${ids}`)),
		tx.select({ sourceEntryIds: npcBeliefs.sourceEntryIds }).from(npcBeliefs)
			.where(and(eq(npcBeliefs.storyId, storyId), sql`${npcBeliefs.visibility} not in ('public','player_known') and ${npcBeliefs.sourceEntryIds} ?| ${ids}`)),
		tx.select({ sourceEntryIds: agreements.sourceEntryIds }).from(agreements)
			.where(and(eq(agreements.storyId, storyId), sql`${agreements.secrecy} not in ('public','known','player_known') and ${agreements.sourceEntryIds} ?| ${ids}`)),
	]);
	const hidden = new Set([...events.filter(event => !visibleSource(event, scope)), ...beliefs, ...privateAgreements]
		.flatMap(record => record.sourceEntryIds));
	const byId = new Map(actions.map(row => [row.id, row]));
	const entries = rows.filter(row => availableNarration(row, byId.get(row.parentId ?? ''), hidden, scope))
		.map(({id, position, content}) => ({ id, position, content, references: referencesFor(id, context, events) }));
	return { revision, entries, ...(page.length > pageSize ? { nextBefore: rows[rows.length - 1].position } : {}) };
}
