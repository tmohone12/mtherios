import type { RequestHandler } from '@sveltejs/kit';
import { getCampaignProjection } from '$lib/server/engine/projections';
import { getEngineCacheStatus } from '$lib/server/engine/cache';
import { getRecentEngineEvents, publishEngineEvent, subscribeEngineEvents } from '$lib/server/engine/events';

function sse(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function projectionStatus(projection: Awaited<ReturnType<typeof getCampaignProjection>>) {
	const serverVersion = (projection.story as { serverVersion?: unknown } | null | undefined)?.serverVersion;
	return {
		mode: projection.mode,
		counts: projection.counts,
		// Every write raises the story version, so a reconnecting browser can tell that something changed
		// while it was away even when no count moved (streamEventAlreadyLoaded in engineStream.ts).
		...(typeof serverVersion === 'number' ? { serverVersion } : {}),
		vault: projection.vault,
		cache: projection.cache,
	};
}

/**
 * Events that say nothing changed. Per-connection liveness and hello events: every connection publishes them
 * (four heartbeats a minute each). And the start of a command (`command.received`, `command.running`): every
 * command publishes both before its result, and a turn's tool calls publish dozens. Replaying either kind would
 * push the events that say something changed out of a reconnecting client's replay window.
 */
const NOT_REPLAYED = new Set(['engine.connected', 'engine.ready', 'engine.heartbeat', 'campaign.status', 'cache.status', 'command.received', 'command.running', 'narration.chunk', 'narration.done', 'narration.reset']);
const RUN_STREAM_ONLY = new Set(['narration.chunk', 'narration.done', 'narration.reset']);

export const GET: RequestHandler = async ({ request, url }) => {
	const storyId = url.searchParams.get('storyId');
	const replayLimit = Math.max(0, Math.min(100, Number(url.searchParams.get('replay') ?? 25)));
	const encoder = new TextEncoder();
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	let unsubscribe: (() => void) | null = null;
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const send = (event: string, data: unknown) => {
				try {
					controller.enqueue(encoder.encode(sse(event, data)));
				} catch {
					// Client disconnected between ticks.
				}
			};
			const close = () => {
				if (heartbeat) clearInterval(heartbeat);
				heartbeat = null;
				if (unsubscribe) unsubscribe();
				unsubscribe = null;
				try {
					controller.close();
				} catch {
					// Already closed.
				}
			};

			const connected = publishEngineEvent({
				storyId,
				type: 'engine.connected',
				data: {
					serverTime: new Date().toISOString(),
					storyId,
					streams: ['command_progress', 'narration_chunks', 'state_cache_job_events'],
				},
			});
			send('engine.connected', connected);
			unsubscribe = subscribeEngineEvents(storyId, (event) => {
				if (RUN_STREAM_ONLY.has(event.type)) return;
				send(event.type, event);
			});
			if (replayLimit > 0) {
				const replay = getRecentEngineEvents(storyId, 500).filter((event) => !NOT_REPLAYED.has(event.type)).slice(-replayLimit);
				for (const event of replay) send(event.type, event);
			}
			if (storyId) {
				try {
				const [projection, cache] = await Promise.all([
					// Only counts, vault and cache are sent; the smallest windows keep the hello from loading the whole story.
					getCampaignProjection(storyId, { entryLimit: 1, entityLimit: 0, chapterLimit: 1, arcLimit: 1, sagaLimit: 1 }),
					getEngineCacheStatus(storyId),
				]);
				publishEngineEvent({
					storyId,
					type: 'campaign.status',
					data: projectionStatus(projection),
				});
				publishEngineEvent({
					storyId,
					type: 'cache.status',
					data: { cache },
				});
			} catch (error) {
				publishEngineEvent({
					storyId,
					type: 'engine.error',
					data: {
						error: error instanceof Error ? error.message : String(error),
					},
				});
			}
		}
		publishEngineEvent({
			storyId,
			type: 'engine.ready',
			data: {
				serverTime: new Date().toISOString(),
				storyId,
			},
		});
		heartbeat = setInterval(() => {
			publishEngineEvent({
				storyId,
				type: 'engine.heartbeat',
				data: { serverTime: new Date().toISOString(), storyId },
			});
		}, 15_000);
			request.signal.addEventListener('abort', close, { once: true });
		},
		cancel() {
			if (heartbeat) clearInterval(heartbeat);
			heartbeat = null;
			if (unsubscribe) unsubscribe();
			unsubscribe = null;
		},
	});

	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
		},
	});
};
