import { describe, expect, it } from 'vitest';
import {
	extractCampaignProjection,
	extractEngineCacheStatus,
	extractTurnContextReceipt,
	extractTurnPerformance,
	openEngineEventStream,
	parseEngineStreamEvent,
	shouldRefreshCampaignProjection,
	streamEventAlreadyLoaded,
	streamReconnectDelayMs,
	STREAM_FOREGROUND_RECONNECT_MS,
	STREAM_SILENCE_MS,
} from './engineStream';

const projection = {
	mode: 'control_surface',
	story: { id: 'story_alpha', title: 'Long Campaign', serverVersion: 5 },
	entries: [{ id: 'entry_5', position: 5, type: 'assistant', content: 'The court waits.' }],
	entities: [],
	threads: [],
	recentEvents: [],
	chapters: [],
	arcs: [],
	sagas: [],
	counts: { entries: 5, entities: 3, events: 2, memoryNodes: 1, chapters: 0, arcs: 0, sagas: 0 },
	vault: { vaultPath: 'data/vaults/campaigns/story_alpha', fileCount: 8, lastIndexedVersion: 5 },
	cache: {
		storyId: 'story_alpha',
		entryCount: 4,
		hitCount: 9,
		missCount: 2,
		tokenEstimate: 1200,
		byKind: [{ kind: 'rules_pack', entryCount: 1, hitCount: 3, missCount: 0, invalidatedCount: 0, tokenEstimate: 250 }],
		segments: [],
	},
};

function event(type: string, data: Record<string, unknown>) {
	return {
		id: `evt_${type}`,
		storyId: 'story_alpha',
		type,
		data,
		createdAt: '2026-06-05T12:00:00.000Z',
	};
}

class FakeEventSource {
	readonly listeners = new Map<string, Set<(event: { data: string }) => void>>();
	closed = false;

	constructor(readonly url: string) {}

	addEventListener(type: string, listener: (event: { data: string }) => void): void {
		const listeners = this.listeners.get(type) ?? new Set();
		listeners.add(listener);
		this.listeners.set(type, listeners);
	}

	removeEventListener(type: string, listener: (event: { data: string }) => void): void {
		this.listeners.get(type)?.delete(listener);
	}

	close(): void {
		this.closed = true;
	}

	emit(type: string, payload: unknown): void {
		for (const listener of this.listeners.get(type) ?? []) {
			listener({ data: JSON.stringify(payload) });
		}
	}
}

