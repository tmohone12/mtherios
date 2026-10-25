<script lang="ts">
	import { Share } from 'lucide-svelte';
	import { Button, Notice } from '$lib/components/ui';
	import { onMount } from 'svelte';
	import { isIosSafari, isStandalone } from '$lib/utils/pwa';

	let online = $state(true);
	let reconnecting = $state(false);
	let showInstallCoach = $state(false);
	let updateReady = $state(false);
	let waitingWorker = $state<ServiceWorker | null>(null);
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

	function dismissInstallCoach() {
		showInstallCoach = false;
		localStorage.setItem('nightChronicleInstallCoachDismissed', 'true');
	}

	function reloadUpdate() {
		if (waitingWorker) waitingWorker.postMessage({ type: 'SKIP_WAITING' });
		else location.reload();
	}

	onMount(() => {
		online = navigator.onLine;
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
		};
		addEventListener('offline', handleOffline);
		addEventListener('online', handleOnline);

		const inspectRegistration = (registration: ServiceWorkerRegistration) => {
			if (registration.waiting) {
				waitingWorker = registration.waiting;
				updateReady = true;
			}
			registration.addEventListener('updatefound', () => {
				const installing = registration.installing;
				installing?.addEventListener('statechange', () => {
					if (installing.state === 'installed' && navigator.serviceWorker.controller) {
						waitingWorker = registration.waiting ?? installing;
						updateReady = true;
					}
				});
			});
		};

		let handleControllerChange: (() => void) | null = null;
		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.ready.then(inspectRegistration);
			let refreshing = false;
			handleControllerChange = () => {
				if (!refreshing) { refreshing = true; location.reload(); }
			};
			navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
		}

		return () => {
			removeEventListener('offline', handleOffline);
			removeEventListener('online', handleOnline);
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

{#if updateReady}
	<div class="pwa-toast pwa-bottom pwa-update">
		<Notice title="A new version is ready">
			Reload to update the app shell.
			{#snippet actions()}<Button variant="primary" size="sm" onclick={reloadUpdate}>Reload</Button>{/snippet}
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
	.pwa-install { z-index: calc(var(--z-dialog) + 10); }
	.pwa-update { z-index: calc(var(--z-dialog) + 30); }
</style>
