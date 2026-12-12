import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	AUTO_RELOAD_COOLDOWN_MS,
	RELOAD_FALLBACK_MS,
	UPDATE_LOOKUP_LIMIT_MS,
	reloadForUpdate,
	settleWithin,
	UPDATE_CHECK_INTERVAL_MS,
	UPDATE_CHECK_MIN_GAP_MS,
	buildChanged,
	controllerChangeAction,
	decodeUpdateReload,
	encodeUpdateReload,
	isIosSafari,
	isStandalone,
	parseServerVersion,
	recentlyReloadedForUpdate,
	reloadBlocked,
	setReloadBlocker,
	shouldCheckForUpdate,
	updateNotice,
} from './pwa';

describe('PWA environment detection', () => {
	it('recognizes display-mode and iOS standalone launches', () => {
		expect(isStandalone(true, false)).toBe(true);
		expect(isStandalone(false, true)).toBe(true);
		expect(isStandalone(false, false)).toBe(false);
	});

	it('shows the coach only for Safari on iOS-class devices', () => {
		expect(isIosSafari('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1')).toBe(true);
		expect(isIosSafari('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/120 Mobile Safari/604.1')).toBe(false);
		expect(isIosSafari('Mozilla/5.0 AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15', 'MacIntel', 5)).toBe(true);
	});
});

describe('when the app asks for a new version', () => {
	const base = { now: 1_000_000, lastCheckAt: null as number | null, online: true, visible: true };

	it('checks on launch and on the first chance after it', () => {
		expect(shouldCheckForUpdate({ ...base, reason: 'launch' })).toBe(true);
		expect(shouldCheckForUpdate({ ...base, reason: 'launch', lastCheckAt: base.now - 1 })).toBe(true);
		expect(shouldCheckForUpdate({ ...base, reason: 'foreground' })).toBe(true);
	});

	it('checks on every return to the foreground, but not in a burst', () => {
		expect(shouldCheckForUpdate({ ...base, reason: 'foreground', lastCheckAt: base.now - UPDATE_CHECK_MIN_GAP_MS })).toBe(true);
		expect(shouldCheckForUpdate({ ...base, reason: 'foreground', lastCheckAt: base.now - UPDATE_CHECK_MIN_GAP_MS + 1 })).toBe(false);
		expect(shouldCheckForUpdate({ ...base, reason: 'online', lastCheckAt: base.now - 5_000 })).toBe(false);
	});

	it('checks at a modest interval while the app stays open', () => {
		expect(shouldCheckForUpdate({ ...base, reason: 'interval', lastCheckAt: base.now - UPDATE_CHECK_INTERVAL_MS })).toBe(true);
		expect(shouldCheckForUpdate({ ...base, reason: 'interval', lastCheckAt: base.now - UPDATE_CHECK_INTERVAL_MS + 1_000 })).toBe(false);
	});

	it('never checks while offline or hidden', () => {
		expect(shouldCheckForUpdate({ ...base, reason: 'launch', online: false })).toBe(false);
		expect(shouldCheckForUpdate({ ...base, reason: 'interval', visible: false, lastCheckAt: 0 })).toBe(false);
	});
});

describe('comparing the running build with the server', () => {
	it('reads the version the server reports', () => {
		expect(parseServerVersion({ version: ' 1796615066071 ' })).toBe('1796615066071');
		expect(parseServerVersion({ version: '' })).toBeNull();
		expect(parseServerVersion({ version: 5 })).toBeNull();
		expect(parseServerVersion('<html>502</html>')).toBeNull();
		expect(parseServerVersion(null)).toBeNull();
	});

	it('reports a change only when both builds are known and differ', () => {
		expect(buildChanged('a', 'b')).toBe(true);
		expect(buildChanged('a', 'a')).toBe(false);
		expect(buildChanged('a', null)).toBe(false);
		expect(buildChanged('', 'b')).toBe(false);
	});

	it('shows the notice for a waiting worker or for a changed build, even without a worker', () => {
		expect(updateNotice({ waitingWorker: false, clientVersion: 'a', serverVersion: 'a', reloadedFor: null })).toBe('none');
		expect(updateNotice({ waitingWorker: true, clientVersion: 'a', serverVersion: 'a', reloadedFor: null })).toBe('ready');
		expect(updateNotice({ waitingWorker: false, clientVersion: 'a', serverVersion: 'b', reloadedFor: null })).toBe('ready');
		expect(updateNotice({ waitingWorker: false, clientVersion: 'a', serverVersion: null, reloadedFor: null })).toBe('none');
	});

	it('says the update is stuck when a reload for this build left the old one running', () => {
		expect(updateNotice({ waitingWorker: false, clientVersion: 'a', serverVersion: 'b', reloadedFor: 'b' })).toBe('stuck');
		// A newer build than the one already reloaded for is an ordinary update again.
		expect(updateNotice({ waitingWorker: false, clientVersion: 'a', serverVersion: 'c', reloadedFor: 'b' })).toBe('ready');
		// After a successful reload the builds match and the old record means nothing.
		expect(updateNotice({ waitingWorker: false, clientVersion: 'b', serverVersion: 'b', reloadedFor: 'b' })).toBe('none');
	});
});

