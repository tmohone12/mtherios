import { describe, expect, it, vi } from 'vitest';
import * as summaryGeneration from './summaryGeneration';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { backendJobManualClaimWhere, backendJobTypes, shouldQueueTurnStoryVaultSync, turnStateExtractionDedupeKey, turnStateSourceFingerprint } from './outbox';
import { selectStoryMemory } from '$lib/services/ai/context/storyMemorySelector';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import {
	backendJobStatusEventData,
	buildDeferredStateExtractionPrompt,
	deferredExtractionAppliedReceipt,
	deferredExtractionTerminalReceiptStatus,
	deferredExtractionSourcePairError,
	deferredExtractionStoryLockSql,
	factionIsOperational,
	buildArcMemoryFields,
	buildSagaMemoryFields,
	buildEventMemoryNodeValues,
	chapterCharacterContextPatch,
	joinChapterCharacterPatches,
	chapterCharacterContextProposalValues,
	chapterCharacterNamesMatch,
	chapterCharacterSummaryContextPatch,
	chapterMemoryEntityIds,
	chapterMemoryInput,
	isNarrativeChapterEvent,
	canonicalArcOpenThreadIds,
	classifyBackendJobFailure,
	chapterCharacterReferenceCandidates,
	refreshChapterCharacterContextProposalValues,
	refreshChapterCharacterReferenceEvidence,
	replaceCharacterContextOperationState,
	isSupersededJobFailure,
	preserveDurableDeferredState,
	projectionFingerprint,
	projectionSourceEntriesMatch,
	projectionSourceEventsMatch,
	stableId,
	renderSagaSummary,
	sagaSourceForArc,
	planSagaRollup,
	SAGA_ROLLUP_ARCS,
	shouldAutoApplyChapterCharacterContext,
	shouldProjectEventToMemory,
	storyVaultFollowupVersion, storyVaultSyncOptions,
	summarizeBackendJobs,
	summarizeChapterMemoryFromInput,
	summarizeMemoryStageFreshness,
} from './processor';

function compiledSql(value: SQL) {
	return new PgDialect().sqlToQuery(value);
}

describe('projection source revalidation', () => {
	it('accepts the loaded source snapshot and rejects changed or missing evidence', () => {
		const entries = [{ id: 'entry_1', position: 1, content: 'The gate opens.', serverVersion: 4 }];
		expect(projectionSourceEntriesMatch(entries, [...entries])).toBe(true);
		expect(projectionSourceEntriesMatch(entries, [{ ...entries[0], content: 'The gate stays closed.' }])).toBe(false);
		expect(projectionSourceEntriesMatch(entries, [])).toBe(false);

		const events = [{ id: 'event_1', status: 'committed', title: 'Gate opened', body: 'The gate opens.', sourceEntryIds: ['entry_1'], serverVersion: 4 }];
		expect(projectionSourceEventsMatch(events, [...events])).toBe(true);
		expect(projectionSourceEventsMatch(events, [{ ...events[0], sourceEntryIds: ['entry_2'] }])).toBe(false);
		expect(projectionSourceEventsMatch(events, [])).toBe(false);
	});
});

describe('recurring NPC candidate evidence', () => {
	it('accumulates chapter sources without replacing edited draft fields or forgetting its first chapter', () => {
		const evidence = refreshChapterCharacterReferenceEvidence({
			proposal: { sourceEntryIds: ['entry_1'], sourceEventIds: ['event_1'], confidence: 0.82, metadata: { chapterId: 'chapter_1', sourceName: 'Mara', sourceDraft: { mode: 'evidence_only', evidence: [{ field: 'bio', quote: 'Reviewed proof.' }] } } },
			sourceEntryIds: ['entry_1', 'entry_9'], sourceEventIds: ['event_9'], chapterId: 'chapter_3', chapterNumber: 3, confidence: 0.72,
		});
		expect(evidence).toEqual({ sourceEntryIds: ['entry_1', 'entry_9'], sourceEventIds: ['event_1', 'event_9'], confidence: 0.82, metadata: { chapterId: 'chapter_1', sourceName: 'Mara', sourceChapterIds: ['chapter_1', 'chapter_3'], latestChapterId: 'chapter_3', latestChapterNumber: 3, sourceDraft: { mode: 'evidence_only', evidence: [{ field: 'bio', quote: 'Reviewed proof.' }] } } });
		expect(evidence).not.toHaveProperty('operations');
		expect(evidence).not.toHaveProperty('status');
	});
});

describe('manual background job claims', () => {
	it('atomically claims only due, unlocked, runnable jobs below their attempt limit', () => {
		const claimedAt = '2026-08-31T21:30:00.000Z';
		const guard = compiledSql(backendJobManualClaimWhere('job_1', claimedAt));

		expect(guard.sql).toContain('"backend_jobs"."id" =');
		expect(guard.sql).toContain('"backend_jobs"."status" in');
		expect(guard.sql).toContain(`->>'execution','') <> 'api'`);
		expect(guard.sql).toContain('"backend_jobs"."run_after" <=');
		expect(guard.sql).toContain('"backend_jobs"."attempt_count" < "backend_jobs"."max_attempts"');
		expect(guard.sql).toContain('"backend_jobs"."locked_at" is null');
		expect(guard.sql).toContain('"backend_jobs"."locked_by" is null');
		expect(guard.params).toEqual(['job_1', 'queued', 'retry', claimedAt]);
	});
});

describe('deferred extraction receipt outcomes', () => {
	it('preserves truthful terminal status for skipped and idempotently completed outcomes', () => {
		expect(deferredExtractionTerminalReceiptStatus({ status: 'skipped_source_invalid' })).toBe('skipped');
		expect(deferredExtractionTerminalReceiptStatus({ status: 'classifier_disabled' })).toBe('skipped');
		expect(deferredExtractionTerminalReceiptStatus({ status: 'no_changes' })).toBe('succeeded');
		expect(deferredExtractionTerminalReceiptStatus({ status: 'already_applied' })).toBe('succeeded');
		expect(deferredExtractionTerminalReceiptStatus({ status: 'applied' })).toBe('succeeded');
	});
});

describe('faction world ticks', () => {
	it('keeps passive lore taxonomy out of the background faction simulator', () => {
		const loreOnly = { goals: [], memberEntityIds: [], territoryIds: [], metadata: { originalState: { type: 'faction' } } } as any;
		expect(factionIsOperational(loreOnly)).toBe(false);
		expect(factionIsOperational({ ...loreOnly, goals: ['protect the river trade'] })).toBe(true);
		expect(factionIsOperational({ ...loreOnly, pressure: 1 })).toBe(true);
		expect(factionIsOperational(loreOnly, true)).toBe(true);
	});

	it('keeps long world-tick ids distinct across turns', () => {
		const longFactionId = `faction_${'dragonstone_lineage_'.repeat(12)}`;
		expect(stableId('event_world_tick', ['story', longFactionId, 'goal', '0', '12']))
			.not.toBe(stableId('event_world_tick', ['story', longFactionId, 'goal', '0', '13']));
	});

	it('fingerprints projection inputs deterministically and changes when source evidence changes', () => {
		const first = projectionFingerprint({ compiler: 'chapter-projection-v1', sourceEntryIds: ['entry_1'], summary: 'A' });
		const same = projectionFingerprint({ compiler: 'chapter-projection-v1', sourceEntryIds: ['entry_1'], summary: 'A' });
		const changed = projectionFingerprint({ compiler: 'chapter-projection-v1', sourceEntryIds: ['entry_1'], summary: 'B' });
		expect(first).toMatch(/^[a-f0-9]{32}$/);
		expect(same).toBe(first);
		expect(changed).not.toBe(first);
	});
});

