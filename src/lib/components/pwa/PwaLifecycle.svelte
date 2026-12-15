<script lang="ts">
	import { updates } from './updates.svelte';
	import { Share } from 'lucide-svelte';
	import { dev, version as clientVersion } from '$app/environment';
	import { Button, Notice } from '$lib/components/ui';
	import { onMount } from 'svelte';
	import {
		UPDATE_CHECK_INTERVAL_MS,
		UPDATE_LOOKUP_LIMIT_MS,
		controllerChangeAction,
		decodeUpdateReload,
		encodeUpdateReload,
		isIosSafari,
		isStandalone,
		parseServerVersion,
		recentlyReloadedForUpdate,
		reloadBlocked,
		reloadForUpdate,
		settleWithin,
		shouldCheckForUpdate,
		updateNotice,
		type UpdateCheckReason,
	} from '$lib/utils/pwa';

	const RELOAD_KEY = 'mythengine:pwa-update-reload';

	let online = $state(true);
	let reconnecting = $state(false);
	let showInstallCoach = $state(false);
	let waitingWorker = $state<ServiceWorker | null>(null);
	/** The build the server last reported; null until it answers. */
	const serverVersion = $derived(updates.server);
	/** The server build this page already reloaded for (read once from sessionStorage). */
	let reloadedFor = $state<string | null>(null);
	let reloading = $state(false);
	/** Reload was tapped; the button shows as loading from that moment until the page is replaced. */
	let reloadRequested = $state(false);
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let registration: ServiceWorkerRegistration | null = null;
	let lastCheckAt: number | null = null;

	let dismissedBuild = $state<string | null>(null);
	const noticeBuild = $derived(serverVersion ?? 'waiting');
	const notice = $derived(updateNotice({ waitingWorker: waitingWorker !== null, clientVersion, serverVersion, reloadedFor }));

	function dismissInstallCoach() {
		showInstallCoach = false;
		localStorage.setItem('nightChronicleInstallCoachDismissed', 'true');
	}

	function readReloadRecord() {
		try { return decodeUpdateReload(sessionStorage.getItem(RELOAD_KEY)); } catch { return null; }
	}

	/** Reloads this page once; the record stops a second automatic reload and names a stuck update. */
	function reloadOnce() {
		if (reloading) return;
		reloading = true;
		try { sessionStorage.setItem(RELOAD_KEY, encodeUpdateReload({ version: serverVersion ?? '', at: Date.now() })); } catch { /* private mode */ }
		location.reload();
	}

	function noteWaitingWorker() {
		if (registration?.waiting && navigator.serviceWorker.controller) waitingWorker = registration.waiting;
	}

	/** Asks the browser for a new service worker and the server for its build. Safe to call often. */
	async function checkForUpdate(reason: UpdateCheckReason) {
		const now = Date.now();
		if (!shouldCheckForUpdate({ reason, now, lastCheckAt, online: navigator.onLine, visible: document.visibilityState === 'visible' })) return;
		if (updates.checking) return;
		updates.checking = true;
		lastCheckAt = now;
		// An installed iOS app is resumed, never navigated, so nothing else triggers this check. The look for a new
		// worker can stay pending on a resumed app; the version request below does not wait on it for long.
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 10000);
		try {
			await settleWithin(registration?.update().then(noteWaitingWorker), UPDATE_LOOKUP_LIMIT_MS);
			const response = await fetch('/api/app/version', { cache: 'no-store', signal: controller.signal });
			if (!response.ok) throw new Error('Version unavailable');
			const reported = parseServerVersion(await response.json());
			if (!reported) throw new Error('Invalid build');
			updates.server = reported;
			updates.checkedAt = Date.now();
			updates.failed = false;
		} catch {
			// Unreachable server: the next foreground, reconnect or interval asks again.
			lastCheckAt = null;
			updates.failed = true;
		} finally {
			clearTimeout(timeout);
			updates.checking = false;
		}
	}

	/** The player asked for the update: activate the waiting worker if there is one, then reload once (reloadForUpdate). */
	async function reloadUpdate() {
		if (reloadRequested) return;
		reloadRequested = true;
		await reloadForUpdate<ServiceWorker>({
			lookForUpdate: () => registration?.update().then(noteWaitingWorker),
			waitingWorker: () => navigator.serviceWorker?.controller ? registration?.waiting ?? waitingWorker : null,
			// controllerchange reloads the page.
			activate: waiting => waiting.postMessage({ type: 'SKIP_WAITING' }),
			reload: reloadOnce,
		});
	}

	$effect(() => {
		updates.waiting = waitingWorker !== null;
		updates.online = online;
		updates.refreshing = reloadRequested || reloading;
	});

	onMount(() => {
		updates.check = () => void checkForUpdate('launch');
		updates.refresh = () => void reloadUpdate();
		online = navigator.onLine;
		reloadedFor = readReloadRecord()?.version || null;
		const displayStandalone = matchMedia('(display-mode: standalone)').matches;
		const navigatorStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
		showInstallCoach = isIosSafari(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)
			&& !isStandalone(displayStandalone, navigatorStandalone)
			&& localStorage.getItem('nightChronicleInstallCoachDismissed') !== 'true';

		const handleOffline = () => { online = false; reconnecting = false; };
		const handleOnline = () => {
			online = true;
			reconnecting = true;
			if (reconnectTimer) clearTimeout(reconnectTimer);
			reconnectTimer = setTimeout(() => reconnecting = false, 2500);
			void checkForUpdate('online');
		};
		const handleVisibility = () => { if (document.visibilityState === 'visible') void checkForUpdate('foreground'); };
		// Safari restores a frozen page with pageshow and no visibilitychange.
		const handlePageShow = (event: PageTransitionEvent) => { if (event.persisted) void checkForUpdate('foreground'); };
		addEventListener('offline', handleOffline);
		addEventListener('online', handleOnline);
		addEventListener('pageshow', handlePageShow);
		document.addEventListener('visibilitychange', handleVisibility);
		const interval = setInterval(() => void checkForUpdate('interval'), UPDATE_CHECK_INTERVAL_MS);

		const inspectRegistration = (found: ServiceWorkerRegistration) => {
			registration = found;
			noteWaitingWorker();
			found.addEventListener('updatefound', () => {
				const installing = found.installing;
				installing?.addEventListener('statechange', () => {
					if (installing.state === 'installed' && navigator.serviceWorker.controller) waitingWorker = found.waiting ?? installing;
				});
			});
		};

		let handleControllerChange: (() => void) | null = null;
		if ('serviceWorker' in navigator) {
			// A page with no controller is being claimed for the first time; that is not an update.
			let hadController = navigator.serviceWorker.controller !== null;
			handleControllerChange = () => {
				const action = controllerChangeAction({
					hadController,
					requested: reloadRequested,
					reloading,
					blocked: reloadBlocked(),
					recentlyReloaded: recentlyReloadedForUpdate(readReloadRecord(), Date.now()),
				});
				hadController = true;
				if (action === 'reload') reloadOnce();
				// Another tab activated the update while this one is busy: keep the notice until the player reloads.
				else if (action === 'notify') void checkForUpdate('launch');
			};
			navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
			// getRegistration answers even when no worker is active yet; `ready` would wait forever after a failed install.
			void navigator.serviceWorker.getRegistration().then(found => {
				if (found) inspectRegistration(found);
				else void navigator.serviceWorker.ready.then(inspectRegistration);
			}).catch(() => {}).finally(() => void checkForUpdate('launch'));
		} else {
			void checkForUpdate('launch');
		}

		return () => {
			updates.check = updates.refresh = () => {};
			removeEventListener('offline', handleOffline);
			removeEventListener('online', handleOnline);
			removeEventListener('pageshow', handlePageShow);
			document.removeEventListener('visibilitychange', handleVisibility);
			clearInterval(interval);
			if (handleControllerChange) navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
			if (reconnectTimer) clearTimeout(reconnectTimer);
		};
	});
