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

export interface OpenEngineEventStreamOptions {
	storyId: string;
	replay?: number;
	eventSourceFactory?: (url: string) => EngineStreamEventSource;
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
		return Object.keys(asRecord(event.data.projectionChanges)).length > 0;
	}
	return false;
}

/**
 * Whether a refresh-requesting stream event asks for data the loaded projection already holds, so refetching it
 * (megabytes for a large story) would change nothing. The stream replays recent events and sends a counts-only
 * `campaign.status` on every connect: an event created before the projection was served, or a status whose
 * counts match the loaded ones, needs no refresh. `servedAt` is server time in milliseconds.
 */
export function streamEventAlreadyLoaded(
	event: EngineStreamEvent,
	loaded: { servedAt: number | null; counts: Record<string, number> | object | null },
): boolean {
	const created = Date.parse(event.createdAt);
	if (loaded.servedAt !== null && Number.isFinite(created) && created < loaded.servedAt) return true;
	if (event.type !== 'campaign.status' || !loaded.counts) return false;
	const reported = asRecord(event.data.counts);
	const current = loaded.counts as Record<string, unknown>;
	const keys = Object.keys(reported);
	return keys.length > 0 && keys.every((key) => reported[key] === current[key]);
}

export function openEngineEventStream(options: OpenEngineEventStreamOptions): EngineStreamSubscription {
	const url = buildEngineStreamUrl(options.storyId, options.replay ?? 25);
	const source = (options.eventSourceFactory ?? defaultEventSourceFactory)(url);
	const listeners = new Map<string, EngineStreamListener>();

	const handleMessage = (message: EngineStreamMessage) => {
		const event = parseEngineStreamEvent(message.data);
		if (!event) return;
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

	for (const eventType of ENGINE_STREAM_EVENT_TYPES) {
		listeners.set(eventType, handleMessage);
		source.addEventListener(eventType, handleMessage);
	}
	const errorListener: EngineStreamListener = (message) => {
		options.onError?.(message);
	};
	listeners.set('error', errorListener);
	source.addEventListener('error', errorListener);

	return {
		url,
		close() {
			for (const [eventType, listener] of listeners) {
				source.removeEventListener?.(eventType, listener);
			}
			listeners.clear();
			source.close();
		},
	};
}
