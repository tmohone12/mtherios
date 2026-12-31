import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { searchIndexRecords } from '$lib/server/db/schema';
import { englishTsQuery } from '$lib/server/db/textSearch';
import { isNarrativeCommandInput, isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import {
	embedMemoryText,
	memoryEmbeddingConfig,
	validateMemoryEmbeddingVector,
} from '$lib/server/memory/embeddings';
import { WORLD_RECORD_TYPES, listWorldRecords } from './worldRecords';
import { nowIso, asRecord, asStringArray } from '$lib/server/values';

type JsonRecord = Record<string, unknown>;

export const INDEXABLE_TYPES = [
	'transcript',
	'entities',
	'relationships',
	'factions',
	'factionMemberships',
	'factionResources',
	'factionGoals',
	'factionProjects',
	'agreements',
	'threads',
	'events',
	'patches',
	'chapters',
	'arcs',
	'sagas',
];
const EMBEDDING_TEXT_LIMIT = 2400;
const LOAD_PAGE_SIZE = 500;
const SEARCH_PAYLOAD_VERSION = 2;
const SEARCH_INDEX_ID_LIMIT = 220;
const SEARCH_INDEX_ID_HASH_LENGTH = 16;
const PAIRED_CONTROL_RESPONSE_KEY = '__mtheriosPairedControlResponse';
const ENTITY_SECTION_TYPES: Record<string, string> = {
	characters: 'character',
	locations: 'location',
	items: 'item',
	concepts: 'concept',
};
const UNUSABLE_STATUSES: Record<string, ReadonlySet<string>> = {
	entities: new Set(['inactive', 'archived']),
	events: new Set(['cancelled']),
	agreements: new Set(['archived', 'deleted']),
	patches: new Set(['rejected']),
	threads: new Set(['closed']),
};

function q(identifier: string): string {
	return `"${identifier.replace(/"/g, '""')}"`;
}

function storyScopedSegment(storyId: string): string {
	const rawStoryId = storyId.trim();
	const readable = rawStoryId.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'story';
	const hash = createHash('sha256').update(rawStoryId).digest('hex').slice(0, 16);
	return `${readable.slice(0, 90)}_${hash}`;
}

/** Stable index namespace per story; kept as the bookkeeping collection key. */
export function canonicalSearchCollection(storyId: string): string {
	return `canonical_${storyScopedSegment(storyId)}`;
}

function hashText(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function firstString(row: JsonRecord, keys: string[]): string {
	for (const key of keys) {
		const value = row[key];
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return '';
}

function recordTitle(type: string, row: JsonRecord): string {
	return firstString(row, ['title', 'name', 'goal', 'project', 'belief', 'terms', 'description', 'label', 'type'])
		|| `${type}/${String(row.id ?? row.record_id ?? 'record')}`;
}

function indexTypeFor(type: string): string {
	return ENTITY_SECTION_TYPES[type] ? 'entities' : type;
}

function indexEntityType(type: string, row: JsonRecord): string | null {
	if (type !== 'entities') return null;
	const entityType = firstString(row, ['type']);
	return entityType || null;
}

function normalizeSearchVisibility(value: unknown): 'public' | 'player_known' | 'secret' {
	const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (!raw) return 'player_known';
	if (['secret', 'private', 'hidden', 'gm', 'gm_only', 'gm-only', 'confidential'].includes(raw)) return 'secret';
	if (raw === 'public') return 'public';
	return 'player_known';
}

export function canonicalSearchRecordVisibility(row: JsonRecord): 'public' | 'player_known' | 'secret' {
	const metadata = asRecord(row.metadata);
	const value = firstString(row, ['visibility', 'secrecy']) || firstString(metadata, ['visibility', 'secrecy']);
	return normalizeSearchVisibility(value || 'player_known');
}

function payloadIsSecret(payload: JsonRecord): boolean {
	if (typeof payload.visibility === 'string' || typeof payload.secrecy === 'string') {
		return canonicalSearchRecordVisibility(payload) === 'secret';
	}
	const metadata = asRecord(payload.metadata);
	return canonicalSearchRecordVisibility(metadata) === 'secret';
}

export function canonicalSearchRecordIsUsable(type: string, row: JsonRecord): boolean {
	const metadata = asRecord(row.metadata);
	if (metadata.playerDeleted === true) return false;
	const actionType = firstString(metadata, ['actionType', 'action_type']) || firstString(row, ['actionType', 'action_type']);
	const narrativeMode = firstString(metadata, ['narrativeMode', 'narrative_mode']) || firstString(row, ['narrativeMode', 'narrative_mode']);
	const mergedInto = firstString(metadata, ['mergedInto', 'merged_into']) || firstString(row, ['mergedInto', 'merged_into']);
	const status = firstString(row, ['status']).toLowerCase();
	if (metadata.nonCanon === true || metadata.non_canon === true || row.nonCanon === true || row.non_canon === true) return false;
	if (row[PAIRED_CONTROL_RESPONSE_KEY] === true) return false;
	if (actionType.toLowerCase() === 'ooc' || narrativeMode.toLowerCase() === 'ooc') return false;
	if (['transcript', 'memoryNodes'].includes(indexTypeFor(type))
		&& ['content', 'summary', 'title'].some((key) => typeof row[key] === 'string'
			&& (isNarrativeControlInput(row[key] as string) || isNarrativeCommandInput(row[key] as string)))) return false;
	if (mergedInto || status === 'merged') return false;
	return !UNUSABLE_STATUSES[indexTypeFor(type)]?.has(status);
}

function isTranscriptControlRecord(row: JsonRecord): boolean {
	const metadata = asRecord(row.metadata);
	const actionType = firstString(metadata, ['actionType', 'action_type']) || firstString(row, ['actionType', 'action_type']);
	const narrativeMode = firstString(metadata, ['narrativeMode', 'narrative_mode']) || firstString(row, ['narrativeMode', 'narrative_mode']);
	return metadata.nonCanon === true
		|| metadata.non_canon === true
		|| row.nonCanon === true
		|| row.non_canon === true
		|| actionType.toLowerCase() === 'ooc'
		|| narrativeMode.toLowerCase() === 'ooc'
		|| isNarrativeControlInput(firstString(row, ['content']));
}

export function markPairedTranscriptControlResponses(rows: JsonRecord[], parentRows: JsonRecord[]): JsonRecord[] {
	const controlParentIds = new Set(parentRows
		.filter(isTranscriptControlRecord)
		.map((row) => String(row.id ?? ''))
		.filter(Boolean));
	if (controlParentIds.size === 0) return rows;
	return rows.map((row) => String(row.type ?? '') === 'narration'
		&& controlParentIds.has(firstString(row, ['parent_id', 'parentId']))
		? { ...row, [PAIRED_CONTROL_RESPONSE_KEY]: true }
		: row);
}

function semanticResultMatchesType(row: JsonRecord, type?: string | null): boolean {
	if (!type) return true;
	const payload = asRecord(row.payload);
	const indexedRecordType = typeof payload.recordType === 'string' ? payload.recordType : row.recordType;
	if (indexedRecordType !== indexTypeFor(type)) return false;
	const entityType = ENTITY_SECTION_TYPES[type];
	if (!entityType) return true;
	return payload.entityType == null || payload.entityType === entityType;
}

function sectionTypeForSemanticPayload(payload: JsonRecord, requestedType?: string | null): string {
	if (requestedType && WORLD_RECORD_TYPES[requestedType]) return requestedType;
	const recordType = typeof payload.recordType === 'string' ? payload.recordType : '';
	if (recordType === 'entities') {
		const entityType = typeof payload.entityType === 'string' ? payload.entityType : '';
		const section = Object.entries(ENTITY_SECTION_TYPES).find(([, type]) => type === entityType)?.[0];
		return section ?? recordType;
	}
	return recordType;
}


function compactMergedList(...values: unknown[]): string {
	return [...new Set(values.flatMap((value) => asStringArray(value).map((item) => item.trim()).filter(Boolean)))].join('; ');
}

function characterString(state: JsonRecord, metadata: JsonRecord, keys: string[]): string {
	return firstString(state, keys) || firstString(metadata, keys);
}

function relationshipText(value: unknown): string {
	if (typeof value === 'string') return value.trim();
	const relationship = asRecord(value);
	const status = typeof relationship.status === 'string' ? relationship.status.trim() : '';
	const level = typeof relationship.level === 'number' ? `level ${relationship.level}` : '';
	return [status, level].filter(Boolean).join(', ');
}

function characterSearchLines(row: JsonRecord): string[] {
	if (row.type !== 'character') return [];
	const state = asRecord(row.state);
	const metadata = asRecord(row.metadata);
	const stateEventMemory = asRecord(state.eventMemory ?? state.npcEventMemory);
	const metadataEventMemory = asRecord(metadata.eventMemory ?? metadata.npcEventMemory);
	const aliases = compactMergedList(state.aliases, metadata.aliases);
	const factionTags = compactMergedList(
		state.factionTags,
		state.faction_tags,
		metadata.factionTags,
		metadata.faction_tags,
	);
	const memoryDid = compactMergedList(metadataEventMemory.did, stateEventMemory.did);
	const memorySaw = compactMergedList(metadataEventMemory.saw, stateEventMemory.saw);
	const memoryKnew = compactMergedList(metadataEventMemory.knew, stateEventMemory.knew);
	const memoryKnows = compactMergedList(metadataEventMemory.knows, stateEventMemory.knows);
	const pressures = compactMergedList(state.pressures, metadata.pressures);
	const characterStatus = characterString(state, metadata, ['status']);
	const location = characterString(state, metadata, ['currentLocation', 'location']);
	const action = characterString(state, metadata, ['currentAction']);
	const emotion = characterString(state, metadata, ['emotionalState']);
	const relationship = relationshipText(state.relationship) || relationshipText(metadata.relationship);
	const appearance = characterString(state, metadata, ['appearance']);
	const background = characterString(state, metadata, ['background', 'bio']);
	const speechStyle = characterString(state, metadata, ['speechStyle', 'voice']);
	return [
		aliases ? `Aliases: ${aliases}` : '',
		typeof state.present === 'boolean' ? `Presence: ${state.present ? 'present' : 'not visible'}` : '',
		characterStatus ? `Character status: ${characterStatus}` : '',
		location ? `Current location: ${location}` : '',
		action ? `Current action: ${action}` : '',
		emotion ? `Emotional state: ${emotion}` : '',
		relationship ? `Relationship: ${relationship}` : '',
		appearance ? `Appearance: ${appearance}` : '',
		background ? `Background: ${background}` : '',
		compactMergedList(state.goals, metadata.goals) ? `Goals: ${compactMergedList(state.goals, metadata.goals)}` : '',
		speechStyle ? `Speech style: ${speechStyle}` : '',
		pressures ? `Pressures: ${pressures}` : '',
		factionTags ? `Faction tags: ${factionTags}` : '',
		memoryDid ? `Memory did: ${memoryDid}` : '',
		memorySaw ? `Memory saw: ${memorySaw}` : '',
		memoryKnew ? `Memory knew: ${memoryKnew}` : '',
		memoryKnows ? `Memory knows: ${memoryKnows}` : '',
	].filter(Boolean);
}

export function attachEntityAliasesForCanonicalSearch(rows: JsonRecord[], aliases: JsonRecord[]): JsonRecord[] {
	const byEntity = new Map<string, string[]>();
	for (const alias of aliases) {
		const entityId = String(alias.entity_id ?? alias.entityId ?? '');
		const value = typeof alias.alias === 'string' ? alias.alias.trim() : '';
		if (!entityId || !value) continue;
		const list = byEntity.get(entityId) ?? [];
		list.push(value);
		byEntity.set(entityId, list);
	}
	return rows.map((row) => {
		const recordId = String(row.id ?? '');
		const aliasesForEntity = byEntity.get(recordId);
		if (!aliasesForEntity?.length) return row;
		const state = asRecord(row.state);
		return {
			...row,
			state: {
				...state,
				aliases: [...new Set([...asStringArray(state.aliases), ...aliasesForEntity])],
			},
		};
	});
}

export function canonicalSearchRecordText(type: string, row: JsonRecord): string {
	const relationshipLines = type === 'relationships' ? [
		`Source entity: ${String(row.source_entity_id ?? row.sourceEntityId ?? '')}`,
		`Target entity: ${String(row.target_entity_id ?? row.targetEntityId ?? '')}`,
		`Relationship type: ${String(row.type ?? '')}`,
		typeof row.label === 'string' && row.label.trim() ? `Relationship label: ${row.label.trim()}` : '',
		typeof row.strength === 'number' ? `Relationship strength: ${row.strength}` : '',
	] : [];
	const parts = [
		`Record type: ${type}`,
		`Title: ${recordTitle(type, row)}`,
		firstString(row, ['body', 'content', 'summary', 'description', 'scene_outcome', 'goal', 'terms', 'statement', 'details']),
		firstString(row, ['warningType', 'warning_type', 'proposalType', 'proposal_type', 'sourceType', 'source_type', 'targetTable', 'target_table', 'rationale', 'notes']),
		typeof row.status === 'string' ? `Status: ${row.status}` : '',
		typeof row.visibility === 'string' ? `Visibility: ${row.visibility}` : '',
		...relationshipLines,
		...characterSearchLines(row),
		`State: ${JSON.stringify(row.state ?? {})}`,
		`Metadata: ${JSON.stringify(row.metadata ?? {})}`,
	];
	return parts.filter(Boolean).join('\n\n').replace(/\s+\n/g, '\n').trim();
}

export function canonicalSearchEmbeddingText(text: string): string {
	if (text.length <= EMBEDDING_TEXT_LIMIT) return text;
	const marker = '\n\n[truncated for search indexing]';
	return `${text.slice(0, EMBEDDING_TEXT_LIMIT - marker.length).trimEnd()}${marker}`;
}

function sourceRefs(row: JsonRecord) {
	return {
		sourceEntryIds: asStringArray(row.source_entry_ids ?? row.sourceEntryIds),
		sourceEventIds: asStringArray(row.source_event_ids ?? row.sourceEventIds),
		sourcePatchIds: asStringArray(row.source_patch_ids ?? row.sourcePatchIds),
	};
}

function normalizedSearchIndexRecordId(storyId: string, type: string, recordId: string, collection: string): string {
	return `search_${storyId}_${type}_${recordId}_${collection}`.replace(/[^a-zA-Z0-9_:-]+/g, '_');
}

export function canonicalSearchIndexRecordId(storyId: string, type: string, recordId: string, collection: string): string {
	const normalized = normalizedSearchIndexRecordId(storyId, type, recordId, collection);
	if (normalized.length <= SEARCH_INDEX_ID_LIMIT) return normalized;
	const suffix = `_${hashText(normalized).slice(0, SEARCH_INDEX_ID_HASH_LENGTH)}`;
	return `${normalized.slice(0, SEARCH_INDEX_ID_LIMIT - suffix.length)}${suffix}`;
}

function legacySearchIndexRecordId(storyId: string, type: string, recordId: string, collection: string): string {
	return normalizedSearchIndexRecordId(storyId, type, recordId, collection).slice(0, SEARCH_INDEX_ID_LIMIT);
}

export async function ensureCanonicalSearchCollection(_collection: string, _dimensions: number): Promise<boolean> {
	// Index storage is created by the additive SQL migration; there is no
	// per-story remote collection lifecycle to ensure anymore.
	return false;
}

async function retireCanonicalRecord(input: {
	storyId: string;
	type: string;
	recordId: string;
	collection: string;
}): Promise<void> {
	await getDb().delete(searchIndexRecords).where(and(
		eq(searchIndexRecords.storyId, input.storyId),
		eq(searchIndexRecords.recordType, input.type),
		eq(searchIndexRecords.recordId, input.recordId),
		eq(searchIndexRecords.collection, input.collection),
	));
}

type Freshness = { collection: string; model: string; dimensions: number; hashes: Map<string, string> };
async function* loadRows(storyId: string, type: string, recordId?: string | null, freshness?: Freshness): AsyncGenerator<JsonRecord> {
	const spec = WORLD_RECORD_TYPES[type];
	if (!spec) return;
	const requestedRecordId = recordId?.trim() ?? '';
	const filters = [
		sql`${sql.raw(q(spec.storyColumn))} = ${storyId}`,
		...Object.entries(spec.fixedFilters ?? {}).map(([column, value]) => sql`${sql.raw(q(column))} = ${value}`),
	];
	if (requestedRecordId) filters.push(sql`${sql.raw(q(spec.idColumn))} = ${requestedRecordId}`);
	let offset = 0;
	while (true) {
		const rows = await getDb().execute(sql`
			select *
			from ${sql.raw(q(spec.table))}
			where ${sql.join(filters, sql` and `)}
			order by ${sql.raw(q(spec.updatedColumn ?? spec.idColumn))} desc, ${sql.raw(q(spec.idColumn))} desc
			limit ${LOAD_PAGE_SIZE}
			offset ${offset}
		`) as JsonRecord[];
		let page = requestedRecordId
			? rows.filter((row) => String(row[spec.idColumn] ?? row.id ?? '') === requestedRecordId)
			: rows;
		page = await markTranscriptControlPairs(storyId, type, page);
		if (type === 'entities' && page.length > 0) {
			const entityIds = page.map((row) => String(row.id ?? '')).filter(Boolean);
			if (entityIds.length > 0) {
				const aliasRows = await getDb().execute(sql`
					select "entity_id", "alias"
					from "entity_aliases"
					where "story_id" = ${storyId}
						and "entity_id" in (${sql.join(entityIds.map((id) => sql`${id}`), sql`, `)})
				`) as JsonRecord[];
				page = attachEntityAliasesForCanonicalSearch(page, aliasRows);
			}
		}
		if (freshness) {
			freshness.hashes.clear();
			const ids = page.filter(row => row.id && canonicalSearchRecordIsUsable(type, row))
				.map(row => canonicalSearchIndexRecordId(storyId, type, String(row.id), freshness.collection));
			if (ids.length) await loadFreshHashes(ids, freshness);
		}
		for (const row of page) yield row;
		if (requestedRecordId || rows.length < LOAD_PAGE_SIZE) return;
		offset += rows.length;
	}
}

async function markTranscriptControlPairs(storyId: string, type: string, rows: JsonRecord[]): Promise<JsonRecord[]> {
	if (type !== 'transcript' || rows.length === 0) return rows;
	const parentIds = [...new Set(rows
		.filter((row) => String(row.type ?? '') === 'narration')
		.map((row) => firstString(row, ['parent_id', 'parentId']))
		.filter(Boolean))];
	if (parentIds.length === 0) return rows;
	const parentRows = await getDb().execute(sql`
		select *
		from "story_entries"
		where "story_id" = ${storyId}
			and "id" in (${sql.join(parentIds.map((id) => sql`${id}`), sql`, `)})
	`) as JsonRecord[];
	return markPairedTranscriptControlResponses(rows, parentRows);
}

async function liveCanonicalRecordIsUsable(storyId: string, type: string, recordId: string): Promise<boolean> {
	const spec = WORLD_RECORD_TYPES[type];
	if (!spec) return false;
	const filters = [
		sql`${sql.raw(q(spec.storyColumn))} = ${storyId}`,
		sql`${sql.raw(q(spec.idColumn))} = ${recordId}`,
		...Object.entries(spec.fixedFilters ?? {}).map(([column, value]) => sql`${sql.raw(q(column))} = ${value}`),
	];
	const rows = await getDb().execute(sql`
		select *
		from ${sql.raw(q(spec.table))}
		where ${sql.join(filters, sql` and `)}
		limit 1
	`) as JsonRecord[];
	const [row] = await markTranscriptControlPairs(storyId, type, rows);
	return Boolean(row && canonicalSearchRecordIsUsable(type, row));
}

function indexMetadata(row: JsonRecord): JsonRecord {
	return {
		status: row.status ?? null,
		position: row.position ?? null,
		updatedAt: row.updated_at ?? row.updatedAt ?? null,
	};
}

async function upsertIndexRow(input: {
	storyId: string;
	type: string;
	recordId: string;
	collection: string;
	contentHash: string;
	model: string | null;
	status: string;
	error?: string | null;
	title?: string;
	content?: string;
	entityType?: string | null;
	visibility?: string;
	embedding?: number[] | null;
	dimensions?: number;
	sourceEntryIds?: string[];
	sourceEventIds?: string[];
	sourcePatchIds?: string[];
	metadata?: JsonRecord;
}) {
	const now = nowIso();
	const recordId = canonicalSearchIndexRecordId(input.storyId, input.type, input.recordId, input.collection);
	const legacyId = legacySearchIndexRecordId(input.storyId, input.type, input.recordId, input.collection);
	if (legacyId !== recordId) {
		await getDb().delete(searchIndexRecords).where(eq(searchIndexRecords.id, legacyId));
	}
	const metadata = {
		payloadVersion: SEARCH_PAYLOAD_VERSION,
		...(input.dimensions != null ? { dimensions: input.dimensions } : {}),
		...(input.metadata ?? {}),
	};
	const common = {
		contentHash: input.contentHash,
		model: input.model,
		title: input.title ?? '',
		content: input.content ?? '',
		entityType: input.entityType ?? null,
		visibility: input.visibility ?? 'player_known',
		embedding: input.embedding ?? null,
		status: input.status,
		error: input.error ?? null,
		indexedAt: input.status === 'indexed' ? now : null,
		sourceEntryIds: input.sourceEntryIds ?? [],
		sourceEventIds: input.sourceEventIds ?? [],
		sourcePatchIds: input.sourcePatchIds ?? [],
		metadata,
	};
	await getDb().insert(searchIndexRecords).values({
		id: recordId,
		storyId: input.storyId,
		recordType: input.type,
		recordId: input.recordId,
		collection: input.collection,
		...common,
		createdAt: now,
		updatedAt: now,
	}).onConflictDoUpdate({
		target: searchIndexRecords.id,
		set: {
			...common,
			updatedAt: now,
		},
	});
}

async function loadFreshHashes(ids: string[], freshness: Freshness) {
	const markers = await getDb()
		.select({
			id: searchIndexRecords.id,
			contentHash: searchIndexRecords.contentHash,
			model: searchIndexRecords.model,
			status: searchIndexRecords.status,
			metadata: searchIndexRecords.metadata,
			hasEmbedding: sql<boolean>`${searchIndexRecords.embedding} is not null`,
		})
		.from(searchIndexRecords)
		.where(inArray(searchIndexRecords.id, ids)).limit(ids.length);
	for (const marker of markers) {
		const metadata = asRecord(marker.metadata);
		const dimensions = metadata.dimensions;
		if (marker.status === 'indexed' && marker.model === freshness.model && marker.hasEmbedding === true
			&& metadata.payloadVersion === SEARCH_PAYLOAD_VERSION
			&& (dimensions == null || Number(dimensions) === freshness.dimensions)) {
			freshness.hashes.set(marker.id, marker.contentHash);
		}
	}
}

type IndexCanonicalRecordsInput = {
	storyId: string;
	recordTypes?: string[];
	recordId?: string | null;
	recreate?: boolean;
	maxRecords?: number;
};

export async function indexCanonicalRecords(input: IndexCanonicalRecordsInput) {
	const config = memoryEmbeddingConfig();
	const collection = canonicalSearchCollection(input.storyId);
	const selectedTypes = [...new Set((input.recordTypes?.length ? input.recordTypes : INDEXABLE_TYPES)
		.filter((type) => INDEXABLE_TYPES.includes(type)))];
	const recreateWholeCollection = input.recreate === true
		&& !input.recordId
		&& selectedTypes.length === INDEXABLE_TYPES.length;
	return indexCanonicalRecordsUnlocked(
		input,
		config,
		collection,
		selectedTypes,
		recreateWholeCollection,
	);
}

async function indexCanonicalRecordsUnlocked(
	input: IndexCanonicalRecordsInput,
	config: ReturnType<typeof memoryEmbeddingConfig>,
	collection: string,
	selectedTypes: string[],
	recreateWholeCollection: boolean,
) {
	if (!config) {
		let skipped = 0;
		let unchanged = 0;
		let retired = 0;
		// Without embeddings each record only gets a "skipped" marker with its text for the
		// full-text fallback; rewriting thousands of identical markers took about a minute
		// per run, so unchanged ones are left alone.
		const markers = new Map((await getDb().select({ recordType: searchIndexRecords.recordType, recordId: searchIndexRecords.recordId,
			contentHash: searchIndexRecords.contentHash, status: searchIndexRecords.status,
			// Migration 0072 kept pre-Postgres hashes but initialized lexical fields to ''.
			hasContent: sql<boolean>`${searchIndexRecords.content} <> ''` })
			.from(searchIndexRecords)
			.where(and(eq(searchIndexRecords.storyId, input.storyId), eq(searchIndexRecords.collection, collection))))
			.map(marker => [`${marker.recordType}:${marker.recordId}`, marker]));
		for (const type of selectedTypes) {
			let foundTarget = false;
			for await (const row of loadRows(input.storyId, type, input.recordId)) {
				foundTarget = true;
				const recordId = String(row.id ?? '');
				if (!recordId) continue;
				if (!canonicalSearchRecordIsUsable(type, row)) {
					await retireCanonicalRecord({
						storyId: input.storyId,
						type,
						recordId,
						collection,
					});
					retired += 1;
					continue;
				}
				const text = canonicalSearchRecordText(type, row);
				const contentHash = hashText(text);
				const marker = markers.get(`${type}:${recordId}`);
				if (!input.recreate && marker?.status === 'skipped' && marker.hasContent && marker.contentHash === contentHash) {
					unchanged += 1;
					continue;
				}
				const refs = sourceRefs(row);
				await upsertIndexRow({
					storyId: input.storyId,
					type,
					recordId,
					collection,
					contentHash,
					model: null,
					status: 'skipped',
					error: 'Memory embeddings are not configured.',
					title: recordTitle(type, row),
					content: text,
					entityType: indexEntityType(type, row),
					visibility: canonicalSearchRecordVisibility(row),
					embedding: null,
					metadata: indexMetadata(row),
					...refs,
				});
				skipped += 1;
			}
			if (input.recordId && !foundTarget) {
				await retireCanonicalRecord({
					storyId: input.storyId,
					type,
					recordId: input.recordId,
					collection,
				});
				retired += 1;
			}
		}
		return { indexed: 0, skipped, unchanged, retired, collection, reason: 'embeddings_not_configured' };
	}

	if (input.recreate) {
		const markerFilters = [
			eq(searchIndexRecords.storyId, input.storyId),
			eq(searchIndexRecords.collection, collection),
		];
		if (input.recordId) markerFilters.push(eq(searchIndexRecords.recordId, input.recordId));
		if (!recreateWholeCollection) markerFilters.push(inArray(searchIndexRecords.recordType, selectedTypes));
		await getDb().delete(searchIndexRecords).where(and(...markerFilters));
	}
	let indexed = 0;
	let failed = 0;
	let skipped = 0;
	let retired = 0;
	let processed = 0;
	const maxRecords = Math.max(1, Math.trunc(input.maxRecords ?? 40));
	const freshness = input.recreate ? undefined : { collection, model: config.model, dimensions: config.dimensions, hashes: new Map<string, string>() };
	for (const type of selectedTypes) {
		let foundTarget = false;
		for await (const row of loadRows(input.storyId, type, input.recordId, freshness)) {
			foundTarget = true;
			const recordId = String(row.id ?? '');
			if (!recordId) continue;
			if (!canonicalSearchRecordIsUsable(type, row)) {
				await retireCanonicalRecord({
					storyId: input.storyId,
					type,
					recordId,
					collection,
				});
				retired += 1;
				continue;
			}
			const text = canonicalSearchRecordText(type, row);
			const contentHash = hashText(text);
			const refs = sourceRefs(row);
			if (freshness?.hashes.get(canonicalSearchIndexRecordId(input.storyId, type, recordId, collection)) === contentHash) {
				skipped += 1;
				continue;
			}
			if (processed >= maxRecords) {
				return { indexed, failed, skipped, retired, partial: true, collection, model: config.model };
			}
			processed += 1;
			const title = recordTitle(type, row);
			const entityType = indexEntityType(type, row);
			const visibility = canonicalSearchRecordVisibility(row);
			const metadata = indexMetadata(row);
			try {
				const vector = validateMemoryEmbeddingVector(
					// Indexing yields to a turn's query on the local model.
					await embedMemoryText(canonicalSearchEmbeddingText(text), config, undefined, 'background'),
					config.dimensions,
				);
				await upsertIndexRow({
					storyId: input.storyId,
					type,
					recordId,
					collection,
					contentHash,
					model: config.model,
					status: 'indexed',
					title,
					content: text,
					entityType,
					visibility,
					embedding: vector,
					dimensions: config.dimensions,
					metadata,
					...refs,
				});
				indexed += 1;
			} catch (error) {
				await upsertIndexRow({
					storyId: input.storyId,
					type,
					recordId,
					collection,
					contentHash,
					model: config.model,
					status: 'failed',
					error: error instanceof Error ? error.message : String(error),
					title,
					content: text,
					entityType,
					visibility,
					embedding: null,
					dimensions: config.dimensions,
					metadata,
					...refs,
				});
				failed += 1;
			}
		}
		if (input.recordId && !foundTarget) {
			await retireCanonicalRecord({
				storyId: input.storyId,
				type,
				recordId: input.recordId,
				collection,
			});
			retired += 1;
		}
	}
	return { indexed, failed, skipped, retired, partial: false, collection, model: config.model };
}

function indexRowValue(row: JsonRecord, camelKey: string, snakeKey: string): unknown {
	return row[camelKey] ?? row[snakeKey];
}

function indexPayloadFromRow(row: JsonRecord): JsonRecord {
	const existing = asRecord(row.payload);
	if (Object.keys(existing).length > 0) return existing;
	const metadata = asRecord(row.metadata);
	return {
		kind: 'canonical_record',
		storyId: indexRowValue(row, 'storyId', 'story_id') ?? null,
		recordType: indexRowValue(row, 'recordType', 'record_type') ?? '',
		recordId: indexRowValue(row, 'recordId', 'record_id') ?? '',
		title: typeof row.title === 'string' ? row.title : '',
		text: typeof row.content === 'string' ? row.content : typeof row.text === 'string' ? row.text : '',
		visibility: indexRowValue(row, 'visibility', 'visibility') ?? 'player_known',
		sourceEntryIds: asStringArray(indexRowValue(row, 'sourceEntryIds', 'source_entry_ids')),
		sourceEventIds: asStringArray(indexRowValue(row, 'sourceEventIds', 'source_event_ids')),
		sourcePatchIds: asStringArray(indexRowValue(row, 'sourcePatchIds', 'source_patch_ids')),
		status: metadata.status ?? null,
		entityType: indexRowValue(row, 'entityType', 'entity_type') ?? null,
		position: metadata.position ?? null,
		updatedAt: metadata.updatedAt ?? metadata.updated_at ?? null,
	};
}

function indexResultScore(row: JsonRecord): number {
	const direct = row.score;
	if (direct !== undefined && direct !== null && Number.isFinite(Number(direct))) return Number(direct);
	const distance = row.distance ?? row.cosineDistance ?? row.cosine_distance;
	if (distance !== undefined && distance !== null && Number.isFinite(Number(distance))) {
		return Math.max(0, Math.min(1, 1 - Number(distance)));
	}
	return 0;
}

function indexSearchConditions(input: { storyId: string; type?: string | null; includeSecret?: boolean }) {
	const conditions = [sql`story_id = ${input.storyId}`];
	if (input.type) {
		conditions.push(sql`record_type = ${indexTypeFor(input.type)}`);
		const entityType = ENTITY_SECTION_TYPES[input.type];
		if (entityType) conditions.push(sql`entity_type = ${entityType}`);
	}
	if (!input.includeSecret) conditions.push(sql`visibility <> 'secret'`);
	return conditions;
}

async function searchIndexVectors(input: {
	storyId: string;
	type?: string | null;
	includeSecret?: boolean;
	vector: number[];
	limit: number;
	dimensions: number;
}): Promise<JsonRecord[]> {
	const vectorLiteral = `[${input.vector.join(',')}]`;
	const conditions = [
		...indexSearchConditions(input),
		sql`status = 'indexed'`,
		sql`embedding is not null`,
		sql`vector_dims(embedding) = ${input.dimensions}`,
	];
	return await getDb().execute(sql`
		select id, story_id, record_type, record_id, title, content, entity_type, visibility,
			source_entry_ids, source_event_ids, source_patch_ids, metadata, indexed_at, updated_at,
			1 - (embedding <=> ${vectorLiteral}::vector) as score
		from search_index_records
		where ${sql.join(conditions, sql` and `)}
		order by embedding <=> ${vectorLiteral}::vector
		limit ${input.limit}
	`) as JsonRecord[];
}

async function searchIndexFullText(input: {
	storyId: string;
	type?: string | null;
	includeSecret?: boolean;
	query: string;
	limit: number;
}): Promise<JsonRecord[]> {
	const tsQuery = englishTsQuery(input.query, 'plain');
	const conditions = [
		...indexSearchConditions(input),
		sql`search_vector @@ ${tsQuery}`,
	];
	return await getDb().execute(sql`
		select id, story_id, record_type, record_id, title, content, entity_type, visibility,
			source_entry_ids, source_event_ids, source_patch_ids, metadata, indexed_at, updated_at,
			ts_rank_cd(search_vector, ${tsQuery}) as score
		from search_index_records
		where ${sql.join(conditions, sql` and `)}
		order by score desc, indexed_at desc nulls last, id
		limit ${input.limit}
	`) as JsonRecord[];
}

async function validateIndexCandidates(
	rows: JsonRecord[],
	input: { storyId: string; type?: string | null; includeSecret?: boolean },
	source: 'semantic' | 'keyword',
	warnings: string[],
): Promise<JsonRecord[]> {
	const candidates = rows
		.map((row) => {
			const payload = indexPayloadFromRow(row);
			return {
				source,
				score: indexResultScore(row),
				recordType: sectionTypeForSemanticPayload(payload, input.type),
				recordId: payload.recordId,
				title: payload.title,
				payload,
			};
		})
		.filter((row) => typeof row.recordId === 'string' && row.recordId.trim().length > 0)
		.filter((row) => typeof row.recordType === 'string' && Boolean(WORLD_RECORD_TYPES[row.recordType]))
		.filter((row) => semanticResultMatchesType(row, input.type))
		.filter((row) => input.includeSecret || !payloadIsSecret(row.payload));
	const live = await Promise.all(candidates.map((row) => liveCanonicalRecordIsUsable(
		input.storyId,
		String(row.recordType),
		String(row.recordId),
	)));
	const results = candidates.filter((_, index) => live[index]);
	const staleCount = candidates.length - results.length;
	if (staleCount > 0) warnings.push(`Ignored ${staleCount} deleted or stale semantic result${staleCount === 1 ? '' : 's'}.`);
	return results;
}

export async function searchCanonicalWorld(input: {
	storyId: string;
	query: string;
	type?: string | null;
	limit?: number;
	includeSemantic?: boolean;
	includeSecret?: boolean;
}) {
	const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 12)));
	const query = input.query.trim();
	const types = input.type && WORLD_RECORD_TYPES[input.type]
		? [input.type]
		: INDEXABLE_TYPES;
	const keywordResults: JsonRecord[] = [];
	const warnings: string[] = [];
	const keywordPages = await Promise.all(types.map(async (type) => {
		const page = await listWorldRecords(input.storyId, { type, q: query, limit: Math.max(3, Math.ceil(limit / 2)) });
		return {
			type,
			page: { ...page, records: await markTranscriptControlPairs(input.storyId, type, page.records) },
		};
	}));
	const longestKeywordPage = Math.max(0, ...keywordPages.map(({ page }) => page.records.length));
	for (let recordIndex = 0; recordIndex < longestKeywordPage && keywordResults.length < limit; recordIndex += 1) {
		for (const { type, page } of keywordPages) {
			const record = page.records[recordIndex];
			if (!record || !canonicalSearchRecordIsUsable(type, record)) continue;
			if (!input.includeSecret && canonicalSearchRecordVisibility(record) === 'secret') continue;
			keywordResults.push({
				source: 'keyword',
				score: 0.55,
				recordType: type,
				recordId: record.id,
				title: recordTitle(type, record),
				record,
			});
			if (keywordResults.length >= limit) break;
		}
	}

	let semanticResults: JsonRecord[] = [];
	if (query && input.includeSemantic !== false) {
		const config = memoryEmbeddingConfig();
		const semanticCandidateLimit = Math.min(50, Math.max(limit, limit * 3));
		let vectorRows: JsonRecord[] | null = null;
		let vectorError: string | null = null;
		if (config) {
			try {
				const vector = validateMemoryEmbeddingVector(await embedMemoryText(query, config), config.dimensions);
				vectorRows = await searchIndexVectors({
					storyId: input.storyId,
					type: input.type,
					includeSecret: input.includeSecret,
					vector,
					limit: semanticCandidateLimit,
					dimensions: config.dimensions,
				});
			} catch (error) {
				vectorError = error instanceof Error ? error.message : String(error);
			}
		}
		if (!config || vectorRows === null || vectorRows.length === 0) {
			let fallbackError: string | null = null;
			try {
				const textRows = await searchIndexFullText({
					storyId: input.storyId,
					type: input.type,
					includeSecret: input.includeSecret,
					query,
					limit: semanticCandidateLimit,
				});
				semanticResults = await validateIndexCandidates(textRows, input, 'keyword', warnings);
			} catch (error) {
				semanticResults = [];
				fallbackError = error instanceof Error ? error.message : String(error);
			}
			if (vectorError) warnings.push(`Semantic search unavailable: ${vectorError}`);
			else if (!config && fallbackError) warnings.push(`Full-text search unavailable: ${fallbackError}`);
		} else {
			semanticResults = await validateIndexCandidates(vectorRows, input, 'semantic', warnings);
		}
	}

	const byKey = new Map<string, JsonRecord>();
	for (const row of [...semanticResults, ...keywordResults]) {
		const key = `${row.recordType}:${row.recordId}`;
		const existing = byKey.get(key);
		if (!existing || Number(row.score ?? 0) > Number(existing.score ?? 0)) byKey.set(key, row);
	}
	return {
		storyId: input.storyId,
		query,
		warnings,
		results: [...byKey.values()]
			.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
			.slice(0, limit),
	};
}