describe('turn state extraction jobs', () => {
	it('short-circuits stale-lock retries from the transactionally stored apply receipt', () => {
		const receipt = {
			assistantEntryId: 'entry_assistant',
			serverVersion: 42,
			operationCount: 3,
			suppressedTransientState: true,
			noChanges: false,
			eventIds: ['event_offer'],
			patchIds: ['patch_offer'],
			memoryNodeIds: [],
			warnings: ['durable facts preserved'],
			appliedAt: '2026-08-31T22:00:00.000Z',
		};
		const job = {
			payload: { assistantEntryId: 'entry_assistant' },
			metadata: { deferredExtractionApplyReceipt: receipt },
		};

		expect(deferredExtractionAppliedReceipt(job as any)).toEqual(receipt);
		expect(deferredExtractionAppliedReceipt({
			...job,
			payload: { assistantEntryId: 'replacement_entry' },
		} as any)).toBeNull();
	});

	it('does not reuse an apply receipt when a repaired source revision has changed', () => {
		const receipt = {
			assistantEntryId: 'entry_assistant',
			serverVersion: 42,
			operationCount: 1,
			suppressedTransientState: false,
			noChanges: false,
			eventIds: [],
			patchIds: ['patch_1'],
			memoryNodeIds: [],
			warnings: [],
			appliedAt: '2026-08-31T22:00:00.000Z',
			sourceFingerprint: turnStateSourceFingerprint('old action', 'old narration'),
		};

		expect(deferredExtractionAppliedReceipt({
			payload: { assistantEntryId: 'entry_assistant', sourceFingerprint: turnStateSourceFingerprint('new action', 'new narration') },
			metadata: { deferredExtractionApplyReceipt: receipt },
		} as any)).toBeNull();
		expect(deferredExtractionAppliedReceipt({
			payload: { assistantEntryId: 'entry_assistant', sourceFingerprint: receipt.sourceFingerprint },
			metadata: { deferredExtractionApplyReceipt: receipt },
		} as any)).toEqual(receipt);
	});

	it('uses the story-entry advisory lock for the final extraction recheck and apply', () => {
		const lock = compiledSql(deferredExtractionStoryLockSql('story_1'));

		expect(lock.sql).toContain('pg_advisory_xact_lock');
		expect(lock.sql).toContain('hashtextextended');
		expect(lock.params).toEqual(['mtherios:story-entry:story_1']);
	});

	it('exposes a stable background job type and dedupe key', () => {
		expect(backendJobTypes).toContain('extract_turn_state');
		expect(turnStateExtractionDedupeKey({ assistantEntryId: 'entry_assistant' })).toBe('turn-state-entry_assistant');
	});

	it('uses one compact recovery prompt instead of replaying the full schema prompt', () => {
		const responseSchema = {
			type: 'object',
			properties: { update: { type: 'object', properties: { characters: { type: 'array' } } } },
		};
		const first = buildDeferredStateExtractionPrompt({
			playerText: 'I hand Mira the seal.',
			narration: 'Mira accepts it.',
			responseSchema,
			attemptCount: 1,
		});
		const retry = buildDeferredStateExtractionPrompt({
			playerText: 'I hand Mira the seal.',
			narration: 'Mira accepts it.',
			responseSchema,
			attemptCount: 2,
			lastError: 'Classifier returned an empty state extraction response.',
		});

		expect(first.compactRecovery).toBe(false);
		expect(first.prompt).toContain('The server validates the complete schema');
		expect(retry.compactRecovery).toBe(true);
		expect(retry.prompt).toContain('Compact recovery attempt 2.');
		expect(retry.prompt).toContain('empty state extraction response');
		expect(retry.prompt).not.toContain('exact JSON Schema');
		// Both carry the gameplay effects instruction (about 2,400 characters) and the exact shapes (about 950,
		// extractionShape.ts) in addition to identity rules.
		expect(first.prompt.length).toBeLessThan(12_000);
		expect(retry.prompt.length).toBeLessThan(12_000);
		expect(retry.prompt).toContain('Exact shapes');
		expect(retry.prompt).toContain('GAMEPLAY EFFECTS');
		for (const result of [first, retry]) {
			expect(result.prompt).toContain('creation_evidence');
			expect(result.prompt).toContain('faction_evidence');
		}
	});

	it('skips deferred extraction when its exact canonical source pair was deleted, changed, or marked non-canon', () => {
		const input = {
			playerEntryId: 'entry_player',
			assistantEntryId: 'entry_assistant',
			playerText: 'I hand Mira the seal.',
			narration: 'Mira accepts the seal.',
		};
		const entries = [
			{ id: 'entry_player', type: 'user_action', content: input.playerText, parentId: null, metadata: {} },
			{ id: 'entry_assistant', type: 'narration', content: input.narration, parentId: 'entry_player', metadata: {} },
		];

		expect(deferredExtractionSourcePairError({ ...input, entries })).toBeNull();
		expect(deferredExtractionSourcePairError({ ...input, entries: entries.slice(0, 1) })).toBe('source_entries_missing');
		expect(deferredExtractionSourcePairError({
			...input,
			entries: [entries[0], { ...entries[1], content: 'A replacement narration.' }],
		})).toBe('source_entry_content_changed');
		expect(deferredExtractionSourcePairError({
			...input,
			entries: [entries[0], { ...entries[1], metadata: { nonCanon: true } }],
		})).toBe('source_entries_non_canon');
	});

	it('keeps durable old-turn facts but removes transient state after a later canonical turn', () => {
		const agency = worldStateUpdateSchema.parse({ characters: [{ name: 'Mira', currentGoal: 'Old goal', currentPlan: 'Old plan', nextOpportunity: 'Tomorrow', constraint: 'Old constraint', lastIndependentAction: 'Mira asked her cousin for a berth.', independentActionEvidence: 'Mira asked her cousin for a berth.' }] });
		const oldMove = preserveDurableDeferredState(agency).characters[0];
		expect(oldMove).toMatchObject({ lastIndependentAction: 'Mira asked her cousin for a berth.', independentActionEvidence: 'Mira asked her cousin for a berth.' });
		for (const field of ['currentGoal', 'currentPlan', 'nextOpportunity', 'constraint']) expect(oldMove).not.toHaveProperty(field);
		const update = worldStateUpdateSchema.parse({
			characters: [{
				name: 'Mira',
				present: true,
				relationship: 'wary',
				currentLocation: 'Old Hall',
				currentAction: 'Waiting by the old door',
				emotionalState: 'anxious',
				background: 'Keeper of the imperial seal.',
				affinity_delta: 2,
				affinity_reason: 'The player protected her secret.',
				eventMemory: { saw: ['The emperor offered his daughter.'] },
			}],
			locations: [{ name: 'Old Hall', current: true, region: 'Imperial Keep' }],
			items: [{ name: 'Imperial Seal', description: 'Black iron and ruby.', equipped: true, location: 'Old Hall' }],
			time_delta: 'one hour later',
			mood: 'tense',
			player_reputation: 'favored',
			player_ledger: 'owed one audience',
			story_beats: [{ title: 'Dynastic offer', description: 'The emperor offered his daughter.' }],
		});

		const protectedUpdate = preserveDurableDeferredState(update);

		expect(protectedUpdate.characters).toEqual([
			expect.objectContaining({
				name: 'Mira',
				background: 'Keeper of the imperial seal.',
				affinity_delta: 2,
				eventMemory: expect.objectContaining({ saw: ['The emperor offered his daughter.'] }),
			}),
		]);
		expect(protectedUpdate.characters[0]).not.toHaveProperty('present');
		expect(protectedUpdate.characters[0]?.relationship).toBeNull();
		expect(protectedUpdate.characters[0]).not.toHaveProperty('currentLocation');
		expect(protectedUpdate.characters[0]).not.toHaveProperty('currentAction');
		expect(protectedUpdate.characters[0]).not.toHaveProperty('emotionalState');
		expect(protectedUpdate.locations).toEqual([
			expect.objectContaining({ name: 'Old Hall', region: 'Imperial Keep' }),
		]);
		expect(protectedUpdate.locations[0]).not.toHaveProperty('current');
		expect(protectedUpdate.locations[0]).not.toHaveProperty('connections');
		expect(protectedUpdate.items).toEqual([
			expect.objectContaining({ name: 'Imperial Seal', description: 'Black iron and ruby.' }),
		]);
		expect(protectedUpdate.items[0]).not.toHaveProperty('equipped');
		expect(protectedUpdate.items[0]).not.toHaveProperty('location');
		expect(protectedUpdate.time_delta).toBeNull();
		expect(protectedUpdate.player_reputation).toBeNull();
		expect(protectedUpdate.story_beats).toHaveLength(1);
	});

	it('drops a stale character patch that contains only current-scene state', () => {
		const update = worldStateUpdateSchema.parse({
			characters: [{
				name: 'Mira',
				present: true,
				currentAction: 'Waiting in the old scene',
				emotionalState: 'uneasy',
			}],
		});

		expect(preserveDurableDeferredState(update).characters).toEqual([]);
	});

	it('drops stale absolute relationship and faction state instead of regressing newer canon', () => {
		const update = worldStateUpdateSchema.parse({
			relationships: [{
				sourceName: 'Mira',
				targetName: 'Valen',
				type: 'allied-with',
				label: 'old strained alliance',
				strength: 20,
				bidirectional: true,
			}],
			lorebook_entries: [{
				name: 'House Mira',
				type: 'faction',
				description: 'An earlier, now obsolete faction snapshot.',
				faction_goals: [{ description: 'Old campaign goal' }],
				faction_resources: { military: 10, wealth: 20 },
				territory: ['Old Hall'],
			}],
		});

		const protectedUpdate = preserveDurableDeferredState(update);

		expect(protectedUpdate.relationships).toEqual([]);
		expect(protectedUpdate.lorebook_entries).toEqual([]);
	});
});

