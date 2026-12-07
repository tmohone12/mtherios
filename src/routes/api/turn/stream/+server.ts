import type { RequestHandler } from '@sveltejs/kit';
import { turnRequestSchema } from '$lib/contracts/memory';
import { executeTurnSubmitCommand } from '$lib/server/engine/turnFacade';

const encoder = new TextEncoder();

function sse(event: string, data: unknown): Uint8Array {
	return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export const POST: RequestHandler = async ({ request }) => {
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const enqueue = (event: string, data: unknown) => {
				if (request.signal.aborted) return;
				try {
					controller.enqueue(sse(event, data));
				} catch {
					// The browser may close the stream while the provider is unwinding.
				}
			};
			try {
				const body = await request.json();
				const parsed = turnRequestSchema.parse(body);
				enqueue('start', { storyId: parsed.storyId, clientTurnId: parsed.clientTurnId });
				enqueue('status', { stage: 'processing' });
				// The turn is a durable agent run: a client that goes away (a locked phone, a dropped connection) stops
				// reading, not the paid turn. `agent.run.cancel` is the only way to stop it; the same client turn ID
				// returns the same run when the request is sent again.
				const result = await executeTurnSubmitCommand(parsed, {
					agentTurnOptions: {
						onGmActivity: (activity) => {
							enqueue('gm.activity', activity);
						},
						onNarrationChunk: (text) => {
							enqueue('narration.chunk', {
								storyId: parsed.storyId,
								clientTurnId: parsed.clientTurnId,
								text,
							});
						},
					},
				});
				if ('status' in result) enqueue('pending', result);
				else enqueue('narration', { text: result.narration });
				enqueue('done', result);
			} catch (error) {
				enqueue('error', { error: error instanceof Error ? error.message : String(error) });
			} finally {
				try {
					controller.close();
				} catch {
					// Already closed by the client.
				}
			}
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
