import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { storyEntries } from '$lib/server/db/schema';
import {
	continuesParallelPov,
	isOpenParallelPov,
	isParallelPovEntry,
	OPEN_POV_CHARACTER,
	parallelPovHeading,
	parseParallelPovCommand,
	type ParallelPovRequest,
} from '$lib/services/ai/context/parallelPov';
import { asRecord } from '$lib/server/values';
import { effectiveHistoryFlags } from './continuityWindow';
import type { TurnContext } from './context';

export type PovThreadEntry = TurnContext['recentEntries'][number];
type StoredPovEntry = typeof storyEntries.$inferSelect;

/** The bounded reader returns recent beats of one named viewpoint, never a transcript dump. */
export const POV_THREAD_BOUND = 3;
const POV_THREAD_PAGE_SIZE = 200;
const POV_THREAD_MAX_PAGES = 100;
const TITLE_PREFIX = /^(?:ser|lady|lord|prince|princess|king|queen|maester|septon|sir|dame|master|mistress)[\s,]+/iu;

export function normalizePovName(value: string): string {
	return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function povNameKey(value: string): string {
	return normalizePovName(value).replace(TITLE_PREFIX, '').replace(/\s+/g, ' ').trim();
}

/** Compare saved labels and requests without assuming a registry identity. */
export function povNamesMatch(left: string, right: string): boolean {
	const a = povNameKey(left);
	const b = povNameKey(right);
	if (!a || !b) return false;
	if (a === b) return true;
	const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
	return shorter.length >= 2 && longer.startsWith(`${shorter} `);
}

function primaryBranch(branchId: unknown): boolean {
	return branchId == null || branchId === 'main';
}

function disclosureSafe(meta: Record<string, unknown>, depth = 0): boolean {
	if (depth > 8) return false;
	if (meta.private === true || meta.hidden === true || meta.sealed === true || meta.secret === true
		|| meta.revoked === true || meta.mergedInto) return false;
	for (const key of ['visibility', 'secrecy']) {
		const value = meta[key];
		if (value != null && !['public', 'player_known', 'known'].includes(String(value).toLowerCase())) return false;
	}
	if (meta.audienceIds != null || meta.audience_ids != null) return false;
	// A different authored viewpoint marker remains private authority, not POV evidence.
	if (meta.povCharacter || meta.povCharacterId || meta.viewpointId) return false;
	return meta.originalMetadata == null || disclosureSafe(asRecord(meta.originalMetadata), depth + 1);
}

function branchSafe(meta: Record<string, unknown>, depth = 0): boolean {
	if (depth > 8) return false;
	if (!primaryBranch(meta.branchId) || !primaryBranch(meta.branch_id)) return false;
	return meta.originalMetadata == null || branchSafe(asRecord(meta.originalMetadata), depth + 1);
}

function stripPrimaryBranchMarker(meta: Record<string, unknown>, depth = 0): Record<string, unknown> {
	if (depth > 8) return meta;
	const copy = { ...meta };
	if (copy.branchId === 'main' || copy.branchId === '') copy.branchId = null;
	if (copy.branch_id === 'main' || copy.branch_id === '') copy.branch_id = null;
	if (copy.originalMetadata && typeof copy.originalMetadata === 'object' && !Array.isArray(copy.originalMetadata)) {
		copy.originalMetadata = stripPrimaryBranchMarker(copy.originalMetadata as Record<string, unknown>, depth + 1);
	}
	return copy;
}

function withinPosition(at: number | undefined, from: unknown, until: unknown): boolean {
	if (from == null && until == null) return true;
	if (at == null || !Number.isFinite(at)) return false;
	const bound = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
		? Number(value) : NaN;
	const start = from == null ? 0 : bound(from);
	const end = until == null ? Number.MAX_SAFE_INTEGER : bound(until);
	return Number.isSafeInteger(at) && Number.isSafeInteger(start) && Number.isSafeInteger(end)
		&& start >= 0 && start <= at && at < end;
}

function positionSafe(meta: Record<string, unknown>, at: number | undefined, depth = 0): boolean {
	if (depth > 8) return false;
	for (const [from, until] of [['fromPosition', 'untilPosition'], ['validFromPosition', 'validToPosition'],
		['effectiveFromPosition', 'effectiveToPosition']] as const) {
		if (!withinPosition(at, meta[from], meta[until])) return false;
	}
	return meta.originalMetadata == null || positionSafe(asRecord(meta.originalMetadata), at, depth + 1);
}

function rowActive(row: Pick<PovThreadEntry, 'storyId' | 'branchId' | 'metadata'>, turn: number,
	at: number | undefined, storyId?: string): boolean {
	if (storyId != null && row.storyId !== storyId) return false;
	if (!primaryBranch(row.branchId)) return false;
	const meta = asRecord(row.metadata);
	if (!disclosureSafe(meta) || !branchSafe(meta) || !positionSafe(meta, at)) return false;
	return effectiveHistoryFlags(stripPrimaryBranchMarker(meta), turn);
}

function requestFromValue(value: unknown): ParallelPovRequest | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.character !== 'string' || !record.character.trim()) return null;
	const direction = typeof record.direction === 'string' ? record.direction : null;
	return { character: record.character.trim(), direction };
}