describe('a new service worker taking control', () => {
	const base = { hadController: true, requested: false, reloading: false, blocked: false, recentlyReloaded: false };

	it('reloads once when the player tapped Reload, whatever is open', () => {
		expect(controllerChangeAction({ ...base, requested: true, blocked: true, recentlyReloaded: true })).toBe('reload');
		expect(controllerChangeAction({ ...base, requested: true, reloading: true })).toBe('ignore');
	});

	it('does not reload the first time a worker claims the page', () => {
		expect(controllerChangeAction({ ...base, hadController: false })).toBe('ignore');
		expect(controllerChangeAction({ ...base, hadController: false, requested: true })).toBe('ignore');
	});

	it('does not reload under a running turn or unsent text unless asked', () => {
		expect(controllerChangeAction({ ...base, blocked: true })).toBe('notify');
		expect(controllerChangeAction(base)).toBe('reload');
	});

	it('does not reload twice in a row by itself', () => {
		expect(controllerChangeAction({ ...base, recentlyReloaded: true })).toBe('notify');
	});
});

describe('the reload record', () => {
	it('round-trips and rejects damaged values', () => {
		expect(decodeUpdateReload(encodeUpdateReload({ version: 'b', at: 42 }))).toEqual({ version: 'b', at: 42 });
		expect(decodeUpdateReload(null)).toBeNull();
		expect(decodeUpdateReload('true')).toBeNull();
		expect(decodeUpdateReload('{"version":1,"at":"x"}')).toBeNull();
		expect(decodeUpdateReload('not json')).toBeNull();
	});

	it('counts as recent only inside the cooldown', () => {
		expect(recentlyReloadedForUpdate({ version: 'b', at: 1_000 }, 1_000 + AUTO_RELOAD_COOLDOWN_MS - 1)).toBe(true);
		expect(recentlyReloadedForUpdate({ version: 'b', at: 1_000 }, 1_000 + AUTO_RELOAD_COOLDOWN_MS)).toBe(false);
		expect(recentlyReloadedForUpdate(null, 1_000)).toBe(false);
	});
});

describe('reload blockers', () => {
	afterEach(() => { setReloadBlocker('turn', false); setReloadBlocker('draft', false); });

	it('blocks while any surface holds one', () => {
		expect(reloadBlocked()).toBe(false);
		setReloadBlocker('turn', true);
		setReloadBlocker('draft', true);
		setReloadBlocker('turn', false);
		expect(reloadBlocked()).toBe(true);
		setReloadBlocker('draft', false);
		expect(reloadBlocked()).toBe(false);
	});
});

describe('the Reload button of the update notice', () => {
	afterEach(() => vi.useRealTimers());

	function harness(overrides: Partial<Parameters<typeof reloadForUpdate>[0]> = {}) {
		const calls: string[] = [];
		const input: Parameters<typeof reloadForUpdate>[0] = {
			lookForUpdate: () => Promise.resolve(),
			waitingWorker: () => null,
			activate: () => { calls.push('activate'); },
			reload: () => { calls.push('reload'); },
			...overrides,
		};
		return { input, calls };
	}

	it('reloads even when the browser never answers the look for a new worker', async () => {
		vi.useFakeTimers();
		// registration.update() can stay pending for ever on a resumed iOS app; the tap must not wait on it.
		const { input, calls } = harness({ lookForUpdate: () => new Promise(() => {}) });
		const done = reloadForUpdate(input);
		await vi.advanceTimersByTimeAsync(UPDATE_LOOKUP_LIMIT_MS - 1);
		expect(calls).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(calls).toEqual(['reload']);
		expect(UPDATE_LOOKUP_LIMIT_MS).toBe(3_000);
	});

	it('reloads at once when the look for a new worker fails or there is no worker to ask', async () => {
		const failed = harness({ lookForUpdate: () => Promise.reject(new Error('offline')) });
		await reloadForUpdate(failed.input);
		expect(failed.calls).toEqual(['reload']);
		const thrown = harness({ lookForUpdate: () => { throw new Error('no registration'); } });
		await reloadForUpdate(thrown.input);
		expect(thrown.calls).toEqual(['reload']);
		const none = harness({ lookForUpdate: () => undefined });
		await reloadForUpdate(none.input);
		expect(none.calls).toEqual(['reload']);
	});

	it('activates a waiting worker and still reloads when the browser never reports the takeover', async () => {
		vi.useFakeTimers();
		const worker = { id: 'waiting' };
		const { input, calls } = harness({ waitingWorker: () => worker, activate: given => { calls.push(given === worker ? 'activate' : 'wrong worker'); } });
		await reloadForUpdate(input);
		expect(calls).toEqual(['activate']);
		await vi.advanceTimersByTimeAsync(RELOAD_FALLBACK_MS);
		expect(calls).toEqual(['activate', 'reload']);
	});

	it('reloads when the waiting worker cannot be told to take over', async () => {
		const { input, calls } = harness({ waitingWorker: () => ({}), activate: () => { throw new Error('worker is gone'); } });
		await reloadForUpdate(input);
		expect(calls).toEqual(['reload']);
	});

	it('waits for work only up to the limit and never rejects', async () => {
		vi.useFakeTimers();
		await expect(settleWithin(Promise.reject(new Error('offline')), 3_000)).resolves.toBeUndefined();
		await expect(settleWithin(undefined, 3_000)).resolves.toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		let done = false;
		void settleWithin(new Promise(() => {}), 3_000).then(() => { done = true; });
		await vi.advanceTimersByTimeAsync(2_999);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(done).toBe(true);
	});
});