describe('retired job types', () => {
	it('keeps continuity_audit readable for older rows', () => {
		expect(backendJobTypes).toContain('continuity_audit');
		expect(backendJobTypes).toContain('plan_plot_brain');
	});
});

describe('turn story vault sync cadence', () => {
	it('does not queue generated wiki sync on every turn by default', () => {
		expect(shouldQueueTurnStoryVaultSync(11, 5)).toBe(false);
		expect(shouldQueueTurnStoryVaultSync(12, 5)).toBe(false);
		expect(shouldQueueTurnStoryVaultSync(15, 5)).toBe(true);
	});

	it('can disable automatic turn wiki sync', () => {
		expect(shouldQueueTurnStoryVaultSync(20, 0)).toBe(false);
	});
});

describe('story vault sync catch-up', () => {
	it('preserves dry-run intent across catch-ups without repeating a rebuild', () => {
		const options = { clean: false, index: true, dryRun: true, provider: 'p', model: 'm' };
		const { followup, recreate } = storyVaultSyncOptions({ ...options, recreate: true }, 'source');
		expect(recreate).toBe(true);
		expect(followup).toEqual({ ...options, sourceJobId: 'source' });
		expect(storyVaultSyncOptions(followup, 'next').followup).toEqual({ ...options, sourceJobId: 'next' });
		for (const payload of [{}, { index: 'true' }]) {
			expect(storyVaultSyncOptions(payload, 'legacy')).toMatchObject({
				recreate: false, followup: { clean: true, index: false, dryRun: false, provider: null, model: null },
			});
		}
	});
	it('queues the current backend version when the manifest trails canon', () => {
		expect(storyVaultFollowupVersion({
			serverVersion: 101,
			manifestVersion: 100,
		})).toBe(101);
	});

	it('queues a follow-up when no manifest exists yet', () => {
		expect(storyVaultFollowupVersion({
			serverVersion: 7,
			manifestVersion: null,
		})).toBe(7);
	});

	it('does not queue when the manifest is current or newer', () => {
		expect(storyVaultFollowupVersion({
			serverVersion: 12,
			manifestVersion: 12,
		})).toBeNull();
		expect(storyVaultFollowupVersion({
			serverVersion: 12,
			manifestVersion: 13,
		})).toBeNull();
	});
});

