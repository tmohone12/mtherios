import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('$lib/server/engine/turnFacade', () => ({ executeTurnSubmitCommand: mocks.submit }));

import { POST } from './+server';

const turn = { storyId: 'story_a', clientTurnId: 'turn_1', playerText: 'I open the gate.', localVersion: 3 };

function post(signal?: AbortSignal) {
	const request = new Request('http://local.test/api/turn/stream', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(turn),
		signal,
	});
	return POST({ request } as Parameters<typeof POST>[0]);
}

describe('POST /api/turn/stream', () => {
	beforeEach(() => { mocks.submit.mockReset(); });

	it('streams progress, narration chunks and the result', async () => {
		mocks.submit.mockImplementation(async (_turn, handlers) => {
			await handlers.agentTurnOptions.onNarrationChunk('The gate ');
			await handlers.agentTurnOptions.onNarrationChunk('opens.');
			return { narration: 'The gate opens.' };
		});
		const body = await (await post()).text();
		expect(body).toContain('event: start');
		expect(body.match(/event: narration\.chunk/g)).toHaveLength(2);
		expect(body).toContain('event: done');
	});

	it('does not cancel an accepted turn when the client goes away', async () => {
		const client = new AbortController();
		let finish!: (value: unknown) => void;
		let turnSignal: AbortSignal | undefined;
		const accepted = new Promise<void>(resolve => {
			mocks.submit.mockImplementation((_turn, handlers) => {
				turnSignal = handlers.agentTurnOptions.signal;
				resolve();
				return new Promise(done => { finish = done; });
			});
		});
		const response = await post(client.signal);
		await accepted;
		// The phone locks or the network drops: the request ends, the paid turn must not.
		client.abort();
		expect(turnSignal?.aborted ?? false).toBe(false);
		finish({ narration: 'The gate opens.' });
		await response.body?.cancel().catch(() => {});
	});
});
