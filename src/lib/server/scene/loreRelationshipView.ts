import type { LoreRelationshipDerived, LoreRelationshipLink, LoreRelationshipReview, LoreRelationshipView } from '$lib/contracts/loreRelationships';
import { buildSceneGraph, relationLabel, type ReviewedLink, type SceneLink } from './graph';
import { recordPredicates } from './graphRecords';
import { heritagePeople } from './heritage';
import { agreementName, authorScope, availableNarration } from './loreRelationshipSources';
import { graphInput, type SceneInput } from './projection';

const unresolved = 'The original passage or record is no longer available. Review its source or revoke the link.';

/** Reuse graph-validated links only. Both proofs must address the same holder
 * at the same position. There is no new stored relationship for an in-law. */
function familyPaths(links: SceneLink[], genders: Map<string, unknown>, position: number) {
	const siblings = new Map<string, SceneLink[]>();
	const marriages: SceneLink[] = [];
	for (const edge of links) {
		if (edge.fromPosition > position || (edge.untilPosition != null && edge.untilPosition <= position)) continue;
		if (edge.predicate === 'spouse') marriages.push(edge);
		if (edge.predicate !== 'sibling') continue;
		for (const id of [edge.sourceId, edge.targetId]) {
			if (!siblings.has(id)) siblings.set(id, []);
			siblings.get(id)!.push(edge);
		}
	}
	const other = (edge: SceneLink, id: string) => edge.sourceId === id ? edge.targetId : edge.sourceId;
	const paths: LoreRelationshipDerived[] = [];
	for (const marriage of marriages) {
		for (const viaId of [marriage.sourceId, marriage.targetId]) {
			const sourceId = other(marriage, viaId);
			for (const sibling of siblings.get(viaId) ?? []) {
				const targetId = other(sibling, viaId);
				if (sourceId === targetId) continue;
				const audienceIds = marriage.audienceIds.filter(id => sibling.audienceIds.includes(id));
				if (!audienceIds.length) continue;
				paths.push({ sourceId, targetId, viaId, linkIds: [marriage.id, sibling.id],
					label: relationLabel('sibling-in-law', genders.get(targetId)), audienceIds });
			}
		}
	}
	return paths;
}

function visibleLink(row: ReviewedLink, edge: SceneLink | undefined): LoreRelationshipLink {
	const { id, predicate, sourceId, targetId, audienceIds, visibility, status, fromPosition, untilPosition, recordedRevision } = row;
	const base = { id, predicate, sourceId, targetId, audienceIds, visibility, status, fromPosition, recordedRevision,
		...(untilPosition == null ? {} : {untilPosition}) };
	const author = row.evidence.kind === 'author';
	if (!edge) return { ...base, mode: author ? 'author' : 'reviewed',
		...(status === 'revoked' ? {} : { issue: unresolved }) };
	const topics = row.topics ?? [];
	if (row.evidence.kind === 'author') return { ...base, mode: 'author', topics, note: row.evidence.quote };
	return { ...base, mode: 'reviewed', topics, evidence: { ...row.evidence, start: edge.evidence.start },
		...(row.clause ? {clause: row.clause} : {}) };
}

export function relationshipView(frame: SceneInput): LoreRelationshipView {
	const { scope, entities, terms, records, names } = authorScope(frame);
	const position = frame.position;
	const { revision } = scope;
	const people = heritagePeople(entities, scope, frame.ctx.story.settings?.playerEntityId)
		.map(row => ({ ...row, isPlayer: Boolean(row.isPlayer) }))
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	const targets = [...entities.map(({id, name, type}) => ({id, name, type})),
		...terms.map(term => ({ id: term.id, name: agreementName(term, names), type: 'agreement' }))]
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	const ids = new Set(targets.map(target => target.id));
	const personIds = new Set(people.map(person => person.id));
	const entries = frame.entries ?? frame.ctx.recentEntries;
	const byId = new Map(entries.map(row => [row.id, row]));
	const hidden = new Set(frame.privateSourceIds);
	const accessible = entries.filter(row => availableNarration(row, byId.get(row.parentId ?? ''), hidden, scope));
	const passages = new Map(accessible.map(row => [row.id, row]));
	const graph = buildSceneGraph({ ...graphInput(frame), entries: accessible });
	const edges = new Map(graph.links.map(edge => [edge.id, edge]));
	const visiblePair = (row: { sourceId: string; targetId: string; audienceIds: string[] }) =>
		ids.has(row.sourceId) && ids.has(row.targetId) && row.audienceIds.every(id => ids.has(id));
	const annotated = new Set<string>();
	const links: LoreRelationshipLink[] = [];
	for (const link of frame.document?.links ?? []) {
		if (link.evidence.kind === 'relationship') annotated.add(link.evidence.id);
		if (visiblePair(link)) links.push(visibleLink(link, edges.get(link.id)));
	}
	const review: LoreRelationshipReview[] = [];
	for (const record of records) {
		if (annotated.has(record.id)) continue;
		const sourceId = record.sourceEntityId, targetId = record.targetEntityId;
		const kinds = recordPredicates(record.type);
		const predicate = kinds.length === 1 ? kinds[0] : undefined;
		const edge = edges.get('db:relation:' + record.id);
		const entry = edge && passages.get(edge.evidence.entryId);
		// An existing typed record can already be effective without an annotation.
		// Surface the exact committed receipt. Edits annotate it, never mutate it.
		if (predicate && edge && entry && visiblePair(edge)) {
			const { start, end } = edge.evidence;
			links.push({ id: edge.id, origin: 'record', mode: 'reviewed', predicate, sourceId, targetId,
				audienceIds: edge.audienceIds, visibility: edge.visibility, status: edge.status, fromPosition: edge.fromPosition,
				recordedRevision: edge.recordedRevision, evidence: {kind: 'relationship', id: record.id,
					entryId: entry.id, start, quote: entry.content.slice(start, end)} });
			continue;
		}
		if (!kinds.length || !personIds.has(sourceId) || (predicate !== 'heads' && !personIds.has(targetId))) continue;
		review.push({ id: record.id, sourceId, targetId, label: record.label || predicate || 'Related',
			reason: predicate ? 'Check who knows and which passage supports this record.' : 'Choose the type of relationship before using it.',
			entryIds: record.sourceEntryIds.filter(id => passages.has(id)) });
	}
	const valid = new Set(links.map(row => row.id));
	const derived = familyPaths(graph.links.filter(edge => valid.has(edge.id)),
		new Map(entities.map(row => [row.id, row.state?.gender])), position);
	return { enabled: true, revision, position, people, targets, links, derived, review };
}
