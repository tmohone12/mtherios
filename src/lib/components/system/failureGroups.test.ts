import { describe, expect, it } from 'vitest';
import type { SystemFailureClass } from '$lib/services/systemHealth';
import {
	APP_WIDE_TITLE,
	FAILURE_GROUP_LIMIT,
	UNKNOWN_STORY_TITLE,
	causeLabel,
	compressRanges,
	groupFailures,
	jobTypeLabel,
	relativeTime,
	visibleGroups,
} from './failureGroups';

function failure(overrides: Partial<SystemFailureClass> = {}): SystemFailureClass {
	return {
		storyId: 'story_a',
		type: 'extract_turn_state',
		cause: 'provider_output',
		count: 1,
		sourceVersions: [],
		latestUpdatedAt: '2026-10-22T10:00:00.000Z',
		lastError: null,
		retryable: false,
		...overrides,
	};
}

describe('compressRanges', () => {
	it('collapses a consecutive run and counts it', () => {
		const run = Array.from({ length: 9646 - 7077 + 1 }, (_, index) => 7077 + index);
		expect(compressRanges(run)).toBe('7077–9646 (2570)');
		expect(compressRanges([7077, 7078, 7079])).toBe('7077–7079 (3)');
	});

	it('keeps gaps as separate runs', () => {
		expect(compressRanges([1, 2, 3, 7, 9, 10])).toBe('1–3, 7, 9–10 (6)');
	});

	it('shows a single number without a count', () => {
		expect(compressRanges([42])).toBe('42');
	});

	it('sorts unsorted input and ignores duplicates', () => {
		expect(compressRanges([10, 3, 2, 3, 1, 10, 11])).toBe('1–3, 10–11 (5)');
	});

	it('returns an empty string for empty input', () => {
		expect(compressRanges([])).toBe('');
	});

	it('shortens long lists for a summary and can omit the count', () => {
		expect(compressRanges([1, 3, 5, 7, 9], { maxRuns: 2 })).toBe('1, 3, … (5)');
		expect(compressRanges([1, 2, 5], { count: false })).toBe('1–2, 5');
	});
});

describe('causeLabel', () => {
	it.each([
		['configuration', 'Model not configured'],
		['provider_account', 'Provider account out of credit or quota'],
		['provider_output', 'Model returned unusable output'],
		['capacity', 'Request too large for the model'],
		['stale_source', 'Source changed; will be redone'],
		['validation', 'Invalid data'],
		['provider_unavailable', 'Provider unreachable or rate-limited'],
		['unknown', 'Unrecognised error'],
	])('labels %s', (cause, label) => {
		expect(causeLabel(cause)).toBe(label);
	});

	it('labels unrecognised values, including prototype keys', () => {
		expect(causeLabel('something_new')).toBe('Unrecognised error');
		expect(causeLabel('')).toBe('Unrecognised error');
		expect(causeLabel(null)).toBe('Unrecognised error');
		expect(causeLabel('toString')).toBe('Unrecognised error');
	});
});

describe('jobTypeLabel', () => {
	it('reads job types in sentence case', () => {
		expect(jobTypeLabel('extract_turn_state')).toBe('Extract turn state');
		expect(jobTypeLabel('')).toBe('Unknown job');
	});
});

describe('groupFailures', () => {
	const titles = new Map([['story_a', 'Ashfall'], ['story_b', 'Bright Harbour']]);

	it('groups by story title, then orders rows by job type', () => {
		const groups = groupFailures([
			failure({ storyId: 'story_b', type: 'summarize_chapter', count: 2 }),
			failure({ storyId: 'story_a', type: 'world_tick', count: 1 }),
			failure({ storyId: 'story_a', type: 'extract_turn_state', count: 4 }),
			failure({ storyId: 'story_a', type: 'extract_turn_state', cause: 'capacity', count: 1 }),
		], titles);

		expect(groups.map((group) => group.title)).toEqual(['Ashfall', 'Bright Harbour']);
		expect(groups[0].count).toBe(6);
		expect(groups[0].scope).toBe('story');
		expect(groups[0].failures.map((row) => [row.type, row.cause])).toEqual([
			['extract_turn_state', 'provider_output'],
			['extract_turn_state', 'capacity'],
			['world_tick', 'provider_output'],
		]);
	});

	it("names stories missing from the catalog 'Unknown story' and storyless failures 'App-wide', in that order", () => {
		const groups = groupFailures([
			failure({ storyId: null, type: 'wiki_index' }),
			failure({ storyId: 'story_gone' }),
			failure({ storyId: 'story_b' }),
		], { story_b: 'Bright Harbour' });

		expect(groups.map((group) => [group.title, group.scope, group.storyId])).toEqual([
			['Bright Harbour', 'story', 'story_b'],
			[UNKNOWN_STORY_TITLE, 'unknown', 'story_gone'],
			[APP_WIDE_TITLE, 'app', null],
		]);
	});

	it('keeps every group and shows the first five until expanded', () => {
		const many = Array.from({ length: 8 }, (_, index) => failure({ storyId: `story_${index}` }));
		const groups = groupFailures(many, new Map(many.map((row, index) => [row.storyId!, `Story ${index}`])));

		expect(groups).toHaveLength(8);
		const collapsed = visibleGroups(groups, false);
		expect(collapsed.shown).toHaveLength(FAILURE_GROUP_LIMIT);
		expect(collapsed.hidden).toBe(3);
		expect(visibleGroups(groups, true)).toEqual({ shown: groups, hidden: 0 });
		expect(visibleGroups(groups.slice(0, 5), false).hidden).toBe(0);
	});
});

describe('relativeTime', () => {
	const now = Date.parse('2026-10-22T12:00:00.000Z');

	it('reads recent and older times', () => {
		expect(relativeTime('2026-10-22T11:59:40.000Z', now, 'en')).toBe('just now');
		expect(relativeTime('2026-10-22T11:55:00.000Z', now, 'en')).toBe('5 minutes ago');
		expect(relativeTime('2026-10-22T09:00:00.000Z', now, 'en')).toBe('3 hours ago');
		expect(relativeTime('2026-10-21T12:00:00.000Z', now, 'en')).toBe('yesterday');
	});

	it("reads a missing or invalid time as 'unknown'", () => {
		expect(relativeTime('', now, 'en')).toBe('unknown');
		expect(relativeTime('not a date', now, 'en')).toBe('unknown');
	});
});
