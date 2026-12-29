import { describe, expect, it } from 'vitest';
import { outsideRequestScopes, requestScope } from '$lib/server/requestScopes';
import { backgroundJobTypes, historyJobTypes, memoryJobTypes, projectJobTypes, worldJobTypes, type BackendJobType } from './outbox';
import { createTurnJobs, type TurnJobDeps, type TurnJobScope } from './turnJobs';

type Call = { scope: TurnJobScope; group: 'memory' | 'world' | 'project' };

function harness(overrides: Partial<TurnJobDeps> & { queue?: Record<string, number> } = {}) {
	const calls: Call[] = [];
	const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
	const logs: string[] = [];
	// Due jobs left per lane; each runDue claims up to the batch size.
	const queue: Record<string, number> = { memory: 0, world: 0, project: 0, ...overrides.queue };
	const groupOf = (types: readonly BackendJobType[]) => types === memoryJobTypes ? 'memory' : types === projectJobTypes ? 'project' : 'world';
	const deps: TurnJobDeps = {
		runDue: async (_worker, limit, scope, types) => {
			const group = groupOf(types);
			calls.push({ scope, group });
			const claimed = Math.min(limit, queue[group]);
			queue[group] -= claimed;
			return { claimed };
		},
		nextDueAt: async () => null,
		enabled: () => true,
		setTimer: (run, ms) => { const timer = { run, ms, cleared: false }; timers.push(timer); return timer; },
		clearTimer: timer => { (timer as { cleared: boolean }).cleared = true; },
		now: () => 1_000_000,
		log: message => { logs.push(message); },
		detach: work => work(),
		...overrides,
	};
	return { jobs: createTurnJobs(deps), calls, timers, logs, queue };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('turn jobs', () => {
	it('runs a story\'s memory jobs to empty before its world jobs', async () => {
		const { jobs, calls } = harness({ queue: { memory: 7, world: 2 } });
		jobs.kick({ storyId: 'story_1' });
		await jobs.settleStoryMemory('story_1');
		await settle();
		expect(calls.map(call => call.group)).toEqual(['memory', 'memory', 'memory', 'memory', 'world', 'world']);
		expect(calls.every(call => call.scope.storyId === 'story_1')).toBe(true);
	});

	it('waits for the latest memory pass when another kick arrives during world work', async () => {
		let finishWorld!: () => void, finishMemory!: () => void;
		const firstWorld = new Promise<void>(resolve => { finishWorld = resolve; });
		const secondMemory = new Promise<void>(resolve => { finishMemory = resolve; });
		const order: string[] = [];
		const { jobs } = harness({ runDue: async (_worker, _limit, _scope, types) => {
			const memory = types === memoryJobTypes;
			order.push(memory ? 'memory' : 'world');
			if (memory && order.length > 1) await secondMemory;
			if (!memory) await firstWorld;
			return { claimed: 0 };
		} });
		jobs.kick({ storyId: 'story_1' });
		await settle();
		expect(order).toEqual(['memory', 'world']);
		jobs.kick({ storyId: 'story_1' });
		finishWorld();
		await settle();
		const beforeRelease = [...order];
		finishMemory();
		await settle();
		expect(beforeRelease).toEqual(['memory', 'world', 'memory']);
		expect(order).toEqual(['memory', 'world', 'memory', 'world']);
	});

	it('lets a turn wait for memory without waiting for world jobs', async () => {
		let releaseWorld!: () => void;
		const world = new Promise<void>(resolve => { releaseWorld = resolve; });
		const { jobs, calls } = harness({
			runDue: async (_worker, _limit, _scope, types) => {
				if (types !== memoryJobTypes) { calls.push({ scope: _scope, group: 'world' }); await world; }
				return { claimed: 0 };
			},
		});
		jobs.kick({ storyId: 'story_1' });
		await settle();
		expect(calls).toHaveLength(1);
		await expect(jobs.settleStoryMemory('story_1')).resolves.toBeUndefined();
		releaseWorld();
	});

	it('runs one more memory pass when a turn arrives during a pass, so newly queued jobs are included', async () => {
		let releaseFirst!: () => void;
		const first = new Promise<void>(resolve => { releaseFirst = resolve; });
		let memoryPasses = 0;
		const { jobs } = harness({
			runDue: async (_worker, _limit, _scope, types) => {
				if (types !== memoryJobTypes) return { claimed: 0 };
				memoryPasses += 1;
				if (memoryPasses === 1) await first;
				return { claimed: 0 };
			},
		});
		jobs.kick({ storyId: 'story_1' });
		const waiting = jobs.settleStoryMemory('story_1');
		releaseFirst();
		await waiting;
		expect(memoryPasses).toBe(2);
	});

	it('wakes a story once when a retried job becomes due, and not for distant backoffs', async () => {
		const near = harness({ nextDueAt: async () => 1_000_000 + 5_000 });
		near.jobs.kick({ storyId: 'story_1' });
		await near.jobs.settleStoryMemory('story_1');
		await settle();
		expect(near.timers.map(timer => timer.ms)).toEqual([5_000]);
		near.timers[0].run();
		await settle();
		expect(near.calls.length).toBeGreaterThan(2);

		const far = harness({ nextDueAt: async () => 1_000_000 + 60 * 60_000 });
		far.jobs.kick({ storyId: 'story_1' });
		await far.jobs.settleStoryMemory('story_1');
		await settle();
		expect(far.timers).toHaveLength(0);
	});

	it('coalesces kicks scheduled while the enqueuing transaction commits', () => {
		const { jobs, timers } = harness();
		jobs.scheduleKick({ storyId: 'story_1' });
		jobs.scheduleKick({ storyId: 'story_1' });
		jobs.scheduleKick({ projectId: 'project_1' });
		expect(timers).toHaveLength(2);
	});

	it('runs project jobs in their own lane', async () => {
		const { jobs, calls } = harness({ queue: { project: 1 } });
		jobs.kick({ projectId: 'project_1' });
		await settle();
		await settle();
		expect(calls[0]).toEqual({ scope: { projectId: 'project_1' }, group: 'project' });
		// Phase 1 keeps claiming leftover assistant_batch_child rows so the retired handler can drain them; removal is phase 2 only after live PG shows no open rows.
		expect(projectJobTypes).toContain('assistant_batch_child');
		expect(projectJobTypes).toContain('validate_agent_settings');
		expect(projectJobTypes).toContain('generate_image');
	});

	it('does nothing when turn jobs are off', async () => {
		const { jobs, calls, timers } = harness({ enabled: () => false, queue: { memory: 3 } });
		jobs.kick({ storyId: 'story_1' });
		jobs.scheduleKick({ storyId: 'story_1' });
		await jobs.settleStoryMemory('story_1');
		expect(calls).toHaveLength(0);
		expect(timers).toHaveLength(0);
	});

	it('stops waiting when the turn is cancelled and keeps the jobs running', async () => {
		let release!: () => void;
		const hold = new Promise<void>(resolve => { release = resolve; });
		let finished = false;
		const { jobs } = harness({ runDue: async () => { await hold; finished = true; return { claimed: 0 }; } });
		const controller = new AbortController();
		const waiting = jobs.settleStoryMemory('story_1', controller.signal);
		controller.abort(new Error('Turn cancelled.'));
		await expect(waiting).rejects.toThrow('Turn cancelled.');
		release();
		await settle();
		expect(finished).toBe(true);
	});

	it('logs a lane that cannot run and still lets the turn proceed', async () => {
		const { jobs, logs } = harness({ runDue: async () => { throw new Error('database unavailable'); } });
		await expect(jobs.settleStoryMemory('story_1')).resolves.toBeUndefined();
		expect(logs).toEqual(['[jobs] story:story_1 could not run its jobs']);
	});

	it('starts jobs outside the queuing run\'s provider hooks and caller identity', async () => {
		const runScope = requestScope<string>();
		const seen: Array<string | undefined> = [];
		const { jobs } = harness({
			detach: outsideRequestScopes,
			runDue: async () => { seen.push(runScope.getStore()); return { claimed: 0 }; },
		});
		await runScope.run('agent-run-budget', () => jobs.settleStoryMemory('story_1'));
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every(value => value === undefined)).toBe(true);
	});

	it('classifies every runnable job type exactly once', () => {
		const groups = [...memoryJobTypes, ...historyJobTypes, ...worldJobTypes, ...backgroundJobTypes, ...projectJobTypes];
		expect(new Set(groups).size).toBe(groups.length);
		expect(memoryJobTypes).toContain('refresh_scene_checkpoint');
		expect(groups).not.toContain('extract_turn_state');
		// Chapters and arcs can take minutes; a turn reads unwritten chapters' turns verbatim and never waits for them.
		expect(memoryJobTypes).not.toContain('summarize_chapter');
		expect(memoryJobTypes).not.toContain('rollup_arc');
		expect(historyJobTypes).toEqual(expect.arrayContaining(['summarize_chapter', 'chapter_threads', 'chapter_characters', 'rollup_arc', 'rollup_saga']));
		// Vault syncs can spend minutes on embeddings; they must not hold a turn up either.
		expect(memoryJobTypes).not.toContain('sync_story_vault');
		expect(worldJobTypes).toEqual(expect.arrayContaining(['update_faction_pressure', 'evaluate_world_sim_tick', 'plan_plot_brain', 'simulate_world_happenings']));
		// A World Chronicle batch can take minutes of model time; a turn never waits for it.
		expect(memoryJobTypes).not.toContain('simulate_world_happenings');
		// No turn prompt reads the search index; it must not hold a turn up.
		expect(memoryJobTypes).not.toContain('index_canonical_records');
		expect(backgroundJobTypes).toContain('index_canonical_records');
	});
});

describe('startup catch-up', () => {
	it('kicks each queued scope once, memory before world, and projects on their own lane', async () => {
		const { jobs, calls } = harness({ queue: { memory: 1, world: 1, project: 1 } });
		const kicked = jobs.catchUp([{ storyId: 'story_1' }, { storyId: 'story_1' }, { projectId: 'project_1' }]);
		expect(kicked).toBe(2);
		await jobs.settleStoryMemory('story_1');
		await settle();
		await settle();
		expect(calls.map(call => [call.group, call.scope.storyId ?? call.scope.projectId])).toEqual(expect.arrayContaining([
			['memory', 'story_1'], ['world', 'story_1'], ['project', 'project_1'],
		]));
	});

	it('does nothing while turn jobs are off', () => {
		const { jobs, calls } = harness({ enabled: () => false, queue: { memory: 3 } });
		expect(jobs.catchUp([{ storyId: 'story_1' }])).toBe(0);
		expect(calls).toEqual([]);
	});
});
