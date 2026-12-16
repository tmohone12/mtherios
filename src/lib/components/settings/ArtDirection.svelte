<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Field, Notice } from '$lib/components/ui';
	import { artStyles, getDirection, saveDirection, type Direction } from '$lib/services/imageDirection';

	let { storyId }: { storyId: string } = $props();
	const kinds = { scene: 'Scene', portrait: 'Portrait', location: 'Location' };
	let kind = $state<keyof typeof kinds>('scene');
	let data = $state<Direction>();
	let busy = $state(false);
	let message = $state('');
	let error = $state('');
	let saved = $state('');
	const dirty = $derived(data && JSON.stringify(data.settings) !== saved);
	const selected = $derived(data?.profiles.find(p => p.id === data?.settings.profileId));
	const missing = $derived(data?.settings.profileId && !selected);

	async function sync(save = false) {
		if (busy || !storyId) return;
		busy = true;
		message = error = '';
		try {
			data = save && data ? await saveDirection(storyId, data.settings) : await getDirection(storyId);
			saved = JSON.stringify(data.settings);
			if (save) message = 'Art direction saved for this story.';
		} catch {
			error = save ? 'Save not confirmed. Your edits are still here. Check the settings and retry.' : 'Could not load art direction. Check your connection and reload.';
		} finally {
			busy = false;
		}
	}
	onMount(() => { void sync(); });
</script>

<section class="models-section direction" aria-labelledby="art-direction">
	<h4 id="art-direction">Campaign art direction</h4>
	{#if !storyId}
		<p class="ui-hint">Open a saved story to set its style, instructions and optional text model.</p>
	{:else}
		<p class="ui-hint">Saved on the server for this story only. New prompts use these settings without changing narration or your image model.</p>
		{#if data}
			{@const { settings, profiles, defaults } = data}
			<Field label="Art style">
				{#snippet children(f)}
					<select class="ui-select" id={f.id} bind:value={settings.style} disabled={busy}>
						{#each Object.entries(artStyles) as [id, label] (id)}<option value={id}>{label}</option>{/each}
					</select>
				{/snippet}
			</Field>
			{#if settings.style === 'custom'}
				<Field label="Custom style" hint="Describe the medium, palette or finish in up to 600 characters.">
					{#snippet children(f)}
						<textarea class="ui-input" id={f.id} aria-describedby={f.describedBy} rows="3" maxlength="600" disabled={busy} bind:value={settings.custom}></textarea>
					{/snippet}
				</Field>
			{/if}
			<Field label="Instructions for">
				{#snippet children(f)}
					<select class="ui-select" id={f.id} bind:value={kind} disabled={busy}>
						{#each Object.entries(kinds) as [id, label] (id)}<option value={id}>{label}</option>{/each}
					</select>
				{/snippet}
			</Field>
			<Field label={`${kinds[kind]} instructions`} hint="Leave blank for the default, or write up to 800 characters.">
				{#snippet children(f)}
					<textarea class="ui-input" id={f.id} aria-describedby={f.describedBy} rows="4" maxlength="800" disabled={busy} bind:value={settings.templates[kind]}></textarea>
				{/snippet}
			</Field>
			<p class="ui-hint">Default: {defaults[kind]}</p>
			<div class="actions">
				<Button variant="secondary" disabled={busy} onclick={() => { settings.templates[kind] = defaults[kind]; }}>Copy default to edit</Button>
				<Button variant="ghost" disabled={busy || !settings.templates[kind]} onclick={() => { settings.templates[kind] = ''; }}>Reset to default</Button>
			</div>
			<Field label="Prompt text model" hint={selected?.label ?? 'Local drafts are free. AI drafts are optional and may incur text charges.'}>
				{#snippet children(f)}
					<select class="ui-select" id={f.id} aria-describedby={f.describedBy} bind:value={settings.profileId} disabled={busy}>
						<option value={null}>Local only</option>
						{#if missing}<option disabled value={settings.profileId}>Saved model unavailable</option>{/if}
						{#each profiles as profile (profile.id)}<option value={profile.id}>{profile.label}</option>{/each}
					</select>
				{/snippet}
			</Field>
			{#if missing || !profiles.length}
				<p class="ui-hint">Choose Local only or configure a text model in Settings → Models, then reload.</p>
			{/if}
		{/if}
		{#if error}<Notice tone="warning">{error}</Notice>{/if}
		<p class="ui-hint" role="status">{busy ? 'Syncing art direction…' : dirty ? 'Unsaved changes' : message}</p>
		<div class="actions">
			{#if data}
				<Button variant="primary" disabled={busy || !dirty || !!missing || (data.settings.style === 'custom' && !data.settings.custom.trim())} onclick={() => void sync(true)}>Save direction</Button>
			{/if}
			<Button variant="ghost" disabled={busy} onclick={() => void sync()}>{dirty ? 'Discard edits and reload' : 'Reload'}</Button>
		</div>
	{/if}
</section>

<style>
	.direction { min-width: 0; overflow-wrap: anywhere; grid-template-columns: minmax(0, 1fr); }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	select, textarea { width: 100%; min-width: 0; font-size: var(--fs-16); text-overflow: ellipsis; }
	select, .actions :global(button) { min-height: 44px; }
</style>
