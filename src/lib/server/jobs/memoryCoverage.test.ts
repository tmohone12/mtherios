import { describe, expect, it } from 'vitest';
import { gmTurnReceiptSchema } from '$lib/contracts/memory';
import { deriveMemoryCoverage, findMemoryCoverageGaps, type MemoryCoverageEntry, type MemoryCoverageJob } from './memoryCoverage';

function entry(id: string, type: string, position: number, content: string, parentId: string | null = null): MemoryCoverageEntry {
	return { id, type, position, content, parentId, metadata: {} };
}

function job(assistantEntryId: string, playerText: string, narration: string, status: string, createdAt: string): MemoryCoverageJob {
	return { status, createdAt, updatedAt: createdAt, lastError: null, payload: { assistantEntryId, playerText, narration } };
}

function gmReceipt(status: 'skipped' | 'queued' | 'running' | 'succeeded' | 'failed', mode: 'deferred' | 'sync' | 'none' = 'sync') {
	return gmTurnReceiptSchema.parse({
		context: { recentEntries: 0, memoryNodes: 0, wikiChunks: 0, timelineEvents: 0, totalTokens: 0, truncated: false },
		changes: { statePatches: 0, events: 0, memoryNodes: 0 },
		stateExtractionMode: mode,
		stateExtractionStatus: status,
		warningCount: 0,
	});
}

function withReceipt(entryValue: MemoryCoverageEntry, status: 'skipped' | 'queued' | 'running' | 'succeeded' | 'failed', mode: 'deferred' | 'sync' | 'none' = 'sync'): MemoryCoverageEntry {
	return { ...entryValue, metadata: { ...entryValue.metadata, gmTurnReceipt: gmReceipt(status, mode) } };
}