describe('job status summaries', () => {
	const timed = (status: string, stamp: string) => ({ id: stamp, storyId: 's', type: 'summarize_chapter', status,
		attemptCount: 1, maxAttempts: 3, runAfter: stamp, lockedAt: null, lockedBy: null, lastError: null,
		createdAt: stamp, updatedAt: stamp });

	it.each(['2026-12-25T01:00:00Z', 'invalid'])('uses actual completion time over seed %s without changing caller state', stamp => {
		const seed = new Map([['s:summarize_chapter', stamp]]);
		const rows = [timed('failed', '2026-12-25T03:00:00Z'), timed('complete', '2026-12-25 05:00:00+00')];
		const stats = summarizeBackendJobs(rows, seed);
		expect(stats.failed).toBe(0);
		expect(stats.memoryStageFreshness.consolidation).toMatchObject({ status: 'current', latestUpdatedAt: rows[1].updatedAt });
		expect(summarizeMemoryStageFreshness(rows, seed)).toEqual(stats.memoryStageFreshness);
		expect(seed.get('s:summarize_chapter')).toBe(stamp);
		expect(summarizeBackendJobs([rows[0], timed('complete', '2026-12-25 04:00:00+01')], seed).failed).toBe(1);
	});

	it('counts jobs due now but not later today across database and ISO timestamps', () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date('2026-12-25T10:00:00Z'));
			const stats = summarizeBackendJobs([timed('queued', '2026-12-25 23:00:00+00'), timed('retry', '2026-12-25 11:00:00+01'),
				timed('queued', '2026-12-25T09:00:00Z'), timed('retry', '2026-12-25T12:00:00Z')]);
			expect(stats).toMatchObject({ ready: 2, delayed: 2, readyByType: { summarize_chapter: 2 },
				oldestReadyAt: '2026-12-25T09:00:00Z', nextRunAfter: '2026-12-25T12:00:00Z' });
		} finally { vi.useRealTimers(); }
	});

	it('separates checkpoint, consolidation and optional index freshness', () => {
		const base = {
			attemptCount: 1,
			maxAttempts: 3,
			runAfter: '2026-06-05T20:00:00.000Z',
			lockedAt: null,
			lockedBy: null,
			createdAt: '2026-06-05T19:00:00.000Z',
			updatedAt: '2026-06-05T20:00:00.000Z',
		};
		const freshness = summarizeMemoryStageFreshness([
			{ ...base, id: 'checkpoint', storyId: 'story_1', type: 'refresh_scene_checkpoint', status: 'complete', lastError: null },
			{ ...base, id: 'chapter', storyId: 'story_1', type: 'summarize_chapter', status: 'complete', lastError: null },
			{ ...base, id: 'arc', storyId: 'story_1', type: 'rollup_arc', status: 'retry', lastError: 'Projection dependency changed; stale source.' },
			{ ...base, id: 'embed', storyId: 'story_1', type: 'embed_memory_nodes', status: 'failed', lastError: 'Invalid embedding response schema.' },
		]);

		expect(freshness.checkpoint).toMatchObject({ status: 'current', completedCount: 1, activeCount: 0, failedCount: 0 });
		expect(freshness.consolidation).toMatchObject({ status: 'updating', completedCount: 1, activeCount: 1, failedCount: 0 });
		expect(freshness.optionalIndex).toMatchObject({ status: 'attention', completedCount: 0, activeCount: 0, failedCount: 1 });
		expect(summarizeBackendJobs([]).memoryStageFreshness.optionalIndex.status).toBe('unknown');
	});

	it('counts an aggregated row of finished jobs the same as the jobs it stands for', () => {
		const base = { attemptCount: 1, maxAttempts: 3, runAfter: '2026-06-05T20:00:00.000Z', lockedAt: null, lockedBy: null, lastError: null, payload: {}, metadata: {} };
		const job = (id: string, type: string, status: string, updatedAt: string, payload: Record<string, unknown> = {}) =>
			({ ...base, id, storyId: 'story_1', type, status, createdAt: updatedAt, updatedAt, payload });
		const failed = { ...job('failed', 'summarize_chapter', 'failed', '2026-06-05T18:00:00.000Z'), lastError: 'Provider returned HTTP 500.' };
		const individual = [
			job('c1', 'summarize_chapter', 'complete', '2026-06-05T10:00:00.000Z', { sourceVersion: 4 }),
			job('c2', 'summarize_chapter', 'complete', '2026-06-05T12:00:00.000Z', { sourceVersion: 9 }),
			job('c3', 'extract_turn_state', 'complete', '2026-06-05T11:00:00.000Z'),
			job('x1', 'extract_turn_state', 'cancelled', '2026-06-05T09:00:00.000Z'),
			failed,
		];
		const aggregated = [
			{ ...job('finished:a', 'summarize_chapter', 'complete', '2026-06-05T12:00:00.000Z', { sourceVersion: 9 }), count: 2 },
			{ ...job('finished:b', 'extract_turn_state', 'complete', '2026-06-05T11:00:00.000Z'), count: 1 },
			{ ...job('finished:c', 'extract_turn_state', 'cancelled', '2026-06-05T09:00:00.000Z'), count: 1 },
			failed,
		];
		const expected = summarizeBackendJobs(individual);
		expect(summarizeBackendJobs(aggregated)).toEqual(expected);
		expect(expected).toMatchObject({ total: 5, complete: 3, byStatus: { complete: 3, cancelled: 1, failed: 1 }, memoryProcessing: { complete: 1 } });
		// The 18:00 failure is newer than the last completion (12:00), so it stays active and is the stage's newest job.
		expect(expected.memoryStageFreshness.consolidation).toMatchObject({ jobCount: 3, completedCount: 2, failedCount: 1, latestSourceVersion: null });
	});

	it('classifies active failures by story, stage, cause, retryability and source version', () => {
		const base = {
			attemptCount: 3,
			maxAttempts: 3,
			runAfter: '2026-06-05T20:00:00.000Z',
			lockedAt: null,
			lockedBy: null,
			createdAt: '2026-06-05T19:00:00.000Z',
			updatedAt: '2026-06-05T20:00:00.000Z',
		};
		const stats = summarizeBackendJobs([
			{ ...base, id: 'job_balance', storyId: 'story_1', type: 'extract_turn_state', status: 'failed', lastError: 'Server LLM request failed (402): Insufficient Balance', payload: { serverVersion: 42 } },
			{ ...base, id: 'job_schema', storyId: 'story_1', type: 'extract_turn_state', status: 'failed', lastError: 'Classifier returned an invalid state extraction response.', payload: { sourceVersion: 43 } },
			{ ...base, id: 'job_stale', storyId: 'story_2', type: 'summarize_chapter', status: 'retry', lastError: 'Projection dependency changed; stale source.', metadata: { serverVersion: 9 } },
		]);

		expect(classifyBackendJobFailure('Insufficient Balance')).toEqual({ cause: 'provider_account', retryable: false });
		expect(stats.failureClasses).toEqual(expect.arrayContaining([
			expect.objectContaining({ storyId: 'story_1', type: 'extract_turn_state', cause: 'provider_account', count: 1, sourceVersions: [42], retryable: false }),
			expect.objectContaining({ storyId: 'story_1', type: 'extract_turn_state', cause: 'provider_output', count: 1, sourceVersions: [43], retryable: false }),
			expect.objectContaining({ storyId: 'story_2', type: 'summarize_chapter', cause: 'stale_source', count: 1, sourceVersions: [9], retryable: true }),
		]));
		expect(stats.recentFailures).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: 'job_schema', failureCause: 'provider_output', sourceVersion: 43 }),
		]));
	});

	it('treats an older failed job as superseded by a newer complete job in the same story/type family', () => {
		const latestCompletedCreatedAt = new Map([['story_1:sync_story_vault', '2026-06-05T20:00:00.000Z']]);

		expect(isSupersededJobFailure({
			storyId: 'story_1',
			type: 'sync_story_vault',
			status: 'failed',
			createdAt: '2026-06-05T19:00:00.000Z',
		}, latestCompletedCreatedAt)).toBe(true);
	});

	it('does not supersede newer failures or failures from another job family', () => {
		const latestCompletedCreatedAt = new Map([['story_1:sync_story_vault', '2026-06-05T20:00:00.000Z']]);

		expect(isSupersededJobFailure({
			storyId: 'story_1',
			type: 'sync_story_vault',
			status: 'failed',
			createdAt: '2026-06-05 21:00:00.000+00',
		}, latestCompletedCreatedAt)).toBe(false);
		expect(isSupersededJobFailure({
			storyId: 'story_2',
			type: 'sync_story_vault',
			status: 'failed',
			createdAt: '2026-06-05T19:00:00.000Z',
		}, latestCompletedCreatedAt)).toBe(false);
	});

	it('does not let a late replay of an older job hide a newer failed job', () => {
		const rows = [
			{
				id: 'job_old_replayed',
				storyId: 'story_1',
				type: 'extract_turn_state',
				status: 'complete',
				attemptCount: 1,
				maxAttempts: 3,
				runAfter: '2026-06-05T22:00:00.000Z',
				lockedAt: null,
				lockedBy: null,
				lastError: null,
				createdAt: '2026-06-05T18:00:00.000Z',
				updatedAt: '2026-06-05T22:00:00.000Z',
			},
			{
				id: 'job_newer_failed',
				storyId: 'story_1',
				type: 'extract_turn_state',
				status: 'failed',
				attemptCount: 3,
				maxAttempts: 3,
				runAfter: '2026-06-05T20:00:00.000Z',
				lockedAt: null,
				lockedBy: null,
				lastError: 'Old schema response.',
				createdAt: '2026-06-05T20:00:00.000Z',
				updatedAt: '2026-06-05T20:10:00.000Z',
			},
		];

		expect(summarizeBackendJobs(rows).failed).toBe(1);
		expect(summarizeBackendJobs(rows).failedByType).toEqual({ extract_turn_state: 1 });
		expect(summarizeBackendJobs(rows).memoryProcessing).toEqual({ complete: 1, failed: 1, waiting: 0, running: 0 });
	});

	it('keeps failed source-specific memory jobs visible after a later turn succeeds', () => {
		for (const type of ['extract_turn_state', 'create_memory_nodes_from_events', 'embed_memory_nodes']) {
			expect(isSupersededJobFailure({ storyId: 'story_1', type, status: 'failed', createdAt: '2026-06-05T19:00:00.000Z' },
				new Map([[`story_1:${type}`, '2026-06-05T20:00:00.000Z']]))).toBe(false);
		}
	});

	it('does not count superseded failures as active startup failures', () => {
		const rows = [
			{
				id: 'job_old_failed',
				storyId: 'story_1',
				type: 'sync_story_vault',
				status: 'failed',
				attemptCount: 3,
				maxAttempts: 3,
				runAfter: '2026-06-05T19:00:00.000Z',
				lockedAt: null,
				lockedBy: null,
				lastError: 'Missing column before migration.',
				createdAt: '2026-06-05T18:59:00.000Z',
				updatedAt: '2026-06-05T19:00:00.000Z',
			},
			{
				id: 'job_new_complete',
				storyId: 'story_1',
				type: 'sync_story_vault',
				status: 'complete',
				attemptCount: 1,
				maxAttempts: 3,
				runAfter: '2026-06-05T20:00:00.000Z',
				lockedAt: null,
				lockedBy: null,
				lastError: null,
				createdAt: '2026-06-05T20:00:00.000Z',
				updatedAt: '2026-06-05T20:10:00.000Z',
			},
		];

		expect(summarizeBackendJobs(rows).failed).toBe(0);
		expect(summarizeBackendJobs(rows).failedByType).toEqual({});
		expect(summarizeBackendJobs(rows).recentFailures).toEqual([]);
	});

	it('treats a successfully applied Plot Director frame as recovery from an older failed planner job', () => {
		const rows = [{
			id: 'job_old_plot_failure',
			storyId: 'story_1',
			type: 'plan_plot_brain',
			status: 'failed',
			attemptCount: 3,
			maxAttempts: 3,
			runAfter: '2026-06-05T19:00:00.000Z',
			lockedAt: null,
			lockedBy: null,
			lastError: 'Planner timed out.',
			createdAt: '2026-06-05T18:59:00.000Z',
			updatedAt: '2026-06-05T19:00:00.000Z',
		}];

		const recovered = summarizeBackendJobs(rows, new Map([
			['story_1:plan_plot_brain', '2026-06-05T20:00:00.000Z'],
		]));

		expect(recovered.failed).toBe(0);
		expect(recovered.failedByType).toEqual({});
		expect(recovered.recentFailures).toEqual([]);
	});
});

describe('job status stream events', () => {
	it('builds a compact job status payload for the control-surface stream', () => {
		expect(backendJobStatusEventData({
			id: 'job_1',
			storyId: 'story_1',
			type: 'extract_turn_state',
			attemptCount: 2,
			maxAttempts: 3,
		}, 'completed', {
			result: { status: 'applied', patchIds: ['patch_1'] },
		})).toEqual({
			jobId: 'job_1',
			storyId: 'story_1',
			type: 'extract_turn_state',
			status: 'completed',
			attemptCount: 2,
			maxAttempts: 3,
			result: { status: 'applied', patchIds: ['patch_1'] },
		});
	});
});