/**
 * The characters whose records sit closest to a piece of text, by embedding alone: "the old blind maester" finds
 * Maester Aemon, whom no name match would. Measured on The Black Walls and the test game (2026-12-01, bekko 384d):
 * the character a line is about scores 0.37 to 0.53, a line about no one tops out near 0.27, and lines that only
 * share a subject with a record (a candle, a gate) reach 0.33 to 0.38. The scores overlap, so 0.34 is only a floor:
 * the caller decides what a match is worth (sceneFloor.ts `selectFloorCast`).
 * Returns nothing when embeddings are off; a missing index throws, for the caller to treat as no result.
 */
export async function searchRelevantCharacters(input: { storyId: string; query: string; limit?: number; minScore?: number }): Promise<Array<{ id: string; name: string; score: number }>> {
	const query = input.query.trim();
	const config = memoryEmbeddingConfig();
	if (!query || !config) return [];
	const limit = Math.max(1, Math.min(12, Math.trunc(input.limit ?? 6)));
	const minScore = input.minScore ?? 0.34;
	const vector = validateMemoryEmbeddingVector(await embedMemoryText(query, config), config.dimensions);
	const rows = await searchIndexVectors({
		storyId: input.storyId,
		type: 'characters',
		vector,
		limit: limit * 2,
		dimensions: config.dimensions,
	});
	const seen = new Set<string>();
	return rows.flatMap((row) => {
		const payload = indexPayloadFromRow(row);
		const id = payload.recordId;
		const score = indexResultScore(row);
		if (typeof id !== 'string' || !id || seen.has(id) || !(score >= minScore) || payloadIsSecret(payload)) return [];
		seen.add(id);
		return [{ id, name: typeof payload.title === 'string' ? payload.title : '', score }];
	}).slice(0, limit);
}

export async function searchIndexStatus(storyId: string) {
	return getDb()
		.select()
		.from(searchIndexRecords)
		.where(eq(searchIndexRecords.storyId, storyId))
		.orderBy(searchIndexRecords.updatedAt);
}
