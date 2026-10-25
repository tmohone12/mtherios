/**
 * Failure groups for the System page: the server's job failure classes (/api/app/status
 * jobs.failureClasses, read as-is) grouped by story and then job type, with plain-language causes.
 * Pure; the page supplies story titles keyed by server story id.
 */

import type { SystemFailureClass } from '$lib/services/systemHealth';

/** Groups shown before 'Show N more'. */
export const FAILURE_GROUP_LIMIT = 5;

export const UNKNOWN_STORY_TITLE = 'Unknown story';
export const APP_WIDE_TITLE = 'App-wide';

const CAUSE_LABELS: Record<string, string> = {
	configuration: 'Model not configured',
	provider_account: 'Provider account out of credit or quota',
	provider_output: 'Model returned unusable output',
	capacity: 'Request too large for the model',
	stale_source: 'Source changed; will be redone',
	validation: 'Invalid data',
	provider_unavailable: 'Provider unreachable or rate-limited',
};

/** The plain-language label for a BackendJobFailureCause; anything unrecognised reads 'Unrecognised error'. */
export function causeLabel(cause: string | null | undefined): string {
	return (cause && Object.hasOwn(CAUSE_LABELS, cause) ? CAUSE_LABELS[cause] : undefined) ?? 'Unrecognised error';
}

/** 'extract_turn_state' → 'Extract turn state'. */
export function jobTypeLabel(type: string | null | undefined): string {
	const text = String(type ?? '').replaceAll('_', ' ').trim();
	return text ? text[0].toUpperCase() + text.slice(1) : 'Unknown job';
}

/**
 * Compresses entry numbers into runs: [7077, 7078, …, 9646] → '7077–9646 (231)'.
 * Unsorted input and duplicates are fine; the count is of distinct numbers and is shown when there is
 * more than one. maxRuns keeps a summary short ('1–3, 7, … (40)'); the full list omits it.
 */
export function compressRanges(numbers: readonly number[], options: { maxRuns?: number; count?: boolean } = {}): string {
	const values = [...new Set(numbers.filter((value) => Number.isFinite(value)))].sort((a, b) => a - b);
	if (values.length === 0) return '';
	const runs: string[] = [];
	let start = values[0];
	let previous = values[0];
	for (const value of [...values.slice(1), Number.NaN]) {
		if (value === previous + 1) {
			previous = value;
			continue;
		}
		runs.push(start === previous ? String(start) : `${start}–${previous}`);
		start = value;
		previous = value;
	}
	const limit = options.maxRuns && options.maxRuns > 0 ? options.maxRuns : runs.length;
	const shown = runs.length > limit ? [...runs.slice(0, limit), '…'] : runs;
	const showCount = (options.count ?? true) && values.length > 1;
	return `${shown.join(', ')}${showCount ? ` (${values.length})` : ''}`;
}

export interface FailureGroup {
	/** Stable key: the server story id, or '__app__' for app-wide failures. */
	key: string;
	/** Server story id, or null for app-wide failures. */
	storyId: string | null;
	/** The story title, 'Unknown story' when the id is not in the catalog, or 'App-wide'. */
	title: string;
	scope: 'story' | 'unknown' | 'app';
	/** Total failures in the group. */
	count: number;
	/** One row per failure class, ordered by job type, then cause, then most recent. */
	failures: SystemFailureClass[];
}

type Titles = ReadonlyMap<string, string> | Readonly<Record<string, string>>;

function lookupTitle(titles: Titles, storyId: string): string | null {
	const value = titles instanceof Map ? titles.get(storyId) : (titles as Readonly<Record<string, string>>)[storyId];
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const SCOPE_ORDER: Record<FailureGroup['scope'], number> = { story: 0, unknown: 1, app: 2 };

/**
 * Groups failure classes by story and then job type. Named stories come first in title order, then
 * stories missing from the catalog ('Unknown story'), then failures with no story ('App-wide').
 */
export function groupFailures(classes: readonly SystemFailureClass[], titles: Titles): FailureGroup[] {
	const groups = new Map<string, FailureGroup>();
	for (const failure of classes) {
		const key = failure.storyId ?? '__app__';
		let group = groups.get(key);
		if (!group) {
			const title = failure.storyId ? lookupTitle(titles, failure.storyId) : null;
			group = {
				key,
				storyId: failure.storyId,
				title: failure.storyId ? title ?? UNKNOWN_STORY_TITLE : APP_WIDE_TITLE,
				scope: failure.storyId ? (title ? 'story' : 'unknown') : 'app',
				count: 0,
				failures: [],
			};
			groups.set(key, group);
		}
		group.count += failure.count;
		group.failures.push(failure);
	}
	for (const group of groups.values()) {
		group.failures.sort((a, b) =>
			a.type.localeCompare(b.type)
			|| causeLabel(a.cause).localeCompare(causeLabel(b.cause))
			|| b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
	}
	return [...groups.values()].sort((a, b) =>
		SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]
		|| a.title.localeCompare(b.title)
		|| a.key.localeCompare(b.key));
}

/** The first `limit` groups and how many more there are. */
export function visibleGroups(groups: readonly FailureGroup[], expanded: boolean, limit = FAILURE_GROUP_LIMIT): { shown: FailureGroup[]; hidden: number } {
	if (expanded || groups.length <= limit) return { shown: [...groups], hidden: 0 };
	return { shown: groups.slice(0, limit), hidden: groups.length - limit };
}

const RELATIVE_STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
	['second', 60],
	['minute', 60],
	['hour', 24],
	['day', 7],
	['week', 4.345],
	['month', 12],
	['year', Number.POSITIVE_INFINITY],
];

/** '5 minutes ago', 'yesterday'; an empty or invalid timestamp reads 'unknown'. */
export function relativeTime(iso: string | null | undefined, now = Date.now(), locale?: string): string {
	const time = iso ? Date.parse(iso) : Number.NaN;
	if (!Number.isFinite(time)) return 'unknown';
	let delta = (time - now) / 1000;
	if (Math.abs(delta) < 45) return 'just now';
	const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
	for (const [unit, size] of RELATIVE_STEPS) {
		if (Math.abs(delta) < size) return format.format(Math.round(delta), unit);
		delta /= size;
	}
	return 'unknown';
}