describe('transcript chapter generation', () => {
	it('sends complete turns and event provenance without extracted event prose', async () => {
		const entries = Array.from({ length: 20 }, (_, index) => [
			{ id: `player-${index}`, storyId: 'story', type: 'user_action', content: `I ask question ${index} and require a conditional answer.`, position: index * 2 + 1, parentId: null, metadata: {} },
			{ id: `answer-${index}`, storyId: 'story', type: 'narration', content: `The envoy answers question ${index}. ${'The negotiations continue. '.repeat(120)} Final condition ${index}: the ship may leave only after payment.`, position: index * 2 + 2, parentId: `player-${index}`, metadata: {} },
		]).flat() as Parameters<typeof chapterMemoryInput>[0];
		const events = [{
			id: 'event-provenance', status: 'committed', type: 'reveal',
			title: 'INVENTED_FUTURE_CORONATION', body: 'Viserys accepted the crown ten chapters later.',
			actorEntityIds: ['wrong-actor'], targetEntityIds: ['wrong-target'], threadIds: ['thread-harbor'],
			sourceEntryIds: ['player-0', 'answer-0'], metadata: {},
		}] as Parameters<typeof chapterMemoryInput>[1];
		const generated = {
			title: 'The envoy sets conditions', narrative: 'The envoy answers each question at the harbor, holding to the same payment condition while the talks draw toward a decision.', endingScene: 'The envoy remains at the harbor.',
			accounts: entries.filter(entry => entry.type === 'narration').map(entry => ({ sourceId: entry.id, summary: `The envoy answered ${entry.id} and required payment.` })),
			characters: [{ name: 'The envoy', entityId: undefined, bullets: ['Required payment before departure.'] }],
			openThreads: ['Payment remains due.'], locations: ['The harbor'], keywords: ['payment', 'payment'],
			threadChanges: [], newThreads: [], model: 'fixture',
		};
		const generate = vi.spyOn(summaryGeneration, 'generateChronologicalMemory').mockResolvedValue(generated);
		try {
			const digest = await summarizeChapterMemoryFromInput(chapterMemoryInput(entries, events, [], []), entries);
			expect(generate).toHaveBeenCalledTimes(1);
			const request = generate.mock.calls[0][0];
			expect(request.sources.map(source => source.id)).toEqual(generated.accounts.map(account => account.sourceId));
			for (let index = 0; index < 20; index++) {
				expect(request.sources[index].text).toContain(entries[index * 2].content);
				expect(request.sources[index].text).toContain(entries[index * 2 + 1].content);
			}
			expect(JSON.parse(request.evidence!.split('\n')[0])).toEqual({
				eventId: 'event-provenance', sourceEntryIds: ['player-0', 'answer-0'], threadIds: ['thread-harbor'],
			});
			expect(JSON.stringify(request)).not.toMatch(/INVENTED_FUTURE_CORONATION|Viserys|wrong-actor|wrong-target/);
			expect(digest.keywords).toEqual(['payment']);
			expect(digest.keyCharacters).toEqual(['The envoy']);
			expect(digest.plotThreads).toEqual(['Payment remains due.']);
			expect(JSON.stringify(digest)).not.toMatch(/INVENTED_FUTURE_CORONATION|Viserys/);
		} finally {
			generate.mockRestore();
		}
	});

	it('includes campaign topic versions in extraction and recovery and preserves source-versioned durable deltas', () => {
		const fact = { key: 'yin_betrothal', kind: 'current' as const, statement: 'The Yin betrothal was annulled.', evidence: 'The Yin betrothal was annulled.', sourceEntryId: 'entry_20', sourcePosition: 20 };
		for (const attemptCount of [1, 2]) {
			const result = buildDeferredStateExtractionPrompt({ playerText: 'Continue.', narration: fact.statement, responseSchema: {}, attemptCount, campaignMetadata: { campaignState: [fact] } });
			expect(result.prompt).toContain('"expected_source_entry_id":"entry_20"');
		}
		const delta = { ...fact, expected_source_entry_id: 'entry_20' };
		const update = worldStateUpdateSchema.parse({ campaign_state: [delta] });
		expect(preserveDurableDeferredState(update).campaign_state).toEqual(update.campaign_state);
	});
});

it('accepts committed chapter events and excludes cancelled and non-canon events', () => {
	const events = [
		{ id: 'event_safe', status: 'committed', type: 'scheme', title: 'Unloading continues', body: 'Cargo continues ashore.', sourceEntryIds: ['narration_safe_2'], metadata: {}, actorEntityIds: [], targetEntityIds: [], threadIds: [] },
		{ id: 'event_cancelled', status: 'cancelled', type: 'reveal', title: 'Asshai\'s Hunger Revealed', body: 'Invented pressure.', sourceEntryIds: ['narration_ooc'], metadata: {}, actorEntityIds: [], targetEntityIds: [], threadIds: [] },
		{ id: 'event_ooc', status: 'committed', type: 'scheme', title: 'Water tithe', body: 'Invented pressure.', sourceEntryIds: ['narration_ooc'], metadata: { nonCanon: true, actionType: 'ooc' }, actorEntityIds: [], targetEntityIds: [], threadIds: [] },
	] as any[];
	expect(isNarrativeChapterEvent(events[0])).toBe(true);
	expect(isNarrativeChapterEvent(events[1])).toBe(false);
	expect(isNarrativeChapterEvent(events[2])).toBe(false);
});

function legacyChapterSummary(sentinel: string): string {
	return `[CHECKPOINT = Chapter checkpoint covering transcript positions 91-93.]

[SOURCE COVERAGE =
- Transcript positions 91-93.
- 3 entries covered.
- 1 source event records.
]

[CURRENT SCENE = positions 91-93 | time unknown | location unknown | weather unknown, temp C unknown]

[RECENT STORY STATE =
- Xanda tests Aurion with courtly dinner politics - Xanda tests Aurion with courtly dinner politics.
- Aurion reaches Yin under heat, incense, silk, trade-gold, and foreign perfume.
- Xanda draws him into dinner politics at the Copper Court.
- ${sentinel}
- Time passed in this chapter: not established.
]

[CHARACTER STATE =
Aurion [pc_aurion]:
- relationship_shift: Xanda tests Aurion with courtly dinner politics - Xanda tests Aurion with courtly dinner politics.

Xanda [npc_xanda]:
- relationship_shift: Xanda tests Aurion with courtly dinner politics - Xanda tests Aurion with courtly dinner politics.
]

[ACTIVE THREADS =
- relationship_shift: Xanda tests Aurion with courtly dinner politics - Xanda tests Aurion with courtly dinner politics.
]

[TONE TO CONTINUE = Continue from the established scene pressure, character choices, and unresolved consequences.]`;
}

it('shares value helpers with turns without changing filtering or numeric fallback', async () => {
	const jobs = await import('./processor');
	const turns = await import('../turn/turnValues');
	expect(jobs.asStringArray(['', ' x ', 2, null])).toEqual(['', ' x ']);
	expect(jobs.asNumber(Infinity, 7)).toBe(7);
	expect(jobs.asRecord([])).toEqual({});
	for (const key of ['asRecord', 'asNumber', 'asStringArray', 'nowIso'] as const) {
		expect(jobs[key]).toBe(turns[key]);
	}
});

