export function isStandalone(displayMode: boolean, navigatorStandalone = false): boolean {
	return displayMode || navigatorStandalone;
}

export function isIosSafari(userAgent: string, platform = '', maxTouchPoints = 0): boolean {
	const ios = /iPad|iPhone|iPod/.test(userAgent)
		|| (platform === 'MacIntel' && maxTouchPoints > 1);
	return ios && /Safari/i.test(userAgent) && !/(CriOS|FxiOS|EdgiOS|OPiOS)/i.test(userAgent);
}

/** While the app stays open and visible it asks for a new version this often. */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60_000;
/** Returning to the foreground or coming back online asks again, but never more often than this. */
export const UPDATE_CHECK_MIN_GAP_MS = 30_000;
/** A page that reloaded for an update does not reload by itself again within this time. */
export const AUTO_RELOAD_COOLDOWN_MS = 60_000;
/** Reload falls back to a plain reload when the new service worker has not taken over by then. */
export const RELOAD_FALLBACK_MS = 4_000;

/** How long a look for a new service worker (`registration.update()`) may hold up what comes after it. */
export const UPDATE_LOOKUP_LIMIT_MS = 3_000;

/** Resolves when `work` settles or after `limitMs`, whichever is first. Never rejects; the work itself goes on. */
export function settleWithin(work: PromiseLike<unknown> | undefined | null, limitMs: number): Promise<void> {
	if (!work) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, limitMs);
		const done = () => { clearTimeout(timer); resolve(); };
		Promise.resolve(work).then(done, done);
	});
}

/**
 * The player tapped Reload on the update notice. Looks for a new service worker first, for at most
 * `UPDATE_LOOKUP_LIMIT_MS` (on a resumed iOS app that look can stay pending for ever), then activates a waiting
 * worker and reloads when it takes over or after `RELOAD_FALLBACK_MS`, or reloads at once. Every path ends in
 * `reload`, whatever fails on the way.
 */
export async function reloadForUpdate<Worker>(input: {
	/** `registration.update()`; undefined when there is no registration. */
	lookForUpdate: () => PromiseLike<unknown> | undefined | null;
	/** The worker waiting to take over a page that has a controller, read after the look; null when there is none. */
	waitingWorker: () => Worker | null | undefined;
	/** Tells the waiting worker to take over (`SKIP_WAITING`); the page reloads on `controllerchange`. */
	activate: (worker: Worker) => void;
	reload: () => void;
}): Promise<void> {
	try {
		await settleWithin(input.lookForUpdate(), UPDATE_LOOKUP_LIMIT_MS);
		const waiting = input.waitingWorker();
		if (waiting) {
			input.activate(waiting);
			// The timer covers a browser that never reports the takeover.
			setTimeout(input.reload, RELOAD_FALLBACK_MS);
			return;
		}
	} catch {
		// No registration, a worker that is gone, a browser quirk: a plain reload still loads the new build.
	}
	input.reload();
}

export type UpdateCheckReason = 'launch' | 'foreground' | 'online' | 'interval';

/**
 * Whether to ask the server for a new version now. An installed iOS app is resumed, not reloaded, so the browser
 * never checks on its own: the app checks on launch, on every return to the foreground and at an interval.
 */
export function shouldCheckForUpdate(input: {
	reason: UpdateCheckReason;
	now: number;
	lastCheckAt: number | null;
	online: boolean;
	visible: boolean;
}): boolean {
	if (!input.online || !input.visible) return false;
	if (input.reason === 'launch' || input.lastCheckAt === null) return true;
	const gap = input.now - input.lastCheckAt;
	return gap >= (input.reason === 'interval' ? UPDATE_CHECK_INTERVAL_MS : UPDATE_CHECK_MIN_GAP_MS);
}

/** The `version` field of GET /api/app/version, or null when the answer is not usable. */
export function parseServerVersion(body: unknown): string | null {
	if (!body || typeof body !== 'object') return null;
	const version = (body as { version?: unknown }).version;
	return typeof version === 'string' && version.trim() ? version.trim() : null;
}

/** True when the server runs a different build than the one this page was built from. */
export function buildChanged(clientVersion: string | null | undefined, serverVersion: string | null | undefined): boolean {
	return Boolean(clientVersion && serverVersion && clientVersion !== serverVersion);
}

export type UpdateNotice = 'none' | 'ready' | 'stuck';

/**
 * Which update notice to show. `stuck` means the page already reloaded for this very server build and still
 * runs the old one, so another Reload would only repeat itself: the app has to be closed and opened again.
 */
export function updateNotice(input: {
	waitingWorker: boolean;
	clientVersion: string | null | undefined;
	serverVersion: string | null | undefined;
	reloadedFor: string | null | undefined;
}): UpdateNotice {
	const changed = buildChanged(input.clientVersion, input.serverVersion);
	if (changed && input.reloadedFor && input.reloadedFor === input.serverVersion) return 'stuck';
	return changed || input.waitingWorker ? 'ready' : 'none';
}

export type ControllerChangeAction = 'reload' | 'notify' | 'ignore';

/**
 * What a page does when a new service worker takes control of it.
 * - The first worker claiming a page that had none is not an update: nothing happens.
 * - The player tapped Reload here: reload once.
 * - Another tab activated the update: reload only when nothing would be interrupted (no turn running, no
 *   unsent text) and this page did not just reload; otherwise keep the notice and let the player choose.
 */
export function controllerChangeAction(input: {
	hadController: boolean;
	requested: boolean;
	reloading: boolean;
	blocked: boolean;
	recentlyReloaded: boolean;
}): ControllerChangeAction {
	if (input.reloading || !input.hadController) return 'ignore';
	if (input.requested) return 'reload';
	return input.blocked || input.recentlyReloaded ? 'notify' : 'reload';
}

/** The record left in sessionStorage by a reload for an update, read back to stop reload loops. */
export interface UpdateReloadRecord {
	/** The server build the reload was for ('' when only a waiting worker was known). */
	version: string;
	at: number;
}

export function encodeUpdateReload(record: UpdateReloadRecord): string {
	return JSON.stringify(record);
}

export function decodeUpdateReload(value: string | null | undefined): UpdateReloadRecord | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value) as Partial<UpdateReloadRecord>;
		return typeof parsed?.version === 'string' && typeof parsed.at === 'number' && Number.isFinite(parsed.at)
			? { version: parsed.version, at: parsed.at }
			: null;
	} catch {
		return null;
	}
}

export function recentlyReloadedForUpdate(record: UpdateReloadRecord | null, now: number): boolean {
	return record !== null && now - record.at >= 0 && now - record.at < AUTO_RELOAD_COOLDOWN_MS;
}

const reloadBlockers = new Set<string>();

/** A surface with work a reload would interrupt (a running turn, unsent text) holds a named blocker. */
export function setReloadBlocker(key: string, blocked: boolean): void {
	if (blocked) reloadBlockers.add(key);
	else reloadBlockers.delete(key);
}

/** True while an automatic reload would interrupt the player. A tapped Reload is never blocked. */
export function reloadBlocked(): boolean {
	return reloadBlockers.size > 0;
}
