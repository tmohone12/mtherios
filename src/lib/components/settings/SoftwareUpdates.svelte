<script lang="ts">
	import { onMount } from 'svelte';
	import { version } from '$app/environment';
	import { Button, Pill } from '$lib/components/ui';
	import { reloadBlocked } from '$lib/utils/pwa';
	import { updates } from '../pwa/updates.svelte';

	let blocked = $state(false);
	const available = $derived(updates.waiting || (updates.server !== null && version !== updates.server));
	const status = $derived(!updates.online ? 'Offline' : updates.checking ? 'Checking…'
		: updates.failed ? 'Check failed' : available ? 'Update available'
		: updates.server ? 'Up to date' : 'Not checked');
	onMount(() => { updates.check(); });

	function refresh() {
		blocked = reloadBlocked();
		if (!blocked && navigator.onLine) updates.refresh();
	}
</script>

<section class="models-section" aria-label="Update status">
	<div role="status">
		<Pill tone={status === 'Up to date' ? 'success' : updates.checking ? 'neutral' : 'warning'}>{status}</Pill>
	</div>
	<dl>
		<div><dt>Installed version</dt><dd>{version}</dd></div>
		<div><dt>Hal server version</dt><dd>{updates.online && !updates.failed ? updates.server ?? '—' : 'Unavailable'}</dd></div>
		<div><dt>Last successful check</dt><dd>{updates.checkedAt ? new Date(updates.checkedAt).toLocaleString() : 'None this session'}</dd></div>
	</dl>
	{#if !updates.online || updates.failed}
		<p class="ui-hint">Check your connection to Hal and try again.</p>
	{/if}
	<div class="actions">
		<Button variant="primary" loading={updates.checking} disabled={!updates.online || updates.refreshing} onclick={() => updates.check()}>Check for updates</Button>
		<Button loading={updates.refreshing} disabled={!updates.online || updates.checking || updates.failed} onclick={refresh}>Force refresh</Button>
	</div>
	{#if blocked}
		<p role="alert">Finish the current turn or save unsent text before refreshing.</p>
	{/if}
	<p class="ui-hint">Force refresh reloads MythEngine and applies any waiting update. Saved stories and settings stay intact.</p>
</section>

<style>
	section { display: grid; gap: 16px; }
	dl { display: grid; gap: 12px; font-size: var(--fs-14); }
	dl div, .actions { display: flex; flex-wrap: wrap; gap: 6px 12px; }
	dl div { justify-content: space-between; }
	dt { color: var(--text-muted); }
	dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	@media (max-width: 480px) {
		.actions { display: grid; gap: 10px; }
		dl div { flex-direction: column; gap: 2px; }
	}
</style>
