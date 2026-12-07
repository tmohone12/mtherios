/** A request that got no answer inside its time limit. Callers treat it like an unreachable server and ask again. */
export class RequestTimeoutError extends Error {
	timeoutMs: number;

	constructor(timeoutMs: number) {
		const seconds = Math.round(timeoutMs / 1000);
		super(`The story server did not answer within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`);
		this.name = 'RequestTimeoutError';
		this.timeoutMs = timeoutMs;
	}
}

/**
 * Runs a request with a time limit. iOS suspends a backgrounded app with its requests in flight, and one of them
 * can stay pending for ever after the app returns; whatever waits on it then waits for ever too. After
 * `timeoutMs` the request is told to stop through `signal` and the returned promise rejects with
 * `RequestTimeoutError`, whether or not the request reacts to the signal. The limit covers everything `run`
 * awaits, the response body included. No limit when `timeoutMs` is missing or not positive.
 *
 * A timer and an AbortController rather than `AbortSignal.timeout`, which iOS Safari has only from 16.0 and
 * which cannot settle a request that ignores its signal.
 */
export async function withRequestTimeout<T>(timeoutMs: number | null | undefined, run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return run(undefined);
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new RequestTimeoutError(timeoutMs));
			controller.abort();
		}, timeoutMs);
	});
	try {
		return await Promise.race([run(controller.signal), limit]);
	} finally {
		clearTimeout(timer);
	}
}