</script>

{#if !online || reconnecting}
	<div class="pwa-toast pwa-top">
		<Notice tone={online ? 'info' : 'warning'}>{online ? 'Reconnecting…' : 'Offline — reading and drafts remain available; turns are disabled.'}</Notice>
	</div>
{/if}

{#if showInstallCoach}
	<aside class="pwa-toast pwa-bottom pwa-install" aria-label="Install MythEngine">
		<Notice title="Add MythEngine to your Home Screen" onDismiss={dismissInstallCoach}>
			Tap <Share class="mx-0.5 inline h-4 w-4 align-text-bottom" aria-hidden="true" /> Share, then <strong>Add to Home Screen</strong>.
		</Notice>
	</aside>
{/if}

{#if !dev && notice !== 'none' && dismissedBuild !== noticeBuild}
	<div class="pwa-toast pwa-bottom pwa-update">
		<Notice title={notice === 'stuck' ? 'The update did not load' : 'A new version is ready'} tone={notice === 'stuck' ? 'warning' : 'info'} onDismiss={() => { dismissedBuild = noticeBuild; }}>
			{notice === 'stuck' ? 'Close the app completely and open it again. Your story and drafts are saved.' : 'Reload to update. Your story and drafts are saved.'}
			{#snippet actions()}<Button variant="primary" size="sm" loading={reloading || reloadRequested} onclick={() => void reloadUpdate()}>{notice === 'stuck' ? 'Try again' : 'Reload'}</Button>{/snippet}
		</Notice>
	</div>
{/if}

<style>
	/* Floating notices: an opaque overlay surface under the Notice's tone tint. */
	.pwa-toast {
		position: fixed;
		left: 12px;
		right: 12px;
		max-width: 28rem;
		margin-inline: auto;
		border-radius: var(--r-lg);
		background: var(--bg-elevated);
		box-shadow: var(--elevation-overlay);
	}
	.pwa-toast :global(.ui-notice) { min-height: var(--tap); padding: 12px 14px; border-radius: inherit; }
	.pwa-top { top: max(env(safe-area-inset-top), 12px); z-index: calc(var(--z-dialog) + 20); }
	.pwa-bottom { bottom: max(env(safe-area-inset-bottom), 12px); }
	.pwa-install { z-index: calc(var(--z-sheet) - 2); }
	.pwa-update { z-index: calc(var(--z-sheet) - 1); }
	@media (max-width: 767px) {
		.pwa-bottom { bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + 12px); }
	}
</style>