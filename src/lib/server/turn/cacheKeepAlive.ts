/**
 * Keeps the narrator's prompt cache warm between turns.
 *
 * Gemini's automatic cache (the only kind Gemini 4 has; no cache with a lifetime of our choosing exists for it)
 * forgets a prefix that is not read again within about three minutes. Measured on synthetic text through
 * OpenRouter, 2026-12-08: after one request the same prefix was read from cache 45, 75, 105, 135 and 165 s later,
 * and not 3, 6 or 12 minutes later; with a small request every 100 s it was still read after 500 s. A player who
 * thinks for four minutes therefore paid for the whole request again, which was most of the misses in play (hits
 * by gap: under 2 minutes 93%, 2 to 5 minutes 53%, 5 to 15 minutes 23%).
 *
 * After a turn commits, the turn's own first request is sent again, word for word, every `intervalMs` with almost
 * no output allowed, at most `count` times, and stopped the moment the next turn starts. The next turn shares all
 * of that request but its tail (engine/agentRuns.ts says why it is not the next turn's opening that is sent). A cached read costs about 6% of the input price and the
 * last 2,050 tokens of a request are never read from cache, so a keep-alive on a 55,000-token request costs about
 * a cent when it reads the cache, and the miss it prevents about nine. The default (8 requests, 75 s apart) covers
 * a pause of ten minutes.
 *
 * Only for models whose cache is automatic and short-lived (Gemini). Claude's cache is written with a one-hour
 * lifetime and needs none. `MTHERIOS_CACHE_KEEPALIVE` sets the count; `0` turns it off.
 */

/**
 * 75 s apart, 8 times (ten minutes), since 2026-12-08; the first setting was 120 s, 4 times. In three weeks of
 * narrator calls the cache was read after a gap of 60 to 90 s 23 times in 24, after 90 to 120 s 19 in 25, and after
 * 120 to 150 s 29 in 38: at 120 s about one keep-alive in four found nothing and paid for the whole request
 * (16 requests on a 65,000-token story cost $0.61, not the $0.16 a read each time would have).
 */
export const DEFAULT_KEEPALIVE_COUNT = 8;
export const KEEPALIVE_INTERVAL_MS = 75_000;

/** How many keep-alive requests follow a turn. Unset or unreadable means the default; `0` is off. */
export function cacheKeepAliveCount(env: Record<string, string | undefined> = process.env): number {
	const raw = env.MTHERIOS_CACHE_KEEPALIVE?.trim();
	if (!raw) return DEFAULT_KEEPALIVE_COUNT;
	if (/^(off|false|no)$/i.test(raw)) return 0;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.min(12, Math.trunc(value)) : DEFAULT_KEEPALIVE_COUNT;
}

/** Whether this model's cache needs to be kept warm: an automatic cache with a short life. */
export function keepAliveSuits(model: string | null | undefined): boolean {
	return /gemini/i.test(model ?? '');
}

const scheduled = new Map<string, { timer: ReturnType<typeof setTimeout>; token: symbol }>();

/** Stops the keep-alive of a story: its next turn has started, or the story is gone. */
export function cancelCacheKeepAlive(storyId: string): void {
	const entry = scheduled.get(storyId);
	if (entry) clearTimeout(entry.timer);
	scheduled.delete(storyId);
}

/**
 * Sends `send` every `intervalMs`, `count` times, replacing whatever was scheduled for the story. A failed send
 * ends the series: the cache is then cold anyway, and a provider that is failing should not be asked again.
 * A `send` that resolves to `false` found nothing left to keep warm (the dialogue changed) and ends it quietly.
 */
export function scheduleCacheKeepAlive(storyId: string, send: () => Promise<unknown>,
	options: { count?: number; intervalMs?: number } = {}): void {
	cancelCacheKeepAlive(storyId);
	const count = options.count ?? cacheKeepAliveCount(), intervalMs = options.intervalMs ?? KEEPALIVE_INTERVAL_MS;
	if (count <= 0) return;
	const token = Symbol(storyId);
	const arm = (remaining: number) => {
		const timer = setTimeout(async () => {
			if (scheduled.get(storyId)?.token !== token) return;
			try { if (await send() === false) { cancelIf(); return; } } catch (error) { console.warn(`[cache keep-alive] ${storyId}: stopped after a failed send: ${error instanceof Error ? error.message : String(error)}`); cancelIf(); return; }
			if (scheduled.get(storyId)?.token !== token) return;
			if (remaining > 1) arm(remaining - 1); else scheduled.delete(storyId);
		}, intervalMs);
		// Never keeps the process alive on its own.
		(timer as { unref?: () => void }).unref?.();
		scheduled.set(storyId, { timer, token });
	};
	const cancelIf = () => { if (scheduled.get(storyId)?.token === token) scheduled.delete(storyId); };
	arm(count);
}
