import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestTimeoutError, withRequestTimeout } from './requestTimeout';

describe('a request with a time limit', () => {
	afterEach(() => vi.useRealTimers());

	it('gives up on a request that never settles, and tells it to stop', async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		// iOS can leave a request made before a suspend pending for ever; it may not even react to the abort.
		const hung = withRequestTimeout(15_000, given => { signal = given; return new Promise<string>(() => {}); });
		const outcome = hung.then(() => 'settled', error => error);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const error = await outcome;
		expect(error).toBeInstanceOf(RequestTimeoutError);
		expect((error as RequestTimeoutError).message).toBe('The story server did not answer within 15 seconds.');
		expect(signal?.aborted).toBe(true);
	});

	it('returns the answer of a request that settles in time and leaves no timer behind', async () => {
		vi.useFakeTimers();
		await expect(withRequestTimeout(15_000, async () => 'answer')).resolves.toBe('answer');
		expect(vi.getTimerCount()).toBe(0);
		await expect(withRequestTimeout(15_000, async () => { throw new TypeError('Load failed'); })).rejects.toBeInstanceOf(TypeError);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('sets no limit when none is asked for', async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined = new AbortController().signal;
		await expect(withRequestTimeout(undefined, async given => { signal = given; return 1; })).resolves.toBe(1);
		expect(signal).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});
});
