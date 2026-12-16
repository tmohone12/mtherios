import {
	campaignProjectionSchema,
	engineCacheStatusSchema,
	type CampaignProjection,
	type EngineCacheStatus,
} from '$lib/contracts/engine';
import {
	turnContextReceiptSchema,
	turnPerformanceSummarySchema,
	type TurnContextReceipt,
	type TurnPerformanceSummary,
} from '$lib/contracts/memory';

export interface EngineStreamEvent {
	id: string;
	storyId: string | null;
	type: string;
	data: Record<string, unknown>;
	createdAt: string;
}

type EngineStreamMessage = { data: string };
type EngineStreamListener = (event: EngineStreamMessage) => void;

export interface EngineStreamEventSource {
	addEventListener(type: string, listener: EngineStreamListener): void;
	removeEventListener?(type: string, listener: EngineStreamListener): void;
	close(): void;
}

export interface EngineStreamSubscription {
	url: string;
	close(): void;
}

/** Timers and time, replaceable in tests. */
export interface EngineStreamClock {
	now(): number;
	setTimeout(run: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
}

/** Page lifecycle signals: `foreground` reports how long the page was hidden. */
export interface EngineStreamLifecycle {
	subscribe(handlers: { foreground(hiddenMs: number): void; online(): void }): () => void;
}

/** The server sends a heartbeat every 15 s; this long without any event means the connection is dead. */
export const STREAM_SILENCE_MS = 40_000;
/** A page hidden at least this long reconnects when it returns: iOS drops a backgrounded stream without an error. */
export const STREAM_FOREGROUND_RECONNECT_MS = 5_000;
const STREAM_RECONNECT_BASE_MS = 1_000;
const STREAM_RECONNECT_MAX_MS = 30_000;
const STREAM_SEEN_EVENT_LIMIT = 400;

/** The wait before reconnect attempt number `attempt` (0 is the first after a working connection). */
export function streamReconnectDelayMs(attempt: number): number {
	const count = Math.max(0, Math.trunc(attempt));
	return count >= 5 ? STREAM_RECONNECT_MAX_MS : Math.min(STREAM_RECONNECT_MAX_MS, STREAM_RECONNECT_BASE_MS * 2 ** count);
}

export interface OpenEngineEventStreamOptions {
	storyId: string;
	replay?: number;
	eventSourceFactory?: (url: string) => EngineStreamEventSource;
	clock?: EngineStreamClock;
	/** Defaults to the document and window when they exist; pass null for none. */
	lifecycle?: EngineStreamLifecycle | null;
	/** True on the first event of a connection, false when it errors or falls silent. */
	onConnectionChange?: (connected: boolean) => void;
	/** The first event of every connection after the first. */
	onReconnected?: () => void;
	onEvent?: (event: EngineStreamEvent) => void;
	onProjection?: (projection: CampaignProjection, event: EngineStreamEvent) => void;
	onCacheStatus?: (cache: EngineCacheStatus, event: EngineStreamEvent) => void;
	onTurnPerformance?: (performance: TurnPerformanceSummary, event: EngineStreamEvent) => void;
	onTurnContextReceipt?: (receipt: TurnContextReceipt, event: EngineStreamEvent) => void;
	onRefreshRequested?: (event: EngineStreamEvent) => void;
	onError?: (error: unknown) => void;
}

export const ENGINE_STREAM_EVENT_TYPES = [
	'engine.connected',
	'engine.ready',
	'engine.heartbeat',
	'engine.error',
	'command.received',
	'command.running',
	'command.succeeded',
	'command.failed',
	'campaign.status',
	'cache.status',
	'timeline.brief',
	'timeline.eventScheduled',
	'timeline.eventsDue',
	'job.status',
	'state.changed',
	'gm.activity',
	'narration.chunk',
] as const;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asString(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function defaultEventSourceFactory(url: string): EngineStreamEventSource {
	if (typeof EventSource === 'undefined') {
		throw new Error('EventSource is not available in this runtime.');
	}
	return new EventSource(url);
}

export function buildEngineStreamUrl(storyId: string, replay = 25): string {
	const params = new URLSearchParams();
	params.set('storyId', storyId);
	params.set('replay', String(Math.max(0, Math.min(100, Math.trunc(replay)))));
	return `/api/engine/stream?${params}`;
}

export function parseEngineStreamEvent(raw: string | unknown): EngineStreamEvent | null {
	let value = raw;
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw) as unknown;
		} catch {
			return null;
		}
	}
	const record = asRecord(value);
	const type = asString(record.type).trim();
	if (!type) return null;
	return {
		id: asString(record.id),
		storyId: asNullableString(record.storyId),
		type,
		data: asRecord(record.data),
		createdAt: asString(record.createdAt),
	};
}