function requestFor(row: Pick<PovThreadEntry, 'type' | 'content' | 'metadata'>,
	parent?: Pick<PovThreadEntry, 'type' | 'content' | 'metadata'>): { request: ParallelPovRequest; heading?: string } | null {
	const meta = asRecord(row.metadata);
	const parentMeta = parent ? asRecord(parent.metadata) : {};
	let request = requestFromValue(meta.parallelPov) ?? requestFromValue(parentMeta.parallelPov);
	if (!request && parent && ['user_action', 'player'].includes(parent.type)) {
		request = parseParallelPovCommand(parent.content);
	}
	const parallel = Boolean(request) || isParallelPovEntry(row) || Boolean(parent && isParallelPovEntry(parent));
	if (!parallel) return null;
	if (!request) request = { character: OPEN_POV_CHARACTER, direction: null };
	return { request, heading: parallelPovHeading(row.content) };
}

function chronological(entries: readonly PovThreadEntry[]): PovThreadEntry[] {
	const positions = entries.map(row => Number(row.position));
	const uniquePositions = positions.every(Number.isFinite) && new Set(positions).size === positions.length;
	// Recent entries are already chronological. Sort only when every row has a
	// unique persisted position; synthetic overlapping positions stay appended.
	if (!uniquePositions) return [...entries];
	return entries.map((row, index) => ({ row, index })).sort((left, right) => {
		const lp = Number(left.row.position);
		const rp = Number(right.row.position);
		return lp === rp ? left.index - right.index : lp - rp;
	}).map(item => item.row);
}

function maxPosition(entries: readonly PovThreadEntry[]): number | undefined {
	let max: number | undefined;
	for (const row of entries) {
		const position = Number(row.position);
		if (Number.isFinite(position)) max = max == null ? position : Math.max(max, position);
	}
	return max;
}

type AnalyzedPovItem = { row: PovThreadEntry; labels: string[] };

function analyzePovEntries(entries: readonly PovThreadEntry[]): AnalyzedPovItem[] {
	const ordered = chronological(entries);
	const byId = new Map(ordered.map(row => [row.id, row]));
	const at = maxPosition(ordered);
	const items: AnalyzedPovItem[] = [];
	let previousLabels: string[] = [];
	for (const row of ordered) {
		if (row.type !== 'narration') continue;
		if (!rowActive(row, Number.MAX_SAFE_INTEGER, at)) continue;
		const parent = row.parentId ? byId.get(row.parentId) : undefined;
		if (parent && (parent.type !== 'user_action' || !rowActive(parent, Number.MAX_SAFE_INTEGER, at))) continue;
		const described = requestFor(row, parent);
		if (!described) continue;
		const { request, heading } = described;
		let labels: string[] = [];
		if (!isOpenParallelPov(request)) {
			labels = [request.character];
			if (heading && povNamesMatch(heading, request.character) && povNameKey(heading).length > povNameKey(request.character).length) labels = [heading];
		} else if (continuesParallelPov(request) && heading) {
			if (!previousLabels.length || previousLabels.some(label => povNamesMatch(label, heading))) {
				labels = [...new Set([...previousLabels, heading])];
			} else {
				labels = [heading];
			}
		} else if (heading) {
			labels = [heading];
		} else if (continuesParallelPov(request)) {
			labels = [...previousLabels];
		}
		const uniqueLabels = [...new Set(labels)];
		if (uniqueLabels.length) previousLabels = uniqueLabels;
		items.push({ row, labels: uniqueLabels });
	}
	return items;
}