describe('engine stream client helpers', () => {
	it('extracts full campaign projections and cache status from backend SSE payloads', () => {
		const parsed = parseEngineStreamEvent(JSON.stringify(event('campaign.status', { projection })));

		expect(parsed?.type).toBe('campaign.status');
		expect(extractCampaignProjection(parsed)).toEqual(projection);
		expect(extractEngineCacheStatus(parsed)).toEqual(projection.cache);
		expect(shouldRefreshCampaignProjection(parsed)).toBe(false);
	});

	it('requests a bounded projection refresh for command/state events that only carry deltas', () => {
		const parsed = parseEngineStreamEvent(JSON.stringify(event('command.succeeded', {
			commandId: 'cmd_1',
			command: 'timeline.schedule',
			projectionChanges: { counts: { events: 3 }, cache: projection.cache },
		})));

		expect(extractCampaignProjection(parsed)).toBeNull();
		expect(extractEngineCacheStatus(parsed)).toEqual(projection.cache);
		expect(shouldRefreshCampaignProjection(parsed)).toBe(true);
		expect(shouldRefreshCampaignProjection(event('engine.heartbeat', {}))).toBe(false);
		expect(shouldRefreshCampaignProjection(event('job.status', {
			type: 'extract_turn_state',
			status: 'completed',
		}))).toBe(true);
		for (const type of ['rollup_arc', 'rollup_saga', 'simulate_world_happenings']) {
			expect(shouldRefreshCampaignProjection(event('job.status', { type, status: 'completed' }))).toBe(true);
		}
		expect(shouldRefreshCampaignProjection(event('job.status', {
			type: 'embed_memory_nodes',
			status: 'completed',
		}))).toBe(false);
	});

	it('asks for no refresh when a command only read the story, as every GM tool call during a turn does', () => {
		for (const command of ['world.records', 'world.record.get', 'memory.retrieve', 'memory.graph', 'campaign.transcriptPage', 'campaign.entriesAround']) {
			expect(shouldRefreshCampaignProjection(event('command.succeeded', {
				command, projectionChanges: { worldRecord: {}, memory: {}, transcript: {} },
			}))).toBe(false);
		}
		expect(shouldRefreshCampaignProjection(event('command.succeeded', {
			command: 'world.record.patch', projectionChanges: { worldRecord: { serverVersion: 9 } },
		}))).toBe(true);
		// world.actor.brief, world.scene.check and the other GM reads publish a receipt of what was looked up.
		// A turn makes many of them; refetching the whole projection for each would run for the length of the turn.
		expect(shouldRefreshCampaignProjection(event('command.succeeded', {
			command: 'world.actor.brief',
			projectionChanges: { gmTool: { command: 'world.actor.brief', target: 'Mira' } },
		}))).toBe(false);
		expect(shouldRefreshCampaignProjection(event('command.succeeded', {
			command: 'world.search',
			projectionChanges: { worldSearch: { query: 'silver gate', resultCount: 3 } },
		}))).toBe(false);
		// A command that reports a read receipt next to a real change still refreshes.
		expect(shouldRefreshCampaignProjection(event('command.succeeded', {
			command: 'world.actor.brief',
			projectionChanges: { gmTool: { command: 'world.actor.brief', target: 'Mira' }, counts: { entities: 4 } },
		}))).toBe(true);
		// The end of the turn is what brings the other devices up to date.
		expect(shouldRefreshCampaignProjection(event('state.changed', { agentRun: { runId: 'run_1', status: 'completed' }, serverVersion: 9 }))).toBe(true);
	});

	it('extracts compact turn performance diagnostics from command projection changes', () => {
		const performance = {
			preparedCacheHit: true,
			prompt: { tokenEstimate: 1663, totalChars: 6652, messageCount: 12 },
			cache: { hitCount: 4, missCount: 1, tokenEstimate: 6000, segmentCount: 4 },
			generation: {
				operationCount: 2,
				durationMs: 900,
				requestTokens: 1000,
				responseTokens: 120,
				totalTokens: 1120,
			},
			waterfall: {},
			topSpans: [],
			slowTimings: [{ operation: 'turn.context_assembly', durationMs: 410 }],
		};
		const parsed = parseEngineStreamEvent(JSON.stringify(event('command.succeeded', {
			commandId: 'cmd_turn',
			command: 'turn.submit',
			projectionChanges: { performance },
		})));

		expect(extractTurnPerformance(parsed)).toMatchObject(performance);
		expect(shouldRefreshCampaignProjection(parsed)).toBe(true);
	});

	it('extracts backend context receipts from command projection changes', () => {
		const contextReceipt = {
			turnId: 'turn_1',
			storyId: 'story_alpha',
			truncated: true,
			included: {
				recentEntries: 12,
				memoryNodes: 4,
				wikiChunks: 2,
				timelineEvents: 3,
				chapters: 0,
				arcs: 0,
				chaptersSuppressedByArcs: 0,
				chaptersSent: 0,
				arcsSent: 0,
				chaptersSuppressedByArc: 0,
				memoryNodesSent: 0,
				totalChars: 0,
				totalTokens: null,
				facts: 5,
				patchProposals: 7,
				unresolvedCharacterReferences: 2,
				continuityWarnings: 1,
				factionSheets: ['faction_watch'],
			},
			skipped: [{ source: 'dynamic_context', reason: 'truncated_by_context_budget' }],
			unresolvedCharacterReferences: [
				{
					proposalId: 'proposal_hooded_envoy',
					name: 'Hooded Envoy',
					contextLabel: 'faction_member/Red Sails',
					reason: 'Faction member named in "Red Sails".',
					sourceEntryIds: ['entry_12'],
				},
			],
			continuityLedger: {
				facts: [
					{
						id: 'fact_red_sails_oath',
						statement: 'The Red Sails swore to blockade the harbor.',
						sourceEntryIds: ['entry_10'],
						sourcePatchIds: ['patch_fact_1'],
					},
				],
				patchProposals: [
					{
						id: 'proposal_harbor_blockade',
						status: 'pending',
						proposalType: 'turn_event',
						targetTable: 'events',
						targetRecordId: 'event_harbor_blockade',
						reason: 'Narration introduced a delayed blockade consequence.',
						sourceEntryIds: ['entry_11'],
						sourcePatchIds: ['patch_event_1'],
					},
				],
				warnings: [
					{
						id: 'warning_timeline_overlap',
						level: 'warning',
						status: 'open',
						title: 'Timeline overlap',
						sourceEntryIds: ['entry_12'],
						sourcePatchIds: ['patch_warning_1'],
					},
				],
			},
			cacheSegments: [
				{
					kind: 'prompt_system',
					cacheKey: 'engine-cache:story-alpha:prompt_system:stable',
					contentHash: 'hash-system',
					hit: true,
					invalidated: false,
					tokenEstimate: 640,
					dependencyCount: 2,
				},
			],
			budgets: {
				memoryTokensUsed: 1800,
				memoryTokensMax: 2400,
				wikiCharsUsed: 1200,
				wikiCharsMax: 6000,
			},
		};
		const parsed = parseEngineStreamEvent(JSON.stringify(event('command.succeeded', {
			commandId: 'cmd_turn',
			command: 'turn.submit',
			projectionChanges: { contextReceipt },
		})));

		expect(extractTurnContextReceipt(parsed)).toEqual(contextReceipt);
		expect(shouldRefreshCampaignProjection(parsed)).toBe(true);
	});

	it('treats compact campaign status events as refresh requests instead of full projections', () => {
		const parsed = parseEngineStreamEvent(JSON.stringify(event('campaign.status', {
			mode: 'control_surface',
			counts: projection.counts,
			vault: projection.vault,
			cache: projection.cache,
		})));

		expect(extractCampaignProjection(parsed)).toBeNull();
		expect(extractEngineCacheStatus(parsed)).toEqual(projection.cache);
		expect(shouldRefreshCampaignProjection(parsed)).toBe(true);
	});

	it('opens a story-scoped EventSource and routes named backend events to control-surface handlers', () => {
		const sources: FakeEventSource[] = [];
		const seen: string[] = [];
		const projections: unknown[] = [];
		const cacheStatuses: unknown[] = [];
		const turnPerformance: unknown[] = [];
		const contextReceipts: unknown[] = [];
		const refreshes: string[] = [];

		const subscription = openEngineEventStream({
			storyId: 'story alpha',
			replay: 7,
			eventSourceFactory: (url) => {
				const source = new FakeEventSource(url);
				sources.push(source);
				return source;
			},
			onEvent: (engineEvent) => seen.push(engineEvent.type),
			onProjection: (next) => projections.push(next),
			onCacheStatus: (next) => cacheStatuses.push(next),
			onTurnPerformance: (next) => turnPerformance.push(next),
			onTurnContextReceipt: (next) => contextReceipts.push(next),
			onRefreshRequested: (engineEvent) => refreshes.push(engineEvent.type),
		});

		expect(subscription.url).toBe('/api/engine/stream?storyId=story+alpha&replay=7');
		const source = sources[0];
		expect(source).toBeDefined();
		source.emit('campaign.status', event('campaign.status', { projection }));
		source.emit('command.succeeded', event('command.succeeded', {
			commandId: 'cmd_2',
			command: 'timeline.advance',
			projectionChanges: { counts: { events: 4 } },
		}));
		source.emit('gm.activity', event('gm.activity', {
			stage: 'tool',
			label: 'Searching canonical world state: Mira',
			command: 'world.search',
			round: 1,
		}));
		source.emit('state.changed', event('state.changed', {
			performance: {
				preparedCacheHit: false,
				prompt: { tokenEstimate: 800, totalChars: 3200, messageCount: 8 },
				cache: null,
				generation: {
					operationCount: 1,
					durationMs: 600,
					requestTokens: null,
					responseTokens: null,
					totalTokens: null,
				},
				waterfall: {},
				topSpans: [],
				slowTimings: [],
			},
			contextReceipt: {
				turnId: 'turn_2',
				storyId: 'story_alpha',
				truncated: false,
				included: {
					recentEntries: 6,
					memoryNodes: 1,
					wikiChunks: 0,
					timelineEvents: 2,
					facts: 3,
					patchProposals: 1,
					unresolvedCharacterReferences: 1,
					continuityWarnings: 0,
					factionSheets: [],
				},
				skipped: [],
				budgets: {
					memoryTokensUsed: 800,
					memoryTokensMax: 2400,
					wikiCharsUsed: 0,
					wikiCharsMax: 6000,
				},
			},
		}));

		expect(seen).toEqual(['campaign.status', 'command.succeeded', 'gm.activity', 'state.changed']);
		expect(projections).toEqual([projection]);
		expect(cacheStatuses).toEqual([projection.cache]);
		expect(turnPerformance).toHaveLength(1);
		expect(contextReceipts).toHaveLength(1);
		expect(contextReceipts[0]).toMatchObject({
			turnId: 'turn_2',
			included: {
				patchProposals: 1,
				unresolvedCharacterReferences: 1,
			},
		});
		expect(turnPerformance[0]).toMatchObject({
			preparedCacheHit: false,
			prompt: { tokenEstimate: 800, totalChars: 3200, messageCount: 8 },
			cache: null,
			generation: {
				operationCount: 1,
				durationMs: 600,
				requestTokens: null,
				responseTokens: null,
				totalTokens: null,
			},
			waterfall: {},
			topSpans: [],
			slowTimings: [],
		});
		expect(refreshes).toEqual(['command.succeeded', 'state.changed']);

		subscription.close();
		expect(source.closed).toBe(true);
	});
});

