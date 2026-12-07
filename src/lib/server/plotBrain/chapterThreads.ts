export type ChapterThreadAction = 'advance' | 'hold' | 'stall' | 'resolve' | 'abandon';

export interface ChapterThreadChange {
	threadId: string;
	action: ChapterThreadAction;
	currentState?: string;
	evidenceEventIds: string[];
	closureReason?: string;
}

export interface ChapterNewThread {
	title: string;
	currentState: string;
	significance: 'minor' | 'moderate' | 'major' | 'critical';
	evidenceEventIds: string[];
}

export interface ChapterThreadDirectives {
	threadChanges: ChapterThreadChange[];
	newThreads: ChapterNewThread[];
}

export interface ChapterCanonicalThread {
	id: string;
	description: string;
	status: string;
	significance: string;
	relatedFactionIds: string[];
	relatedEntityIds: string[];
	sourceEntryIds: string[];
	sourceEventIds: string[];
	sourcePatchIds: string[];
	/** Snapshot revision; a deferred plan only updates a thread still at this revision. */
	serverVersion?: number;
	/** Chapters committed since the thread last moved; see chapterThreadQuietness. */
	quietChapters?: number;
}

export interface ChapterThreadEvent {
	id: string;
	threadIds: string[];
}

export interface ChapterThreadPlan {
	updates: Array<{ threadId: string; values: Record<string, unknown>; expectedServerVersion?: number }>;
	inserts: Array<Record<string, unknown> & { id: string; description: string }>;
	eventUpdates: Array<{ eventId: string; threadIds: string[]; previousThreadIds?: string[] }>;
	openThreadIds: string[];
}

/** A thread no chapter has moved for this many chapters is stalled, and a stalled one left this long
 * again is abandoned: chapters add threads every window but rarely resolve them, so without this the
 * catalog only grew (Silver Tiger, 2026-11-02: 37 threads, 3 automatic closures in 14 chapters). */
export const QUIET_THREAD_CHAPTERS = 3;

/** Chapters committed after each thread last changed (its updatedAt). */
export function chapterThreadQuietness<T extends { updatedAt?: string | null }>(threads: T[], chapterTimes: string[]): Array<T & { quietChapters: number }> {
	const times = chapterTimes.map((time) => Date.parse(time)).filter(Number.isFinite);
	return threads.map((thread) => {
		const moved = Date.parse(thread.updatedAt ?? '');
		return { ...thread, quietChapters: Number.isFinite(moved) ? times.filter((time) => time > moved).length : 0 };
	});
}

const ACTIONS = new Set<ChapterThreadAction>(['advance', 'hold', 'stall', 'resolve', 'abandon']);
const SIGNIFICANCE = new Set<ChapterNewThread['significance']>(['minor', 'moderate', 'major', 'critical']);

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown, limit = 12): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].slice(0, limit);
}

function concise(value: unknown, limit = 600): string {
	if (typeof value !== 'string') return '';
	const clean = value.replace(/\s+/g, ' ').trim();
	return clean.length <= limit ? clean : `${clean.slice(0, limit - 3).trimEnd()}...`;
}

function slug(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'plot';
}

function unique(values: string[]): string[] {
	return [...new Set(values.filter(Boolean))];
}

function threadTitle(description: string): string {
	const firstLine = description.split(/\r?\n/, 1)[0]?.trim() ?? '';
	return (firstLine.match(/^([^:]{1,160}):\s+/)?.[1] ?? firstLine).trim();
}