function matchThreadItems(items: AnalyzedPovItem[], targetLabels: readonly string[]): AnalyzedPovItem[] {
	if (!targetLabels.length) return [];
	const longest = (names: readonly string[]) => names.map(povNameKey).sort((a,b) => b.length - a.length)[0];
	const target = longest(targetLabels);
	const matches = items.filter(item => item.labels.length && povNamesMatch(longest(item.labels), target));
	const expansions = new Set(matches.map(item => longest(item.labels)).filter(name => name.startsWith(target + ' ')));
	return expansions.size > 1 ? [] : matches;
}

function targetLabelsFor(items: AnalyzedPovItem[], pov: NonNullable<TurnContext['scenePov']>): string[] {
	if (!isOpenParallelPov(pov)) return pov.character.trim() ? [pov.character] : [];
	if (!continuesParallelPov(pov)) return [];
	for (let index = items.length - 1; index >= 0; index--) {
		if (items[index].labels.length) return items[index].labels;
	}
	return [];
}

/**
 * Latest preserved beats of one named viewpoint. Only matching narration rows
 * are returned, in chronological order, capped to the last three; primary
 * narration and other viewpoints never enter the thread.
 */
export function selectPovThread(
	entries: TurnContext['recentEntries'],
	pov: NonNullable<TurnContext['scenePov']>,
): TurnContext['recentEntries'] {
	if (!entries?.length || !pov) return [];
	const items = analyzePovEntries(entries);
	const target = targetLabelsFor(items, pov);
	return matchThreadItems(items, target).slice(-POV_THREAD_BOUND).map(item => item.row);
}

/** Internal target labels for the persisted cursor reader. */
export function resolvePovThreadTarget(entries: TurnContext['recentEntries'],
	pov: NonNullable<TurnContext['scenePov']>): string[] {
	if (!isOpenParallelPov(pov)) return pov.character.trim() ? [pov.character] : [];
	if (!continuesParallelPov(pov)) return [];
	return targetLabelsFor(analyzePovEntries(entries), pov);
}

function storedLabels(request: ParallelPovRequest, heading?: string): string[] {
	const labels = new Set<string>();
	if (!isOpenParallelPov(request)) {
		labels.add(request.character);
		if (heading && povNamesMatch(heading, request.character)) labels.add(heading);
	} else if (heading) {
		labels.add(heading);
	}
	return [...labels];
}

/**
 * Read persistent history from story_entries, not a second mutable cursor store.
 * Owns the PostgreSQL predicate and skips retracted, malformed, foreign-branch
 * and foreign-story rows while walking backward from the current tail cursor.
 */
