import { describe, expect, it } from 'vitest';
import { agentActivityLabel, buildActionContent, decodeActionDraft, encodeActionDraft, failedDraftRestoreTarget, stackComposerNotices, startServerTurn, turnActionTypeForInput, turnStatusKind } from './actionInput';

describe('action input helpers', () => {
	it('round-trips private draft mode and reads legacy text drafts', () => {
		expect(decodeActionDraft(encodeActionDraft({ text: 'keep this private', actionType: 'think' })))
			.toEqual({ text: 'keep this private', actionType: 'think' });
		expect(decodeActionDraft('legacy draft')).toEqual({ text: 'legacy draft', actionType: 'do' });
	});

	it('routes prefixed GM controls to OOC without matching in-world mentions', () => {
		expect(turnActionTypeForInput('GM: reset to the emperor\'s offer.', 'do')).toBe('ooc');
		expect(turnActionTypeForInput('> Game Master: keep Leng separate from Yi Ti.', 'say')).toBe('ooc');
		expect(turnActionTypeForInput('Narrator: correct the location.', 'story')).toBe('ooc');
		expect(turnActionTypeForInput('/pov Bu Gai | considers the offer.', 'pov')).toBe('pov');
		expect(turnActionTypeForInput('I tell the GM of the merchant guild that the levy is late.', 'do')).toBe('do');
	});

	it('does not duplicate punctuation or dialogue quotes', () => {
		expect(buildActionContent('attack him!', 'do', { thirdPerson: false, protagonistName: 'Aurion' }))
			.toBe('> I attack him!');
		expect(buildActionContent('"Who are you?"', 'say', { thirdPerson: false, protagonistName: 'Aurion' }))
			.toBe('> I ask, "Who are you?"');
	});

	it('renders third-person commands with usable grammar and pronouns', () => {
		expect(buildActionContent('open my bag', 'do', { thirdPerson: true, protagonistName: 'Aurion' }))
			.toBe('> Aurion opens their bag.');
		expect(buildActionContent('i', 'do', { thirdPerson: true, protagonistName: 'Aurion' }))
			.toBe('> Aurion checks their inventory.');
	});
});

describe('failed draft restoration', () => {
	const base = { submittedStoryId: 'story_a', submittedRevision: 4, currentStoryId: 'story_a', currentRevision: 4, storedDraftForSubmittedStory: null };

	it('returns an untouched draft to the composer that sent it', () => {
		expect(failedDraftRestoreTarget(base)).toBe('composer');
	});

	it('never overwrites a newer draft typed after the send', () => {
		expect(failedDraftRestoreTarget({ ...base, currentRevision: 5 })).toBe('none');
	});

	it('returns the draft to its own story after a story switch unless that slot has a newer draft', () => {
		expect(failedDraftRestoreTarget({ ...base, currentStoryId: 'story_b' })).toBe('storage');
		expect(failedDraftRestoreTarget({ ...base, currentStoryId: 'story_b',
			storedDraftForSubmittedStory: encodeActionDraft({ text: 'newer plan', actionType: 'say' }) })).toBe('none');
	});
});

