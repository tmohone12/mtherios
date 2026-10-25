<script lang="ts">
	import { onMount } from 'svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { Button, Field, Notice, Section, StatRow } from '$lib/components/ui';

	let { projectId, gameId, projects, onDirtyChange, onBusyChange, onMoved }: { projectId: string; gameId: string; projects: { id: string; name?: string }[]; onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void; onMoved: (destination: string) => Promise<void> } = $props();

	type Shared = { id: string; title: string; folder: string };
	type Review = { expectedSnapshot: string; compatible: boolean; conflicts: string[]; counts: { gameDocuments: number; sharedDocuments: number; types: number; folders: number; canonical: number }; dependencies: Shared[]; availableShared: Shared[]; notice: string };

	let destination = $state(''), selected = $state<string[]>([]), available = $state<Shared[]>([]), review = $state<Review | null>(null), busy = $state(false), message = $state('');
	$effect(() => onDirtyChange(Boolean(destination || selected.length || review)));
	$effect(() => onBusyChange(busy));
	onMount(() => () => { onDirtyChange(false); onBusyChange(false); });

	// Same commands and arguments as before (storyId '__app__'); only the transport is shared now.
	async function call(apply = false) {
		busy = true; message = '';
		try {
			const result = await postEngineCommand('__app__', apply ? 'content.games.move' : 'content.games.previewMove', { projectId, gameId, destinationProjectId: destination, sharedItemIds: selected, ...(apply ? { expectedSnapshot: review?.expectedSnapshot } : {}) }) as Review;
			if (apply) { const movedTo = destination; destination = ''; selected = []; review = null; await onMoved(movedTo); }
			else { review = result; available = result.availableShared; }
		} catch (error) { review = null; message = error instanceof Error ? error.message : String(error); }
		finally { busy = false; }
	}
	function discard() { destination = ''; selected = []; review = null; message = ''; }
</script>

<div class="migration" aria-label="Move story to another shelf">
	<p class="ui-hint">Keep this story's identities, canon and history. Referenced shared documents are copied automatically. Use the preview to choose additional shared rules or lore to bring along. Other shared documents stay on this shelf; the destination shelf's settings and shared documents apply after the move.</p>
	{#if message}<Notice tone="danger">{message}</Notice>{/if}

	<fieldset disabled={busy}>
		<Field label="Destination shelf">
			{#snippet children(f)}
				<select class="ui-select" id={f.id} bind:value={destination} onchange={() => review = null}>
					<option value="">Choose a shelf</option>
					{#each projects.filter(p => p.id !== projectId) as project}<option value={project.id}>{project.name ?? project.id}</option>{/each}
				</select>
			{/snippet}
		</Field>

		{#if available.length}
			<Section title="Additional shared documents" level={3} count={selected.length}>
				<ul class="checks">
					{#each available as item}
						<li><label class="check"><input type="checkbox" value={item.id} bind:group={selected} onchange={() => review = null} /><span>{item.title}</span><span class="ui-hint">{item.folder || 'Root'}</span></label></li>
					{/each}
				</ul>
			</Section>
		{/if}

		<div class="actions"><Button disabled={!destination} onclick={() => call()}>Preview story move</Button></div>

		{#if review}
			<section class="preview" aria-label="Story move preview">
				<StatRow items={[{ label: 'Story documents', value: review.counts.gameDocuments }, { label: 'Shared copies', value: review.counts.sharedDocuments }, { label: 'Types', value: review.counts.types }, { label: 'Saved folders', value: review.counts.folders }, { label: 'Canonical entries', value: review.counts.canonical }]} />
				{#if review.notice}<p class="ui-hint">{review.notice}</p>{/if}
				{#if review.dependencies.length}
					<div class="deps">
						<p class="ui-label">Shared documents to copy</p>
						<ul class="list">{#each review.dependencies as item}<li>{item.title} · {item.folder || 'Root'}</li>{/each}</ul>
					</div>
				{/if}
				{#if review.conflicts.length}
					<Notice tone="danger" title="Resolve these conflicts and preview again">
						<ul class="list">{#each review.conflicts as conflict, index (index)}<li>{conflict}</li>{/each}</ul>
					</Notice>
				{/if}
				<div class="actions"><Button variant="primary" loading={busy} disabled={!review.compatible} onclick={() => call(true)}>Apply story move</Button></div>
			</section>
		{/if}

		<div class="actions footer"><Button variant="ghost" disabled={!destination && !selected.length && !review && !message} onclick={discard}>Discard story move</Button></div>
	</fieldset>
	{#if busy}<p class="ui-hint" role="status">Checking story dependencies…</p>{/if}
</div>

<style>
	.migration { display: grid; gap: var(--space-4); min-width: 0; }
	fieldset { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.footer { padding-top: var(--space-3); box-shadow: 0 -1px 0 var(--border-secondary); }
	.checks { display: grid; gap: 2px; }
	.check { display: flex; flex-wrap: wrap; align-items: center; gap: 4px var(--space-2); min-height: 36px; color: var(--text-primary); font-size: var(--fs-14); overflow-wrap: anywhere; }
	.check input[type='checkbox'] { width: 16px; height: 16px; flex-shrink: 0; }
	.preview { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.deps { display: grid; gap: 4px; }
	.list { display: grid; gap: 2px; padding-left: 1.1em; color: var(--text-secondary); font-size: var(--fs-13); list-style: disc; }
	.list li { overflow-wrap: anywhere; }
	@media (max-width: 639px) { .check { min-height: var(--tap); } }
</style>
