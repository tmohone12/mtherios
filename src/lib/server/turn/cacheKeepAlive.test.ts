import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheKeepAliveCount, cancelCacheKeepAlive, keepAliveSuits, scheduleCacheKeepAlive } from './cacheKeepAlive';

it('ends quietly when a send finds nothing left to keep warm', async () => {
	vi.useFakeTimers();
	try {
		let sends = 0;
		scheduleCacheKeepAlive('story_stale', async () => { sends += 1; return false; }, { count: 3, intervalMs: 1_000 });
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sends).toBe(1);
	} finally { vi.useRealTimers(); }
});

describe('cache keep-alive', () => {
	beforeEach(() => { vi.useFakeTimers(); });
	afterEach(() => { cancelCacheKeepAlive('story'); vi.useRealTimers(); });

	it('sends at each interval and stops after the count', async () => {
		const send = vi.fn(async () => undefined);
		scheduleCacheKeepAlive('story', send, { count: 3, intervalMs: 1000 });
		await vi.advanceTimersByTimeAsync(999);
		expect(send).toHaveBeenCalledTimes(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(send).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(3);
	});

	it('stops when the next turn starts', async () => {
		const send = vi.fn(async () => undefined);
		scheduleCacheKeepAlive('story', send, { count: 4, intervalMs: 1000 });
		await vi.advanceTimersByTimeAsync(1000);
		cancelCacheKeepAlive('story');
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('a new schedule replaces the old one', async () => {
		const first = vi.fn(async () => undefined), second = vi.fn(async () => undefined);
		scheduleCacheKeepAlive('story', first, { count: 4, intervalMs: 1000 });
		scheduleCacheKeepAlive('story', second, { count: 1, intervalMs: 1000 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(first).toHaveBeenCalledTimes(0);
		expect(second).toHaveBeenCalledTimes(1);
	});

	it('gives up after a failed send', async () => {
		const send = vi.fn(async () => { throw new Error('provider down'); });
		scheduleCacheKeepAlive('story', send, { count: 4, intervalMs: 1000 });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('reads its setting and only suits short-lived automatic caches', () => {
		expect(cacheKeepAliveCount({})).toBe(8);
		expect(cacheKeepAliveCount({ MTHERIOS_CACHE_KEEPALIVE: '0' })).toBe(0);
		expect(cacheKeepAliveCount({ MTHERIOS_CACHE_KEEPALIVE: 'off' })).toBe(0);
		expect(cacheKeepAliveCount({ MTHERIOS_CACHE_KEEPALIVE: '2' })).toBe(2);
		expect(keepAliveSuits('google/gemini-4-argon')).toBe(true);
		expect(keepAliveSuits('claude-opus-5-5')).toBe(false);
	});
});