describe('deterministic arc summaries', () => {
	it('filters chapter thread history against the canonical end-of-arc status', () => {
		expect(canonicalArcOpenThreadIds([
			{ metadata: { openThreadIds: ['thread_crown'] }, openThreads: ['The Crown'] },
			{ metadata: { openThreadIds: ['thread_crown', 'thread_debt'] }, openThreads: ['The Crown', 'The Debt'] },
		] as any[], [
			{ id: 'thread_crown', status: 'closed' },
			{ id: 'thread_debt', status: 'open' },
		])).toEqual(['thread_debt']);
	});

	it('rolls only full uncovered arc batches into bounded saga memory', () => {
		const arcs = Array.from({ length: 11 }, (_, index) => ({ id: `arc_${index + 1}` }));
		const { batches, uncoveredCount } = planSagaRollup(arcs, [{ arcIds: ['arc_1', 'arc_2', 'arc_3', 'arc_4', 'arc_5'] }], 5);
		expect(uncoveredCount).toBe(6);
		expect(batches.map((batch) => batch.map((arc) => arc.id))).toEqual([
			['arc_6', 'arc_7', 'arc_8', 'arc_9', 'arc_10'],
		]);
		// Two arcs (about twenty chapters) per saga: twelve arcs make six sagas.
		expect(SAGA_ROLLUP_ARCS).toBe(2);
		expect(planSagaRollup(arcs, [{ arcIds: ['arc_1', 'arc_2'] }]).batches).toHaveLength(4);
	});

	it('gives the saga writer each arc in full with its chapter range, and stores the saga as sections', () => {
		const arc = { id: 'arc_3', number: 3, title: 'The Doom', summary: `Arc overview:\n${'Aegon walks out of Valyria. '.repeat(400)}tail sentinel`, chapterIds: [],
			sourceEventIds: [], openThreadIds: [], metadata: { startChapterNumber: 21, endChapterNumber: 30 } } as any;
		expect(sagaSourceForArc(arc)).toEqual({ id: 'arc_3', label: 'Arc 3: The Doom (chapters 21-30)', text: arc.summary });
		const text = renderSagaSummary({ period: '296-297 AC', sections: [{ heading: 'Apotheosis', text: 'Aegon emerged from the Between.' }, { heading: 'Love and Law', text: 'The betrothal collapsed.' }],
			consequence: 'Aegon was remade.', continuity: ['The red egg is not one of the three.'], openThreads: ["The second blade's debt."] });
		expect(text).toBe([
			'Period: 296-297 AC',
			'Apotheosis\nAegon emerged from the Between.',
			'Love and Law\nThe betrothal collapsed.',
			'Saga consequence: Aegon was remade.',
			'Continuity:\n- The red egg is not one of the three.',
			"Open threads:\n- The second blade's debt.",
		].join('\n\n'));
	});

	it('keeps saga fields source-derived and preserves lingering thread evidence', () => {
		const arcs = [{
			id: 'arc_1', number: 1, title: 'The Gate', summary: 'The gate opened.', chapterIds: ['chapter_1'],
			sourceEventIds: ['event_1'], openThreadIds: ['thread_1'], metadata: {
				keyFactionShifts: ['The Watch mobilized.'], majorPowerChanges: ['The gate changed hands.'],
				unresolvedThreads: ['The debt remains.'], emotionalProgression: 'tense', trackedEntityIds: ['mara'],
			},
		}] as any;
		const fields = buildSagaMemoryFields(arcs);
		expect(fields).not.toHaveProperty('lingeringThreads');
		expect(fields).toMatchObject({ keyFactionShifts: ['The Watch mobilized.'], majorPowerChanges: ['The gate changed hands.'], trackedEntityIds: ['mara'], overallTone: 'tense' });
	});

	it('derives the editable arc fields from covered chapter memory', () => {
		const chapterSummary = legacyChapterSummary('Arc-field sentinel: Xanda may become ally, lover, rival, threat, or all of them.');

		const fields = buildArcMemoryFields([{
			id: 'chapter_yin',
			storyId: 'story_balaerys',
			number: 7,
			title: 'Dinner in Yin',
			sceneOutcome: chapterSummary,
			irreversibleChanges: ['Aurion accepts the danger of Xanda dinner politics'],
			promisesDebtsOaths: [],
			openThreads: ['thread_xanda_dinner'],
			metadata: { emotionalTone: 'courtly danger, flirtation, and exile ache' },
		}] as any[]);

		expect(fields.keyPlotPoints.join('\n')).toContain('Chapter 7 (Dinner in Yin):');
		expect(fields.keyPlotPoints.join('\n')).toContain('Arc-field sentinel: Xanda may become ally');
		expect(fields.characterArcs).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: 'Aurion' }),
			expect.objectContaining({ name: 'Xanda' }),
		]));
		expect(fields.unresolvedThreads).toEqual(expect.arrayContaining([
			'thread_xanda_dinner',
			'Xanda tests Aurion with courtly dinner politics',
		]));
		expect(fields.emotionalProgression).toBe('courtly danger, flirtation, and exile ache');
	});

	it('preserves full arc source fields instead of clipping away ending facts', () => {
		const chapterSummary = [
			'[CHECKPOINT = Chapter checkpoint covering transcript positions 1-40.]',
			'[RECENT STORY STATE =',
			`- Arc-rollup opening fact survives. ${'raw checkpoint wall '.repeat(1000)} Arc-rollup tail sentinel.`,
			']',
			'[CHARACTER STATE =',
			`Aurion [pc_aurion]:\n- ${'heavy character detail '.repeat(200)} character tail sentinel.`,
			']',
			'[ACTIVE THREADS =',
			`- thread opening ${'thread filler '.repeat(200)} thread tail sentinel`,
			']',
		].join('\n');

		const fields = buildArcMemoryFields([{
			id: 'chapter_yin',
			storyId: 'story_balaerys',
			number: 7,
			title: 'Dinner in Yin',
			sceneOutcome: chapterSummary,
			irreversibleChanges: [],
			promisesDebtsOaths: [],
			openThreads: [],
			metadata: {},
		}] as any[]);
		expect(fields.keyPlotPoints.join(' ')).toContain('Arc-rollup opening fact survives.');
		expect(fields.characterArcs[0]?.development).toContain('character tail sentinel');
		expect(fields.unresolvedThreads.join(' ')).toContain('thread tail sentinel');
		expect(fields.keyPlotPoints.join(' ')).toContain('Arc-rollup tail sentinel');
	});

	it('carries structured chapter knowledge and relationship reasons into sourced arc memory without prose duplication', () => {
		const chapter = {
			id: 'chapter_secret', number: 1, title: 'The crossing', sceneOutcome: 'The party crossed the river.',
			irreversibleChanges: [], promisesDebtsOaths: [], openThreads: [], metadata: {},
			npcKnowledgeChanges: [{ npc: 'Maera', learned: 'The silver key opens the chapel crypt only after sunset.' }],
			relationshipChanges: ['Maera trusts Aurion because he rescued her daughter at the bridge.'],
			sourceEntryIds: ['entry_key', 'entry_rescue'], sourceEventIds: ['event_rescue'],
		};
		const fields = buildArcMemoryFields([chapter]);
		expect(fields.characterArcs).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: 'Maera', development: expect.stringContaining('The silver key opens the chapel crypt only after sunset.'), sourceChapterIds: ['chapter_secret'], sourceEntryIds: ['entry_key', 'entry_rescue'], sourceEventIds: ['event_rescue'] }),
			expect.objectContaining({ name: 'Relationships', development: expect.stringContaining('Maera trusts Aurion because he rescued her daughter at the bridge.') }),
		]));
	});

	it('keeps recent structured knowledge ahead of old portrayal and preserves chronological attribution', () => {
		const chapters = Array.from({ length: 6 }, (_, index) => ({
			id: `chapter_${index + 1}`, number: index + 1, title: '', sceneOutcome: '[CHARACTER STATE =\nMaera:\n- She wore silver robes.\n]',
			irreversibleChanges: [], promisesDebtsOaths: [], openThreads: [], metadata: {},
			npcKnowledgeChanges: [{ npc: 'Maera', knows: index === 5 ? 'The old report was false: the envoy is alive in the abbey.' : `Earlier report ${index + 1}.` }],
			relationshipChanges: [], sourceEntryIds: [`entry_${index + 1}`], sourceEventIds: [],
		}));
		const memory = buildArcMemoryFields(chapters).characterArcs.find((item) => item.name === 'Maera')!;
		expect(memory.development).toMatch(/^Chapter 6: learned The old report was false: the envoy is alive in the abbey\./);
		expect(memory.development).not.toContain('Earlier report 1.');
		expect(memory.development).not.toContain('silver robes');
		expect(memory.sourceChapterIds).toEqual(['chapter_6', 'chapter_5', 'chapter_4', 'chapter_3']);
	});

	it('carries canonical chapter character tags into arc rollups', () => {
		const firstChapterEntityIds = chapterMemoryEntityIds({
			eventEntityIds: ['npc_event_actor'],
			keyCharacters: ['Kiba Yuuto', 'Red Dragon Emperor'],
			canonicalCharacters: [
				{ id: 'npc_kiba', name: 'Yuuto Kiba', state: {}, metadata: {} },
				{ id: 'npc_issei', name: 'Issei Hyoudou', state: { aliases: ['Red Dragon Emperor'] }, metadata: {} },
				{ id: 'npc_rias', name: 'Rias Gremory', state: {}, metadata: {} },
			] as any[],
		});
		const fields = buildArcMemoryFields([
			{
				number: 1,
				title: 'First',
				sceneOutcome: 'Kiba keeps watch.',
				irreversibleChanges: [],
				promisesDebtsOaths: [],
				openThreads: [],
				metadata: { trackedEntityIds: firstChapterEntityIds },
			},
			{
				number: 2,
				title: 'Second',
				sceneOutcome: 'Rias takes command.',
				irreversibleChanges: [],
				promisesDebtsOaths: [],
				openThreads: [],
				metadata: { trackedEntityIds: ['npc_rias', 'npc_kiba'] },
			},
		] as any[]);

		expect(firstChapterEntityIds).toEqual(['npc_event_actor', 'npc_kiba', 'npc_issei']);
		expect(fields.trackedEntityIds).toEqual(['npc_event_actor', 'npc_kiba', 'npc_issei', 'npc_rias']);
	});

	it('selects story memory using current and legacy character metadata', () => {
		const selected = selectStoryMemory([
			{ id: 'chapter_legacy', number: 1, title: 'First', sceneOutcome: 'Old consequence.', metadata: { legacyCharacters: ['Akeno Himejima'] } },
			{ id: 'chapter_current', number: 2, title: 'Second', sceneOutcome: 'New consequence.', metadata: { characters: ['Rias Gremory'] } },
		], [
			{ id: 'arc_tracked', number: 1, title: 'First Arc', summary: 'Long consequence.', metadata: { trackedEntityIds: ['npc_kiba'] } },
		], {
			query: 'Akeno Himejima Rias Gremory npc_kiba',
			recentCount: 0,
			relevantCount: 3,
			resurfacedCount: 0,
			tokenBudget: 800,
		});

		expect(selected.selectedIds).toEqual(expect.arrayContaining([
			'chapter:chapter_legacy',
			'chapter:chapter_current',
			'arc:arc_tracked',
		]));
	});
});