describe('stream refreshes the loaded projection already covers', () => {
	const servedAt = Date.parse('2026-06-05T12:00:00.000Z');
	const at = (type: string, createdAt: string, data: Record<string, unknown> = {}) => ({ ...event(type, data), createdAt });
	const counts = { entries: 10, entities: 4, events: 3, memoryNodes: 2, chapters: 1, arcs: 0, sagas: 0 };

	it('skips events replayed from before the projection was served', () => {
		expect(streamEventAlreadyLoaded(at('state.changed', '2026-06-05T11:59:59.000Z'), { servedAt, counts })).toBe(true);
		expect(streamEventAlreadyLoaded(at('state.changed', '2026-06-05T12:00:01.000Z'), { servedAt, counts })).toBe(false);
		// Without a served time nothing is assumed loaded.
		expect(streamEventAlreadyLoaded(at('state.changed', '2026-06-05T11:59:59.000Z'), { servedAt: null, counts })).toBe(false);
	});

	it('skips the connect status when its counts match and refreshes when any count moved', () => {
		const later = '2026-06-05T12:00:05.000Z';
		expect(streamEventAlreadyLoaded(at('campaign.status', later, { counts }), { servedAt, counts })).toBe(true);
		expect(streamEventAlreadyLoaded(at('campaign.status', later, { counts: { ...counts, entries: 11 } }), { servedAt, counts })).toBe(false);
		expect(streamEventAlreadyLoaded(at('campaign.status', later, {}), { servedAt, counts })).toBe(false);
		expect(streamEventAlreadyLoaded(at('campaign.status', later, { counts }), { servedAt, counts: null })).toBe(false);
	});
});

