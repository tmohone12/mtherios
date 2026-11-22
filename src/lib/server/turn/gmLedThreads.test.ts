import { describe, expect, it } from 'vitest';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { buildTurnThreadPlan, type ChapterCanonicalThread } from '$lib/server/plotBrain/chapterThreads';
import { GM_WORLD_UPDATE_FIELDS, gmWorldUpdateQuoteProblems, readGmWorldUpdateArgs } from './gmLed';
import { buildStateExtractionResponseSchema } from './orchestrator';

const passage = 'Malaquo slid the purse across the table. "The debt is paid in full," he said, and the Tiger captain counted every coin before he nodded.';

function thread(id: string, description: string, status = 'open'): ChapterCanonicalThread {
	return { id, description, status, significance: 'moderate', relatedFactionIds: [], relatedEntityIds: [], sourceEntryIds: ['entry_old'], sourceEventIds: [], sourcePatchIds: [] };
}

function plan(changes: Parameters<typeof buildTurnThreadPlan>[0]['changes'], existingThreads: ChapterCanonicalThread[]) {
	return buildTurnThreadPlan({ storyId: 'story_test', existingThreads, changes, quoteInPassage: quote => passage.includes(quote),
		sourceEntryId: 'entry_new', sourcePatchIds: ['patch_1'], serverVersion: 9, now: '2026-11-22T12:00:00.000Z' });
}

describe('threads in the GameMaster\'s update', () => {
	it('describes the threads list to the GameMaster and keeps it from the Classifier', () => {
		expect(new Map(GM_WORLD_UPDATE_FIELDS).get('threads')).toContain('resolve and abandon need quote');
		expect(JSON.stringify(buildStateExtractionResponseSchema())).not.toContain('"threads"');
	});

	it('reads loose thread items as meant and leaves out the ones it cannot read', () => {
		const args = readGmWorldUpdateArgs({ threads: [
			{ title: 'The Tiger debt', action: 'Closed', quote: 'The debt is paid in full' },
			{ thread: 'The missing heir', action: 'new', currentState: 'Nobody knows where the boy was taken.', significance: 'Major' },
			{ thread: 'A mood', action: 'ponder' }, { action: 'open' },
		] });
		expect(args.ignored).toEqual([]);
		expect(worldStateUpdateSchema.parse(args.update).threads).toEqual([
			{ thread: 'The Tiger debt', action: 'resolve', quote: 'The debt is paid in full' },
			{ thread: 'The missing heir', action: 'open', state: 'Nobody knows where the boy was taken.', significance: 'major' },
		]);
	});

	it('names a closing quote that is not in the passage', () => {
		const update = worldStateUpdateSchema.parse({ threads: [
			{ thread: 'The Tiger debt', action: 'resolve', quote: 'The debt is paid in full' },
			{ thread: 'The missing heir', action: 'abandon', quote: 'the boy was never found' },
			{ thread: 'The harbour chain', action: 'advance', state: 'Still raised.' },
		] });
		expect(gmWorldUpdateQuoteProblems(update, passage)).toEqual(['threads[1] (The missing heir): quote is not a verbatim span of the passage.']);
	});

	it('opens a new thread and advances an existing one found by its title', () => {
		const result = plan([
			{ thread: 'The missing heir', action: 'open', state: 'Nobody knows where the boy was taken.', significance: 'major' },
			{ thread: 'the tiger debt', action: 'advance', state: 'Half the sum has been found.' },
		], [thread('plot_thread_a', 'The Tiger debt: Malaquo owes the Tigers ten thousand honors.\nCurrent state: Unpaid.')]);
		expect(result.refused).toEqual([]);
		expect(result.inserts).toHaveLength(1);
		expect(result.inserts[0]).toMatchObject({ id: 'plot_thread_story_test_the_missing_heir', description: 'The missing heir: Nobody knows where the boy was taken.',
			status: 'open', significance: 'major', sourceEntryIds: ['entry_new'], sourcePatchIds: ['patch_1'] });
		expect(result.updates).toEqual([{ threadId: 'plot_thread_a', values: expect.objectContaining({ status: 'open',
			description: 'The Tiger debt: Malaquo owes the Tigers ten thousand honors.\nCurrent state: Half the sum has been found.',
			sourceEntryIds: ['entry_old', 'entry_new'], serverVersion: 9 }) }]);
	});

	it('closes a thread only with a quote from the passage', () => {
		const existing = [thread('plot_thread_a', 'The Tiger debt: unpaid.'), thread('plot_thread_b', 'The harbour chain: raised.')];
		const result = plan([
			{ thread: 'plot_thread_a', action: 'resolve', state: 'Malaquo paid the Tigers.', quote: 'The debt is paid in full' },
			{ thread: 'The harbour chain', action: 'abandon', quote: 'the chain rusted away' },
		], existing);
		expect(result.updates).toEqual([{ threadId: 'plot_thread_a', values: expect.objectContaining({ status: 'closed', closedAt: '2026-11-22T12:00:00.000Z',
			closureReason: 'Resolved in play: Malaquo paid the Tigers.' }) }]);
		expect(result.refused).toEqual(['Thread "The harbour chain" was not closed: its quote is not a verbatim span of the passage.']);
	});

	it('does not duplicate, reopen or flood the catalog', () => {
		const existing = [thread('plot_thread_a', 'The Tiger debt: unpaid.'), thread('plot_thread_c', 'The old feud: over.', 'closed')];
		const result = plan([
			{ thread: 'The Tiger Debt', action: 'open', state: 'The Tigers want their money by the new moon.' },
			{ thread: 'The old feud', action: 'open', state: 'It stirs again.' },
			{ thread: 'Unknown matter', action: 'advance', state: 'Something.' },
			{ thread: 'First', action: 'open', state: 'One.' }, { thread: 'Second', action: 'open', state: 'Two.' }, { thread: 'Third', action: 'open', state: 'Three.' },
			{ thread: 'Stateless', action: 'open' },
		], existing);
		expect(result.updates.map(change => change.threadId)).toEqual(['plot_thread_a']);
		expect(result.inserts.map(row => row.description)).toEqual(['First: One.', 'Second: Two.']);
		expect(result.refused).toEqual([
			'Thread "The old feud" is closed and was left closed.',
			'Thread "Unknown matter" was not found, so it could not be advanced.',
			'Thread "Third" was not opened: a turn opens at most 2.',
			'Thread "Stateless" was not opened: it needs a state saying what is unresolved.',
		]);
	});
});
