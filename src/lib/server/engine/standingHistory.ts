import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { getDb } from '../db/client';
import { storyEntries, storyEvents } from '../db/schema';
import { isNarrativeTimelineEvent } from '../events/timeline';
import { MEMORY_SUPERSESSION_KEYS } from '../memory/ranking';
import { playerTranscriptCondition } from '../memory/retrieval';
import { effectiveHistoryEvent, effectiveHistoryFlags, supersededSourceIds } from '../turn/continuityWindow';
import { isParallelPovEntry } from '$lib/services/ai/context/parallelPov';
import type { Acts } from './standing';

export type Revision = {
	id: string;
	kind: 'entry' | 'event';
	order: number;
	targets: string[];
	dependencies: string[];
};

// Keep the issuer of each veto until its own evidence is resolved. Event peers
// cannot silence one another's vetoes. Positions and creation turns are different
// clocks: across them only an explicit revision/dependency link establishes order.
export function resolveRevisions(rows: Revision[]) {
	const issuers = new Map<string, Revision[]>();
	for (const row of rows) {
		for (const id of row.targets) {
			const list = issuers.get(id) ?? [];
			list.push(row);
			issuers.set(id, list);
		}
	}
	const dependents = new Map<Revision, Revision[]>();
	const remaining = new Map<Revision, number>();
	const ready: Revision[] = [];
	for (const row of rows) {
		const blockers = new Set<Revision>();
		for (const id of [row.id, ...row.dependencies]) {
			for (const other of issuers.get(id) ?? []) {
				if (other.kind !== row.kind || other.order > row.order) blockers.add(other);
			}
		}
		if (!blockers.size) ready.push(row);
		remaining.set(row, blockers.size);
		for (const other of blockers) {
			const list = dependents.get(other) ?? [];
			list.push(row);
			dependents.set(other, list);
		}
	}
	const inactive = new Set<Revision>();
	for (const row of ready) {
		for (const dependent of dependents.get(row) ?? []) {
			if (!inactive.has(row)) inactive.add(dependent);
			const count = remaining.get(dependent)! - 1;
			remaining.set(dependent, count);
			if (!count) ready.push(dependent);
		}
	}
	// Unordered cycles cannot certify a restoration. Keep disputed sources
	// suppressed rather than letting traversal order grant access.
	const retired = new Set<string>();
	for (const row of rows) {
		if (!inactive.has(row)) for (const id of row.targets) retired.add(id);
	}
	return retired;
}

type Metadata = Record<string, unknown>;
function revisionLinks(metadata: Metadata | null, turn: number, event = false, inferredTurn?: string) {
	const layers: { metadata: Metadata }[] = [];
	for (let layer = metadata; layer; layer = layer.originalMetadata as Metadata | null) {
		if (typeof layer !== 'object' || Array.isArray(layer)) return null;
		const { originalMetadata, ...flags } = layer;
		if (inferredTurn !== undefined) {
			if ('clientTurnId' in flags && flags.clientTurnId !== inferredTurn) return null;
			if (originalMetadata != null && typeof originalMetadata !== 'object') return null;
		}
		if (!effectiveHistoryFlags(flags, turn, true) || flags.parallelPov || isParallelPovEntry({ metadata: flags })
			|| flags.action_type === 'pov' || flags.narrative_mode === 'parallel_pov'
			|| (event && !isNarrativeTimelineEvent({ type: 'correction', status: 'committed', metadata: flags }))) return null;
		layers.push({ metadata: flags });
	}
	return supersededSourceIds(layers);
}

// A private read, not a recall packet. Keep audit fields out of the public
// projection; even a nested-only revision must be considered here.
export async function retiredSources(db: Pick<ReturnType<typeof getDb>, 'execute' | 'select'>, storyId: string, acts: ReadonlyArray<Pick<Acts[number], 'entryId'>>) {
	if (!acts.length) return new Set<string>();
	const [{ current_turn }] = await db.execute(sql`select current_turn from stories where id=${storyId}`);
	const turn = Number(current_turn);
	const events = await db.select({ id: storyEvents.id, createdTurn: storyEvents.createdTurn,
		occurredTurn: storyEvents.occurredTurn, type: storyEvents.type, status: storyEvents.status,
		metadata: storyEvents.metadata, sourceEntryIds: storyEvents.sourceEntryIds, sourcePatchIds: storyEvents.sourcePatchIds,
	}).from(storyEvents).where(and(eq(storyEvents.storyId, storyId), eq(storyEvents.type, 'correction')));
	const revisions: Revision[] = [];
	for (const event of events) {
		if (!effectiveHistoryEvent(event, turn, true)) continue;
		const links = revisionLinks(event.metadata, turn, true);
		if (!links) continue;
		revisions.push({ kind: 'event', id: event.id, order: event.createdTurn,
			targets: [...event.sourceEntryIds, ...links], dependencies: [...event.sourceEntryIds, ...event.sourcePatchIds] });
	}
	const missing = new Set(acts.map(a => a.entryId));
	const keys = [...MEMORY_SUPERSESSION_KEYS, 'originalMetadata'];
	const parent = alias(storyEntries, 'action_parent');
	const entries = await db.select({ id: storyEntries.id, type: storyEntries.type, position: storyEntries.position,
		metadata: sql<Metadata | null>`${storyEntries.metadata} - array['contextReceipt','gmTurnReceipt','generationTimings','wikiContextCitations']::text[]`,
		rawParentId: storyEntries.parentId, parentId: parent.id, parentMetadata: parent.metadata,
	}).from(storyEntries).leftJoin(parent, and(eq(parent.storyId, storyEntries.storyId),
		// 0016 guarantees one position per story. Never substitute adjacency for a broken explicit link.
		sql`(${storyEntries.parentId} is null or ${parent.id} = ${storyEntries.parentId})`,
		eq(parent.type, 'user_action'), sql`${parent.position} = ${storyEntries.position} - 1`,
		sql`coalesce(${parent.branchId},'main') = 'main'`))
		.where(and(eq(storyEntries.storyId, storyId), sql`coalesce(${storyEntries.branchId},'main') = 'main'`,
			playerTranscriptCondition(true), sql`(${storyEntries.id} in (select jsonb_array_elements_text(${JSON.stringify([...missing])}::jsonb))
			or ${storyEntries.metadata} ?| array(select jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)))`));
	for (const entry of entries) {
		const turnId = entry.metadata?.clientTurnId;
		let inferredTurn: string | undefined;
		if (entry.type === 'narration' && entry.rawParentId === null) {
			if (typeof turnId !== 'string' || !turnId.trim()) continue;
			inferredTurn = turnId;
		}
		const links = revisionLinks(entry.metadata, turn, false, inferredTurn);
		if (!links) continue;
		const dependencies: string[] = [];
		if (entry.type === 'narration') {
			if (!entry.parentId || !revisionLinks(entry.parentMetadata, turn, false, inferredTurn)
				|| turnId !== entry.parentMetadata?.clientTurnId) continue;
			dependencies.push(entry.parentId);
			// An inferred exchange can veto evidence but never become that evidence.
			if (entry.rawParentId === entry.parentId && entry.parentMetadata?.source === 'server_turn'
				&& typeof turnId === 'string' && turnId)
				missing.delete(entry.id);
		}
		if (links.size) revisions.push({ kind: 'entry', id: entry.id, order: entry.position,
			targets: [...links], dependencies });
	}
	const retired = resolveRevisions(revisions);
	for (const id of missing) retired.add(id);
	return retired;
}