describe('server turn start', () => {
	type Run = { id: string; gameId: string; clientTurnId: string; status: string };
	const run = (status: string, clientTurnId = 'turn_1'): Run => ({ id: 'run_1', gameId: 'game_a', clientTurnId, status });

	function harness(overrides: Partial<Parameters<typeof startServerTurn<Run>>[0]> = {}) {
		let selected = true;
		const calls = { start: [] as unknown[], current: [] as string[] };
		const input: Parameters<typeof startServerTurn<Run>>[0] = {
			serverStoryId: 'game_a',
			clientTurnId: 'turn_1',
			stillSelected: () => selected,
			prepare: async () => ({ serverStoryId: 'game_a', serverVersion: 12 }),
			start: async request => { calls.start.push(request); return run('running'); },
			current: async storyId => { calls.current.push(storyId); return null; },
			...overrides,
		};
		return { input, calls, deselect: () => { selected = false; } };
	}

	it('starts one run against the prepared server version', async () => {
		const { input, calls } = harness();
		await expect(startServerTurn(input)).resolves.toEqual({ kind: 'run', run: run('running'), restoreDraft: false, storyChanged: false });
		expect(calls.start).toEqual([{ storyId: 'game_a', localVersion: 12, clientTurnId: 'turn_1' }]);
	});

	it('restores the draft when the server rejects the run immediately', async () => {
		const { input } = harness({ start: async () => run('failed') });
		await expect(startServerTurn(input)).resolves.toMatchObject({ kind: 'run', restoreDraft: true });
	});

	it('reports a story switch so the run is not shown in another story', async () => {
		const h = harness();
		h.input.start = async () => { h.deselect(); return run('running'); };
		await expect(startServerTurn(h.input)).resolves.toMatchObject({ kind: 'run', storyChanged: true, restoreDraft: false });
	});

	it('recovers an accepted run by client turn ID instead of sending the move again', async () => {
		const h = harness({
			start: async request => { h.calls.start.push(request); throw new Error('connection reset'); },
			current: async () => run('running'),
		});
		await expect(startServerTurn(h.input)).resolves.toMatchObject({ kind: 'run', run: { clientTurnId: 'turn_1' }, restoreDraft: false });
		expect(h.calls.start).toHaveLength(1);
	});

	it('fails without adopting another turn that happens to be active', async () => {
		const error = new Error('connection reset');
		const { input } = harness({ start: async () => { throw error; }, current: async () => run('running', 'other_turn') });
		await expect(startServerTurn(input)).resolves.toEqual({ kind: 'failed', error, storyChanged: false });
	});

	it('does not start a run when pending edits cannot be synced first', async () => {
		const error = new Error('Resolve backend sync conflicts before submitting another backend turn.');
		const { input, calls } = harness({ prepare: async () => { throw error; } });
		await expect(startServerTurn(input)).resolves.toEqual({ kind: 'failed', error, storyChanged: false });
		expect(calls.start).toEqual([]);
	});

	it('keeps the original failure when the recovery lookup also fails', async () => {
		const error = new Error('Terminal request failed: 503');
		const { input } = harness({ start: async () => { throw error; }, current: async () => { throw new Error('offline'); } });
		await expect(startServerTurn(input)).resolves.toEqual({ kind: 'failed', error, storyChanged: false });
	});
});

describe('composer status line', () => {
	it('shows only while a turn is in progress', () => {
		expect(turnStatusKind({ restoring: true, starting: false, runStatus: null })).toBe('restoring');
		expect(turnStatusKind({ restoring: false, starting: true, runStatus: null })).toBe('starting');
		for (const status of ['running', 'awaiting_input', 'committing'] as const) {
			expect(turnStatusKind({ restoring: false, starting: false, runStatus: status })).toBe(status);
		}
	});

	it('hides for completed runs and leaves failed and stopped runs to notices', () => {
		for (const status of ['completed', 'failed', 'cancelled', null, undefined]) {
			expect(turnStatusKind({ restoring: false, starting: false, runStatus: status })).toBeNull();
		}
	});

	it('prefers an active run over a pending start, and restoring over both', () => {
		expect(turnStatusKind({ restoring: false, starting: true, runStatus: 'running' })).toBe('running');
		expect(turnStatusKind({ restoring: false, starting: true, runStatus: 'completed' })).toBe('starting');
		expect(turnStatusKind({ restoring: true, starting: true, runStatus: 'running' })).toBe('restoring');
	});

	it('labels persisted run activity', () => {
		expect(agentActivityLabel({ event_type: 'tool.reserved', data: { tool: 'searchLore' } })).toBe('Running searchLore');
		expect(agentActivityLabel({ event_type: 'tool.completed', data: {} })).toBe('Finished tool');
		expect(agentActivityLabel({ event_type: 'provider.requested', data: { index: 2, model: 'glm' } })).toBe('Model request 2 · glm');
		expect(agentActivityLabel({ event_type: 'context.compacted', data: { omitted: [1, 2] } })).toBe('Context compacted · 2 older results omitted');
		expect(agentActivityLabel({ event_type: 'runtime.handoff', data: {} })).toBe('Investigation finished · reserved budget for narration');
		expect(agentActivityLabel({ event_type: 'run.custom.event', data: {} })).toBe('run custom event');
	});
});

describe('composer notice stack', () => {
	const notices = [
		{ key: 'hydrating', tone: 'info' as const },
		{ key: 'offline', tone: 'warning' as const },
		{ key: 'turn', tone: 'danger' as const },
		{ key: 'local', tone: 'warning' as const },
	];

	it('orders danger, then warning, then info, keeping order within a tone', () => {
		expect(stackComposerNotices(notices, 10).visible.map(notice => notice.key)).toEqual(['turn', 'offline', 'local', 'hydrating']);
	});

	it('shows at most two until expanded', () => {
		const collapsed = stackComposerNotices(notices);
		expect(collapsed.visible.map(notice => notice.key)).toEqual(['turn', 'offline']);
		expect(collapsed.hidden).toBe(2);
		const expanded = stackComposerNotices(notices, 2, true);
		expect(expanded.visible).toHaveLength(4);
		expect(expanded.hidden).toBe(0);
		expect(stackComposerNotices([])).toEqual({ visible: [], hidden: 0 });
	});
});