export function extractCampaignProjection(event: EngineStreamEvent | null | undefined): CampaignProjection | null {
	if (!event) return null;
	const candidates = [
		event.data.projection,
		event.data.result,
		event.data,
	];
	for (const candidate of candidates) {
		const parsed = campaignProjectionSchema.safeParse(candidate);
		if (parsed.success) return parsed.data;
	}
	return null;
}

export function extractEngineCacheStatus(event: EngineStreamEvent | null | undefined): EngineCacheStatus | null {
	if (!event) return null;
	const projection = extractCampaignProjection(event);
	const candidates = [
		projection?.cache,
		event.data.cache,
		asRecord(event.data.projection).cache,
		asRecord(event.data.projectionChanges).cache,
		asRecord(event.data.result).cache,
	];
	for (const candidate of candidates) {
		const parsed = engineCacheStatusSchema.safeParse(candidate);
		if (parsed.success) return parsed.data;
	}
	return null;
}

export function extractTurnPerformance(event: EngineStreamEvent | null | undefined): TurnPerformanceSummary | null {
	if (!event) return null;
	const candidates = [
		event.data.performance,
		asRecord(event.data.projectionChanges).performance,
		asRecord(event.data.result).performance,
		asRecord(asRecord(event.data.result).projectionChanges).performance,
	];
	for (const candidate of candidates) {
		const parsed = turnPerformanceSummarySchema.safeParse(candidate);
		if (parsed.success) return parsed.data;
	}
	return null;
}

export function extractTurnContextReceipt(event: EngineStreamEvent | null | undefined): TurnContextReceipt | null {
	if (!event) return null;
	const candidates = [
		event.data.contextReceipt,
		asRecord(event.data.projectionChanges).contextReceipt,
		asRecord(event.data.result).contextReceipt,
		asRecord(asRecord(event.data.result).projectionChanges).contextReceipt,
	];
	for (const candidate of candidates) {
		const parsed = turnContextReceiptSchema.safeParse(candidate);
		if (parsed.success) return parsed.data;
	}
	return null;
}

/**
 * Receipts a read-only command leaves in `projectionChanges`: which GM lookup ran (`world.actor.brief`,
 * `world.affinity.read`, `world.scene.check`, `world.relationship.web`, `plot.thread.board`,
 * `world.planning.status`) and what a world search asked for. They change nothing a projection holds.
 */
const READ_RECEIPT_KEYS = new Set(['gmTool', 'worldSearch']);
// Some reads use the same receipt names as edits (worldRecord, memory, timeline).
// Match the command exactly so an edit from another window still refreshes the story.
const PROJECTION_READS = new Set([
	'sync.pull', 'world.records', 'world.record.get', 'memory.retrieve', 'memory.graph',
	'settings.images.status', 'settings.dreamina.status', 'image.dreamina.history', 'image.dreamina.check',
	'campaign.transcriptPage', 'campaign.entriesAround', 'timeline.brief', 'jobs.status',
]);

export function shouldRefreshCampaignProjection(event: EngineStreamEvent | null | undefined): boolean {
	if (!event) return false;
	if (extractCampaignProjection(event)) return false;
	if (event.type === 'campaign.status') return true;
	if (event.type === 'state.changed') return true;
	if (event.type === 'timeline.eventScheduled' || event.type === 'timeline.eventsDue') return true;
	if (event.type === 'job.status' && (event.data.status === 'completed' || event.data.status === 'failed')) {
		return [
			'extract_turn_state',
			'summarize_chapter',
			'rollup_arc',
			'rollup_saga',
			'chapter_threads',
			'chapter_characters',
			'chapter_factions',
			'create_memory_nodes_from_events',
			'update_faction_pressure',
			'evaluate_world_sim_tick',
			'continuity_audit',
			'plan_plot_brain',
			'simulate_world_happenings',
		].includes(asString(event.data.type));
	}
	if (event.type === 'command.succeeded') {
		// Another client reading changes nothing; refreshing for it would make every device refetch in turn.
		if (PROJECTION_READS.has(asString(event.data.command))) return false;
		// A turn makes many GM lookups; a refresh for each would have every open device refetch the whole
		// projection for the length of the turn. The turn's end publishes `state.changed`, which refreshes.
		return Object.keys(asRecord(event.data.projectionChanges)).some((key) => !READ_RECEIPT_KEYS.has(key));
	}
	return false;
}