describe('event memory projection hygiene', () => {
	it('does not project deleted transcript correction events into durable memory', () => {
		expect(shouldProjectEventToMemory({
			type: 'correction',
			title: 'Transcript context removed',
			body: 'Player deleted a poisoned context message.',
		} as any)).toBe(false);
		expect(shouldProjectEventToMemory({
			type: 'promise',
			title: 'Gate promise',
			body: 'Arlan promised to open the postern gate.',
		} as any)).toBe(true);
	});

	it('projects timeline events with factions, temporal metadata, and memory-impact importance', () => {
		let impactReads = 0;
		const values = buildEventMemoryNodeValues({
			id: 'event_secret_pact',
			storyId: 'story_balaerys',
			type: 'agreement',
			status: 'scheduled',
			title: 'A secret pact ripens',
			body: 'The harbor families will reveal their pact when the moon turns.',
			actorEntityIds: ['npc_xanda'],
			targetEntityIds: ['npc_aurion'],
			locationId: 'loc_harbor',
			locationIds: ['loc_harbor'],
			factionIds: ['faction_copper_court'],
			threadIds: ['thread_harbor_pact'],
			visibility: 'secret',
			createdTurn: 11,
			occurredTurn: null,
			scheduledTurn: 14,
			worldTime: 'Third night of the moon',
			get memoryImpact() {
				impactReads++;
				return {
					importance: 0.97,
					emotionalValence: -0.35,
					emotions: ['dread', 'anticipation'],
					durability: 'long_term',
					requiresReflection: true,
				};
			},
			sourceEntryIds: ['entry_11'],
			sourcePatchIds: ['patch_11'],
			metadata: { source: 'timeline_test' },
			serverVersion: 22,
			createdAt: '2026-06-28T10:00:00.000Z',
			updatedAt: '2026-06-28T10:05:00.000Z',
		} as any, {
			jobId: 'job_memory_projection',
			updatedAt: '2026-06-28T10:10:00.000Z',
		});

		expect(impactReads).toBe(1);
		expect(values).toMatchObject({
			id: 'mem_event_event_secret_pact',
			storyId: 'story_balaerys',
			type: 'plot_ledger',
			keywords: ['agreement', 'scheduled', 'long_term', 'requires_reflection'],
			entityIds: ['npc_xanda', 'npc_aurion'],
			factionIds: ['faction_copper_court'],
			threadIds: ['thread_harbor_pact'],
			locationId: 'loc_harbor',
			importance: 0.97,
			sourceEntryIds: ['entry_11'],
			sourceEventIds: ['event_secret_pact'],
			sourcePatchIds: ['patch_11'],
			serverVersion: 22,
			createdAt: '2026-06-28T10:00:00.000Z',
			updatedAt: '2026-06-28T10:10:00.000Z',
		});
		expect(values.metadata).toMatchObject({
			sourceType: 'event_projection',
			jobId: 'job_memory_projection',
			memoryKind: 'prospective',
			status: 'scheduled',
			validFromTurn: 11,
			occurredTurn: null,
			scheduledTurn: 14,
			worldTime: 'Third night of the moon',
			emotionalValence: -0.35,
			emotions: ['dread', 'anticipation'],
			durability: 'long_term',
			requiresReflection: true,
		});
	});
});

describe('chapter character reference candidates', () => {
	it('counts and cites only visible committed evidence, including during recurring-name recovery', () => {
		const digest = { title: 'Arrival', summary: 'Mira arrives.', keywords: [], keyCharacters: ['Mira'], keyLocations: [], plotThreads: [], emotionalTone: 'quiet', source: 'llm' as const };
		const visible = { id: 'public', title: 'Mira arrives', status: 'committed', visibility: 'player_known', metadata: {} };
		const hidden = [{ visibility: 'secret' }, { status: 'scheduled' }, { metadata: { non_canon: true } }, { metadata: { nonCanon: true } }, { metadata: { superseded: true } }]
			.map((flags, i) => ({ ...visible, ...flags, id: `excluded_${i}` }));
		const events = [visible, ...hidden];
		expect(chapterCharacterReferenceCandidates({ digest, events })).toEqual([]);
		expect(chapterCharacterReferenceCandidates({ digest, events, recurringNames: ['Mira'] })).toMatchObject([{ sourceEventIds: ['public'] }]);
		expect(chapterCharacterReferenceCandidates({ digest, events: [...events, { ...visible, id: 'second' }] })).toMatchObject([{ sourceEventIds: ['public', 'second'] }]);
	});

	it('keeps important unresolved chapter characters and skips duplicates or one-off mentions', () => {
		const candidates = chapterCharacterReferenceCandidates({
			digest: {
				title: 'Xanda tests Aurion',
				summary: 'Aurion dines with Xanda while the boy-guide fades back into the Copper Court.',
				keywords: [],
				keyCharacters: ['Aurion', 'Xanda', 'Boy-guide', 'Consort', 'Dancer', 'Jogos Nhai warrior', 'the fire-wyrm', 'Vermillion Zhen Lian'],
				keyLocations: [],
				plotThreads: [],
				emotionalTone: 'courtly danger',
				source: 'llm',
			},
			events: [
				{
					id: 'event_1',
					title: 'Xanda invites Aurion to dinner',
					body: 'The invitation pulls Aurion into Xanda’s orbit.',
				},
				{
					id: 'event_2',
					title: 'Xanda tests Aurion with honeyed locusts',
					body: 'Xanda laughs when Aurion eats despite the warning.',
				},
				{
					id: 'event_3',
					title: 'Boy-guide haggles with the innkeep',
					body: 'The boy-guide runs ahead through the Copper Court.',
				},
				{
					id: 'event_4',
					title: 'Consort rumor spreads',
					body: 'The court calls Aurion the Consort, and the Consort title echoes through the hall.',
				},
				{
					id: 'event_5',
					title: 'Consort title repeated',
					body: 'The Consort is only a title attached to Aurion, not a separate person.',
				},
				{
					id: 'event_6',
					title: 'Dancer crosses the room',
					body: 'The dancer and the Dancer are role labels in the court scene.',
				},
				{
					id: 'event_7',
					title: 'Jogos Nhai warrior threatens the gate',
					body: 'The Jogos Nhai warrior remains an unnamed role, not a durable NPC.',
				},
				{
					id: 'event_8',
					title: 'The fire-wyrm is named',
					body: 'The fire-wyrm is a beast label, not a person in this chapter.',
				},
			],
			existingNames: ['Aurion', 'Vermillion Zhen Lian'],
		});

		expect(candidates.map((candidate) => candidate.name)).toEqual(['Xanda']);
		expect(candidates[0].sourceEventIds).toEqual(['event_1', 'event_2']);
	});
});