describe('stream refreshes for a second device', () => {
	const servedAt = Date.parse('2026-06-05T12:00:00.000Z');
	const later = '2026-06-05T12:00:05.000Z';
	const at = (type: string, data: Record<string, unknown> = {}) => ({ ...event(type, data), createdAt: later });
	const counts = { entries: 10, entities: 4, events: 3, memoryNodes: 2, chapters: 1, arcs: 0, sagas: 0 };
	const finishedTurn = at('state.changed', { agentRun: { runId: 'run_1', clientTurnId: 'turn_1', status: 'completed' }, serverVersion: 9 });

	it('refreshes when a turn finishes anywhere and when another device edits or deletes', () => {
		expect(shouldRefreshCampaignProjection(finishedTurn)).toBe(true);
		expect(shouldRefreshCampaignProjection(at('command.succeeded', { command: 'sync.push', projectionChanges: { sync: { serverVersion: 9, appliedOpCount: 1 } } }))).toBe(true);
	});

	it('does not refetch because another device only read', () => {
		expect(shouldRefreshCampaignProjection(at('command.succeeded', { command: 'sync.pull', projectionChanges: { sync: { serverVersion: 9, changeCount: 0 } } }))).toBe(false);
	});

	it('refreshes on connect when the server is ahead of the loaded projection even though the counts match (an edit)', () => {
		expect(streamEventAlreadyLoaded(at('campaign.status', { counts, serverVersion: 9 }), { servedAt, counts, projectionVersion: 8 })).toBe(false);
		expect(streamEventAlreadyLoaded(at('campaign.status', { counts, serverVersion: 9 }), { servedAt, counts, projectionVersion: 9 })).toBe(true);
		// An older server sends no version: the counts decide, as before.
		expect(streamEventAlreadyLoaded(at('campaign.status', { counts }), { servedAt, counts, projectionVersion: 8 })).toBe(true);
		// A projection whose version is unknown cannot claim to cover a versioned status.
		expect(streamEventAlreadyLoaded(at('campaign.status', { counts, serverVersion: 9 }), { servedAt, counts })).toBe(false);
	});

	it('leaves a finished turn to the composer that is following it, and to a story that already holds it', () => {
		expect(streamEventAlreadyLoaded(finishedTurn, { servedAt, counts, followedRunId: 'run_1' })).toBe(true);
		expect(streamEventAlreadyLoaded(finishedTurn, { servedAt, counts, storyVersion: 9 })).toBe(true);
		expect(streamEventAlreadyLoaded(finishedTurn, { servedAt, counts, storyVersion: 8, followedRunId: 'run_other' })).toBe(false);
	});
});