/** What the browser already holds, for `streamEventAlreadyLoaded`. */
export interface LoadedProjectionState {
	/** Server time (ms) the loaded projection was read. */
	servedAt: number | null;
	counts: Record<string, number> | object | null;
	/** The story version of the last full projection applied; null or absent when unknown. */
	projectionVersion?: number | null;
	/** The story version the browser has reached, including a turn result it applied itself. */
	storyVersion?: number | null;
	/** The run this browser's composer is following; it applies that turn's result itself. */
	followedRunId?: string | null;
}

function asFiniteNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Whether a refresh-requesting stream event asks for data the loaded projection already holds, so refetching it
 * (megabytes for a large story) would change nothing. The stream replays recent events and sends a counts-only
 * `campaign.status` on every connect: an event created before the projection was served, or a status whose
 * counts match the loaded ones, needs no refresh. `servedAt` is server time in milliseconds.
 *
 * The connect status also carries the story's `serverVersion`. Every write raises it, so a status whose version
 * is ahead of the loaded projection means something changed while this browser was away, even when no count
 * moved (an edited passage, a changed record). That is the catch-up after a reconnect.
 *
 * A finished turn (`state.changed` with `agentRun`) is already covered where the composer is following that run
 * or the story has reached its version; every other device refreshes.
 */
export function streamEventAlreadyLoaded(event: EngineStreamEvent, loaded: LoadedProjectionState): boolean {
	const created = Date.parse(event.createdAt);
	if (loaded.servedAt !== null && Number.isFinite(created) && created < loaded.servedAt) return true;
	const reportedVersion = asFiniteNumber(event.data.serverVersion);
	const run = asRecord(event.data.agentRun);
	if (event.type === 'state.changed' && typeof run.runId === 'string') {
		if (loaded.followedRunId && loaded.followedRunId === run.runId) return true;
		return reportedVersion !== null && typeof loaded.storyVersion === 'number' && loaded.storyVersion >= reportedVersion;
	}
	if (event.type !== 'campaign.status' || !loaded.counts) return false;
	const reported = asRecord(event.data.counts);
	const current = loaded.counts as Record<string, unknown>;
	const keys = Object.keys(reported);
	if (keys.length === 0 || !keys.every((key) => reported[key] === current[key])) return false;
	return reportedVersion === null || (typeof loaded.projectionVersion === 'number' && loaded.projectionVersion >= reportedVersion);
}