export async function loadPersistedPovThread(input: {
	storyId: string;
	pov: NonNullable<TurnContext['scenePov']>;
	knownEntries: TurnContext['recentEntries'];
	retired: ReadonlySet<string>;
	beforePosition?: number;
	position?: number;
	turn: number;
	limit?: number;
}): Promise<{ rows: StoredPovEntry[]; narrations: StoredPovEntry[] }> {
	const { storyId, pov, knownEntries, retired, turn } = input;
	if (isOpenParallelPov(pov) && !continuesParallelPov(pov)) return { rows: [], narrations: [] };
	const limit = input.limit ?? POV_THREAD_BOUND;
	const db = getDb();
	const position = input.position ?? input.beforePosition;
	const knownById = new Map(knownEntries.map(row => [row.id, row]));
	const matched: Array<{ row: StoredPovEntry; parent?: StoredPovEntry }> = [];
	const seen = new Set<string>();
	let targets = !isOpenParallelPov(pov) ? [pov.character.trim()].filter(Boolean)
		: resolvePovThreadTarget(knownEntries, pov);
	let cursor = input.beforePosition;
	let pages = 0;

	const candidateNarration = sql`(${storyEntries.branchId} is null or ${storyEntries.branchId} = 'main')
		and ${storyEntries.type} = 'narration'
		and (
			${storyEntries.metadata}->>'narrativeMode' = 'parallel_pov'
			or ${storyEntries.metadata}->>'actionType' = 'pov'
			or jsonb_typeof(${storyEntries.metadata}->'parallelPov') = 'object'
			or exists (
				select 1 from story_entries parent
				where parent.id = ${storyEntries.parentId}
					and parent.story_id = ${storyEntries.storyId}
					and (parent.branch_id is null or parent.branch_id = 'main')
					and (
						parent.metadata->>'narrativeMode' = 'parallel_pov'
						or parent.metadata->>'actionType' = 'pov'
						or jsonb_typeof(parent.metadata->'parallelPov') = 'object'
						or parent.content ~* '^[[:space:]]*/pov([[:space:]]|:|$)'
						or parent.content ~* '^[[:space:]]*parallel[[:space:]]+write[[:space:]]+for[[:space:]]+this[[:space:]]+character[[:space:]]*:'
					)
			)
		)`;

	while (matched.length < limit && pages < POV_THREAD_MAX_PAGES) {
		pages++;
		const conditions = [
			eq(storyEntries.storyId, storyId),
			candidateNarration,
			...(cursor != null ? [sql`${storyEntries.position} < ${cursor}`] : []),
		];
		const page = await db.select().from(storyEntries)
			.where(and(...conditions))
			.orderBy(desc(storyEntries.position))
			.limit(POV_THREAD_PAGE_SIZE) as StoredPovEntry[];
		const rows = (Array.isArray(page) ? page : [])
			.filter(row => row && row.storyId === storyId && row.type === 'narration'
				&& primaryBranch(row.branchId) && (cursor == null || Number(row.position) < cursor))
			.sort((left, right) => Number(right.position) - Number(left.position));
		if (!rows.length) break;

		const minPagePosition = rows.reduce((min, row) => {
			const value = Number(row.position);
			return Number.isFinite(value) ? Math.min(min, value) : min;
		}, Infinity);

		const parentIds = [...new Set(rows.map(row => row.parentId)
			.filter((id): id is string => !!id && !knownById.has(id)))];
		const localById = new Map<string, StoredPovEntry>();
		for (const row of knownEntries) localById.set(row.id, row as StoredPovEntry);
		for (const row of rows) localById.set(row.id, row);
		if (parentIds.length) {
			const parents = await db.select().from(storyEntries)
				.where(and(eq(storyEntries.storyId, storyId), inArray(storyEntries.id, parentIds))) as StoredPovEntry[];
			for (const parent of Array.isArray(parents) ? parents : []) {
				if (parent?.id && parent.storyId === storyId && primaryBranch(parent.branchId)) localById.set(parent.id, parent);
			}
		}

		for (const row of rows) {
			if (matched.length >= limit) break;
			if (seen.has(row.id) || retired.has(row.id)) continue;
			if (row.parentId && retired.has(row.parentId)) continue;
			if (!rowActive(row, turn, position, storyId)) continue;
			const parent = row.parentId ? localById.get(row.parentId) : undefined;
			if (row.parentId) {
				if (!parent || parent.storyId !== storyId || !primaryBranch(parent.branchId)
					|| !['user_action', 'player'].includes(parent.type) || !rowActive(parent, turn, position, storyId)
					|| retired.has(parent.id)) continue;
			}
			const described = requestFor(row, parent);
			if (!described) continue;
			const labels = storedLabels(described.request, described.heading);
			if (!labels.length) continue;
			if (isOpenParallelPov(pov)) {
				if (!targets.length) targets = labels;
				if (!labels.some(label => targets.some(target => povNamesMatch(label, target)))) continue;
			} else if (!labels.some(label => targets.some(target => povNamesMatch(label, target)))) continue;
			seen.add(row.id);
			matched.push({ row, parent });
		}

		const minPosition = rows.reduce((min, row) => {
			const value = Number(row.position);
			return Number.isFinite(value) ? Math.min(min, value) : min;
		}, Infinity);
		const nextCursor = Number.isFinite(minPosition) ? minPosition : minPagePosition;
		if (!Number.isFinite(nextCursor)) break;
		if (cursor != null && nextCursor >= cursor) break;
		cursor = nextCursor;
	}

	const raw = new Map<string, StoredPovEntry>();
	for (const { row, parent } of matched) {
		if (parent?.id) raw.set(parent.id, parent);
		raw.set(row.id, row);
	}
	return { rows: [...raw.values()], narrations: matched.map(item => item.row) };
}
