/**
 * System health store: the runtime status behind the System page and the rail/More status dot.
 * It refreshes when the app starts and when the window regains focus (at most once a minute);
 * there is no interval polling.
 */

import { fetchEngineCacheStatus, repairBackendWikiNow } from '$lib/services/serverStories';
import { projectBackendStatus, verdict as computeVerdict, wikiRepairMessage, type SystemVerdict } from '$lib/services/systemHealth';
import type { EngineCacheStatus } from '$lib/contracts/engine';

const MIN_REFRESH_INTERVAL_MS = 60_000;

type JsonRecord = Record<string, unknown>;

/** The JSON body of a status route, or null. /api/health answers 503 with a body when unconfigured. */
async function readStatus(url: string, requireOk: boolean): Promise<JsonRecord | null> {
	const response = await fetch(url);
	if (requireOk && !response.ok) throw new Error(`${url} answered ${response.status}`);
	const body = await response.json().catch(() => null);
	return body && typeof body === 'object' && !Array.isArray(body) ? body as JsonRecord : null;
}

class SystemHealthStore {
	/** /api/app/status */
	app = $state.raw<JsonRecord | null>(null);
	/** /api/health */
	health = $state.raw<JsonRecord | null>(null);
	/** /api/wiki/status */
	wiki = $state.raw<JsonRecord | null>(null);
	cache = $state.raw<EngineCacheStatus | null>(null);
	checkedAt = $state<number | null>(null);
	loading = $state(false);
	/** Why /api/app/status could not be read, if it could not. */
	error = $state('');
	repairing = $state(false);

	projection = $derived(projectBackendStatus(this.app));
	verdict: SystemVerdict = $derived(this.error && !this.projection
		? { state: 'error', attentionCount: 1 }
		: computeVerdict(this.projection, this.health, this.cache));

	private inflight: Promise<void> | null = null;

	/** Fetches app status, health, wiki status and cache stats in parallel. */
	refresh(): Promise<void> {
		this.inflight ??= this.load().finally(() => {
			this.inflight = null;
		});
		return this.inflight;
	}

	/** Refreshes unless the last check is under a minute old. */
	refreshIfStale(): Promise<void> {
		if (this.inflight) return this.inflight;
		if (this.checkedAt !== null && Date.now() - this.checkedAt < MIN_REFRESH_INTERVAL_MS) return Promise.resolve();
		return this.refresh();
	}

	private async load() {
		this.loading = true;
		const [appStatus, health, wiki, cache] = await Promise.allSettled([
			readStatus('/api/app/status', true),
			readStatus('/api/health', false),
			readStatus('/api/wiki/status', false),
			fetchEngineCacheStatus(),
		]);
		if (appStatus.status === 'fulfilled') {
			this.app = appStatus.value;
			this.error = '';
		} else {
			this.app = null;
			this.error = appStatus.reason instanceof Error ? appStatus.reason.message : 'Runtime status unavailable';
		}
		this.health = health.status === 'fulfilled' ? health.value : null;
		this.wiki = wiki.status === 'fulfilled' ? wiki.value : null;
		this.cache = cache.status === 'fulfilled' ? cache.value : null;
		this.checkedAt = Date.now();
		this.loading = false;
	}

	/** Runs the wiki vault and index repair, refreshes, and returns the result message. Throws on failure. */
	async repairWiki(): Promise<string> {
		this.repairing = true;
		try {
			const message = wikiRepairMessage(await repairBackendWikiNow());
			await this.refresh();
			return message;
		} finally {
			this.repairing = false;
		}
	}

	/** Checks now and whenever the window regains focus. Returns the cleanup. */
	start(): () => void {
		if (typeof window === 'undefined') return () => {};
		void this.refreshIfStale();
		const onFocus = () => void this.refreshIfStale();
		const onVisible = () => {
			if (document.visibilityState === 'visible') onFocus();
		};
		window.addEventListener('focus', onFocus);
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			window.removeEventListener('focus', onFocus);
			document.removeEventListener('visibilitychange', onVisible);
		};
	}
}

export const systemHealth = new SystemHealthStore();