const defaultClock: EngineStreamClock = {
	now: () => Date.now(),
	setTimeout: (run, ms) => {
		const timer = setTimeout(run, ms);
		// Under Node (tests, server render) a pending watchdog must not keep the process alive.
		(timer as unknown as { unref?: () => void }).unref?.();
		return timer;
	},
	clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

function browserLifecycle(): EngineStreamLifecycle | null {
	if (typeof document === 'undefined' || typeof window === 'undefined') return null;
	return {
		subscribe(handlers) {
			let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
			const visibility = () => {
				if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
				const hiddenMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
				hiddenAt = null;
				handlers.foreground(hiddenMs);
			};
			// Safari restores a frozen page with pageshow; its stream is gone whatever the clock says.
			const pageShow = (event: PageTransitionEvent) => { if (event.persisted) handlers.foreground(Number.MAX_SAFE_INTEGER); };
			const online = () => handlers.online();
			document.addEventListener('visibilitychange', visibility);
			window.addEventListener('pageshow', pageShow);
			window.addEventListener('online', online);
			return () => {
				document.removeEventListener('visibilitychange', visibility);
				window.removeEventListener('pageshow', pageShow);
				window.removeEventListener('online', online);
			};
		},
	};
}

/**
 * Opens the story's event stream and keeps it open. A browser EventSource gives up for good on an HTTP error (a
 * 502 while the server restarts) and iOS drops a backgrounded connection without telling the page, so this
 * closes and reopens the connection itself: after an error with a growing wait, after `STREAM_SILENCE_MS`
 * without a heartbeat, and at once when the page returns to the foreground or the network. Every connection
 * starts with the server's replay and status, which is what catches the page up; events seen before are skipped.
 */
export function openEngineEventStream(options: OpenEngineEventStreamOptions): EngineStreamSubscription {
	const url = buildEngineStreamUrl(options.storyId, options.replay ?? 25);
	const factory = options.eventSourceFactory ?? defaultEventSourceFactory;
	const clock = options.clock ?? defaultClock;
	const lifecycle = options.lifecycle === undefined ? browserLifecycle() : options.lifecycle;
	const seenIds = new Set<string>();
	let source: EngineStreamEventSource | null = null;
	let listeners = new Map<string, EngineStreamListener>();
	let closed = false;
	let connected = false;
	let connections = 0;
	let attempt = 0;
	let lastEventAt = clock.now();
	let reconnectTimer: unknown = null;
	let silenceTimer: unknown = null;

	const setConnected = (next: boolean) => {
		if (connected === next) return;
		connected = next;
		options.onConnectionChange?.(next);
	};

	const dropSource = () => {
		if (!source) return;
		for (const [eventType, listener] of listeners) source.removeEventListener?.(eventType, listener);
		listeners = new Map();
		source.close();
		source = null;
	};

	const clearTimers = () => {
		if (reconnectTimer !== null) clock.clearTimeout(reconnectTimer);
		if (silenceTimer !== null) clock.clearTimeout(silenceTimer);
		reconnectTimer = null;
		silenceTimer = null;
	};

	const watchSilence = () => {
		if (silenceTimer !== null) clock.clearTimeout(silenceTimer);
		const wait = Math.max(0, lastEventAt + STREAM_SILENCE_MS - clock.now());
		silenceTimer = clock.setTimeout(() => {
			silenceTimer = null;
			if (closed) return;
			if (clock.now() - lastEventAt >= STREAM_SILENCE_MS) reconnectNow();
			else watchSilence();
		}, wait);
	};

	const handleMessage = (message: EngineStreamMessage) => {
		const event = parseEngineStreamEvent(message.data);
		if (!event) return;
		lastEventAt = clock.now();
		attempt = 0;
		if (!connected) {
			setConnected(true);
			if (connections > 1) options.onReconnected?.();
		}
		if (event.id) {
			// The replay at the start of a later connection repeats events this page already handled.
			if (seenIds.has(event.id)) return;
			seenIds.add(event.id);
			if (seenIds.size > STREAM_SEEN_EVENT_LIMIT) seenIds.delete(seenIds.values().next().value as string);
		}
		options.onEvent?.(event);
		const projection = extractCampaignProjection(event);
		if (projection) options.onProjection?.(projection, event);
		const cache = extractEngineCacheStatus(event);
		if (cache) options.onCacheStatus?.(cache, event);
		const performance = extractTurnPerformance(event);
		if (performance) options.onTurnPerformance?.(performance, event);
		const contextReceipt = extractTurnContextReceipt(event);
		if (contextReceipt) options.onTurnContextReceipt?.(contextReceipt, event);
		if (shouldRefreshCampaignProjection(event)) options.onRefreshRequested?.(event);
	};

	const handleError: EngineStreamListener = (message) => {
		if (closed) return;
		options.onError?.(message);
		setConnected(false);
		dropSource();
		if (silenceTimer !== null) clock.clearTimeout(silenceTimer);
		silenceTimer = null;
		if (reconnectTimer !== null) return;
		reconnectTimer = clock.setTimeout(() => {
			reconnectTimer = null;
			if (!closed) open();
		}, streamReconnectDelayMs(attempt));
		attempt += 1;
	};

	function open(): void {
		dropSource();
		connections += 1;
		lastEventAt = clock.now();
		try {
			source = factory(url);
		} catch (error) {
			// No EventSource in this runtime, or the URL was refused: report it once and stay closed.
			if (connections === 1) throw error;
			handleError({ data: '' });
			return;
		}
		for (const eventType of ENGINE_STREAM_EVENT_TYPES) {
			listeners.set(eventType, handleMessage);
			source.addEventListener(eventType, handleMessage);
		}
		listeners.set('error', handleError);
		source.addEventListener('error', handleError);
		watchSilence();
	}

	function reconnectNow(): void {
		if (closed) return;
		clearTimers();
		attempt = 0;
		setConnected(false);
		open();
	}

	open();
	const releaseLifecycle = lifecycle?.subscribe({
		foreground: (hiddenMs) => {
			if (closed) return;
			if (hiddenMs >= STREAM_FOREGROUND_RECONNECT_MS || !connected || clock.now() - lastEventAt >= STREAM_SILENCE_MS) reconnectNow();
		},
		online: () => {
			if (!closed && !connected) reconnectNow();
		},
	});

	return {
		url,
		close() {
			if (closed) return;
			closed = true;
			clearTimers();
			releaseLifecycle?.();
			dropSource();
		},
	};
}