describe('chapter character context patches', () => {
	it('applies automatic character continuity on every completed chapter', () => {
		expect(shouldAutoApplyChapterCharacterContext(0)).toBe(false);
		expect(shouldAutoApplyChapterCharacterContext(1)).toBe(true);
		expect(shouldAutoApplyChapterCharacterContext(2)).toBe(true);
		expect(shouldAutoApplyChapterCharacterContext(3)).toBe(true);
		expect(shouldAutoApplyChapterCharacterContext(4)).toBe(true);
	});

	it('replaces only the audited character state operation before batch apply', () => {
		const operations = replaceCharacterContextOperationState([
			{ op: 'replace', path: '/characters/npc_xanda/state', value: { currentAction: 'old' } },
			{ op: 'review', path: '/unrelated', value: { keep: true } },
		], {
			currentAction: 'kept deterministic action',
			currentDisposition: 'new durable disposition',
		});

		expect(operations).toEqual([
			{
				op: 'replace',
				path: '/characters/npc_xanda/state',
				value: {
					currentAction: 'kept deterministic action',
					currentDisposition: 'new durable disposition',
				},
			},
			{ op: 'review', path: '/unrelated', value: { keep: true } },
		]);
	});

	it('never turns a whole-turn narration into a character memory, and leads with the chapter line', () => {
		const digest = { title: 'The Chain', summary: '', keywords: [], keyCharacters: ['Xanda'], keyLocations: [], plotThreads: [], emotionalTone: 'tense', source: 'llm' as const };
		const turn = { id: 'event_turn', type: 'scene_transition', title: 'Turn resolved', body: 'You did not take the council chamber after all. The runners went out at the sixth bell.', actorEntityIds: ['npc_xanda'], targetEntityIds: [] };
		const named = { id: 'event_named', type: 'agreement', title: 'Xanda takes the harbour seat', body: 'She was given the seal of the yards.', actorEntityIds: ['npc_xanda'], targetEntityIds: [] };
		expect(chapterCharacterContextPatch({ entityId: 'npc_xanda', currentState: {}, digest, events: [turn] as any[] })).toBeNull();
		const events = chapterCharacterContextPatch({ entityId: 'npc_xanda', currentState: {}, digest, events: [turn, named] as any[] });
		expect(events?.did).toEqual(['agreement: Xanda takes the harbour seat - She was given the seal of the yards.']);
		const line = { state: { eventMemory: { did: ['Chapter 4: - Took the harbour seat.'] } }, sourceEventIds: ['event_turn'], did: ['Chapter 4: - Took the harbour seat.'], saw: [] };
		expect(joinChapterCharacterPatches(line, events)?.did).toEqual(['Chapter 4: - Took the harbour seat.', 'agreement: Xanda takes the harbour seat - She was given the seal of the yards.']);
		expect(joinChapterCharacterPatches(line, null)).toBe(line);
		expect(joinChapterCharacterPatches(null, null)).toBeNull();
	});

	it('adds chapter history without replaying old location, action, or sheet state', () => {
		const patch = chapterCharacterContextPatch({
			entityId: 'npc_xanda',
			currentState: {
				relationship: 'testing Aurion',
				currentLocation: 'New camp',
				currentAction: 'Resting',
				playerSheet: { hitPoints: { current: 3, max: 10 } },
				eventMemory: { saw: ['Xanda watched Aurion enter the Copper Court.'] },
			},
			digest: {
				title: 'Dinner in Yin',
				summary: 'Xanda tests Aurion with dinner politics.',
				keywords: [],
				keyCharacters: ['Xanda', 'Aurion'],
				keyLocations: ['The Copper Court'],
				plotThreads: [],
				emotionalTone: 'courtly danger',
				source: 'llm',
			},
			events: [
				{
					id: 'event_1',
					type: 'relationship_shift',
					title: 'Xanda tests Aurion with honeyed locusts',
					body: 'Xanda laughs when Aurion eats despite the warning.',
					actorEntityIds: ['npc_xanda'],
					targetEntityIds: ['pc_aurion'],
				},
			] as any[],
		});

		expect(patch?.sourceEventIds).toEqual(['event_1']);
		expect(patch?.state).toEqual({
			eventMemory: {
				saw: [],
				did: ['relationship_shift: Xanda tests Aurion with honeyed locusts - Xanda laughs when Aurion eats despite the warning.'],
			},
		});
	});

	it('falls back to chapter character summaries when extracted events lack entity ids', () => {
		expect(chapterCharacterNamesMatch('Yuuto Kiba', 'Kiba Yuuto')).toBe(true);
		expect(chapterCharacterNamesMatch('Kaelion', 'Kaelion Primoris')).toBe(true);
		const patch = chapterCharacterSummaryContextPatch({
			entityName: 'Yuuto Kiba',
			currentState: { currentLocation: 'New camp', isPresent: false, eventMemory: { did: ['Chapter 18: guarded the church perimeter.'] } },
			digest: {
				title: 'The Rescue',
				summary: [
					'[CHARACTER STATE =',
					'Kiba Yuuto [unknown_entity]: Fought in the rescue with a holy sword and kept watch over Kaelion.',
					'Rias Gremory [unknown_entity]: Led the rescue against orders.',
					']',
				].join('\n'),
				keywords: [],
				keyCharacters: ['Kiba Yuuto', 'Rias Gremory'],
				keyLocations: [],
				plotThreads: [],
				emotionalTone: 'aftermath',
				source: 'llm',
			},
			chapterNumber: 19,
			events: [{ id: 'event_unlinked', actorEntityIds: [], targetEntityIds: [] }] as any[],
		});

		expect(patch).toMatchObject({
			sourceEventIds: ['event_unlinked'],
			state: {
				eventMemory: {
					did: [
						'Chapter 19: Fought in the rescue with a holy sword and kept watch over Kaelion.',
					],
				},
			},
		});
		expect(patch?.state).not.toHaveProperty('currentLocation');
		expect(patch?.state).not.toHaveProperty('isPresent');
	});

	it('builds a reusable review proposal payload for chapter character refreshes', () => {
		const values = chapterCharacterContextProposalValues({
			storyId: 'story_balaerys',
			entityId: 'npc_xanda',
			entityName: 'Xanda',
			chapterId: 'chapter_7',
			chapterNumber: 7,
			chapterTitle: 'Dinner in Yin',
			patch: {
				state: {
					currentAction: 'testing Aurion at dinner',
					eventMemory: { did: ['tested Aurion at dinner'] },
				},
				sourceEventIds: ['event_dinner'],
				did: ['tested Aurion at dinner'],
				saw: [],
			},
			sourceEntryIds: ['entry_91', 'entry_92'],
			serverVersion: 12,
			now: '2026-06-18T12:00:00.000Z',
		});

		expect(values).toMatchObject({
			id: 'proposal_chapter_character_context_story_balaerys_chapter_7_npc_xanda',
			proposalType: 'character_context_update',
			targetRecordId: 'npc_xanda',
			operations: [{
				op: 'replace',
				path: '/characters/npc_xanda/state',
				value: {
					currentAction: 'testing Aurion at dinner',
					eventMemory: { did: ['tested Aurion at dinner'] },
				},
			}],
			reason: 'Xanda appears in chapter 7: Dinner in Yin.',
			sourceEntryIds: ['entry_91', 'entry_92'],
			sourceEventIds: ['event_dinner'],
			metadata: {
				sourceType: 'chapter_character_context',
				characterName: 'Xanda',
				chapterId: 'chapter_7',
				chapterNumber: 7,
			},
		});
	});

	it('refreshes pending chapter character context proposals instead of losing newer evidence', () => {
		const values = chapterCharacterContextProposalValues({
			storyId: 'story_balaerys',
			entityId: 'npc_xanda',
			entityName: 'Xanda',
			chapterId: 'chapter_8',
			chapterNumber: 8,
			chapterTitle: 'After the Dinner',
			patch: {
				state: {
					currentAction: 'pressing Aurion after dinner',
					eventMemory: { did: ['pressed Aurion after dinner'] },
				},
				sourceEventIds: ['event_new'],
				did: ['pressing Aurion after dinner'],
				saw: [],
			},
			sourceEntryIds: ['entry_new'],
			serverVersion: 13,
			now: '2026-06-18T13:00:00.000Z',
		});

		const refreshed = refreshChapterCharacterContextProposalValues({
			operations: [{
				op: 'replace',
				path: '/characters/npc_xanda/state',
				value: {
					currentAction: 'testing Aurion at dinner',
					eventMemory: { did: ['tested Aurion at dinner'] },
				},
			}],
			sourceEntryIds: ['entry_old'],
			sourceEventIds: ['event_old'],
			metadata: { firstChapterId: 'chapter_7', chapterId: 'chapter_7' },
		}, values);

		expect(refreshed).toMatchObject({
			operations: [{
				op: 'replace',
				path: '/characters/npc_xanda/state',
				value: {
					currentAction: 'pressing Aurion after dinner',
					eventMemory: {
						did: ['tested Aurion at dinner', 'pressed Aurion after dinner'],
						saw: [],
						knew: [],
					},
				},
			}],
			sourceEntryIds: ['entry_old', 'entry_new'],
			sourceEventIds: ['event_old', 'event_new'],
			metadata: {
				firstChapterId: 'chapter_7',
				chapterId: 'chapter_8',
				chapterNumber: 8,
				refreshedFromChapterId: 'chapter_8',
				refreshedFromChapterNumber: 8,
			},
			serverVersion: 13,
			updatedAt: '2026-06-18T13:00:00.000Z',
		});
	});
});