describe('reconnecting the story stream', () => {
	class Clock {
		time = 1_000_000;
		private nextId = 1;
		private timers = new Map<number, { at: number; run: () => void }>();
		now = () => this.time;
		setTimeout = (run: () => void, ms: number) => { const id = this.nextId++; this.timers.set(id, { at: this.time + ms, run }); return id; };
		clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
		advance(ms: number) {
			const end = this.time + ms;
			for (;;) {
				const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				this.timers.delete(due[0]);
				this.time = due[1].at;
				due[1].run();
			}
			this.time = end;
		}
		get pending() { return this.timers.size; }
	}

	function harness() {
		const clock = new Clock();
		const sources: FakeEventSource[] = [];
		const seen: string[] = [];
		const connection: boolean[] = [];
		let reconnected = 0;
		const lifecycle = { foreground: (_hiddenMs: number) => {}, online: () => {}, released: false };
		const subscription = openEngineEventStream({
			storyId: 'story_alpha',
			eventSourceFactory: (url) => { const source = new FakeEventSource(url); sources.push(source); return source; },
			clock,
			lifecycle: { subscribe: (handlers) => { lifecycle.foreground = handlers.foreground; lifecycle.online = handlers.online; return () => { lifecycle.released = true; }; } },
			onEvent: (engineEvent) => seen.push(engineEvent.id),
			onConnectionChange: (connected) => connection.push(connected),
			onReconnected: () => { reconnected += 1; },
		});
		const live = () => sources[sources.length - 1];
		const emit = (id: string, type = 'engine.heartbeat') => live().emit(type, { ...event(type, {}), id });
		return { clock, sources, seen, connection, lifecycle, subscription, live, emit, reconnects: () => reconnected };
	}

	it('waits longer after each failed attempt, up to half a minute', () => {
		expect([0, 1, 2, 3, 4, 5, 6, 60].map(streamReconnectDelayMs)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
	});

	it('opens a new connection after an error instead of staying closed', () => {
		const h = harness();
		h.emit('a');
		expect(h.connection).toEqual([true]);
		h.live().emit('error', {});
		expect(h.sources[0].closed).toBe(true);
		expect(h.connection).toEqual([true, false]);
		expect(h.sources).toHaveLength(1);
		h.clock.advance(1_000);
		expect(h.sources).toHaveLength(2);
		// Still failing: the next attempt waits twice as long.
		h.live().emit('error', {});
		h.clock.advance(1_999);
		expect(h.sources).toHaveLength(2);
		h.clock.advance(1);
		expect(h.sources).toHaveLength(3);
		expect(h.reconnects()).toBe(0);
		h.emit('b', 'engine.connected');
		expect(h.connection).toEqual([true, false, true]);
		expect(h.reconnects()).toBe(1);
		// A working connection starts the backoff over.
		h.live().emit('error', {});
		h.clock.advance(1_000);
		expect(h.sources).toHaveLength(4);
		h.subscription.close();
	});

	it('reconnects when the server falls silent (iOS drops a backgrounded stream without an error)', () => {
		const h = harness();
		h.emit('a');
		h.clock.advance(STREAM_SILENCE_MS - 1);
		expect(h.sources).toHaveLength(1);
		h.clock.advance(1);
		expect(h.sources).toHaveLength(2);
		expect(h.sources[0].closed).toBe(true);
		h.subscription.close();
	});

	it('stays connected while heartbeats keep arriving', () => {
		const h = harness();
		for (let beat = 0; beat < 10; beat += 1) { h.emit(`beat_${beat}`); h.clock.advance(15_000); }
		expect(h.sources).toHaveLength(1);
		h.subscription.close();
	});

	it('reconnects at once on return to the foreground after a real absence, and not after a glance away', () => {
		const h = harness();
		h.emit('a');
		h.lifecycle.foreground(STREAM_FOREGROUND_RECONNECT_MS - 1);
		expect(h.sources).toHaveLength(1);
		h.lifecycle.foreground(STREAM_FOREGROUND_RECONNECT_MS);
		expect(h.sources).toHaveLength(2);
		expect(h.sources[0].closed).toBe(true);
		h.subscription.close();
	});

	it('reconnects at once when the network returns during a backoff wait', () => {
		const h = harness();
		h.live().emit('error', {});
		expect(h.sources).toHaveLength(1);
		h.lifecycle.online();
		expect(h.sources).toHaveLength(2);
		// The cancelled backoff timer must not open a third connection.
		h.clock.advance(5_000);
		expect(h.sources).toHaveLength(2);
		h.subscription.close();
	});

	it('does not deliver a replayed event twice after reconnecting', () => {
		const h = harness();
		h.emit('evt_1', 'state.changed');
		h.emit('evt_2', 'state.changed');
		h.live().emit('error', {});
		h.clock.advance(1_000);
		h.emit('evt_2', 'state.changed');
		h.emit('evt_3', 'state.changed');
		expect(h.seen).toEqual(['evt_1', 'evt_2', 'evt_3']);
		h.subscription.close();
	});

	it('stops for good when closed', () => {
		const h = harness();
		h.emit('a');
		h.live().emit('error', {});
		h.subscription.close();
		expect(h.lifecycle.released).toBe(true);
		expect(h.clock.pending).toBe(0);
		h.clock.advance(120_000);
		h.lifecycle.foreground(60_000);
		h.lifecycle.online();
		expect(h.sources).toHaveLength(1);
	});
});