function normalizedTitle(value: string): string {
	return value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function descriptionWithCurrentState(description: string, currentState: string): string {
	if (!currentState) return description;
	const withoutOldState = description.split(/\r?\n/).filter((line) => !/^Current state:/i.test(line.trim())).join('\n').trim();
	return `${withoutOldState}\nCurrent state: ${currentState}`.trim();
}

export function coerceChapterThreadDirectives(raw: unknown): ChapterThreadDirectives {
	const record = asRecord(raw);
	const threadChanges = (Array.isArray(record.threadChanges) ? record.threadChanges : [])
		.slice(0, 8)
		.map(asRecord)
		.flatMap((change): ChapterThreadChange[] => {
			const threadId = concise(change.threadId, 220);
			const action = change.action;
			if (!threadId || typeof action !== 'string' || !ACTIONS.has(action as ChapterThreadAction)) return [];
			const currentState = concise(change.currentState);
			return [{
				threadId,
				action: action as ChapterThreadAction,
				...(currentState ? { currentState } : {}),
				evidenceEventIds: strings(change.evidenceEventIds),
			}];
		});
	const newThreads = (Array.isArray(record.newThreads) ? record.newThreads : [])
		.slice(0, 3)
		.map(asRecord)
		.flatMap((thread): ChapterNewThread[] => {
			const title = concise(thread.title, 160);
			const currentState = concise(thread.currentState);
			if (!title || !currentState) return [];
			const significance = typeof thread.significance === 'string' && SIGNIFICANCE.has(thread.significance as ChapterNewThread['significance'])
				? thread.significance as ChapterNewThread['significance']
				: 'moderate';
			return [{ title, currentState, significance, evidenceEventIds: strings(thread.evidenceEventIds) }];
		});
	return { threadChanges, newThreads };
}

export function formatChapterThreadCatalog(threads: ChapterCanonicalThread[]): string {
	return JSON.stringify(threads.slice(0, 32).map((thread) => ({
		id: thread.id,
		status: thread.status,
		significance: thread.significance,
		...(thread.quietChapters ? { quietChapters: thread.quietChapters } : {}),
		description: concise(thread.description, 320),
	})));
}

export function chapterThreadMetadata(openThreadIds: string[]): { openThreadIds: string[] } {
	return { openThreadIds: unique(openThreadIds) };
}

export function humanizeChapterOpenThreads(values: string[], threads: Array<Pick<ChapterCanonicalThread, 'id' | 'description'>>): string[] {
	const byId = new Map(threads.map((thread) => [thread.id, thread.description]));
	const seen = new Set<string>();
	const output: string[] = [];
	for (const value of values) {
		const canonical = byId.get(value);
		const text = concise(canonical ? canonical.split(/\r?\n/, 1)[0] : value, 300);
		const key = normalizedTitle(threadTitle(text));
		if (!text || !key || seen.has(key)) continue;
		seen.add(key);
		output.push(text);
		if (output.length >= 8) break;
	}
	return output;
}

export function buildChapterThreadPlan(input: {
	storyId: string;
	chapterId: string;
	existingThreads: ChapterCanonicalThread[];
	events: ChapterThreadEvent[];
	directives: ChapterThreadDirectives;
	sourceEntryIds: string[];
	serverVersion: number;
	now: string;
}): ChapterThreadPlan {
	const existingById = new Map(input.existingThreads.map((thread) => [thread.id, thread]));
	const titleToId = new Map(input.existingThreads.map((thread) => [normalizedTitle(threadTitle(thread.description)), thread.id]));
	const eventById = new Map(input.events.map((event) => [event.id, event]));
	const openIds: string[] = [];
	const closedIds = new Set<string>();
	const updates = new Map<string, Record<string, unknown>>();
	const eventThreadIds = new Map(input.events.map((event) => [event.id, unique(event.threadIds)]));

	const attachEvidence = (threadId: string, evidenceEventIds: string[]) => {
		for (const eventId of evidenceEventIds) {
			const linked = eventThreadIds.get(eventId);
			if (linked) eventThreadIds.set(eventId, unique([...linked, threadId]));
		}
	};
	const planExistingUpdate = (thread: ChapterCanonicalThread, change: ChapterThreadChange) => {
		if (closedIds.has(thread.id)) return;
		const evidenceEventIds = change.evidenceEventIds.filter((eventId) => eventById.has(eventId));
		// A stalled thread is abandoned on the summarizer's word: going quiet has no event to cite.
		if ((change.action === 'resolve' || change.action === 'abandon') && evidenceEventIds.length === 0
			&& !(change.action === 'abandon' && thread.status === 'stalled')) return;
		if ((thread.status === 'closed' || thread.status === 'abandoned')
			&& change.action !== 'resolve'
			&& change.action !== 'abandon') return;
		const prior = updates.get(thread.id);
		const values: Record<string, unknown> = {
			sourceEntryIds: unique([...thread.sourceEntryIds, ...strings(prior?.sourceEntryIds, 500), ...input.sourceEntryIds]),
			sourceEventIds: unique([...thread.sourceEventIds, ...strings(prior?.sourceEventIds, 500), ...evidenceEventIds]),
			serverVersion: input.serverVersion,
			updatedAt: input.now,
		};
		if (change.currentState) values.description = descriptionWithCurrentState(thread.description, change.currentState);
		if (change.action === 'stall') values.status = 'stalled';
		if (change.action === 'advance') values.status = thread.status === 'imminent' ? 'imminent' : 'open';
		if (change.action === 'resolve' || change.action === 'abandon') {
			values.status = 'closed';
			values.closedAt = input.now;
			values.closureReason = change.closureReason ?? `${change.action === 'resolve' ? 'Resolved' : 'Abandoned'} by chapter ${input.chapterId}.`;
			closedIds.add(thread.id);
		} else {
			openIds.push(thread.id);
		}
		updates.set(thread.id, { ...prior, ...values });
		attachEvidence(thread.id, evidenceEventIds);
	};

	for (const event of input.events) {
		for (const threadId of event.threadIds) {
			const thread = existingById.get(threadId);
			if (!thread) continue;
			planExistingUpdate(thread, { threadId, action: 'hold', evidenceEventIds: [event.id] });
		}
	}
	for (const change of input.directives.threadChanges) {
		const thread = existingById.get(change.threadId);
		if (thread) planExistingUpdate(thread, change);
	}
	for (const thread of input.existingThreads) {
		if (updates.has(thread.id) || (thread.quietChapters ?? 0) < QUIET_THREAD_CHAPTERS) continue;
		if (thread.status === 'open') planExistingUpdate(thread, { threadId: thread.id, action: 'stall', evidenceEventIds: [] });
		// Critical threads stay in view however long they wait.
		else if (thread.status === 'stalled' && thread.significance !== 'critical') planExistingUpdate(thread, { threadId: thread.id, action: 'abandon', evidenceEventIds: [],
			closureReason: `Abandoned by chapter ${input.chapterId}: no story movement for ${thread.quietChapters} chapters.` });
	}

	const inserts: ChapterThreadPlan['inserts'] = [];
	const insertedByTitle = new Map<string, number>();
	for (const thread of input.directives.newThreads) {
		const titleKey = normalizedTitle(thread.title);
		if (!titleKey) continue;
		const evidenceEventIds = thread.evidenceEventIds.filter((eventId) => eventById.has(eventId));
		const existingId = titleToId.get(titleKey);
		if (existingId) {
			const existing = existingById.get(existingId);
			if (existing && existing.status !== 'closed' && existing.status !== 'abandoned') planExistingUpdate(existing, {
				threadId: existingId,
				action: 'advance',
				currentState: thread.currentState,
				evidenceEventIds,
			});
			continue;
		}
		const duplicateIndex = insertedByTitle.get(titleKey);
		if (duplicateIndex !== undefined) {
			const existingInsert = inserts[duplicateIndex];
			existingInsert.sourceEventIds = unique([...(existingInsert.sourceEventIds as string[]), ...evidenceEventIds]);
			attachEvidence(existingInsert.id, evidenceEventIds);
			continue;
		}
		const id = `plot_thread_${slug(input.storyId)}_${slug(thread.title)}`;
		const idCollision = existingById.get(id);
		if (idCollision) {
			if (idCollision.status !== 'closed' && idCollision.status !== 'abandoned') planExistingUpdate(idCollision, {
				threadId: id,
				action: 'advance',
				currentState: thread.currentState,
				evidenceEventIds,
			});
			continue;
		}
		insertedByTitle.set(titleKey, inserts.length);
		inserts.push({
			id,
			storyId: input.storyId,
			description: `${thread.title}: ${thread.currentState}`,
			status: 'open',
			significance: thread.significance,
			relatedFactionIds: [],
			relatedEntityIds: [],
			sourceEntryIds: unique(input.sourceEntryIds),
			sourceEventIds: evidenceEventIds,
			sourcePatchIds: [],
			closedAt: null,
			closureReason: null,
			serverVersion: input.serverVersion,
			createdAt: input.now,
			updatedAt: input.now,
		});
		openIds.push(id);
		attachEvidence(id, evidenceEventIds);
	}

	return {
		updates: [...updates].map(([threadId, values]) => {
			const expectedServerVersion = existingById.get(threadId)?.serverVersion;
			return typeof expectedServerVersion === 'number' ? { threadId, values, expectedServerVersion } : { threadId, values };
		}),
		inserts,
		eventUpdates: input.events.flatMap((event) => {
			const threadIds = eventThreadIds.get(event.id) ?? [];
			return threadIds.length === event.threadIds.length && threadIds.every((id, index) => id === event.threadIds[index])
				? []
				: [{ eventId: event.id, threadIds, previousThreadIds: event.threadIds }];
		}),
		openThreadIds: unique(openIds).filter((id) => !closedIds.has(id)),
	};
}

/** What the GameMaster may do to a thread in a turn's update (gmLed.ts `threads`). Stalling is left to chapters. */
export type TurnThreadAction = 'open' | 'advance' | 'resolve' | 'abandon';

export interface TurnThreadChange {
	/** An existing thread's id or exact title, or the title of the thread to open. */
	thread: string;
	action: TurnThreadAction;
	/** Where the thread now stands, in a sentence or two. */
	state?: string | null;
	significance?: ChapterNewThread['significance'] | null;
	/** A verbatim span of the passage; required to resolve or abandon. */
	quote?: string | null;
}

export interface TurnThreadPlan {
	updates: Array<{ threadId: string; values: Record<string, unknown> }>;
	inserts: ChapterThreadPlan['inserts'];
	/** Changes that were not applied, each with the reason, for the turn's warnings. */
	refused: string[];
}

/** New threads one turn may open; a turn that opens more is listing its scene, not the story's open questions. */
export const TURN_NEW_THREAD_LIMIT = 2;

/**
 * The thread writes for one GM-led turn. A thread is found by id or by its title (the words before the first
 * colon); opening one that is already live advances it instead, so a thread the GameMaster was not shown is
 * not duplicated. A thread ends only with a quote the caller found in the passage (`quoteInPassage`): the
 * chapter job asks for an event as proof, and a turn's proof is the passage itself.
 */
export function buildTurnThreadPlan(input: {
	storyId: string;
	existingThreads: ChapterCanonicalThread[];
	changes: TurnThreadChange[];
	quoteInPassage: (quote: string) => boolean;
	sourceEntryId: string;
	sourcePatchIds: string[];
	serverVersion: number;
	now: string;
}): TurnThreadPlan {
	const byId = new Map(input.existingThreads.map((thread) => [thread.id, thread]));
	const byTitle = new Map(input.existingThreads.map((thread) => [normalizedTitle(threadTitle(thread.description)), thread]));
	const isClosed = (thread: ChapterCanonicalThread) => thread.status === 'closed' || thread.status === 'abandoned';
	const updates = new Map<string, Record<string, unknown>>();
	const inserts: TurnThreadPlan['inserts'] = [];
	const refused: string[] = [];
	const touched = new Set<string>();
	for (const change of input.changes) {
		const name = concise(change.thread, 220);
		if (!name) continue;
		const state = concise(change.state);
		const existing = byId.get(name) ?? byTitle.get(normalizedTitle(threadTitle(name))) ?? byId.get(`plot_thread_${slug(input.storyId)}_${slug(name)}`);
		if (!existing) {
			if (change.action !== 'open') { refused.push(`Thread "${name}" was not found, so it could not be ${change.action === 'advance' ? 'advanced' : 'closed'}.`); continue; }
			if (!state) { refused.push(`Thread "${name}" was not opened: it needs a state saying what is unresolved.`); continue; }
			if (inserts.length >= TURN_NEW_THREAD_LIMIT) { refused.push(`Thread "${name}" was not opened: a turn opens at most ${TURN_NEW_THREAD_LIMIT}.`); continue; }
			const id = `plot_thread_${slug(input.storyId)}_${slug(name)}`;
			if (touched.has(id)) continue;
			touched.add(id);
			inserts.push({
				id, storyId: input.storyId, description: `${concise(name, 160)}: ${state}`, status: 'open',
				significance: change.significance && SIGNIFICANCE.has(change.significance) ? change.significance : 'moderate',
				relatedFactionIds: [], relatedEntityIds: [], sourceEntryIds: [input.sourceEntryId], sourceEventIds: [], sourcePatchIds: unique(input.sourcePatchIds),
				closedAt: null, closureReason: null, serverVersion: input.serverVersion, createdAt: input.now, updatedAt: input.now,
			});
			continue;
		}
		if (touched.has(existing.id)) continue;
		if (isClosed(existing)) {
			if (change.action === 'open' || change.action === 'advance') refused.push(`Thread "${threadTitle(existing.description)}" is closed and was left closed.`);
			continue;
		}
		const closing = change.action === 'resolve' || change.action === 'abandon';
		if (closing && !(change.quote && input.quoteInPassage(change.quote))) {
			refused.push(`Thread "${threadTitle(existing.description)}" was not closed: its quote is not a verbatim span of the passage.`);
			continue;
		}
		if (!closing && !state) continue;
		touched.add(existing.id);
		const values: Record<string, unknown> = {
			sourceEntryIds: unique([...existing.sourceEntryIds, input.sourceEntryId]),
			sourcePatchIds: unique([...existing.sourcePatchIds, ...input.sourcePatchIds]),
			serverVersion: input.serverVersion,
			updatedAt: input.now,
		};
		if (state) values.description = descriptionWithCurrentState(existing.description, state);
		if (closing) {
			values.status = 'closed';
			values.closedAt = input.now;
			values.closureReason = `${change.action === 'resolve' ? 'Resolved' : 'Abandoned'} in play${state ? `: ${state}` : '.'}`;
		} else {
			values.status = existing.status === 'imminent' ? 'imminent' : 'open';
		}
		updates.set(existing.id, values);
	}
	return { updates: [...updates].map(([threadId, values]) => ({ threadId, values })), inserts, refused };
}