describe('deriveMemoryCoverage', () => {
	it('reports missing sources and keeps later successes from hiding the first gap', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I open the gate.'),
			entry('assistant_1', 'narration', 2, 'The gate groans open.', 'player_1'),
			entry('player_2', 'user_action', 3, 'I step inside.'),
			entry('assistant_2', 'narration', 4, 'Dust rises around your boots.', 'player_2'),
		];
		const coverage = deriveMemoryCoverage(entries, [job('assistant_1', 'I open the gate.', 'The gate groans open.', 'complete', '2026-09-06T00:00:00Z')]);

		expect(coverage).toMatchObject({
			status: 'attention',
			eligibleSources: 2,
			completeSources: 1,
			missingSources: 1,
			lastContiguousPosition: 2,
			oldestUnresolvedPosition: 4,
			oldestUnresolvedReason: 'missing',
			recentUnresolvedSources: 1,
		});
	});

	it('reopens coverage when a completed job no longer matches edited source text', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I open the gate.'),
			entry('assistant_1', 'narration', 2, 'The gate groans open.', 'player_1'),
		];
		const coverage = deriveMemoryCoverage(entries, [job('assistant_1', 'I open the gate.', 'The gate is sealed.', 'complete', '2026-09-06T00:00:00Z')]);

		expect(coverage).toMatchObject({ status: 'attention', outdatedSources: 1, oldestUnresolvedReason: 'outdated' });
	});

	it('distinguishes queued processing from unresolved attention', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'),
		];
		const coverage = deriveMemoryCoverage(entries, [job('assistant_1', 'I wait.', 'The bells ring.', 'retry', '2026-09-06T00:00:00Z')]);

		expect(coverage).toMatchObject({ status: 'updating', waitingSources: 1, failedSources: 0, missingSources: 0 });
	});

	it('returns only missing sources as safe recovery candidates', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'),
			entry('player_2', 'user_action', 3, 'I listen.'),
			entry('assistant_2', 'narration', 4, 'The bell tower answers.', 'player_2'),
		];
		const gaps = findMemoryCoverageGaps(entries, [job('assistant_1', 'I wait.', 'The bells ring.', 'failed', '2026-09-06T00:00:00Z')]);

		expect(gaps.map((gap) => [gap.assistant.id, gap.reason])).toEqual([
			['assistant_1', 'failed'],
			['assistant_2', 'missing'],
		]);
	});

	it('treats a failed job with stale source text as recoverable', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'),
		];
		const gaps = findMemoryCoverageGaps(entries, [job('assistant_1', 'I wait.', 'The bells ring.<turn_memory_update>{}</turn_memory_update>', 'failed', '2026-09-06T00:00:00Z')]);
		expect(gaps.map(gap => gap.reason)).toEqual(['outdated']);
	});

	it('covers a GM-led turn from its stored gmTurnReceipt without a retired extraction job', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I open the gate.'),
			withReceipt(entry('assistant_1', 'narration', 2, 'The gate groans open.', 'player_1'), 'succeeded'),
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({
			status: 'current',
			eligibleSources: 1,
			completeSources: 1,
			missingSources: 0,
			failedSources: 0,
			lastContiguousPosition: 2,
			oldestUnresolvedPosition: null,
			oldestUnresolvedReason: null,
		});
	});

	it('requires the stored gmTurnReceipt shape and leaves metadata lookalikes missing', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I open the gate.'),
			{ ...entry('assistant_1', 'narration', 2, 'The gate groans open.', 'player_1'), metadata: { gmTurnReceipt: { stateExtractionStatus: 'succeeded' } } },
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({
			status: 'attention',
			completeSources: 0,
			missingSources: 1,
			oldestUnresolvedReason: 'missing',
		});
	});

	it('keeps a failed GM-led update unresolved', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I open the gate.'),
			withReceipt(entry('assistant_1', 'narration', 2, 'The gate groans open.', 'player_1'), 'failed'),
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({
			status: 'attention',
			eligibleSources: 1,
			completeSources: 0,
			failedSources: 1,
			oldestUnresolvedPosition: 2,
			oldestUnresolvedReason: 'failed',
		});
	});

	it('distinguishes pending receipt states from completed turns', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			withReceipt(entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'), 'queued', 'deferred'),
			entry('player_2', 'user_action', 3, 'I listen.'),
			withReceipt(entry('assistant_2', 'narration', 4, 'The tower answers.', 'player_2'), 'running', 'deferred'),
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({
			status: 'updating',
			waitingSources: 1,
			runningSources: 1,
			completeSources: 0,
			missingSources: 0,
		});
	});

	it('keeps historical missing and failed evidence visible beside new covered turns', () => {
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'),
			entry('player_2', 'user_action', 3, 'I open the gate.'),
			withReceipt(entry('assistant_2', 'narration', 4, 'The gate groans open.', 'player_2'), 'succeeded'),
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({
			status: 'attention',
			eligibleSources: 2,
			completeSources: 1,
			missingSources: 1,
			oldestUnresolvedPosition: 2,
			oldestUnresolvedReason: 'missing',
		});
		expect(deriveMemoryCoverage(entries, [job('assistant_1', 'I wait.', 'The bells ring.', 'failed', '2026-09-06T00:00:00Z')])).toMatchObject({
			status: 'attention',
			completeSources: 1,
			failedSources: 1,
			missingSources: 0,
			oldestUnresolvedPosition: 2,
			oldestUnresolvedReason: 'failed',
		});
	});

	it('treats a skipped parallel viewpoint receipt as non-blocking but keeps other skipped gaps', () => {
		const parallel = withReceipt(entry('assistant_1', 'narration', 2, 'Elsewhere, a horn sounds.', 'player_1'), 'skipped', 'none');
		parallel.metadata = { ...parallel.metadata, narrativeMode: 'parallel_pov', parallelPov: { pov: 'Mira' } };
		const entries = [
			entry('player_1', 'user_action', 1, 'I wait.'),
			parallel,
		];

		expect(deriveMemoryCoverage(entries, [])).toMatchObject({ status: 'current', completeSources: 1, missingSources: 0 });
		const skippedPrimary = withReceipt(entry('assistant_1', 'narration', 2, 'The bells ring.', 'player_1'), 'skipped', 'none');
		expect(deriveMemoryCoverage([entry('player_1', 'user_action', 1, 'I wait.'), skippedPrimary], [])).toMatchObject({
			status: 'attention', completeSources: 0, missingSources: 1,
		});
	});
});
