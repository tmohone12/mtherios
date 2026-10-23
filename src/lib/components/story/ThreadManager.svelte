<script lang="ts">
	import { Pencil, Save } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { saveBackendPlotEdit } from '$lib/services/backendMemory';
	import { isDeletedThread, type PlotEdit } from '$lib/contracts/plotEditing';
	import { Button, EmptyState, Field, Notice, Pill, Section, Switch } from '$lib/components/ui';

	let editing = $state<string | null>(null);
	let description = $state('');
	let status = $state<'open' | 'imminent' | 'stalled' | 'closed' | 'deleted'>('open');
	let significance = $state<'minor' | 'moderate' | 'major' | 'critical'>('moderate');
	let version = $state(0);
	let busy = $state(false);
	let error = $state('');
	let showHistory = $state(false);
	let confirming = $state<string | null>(null);
	const threads = $derived(story.campaignProjection?.threads ?? []);
	const visible = $derived(threads.filter(row => showHistory || !['closed', 'abandoned', 'resolved'].includes(String(row.status))));
	function begin(row: Record<string, unknown>) {
		editing = String(row.id); description = String(row.description ?? '');
		status = isDeletedThread(row.closureReason) ? 'deleted' : ['closed', 'resolved', 'abandoned'].includes(String(row.status)) ? 'closed' : row.status as typeof status;
		significance = row.significance as typeof significance;
		version = Number(story.campaignProjection?.story.serverVersion);
		error = ''; confirming = null;
	}
	async function save() {
		if (!story.currentStory || !editing) return;
		busy = true; error = '';
		try {
			await saveBackendPlotEdit(story.currentStory, { target: 'thread', serverVersion: version, threadId: editing, description, status, significance } satisfies PlotEdit);
			await story.pullBackendProjection(); editing = null; confirming = null;
		} catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { busy = false; }
	}
	function significanceTone(value: unknown): 'neutral' | 'warning' | 'danger' {
		return value === 'critical' ? 'danger' : value === 'major' ? 'warning' : 'neutral';
	}
</script>

<Section title="Story threads" level={3} count={visible.length} description="Edit the continuity the GM uses. Closing or deleting removes linked Director pressure and cancels future linked beats. Past events remain history. Reopening does not replay cancelled beats.">
	<div class="threads">
		<Switch label="Show closed and deleted threads" bind:checked={showHistory} />
		{#if error}<Notice tone="danger">{error}</Notice>{/if}
		{#each visible as row (row.id)}
			<article class="thread">
				{#if editing === row.id}
					<div class="thread-form">
						<Field label="Thread description">
							{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="5" bind:value={description} disabled={busy}></textarea>{/snippet}
						</Field>
						<div class="thread-form-grid">
							<Field label="Thread status">
								{#snippet children({ id })}<select {id} class="ui-select" bind:value={status} disabled={busy}><option value="open">Open</option><option value="imminent">Imminent</option><option value="stalled">Stalled</option><option value="closed">Closed</option><option value="deleted">Deleted (recoverable)</option></select>{/snippet}
							</Field>
							<Field label="Significance">
								{#snippet children({ id })}<select {id} class="ui-select" bind:value={significance} disabled={busy}><option>minor</option><option>moderate</option><option>major</option><option>critical</option></select>{/snippet}
							</Field>
						</div>
						<div class="thread-actions">
							<Button variant="primary" size="sm" icon={Save} loading={busy} disabled={!description.trim()} onclick={save}>Save thread</Button>
							<Button variant="ghost" size="sm" disabled={busy} onclick={() => editing = null}>Cancel</Button>
						</div>
					</div>
				{:else}
					<p class="thread-text">{row.description}</p>
					<p class="ui-meta">
						<span>{isDeletedThread(row.closureReason) ? 'deleted' : row.status}</span>
						<span><Pill tone={significanceTone(row.significance)}>{row.significance}</Pill></span>
					</p>
					<div class="thread-actions">
						<Button variant="ghost" size="sm" icon={Pencil} disabled={busy} onclick={() => begin(row)}>Edit / reopen</Button>
						{#if !['closed', 'abandoned', 'resolved'].includes(String(row.status))}<Button variant="ghost" size="sm" disabled={busy} onclick={() => { begin(row); status = 'closed'; }}>Mark closed</Button>{/if}
						{#if !isDeletedThread(row.closureReason)}<Button variant="ghost" size="sm" class="is-danger" disabled={busy} onclick={() => confirming = String(row.id)}>Delete thread</Button>{/if}
					</div>
					{#if confirming === row.id}
						<Notice tone="warning">
							Delete this thread? It will be hidden and its future beats cancelled. You can restore it from history.
							{#snippet actions()}
								<Button variant="danger" size="sm" loading={busy} onclick={() => { begin(row); status = 'deleted'; void save(); }}>Confirm deletion</Button>
								<Button variant="ghost" size="sm" disabled={busy} onclick={() => confirming = null}>Cancel deletion</Button>
							{/snippet}
						</Notice>
					{/if}
				{/if}
			</article>
		{:else}
			<EmptyState compact title="No {showHistory ? '' : 'active '}story threads." />
		{/each}
	</div>
</Section>

<style>
	.threads { display: grid; gap: var(--space-4); min-width: 0; }
	.thread { display: grid; gap: var(--space-2); min-width: 0; }
	.thread-text { color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
	.thread-form { display: grid; gap: var(--space-3); padding: var(--space-3); border-radius: var(--r-lg); background: var(--tint-1); }
	.thread-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
	.thread-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
	@media (max-width: 639px) { .thread-form-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
