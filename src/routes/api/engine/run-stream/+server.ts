import type { RequestHandler } from '@sveltejs/kit';
import { getActiveRunNarration, listAgentRunEvents } from '$lib/server/engine/agentRuns';
import { subscribeEngineEvents } from '$lib/server/engine/events';
import { apiError } from '$lib/server/memory/http';

export const GET: RequestHandler = async ({ request, url }) => {
  const storyId = url.searchParams.get('storyId') ?? '';
  const runId = url.searchParams.get('runId') ?? '';
  const rawCursor = request.headers.get('last-event-id') ?? url.searchParams.get('after') ?? '0';
  const initialCursor = Number(rawCursor);
  if (!Number.isSafeInteger(initialCursor) || initialCursor < 0) return new Response('Invalid event cursor.', { status: 400 });
  try { await listAgentRunEvents({ storyId, runId, after: initialCursor, limit: 1 }); }
  catch (error) { return apiError(error); }
  const encoder = new TextEncoder();
  let cursor = initialCursor;
  let timer: ReturnType<typeof setInterval> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let busy = false;
  const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled']);
  const cleanup = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    unsubscribe?.();
    unsubscribe = null;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (eventType: string, data: unknown, id?: number) => {
        if (request.signal.aborted) return;
        try {
          const prefix = id !== undefined ? `id: ${id}\n` : '';
          controller.enqueue(encoder.encode(`${prefix}event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };
      const tick = async () => {
        if (busy || request.signal.aborted) return;
        busy = true;
        try {
          const events = await listAgentRunEvents({ storyId, runId, after: cursor, limit: 100 });
          let finished = false;
          for (const event of events) {
            cursor = Number(event.seq);
            send(event.event_type, event.data, cursor);
            if (TERMINAL_EVENTS.has(event.event_type)) finished = true;
          }
          if (finished) {
            if (timer) clearInterval(timer);
            timer = null;
            unsubscribe?.();
            unsubscribe = null;
          }
        } catch {
          cleanup();
          try { controller.close(); } catch { /* disconnected */ }
        } finally { busy = false; }
      };
      const existingNarration = getActiveRunNarration(runId);
      if (existingNarration) {
        send('narration.snapshot', { runId, text: existingNarration });
      }
      unsubscribe = subscribeEngineEvents(storyId, evt => {
        if (evt.type === 'narration.chunk' && evt.data.runId === runId && typeof evt.data.text === 'string') {
          send('narration.chunk', { runId, text: evt.data.text });
        } else if (evt.type === 'narration.done' && evt.data.runId === runId) {
          send('narration.done', { runId });
        } else if (evt.type === 'narration.reset' && evt.data.runId === runId) {
          send('narration.reset', { runId });
        } else if (evt.type === 'state.changed' && (evt.data.agentRun as { runId?: string } | undefined)?.runId === runId) {
          void tick();
        }
      });
      void tick();
      timer = setInterval(() => void tick(), 2000);
      heartbeat = setInterval(() => {
        if (request.signal.aborted) return;
        try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { cleanup(); }
      }, 15_000);
      request.signal.addEventListener('abort', () => { cleanup(); try { controller.close(); } catch { /* disconnected */ } }, { once: true });
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } });
};
