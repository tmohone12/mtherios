<script lang="ts">
	import type { Snippet } from 'svelte';
	import Button from './Button.svelte';
	import Disclosure from './Disclosure.svelte';
	import Notice from './Notice.svelte';
	import StatRow from './StatRow.svelte';

	type Conflict = { message: string; sourceId?: string; destinationId?: string };

	type Props = {
		title: string;
		counts?: Array<{ label: string; value: number }>;
		conflicts: Conflict[];
		/** The caller's verdict that the reviewed bundle can be imported now. */
		ready: boolean;
		busy?: boolean;
		confirmLabel: string;
		onconfirm: () => void | Promise<void>;
		oncancel: () => void;
		/** Destination picker (shelf, story) shown above the verdict. */
		destination?: Snippet;
		class?: string;
	};

	let { title, counts = [], conflicts, ready, busy = false, confirmLabel, onconfirm, oncancel, destination, class: className = '' }: Props = $props();

	const conflictCount = $derived(conflicts.length);
	const hasIds = $derived(conflicts.some(conflict => conflict.sourceId || conflict.destinationId));
</script>

<section class="review ui-card {className}" aria-label={title}>
	<h3 class="review-title">{title}</h3>
	{#if counts.length}<StatRow items={counts} />{/if}
	{#if destination}<div class="review-destination">{@render destination()}</div>{/if}

	{#if conflictCount === 0}
		<Notice tone="success">No conflicts. The bundle is validated again during import.</Notice>
	{:else}
		<Notice tone="danger">{conflictCount} {conflictCount === 1 ? 'conflict' : 'conflicts'} found. Nothing has been imported.</Notice>
		<ul class="review-conflicts">
			{#each conflicts as conflict, index (index)}
				<li>{conflict.message}</li>
			{/each}
		</ul>
		{#if hasIds}
			<Disclosure summary="Details" quiet>
				<ul class="review-ids">
					{#each conflicts as conflict, index (index)}
						{#if conflict.sourceId || conflict.destinationId}
							<li>
								{#if conflict.sourceId}<span>Source <code>{conflict.sourceId}</code></span>{/if}
								{#if conflict.destinationId}<span>Destination <code>{conflict.destinationId}</code></span>{/if}
							</li>
						{/if}
					{/each}
				</ul>
			</Disclosure>
		{/if}
	{/if}

	<div class="review-actions">
		<Button variant="ghost" onclick={oncancel} disabled={busy}>Cancel</Button>
		<Button variant="primary" loading={busy} disabled={!ready} onclick={() => void onconfirm()}>{confirmLabel}</Button>
	</div>
</section>

<style>
	.review { display: grid; gap: var(--space-3); }
	.review-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.review-conflicts { display: grid; gap: var(--space-1); padding-left: 1.25em; color: var(--text-secondary); font-size: var(--fs-13); list-style: disc; }
	.review-ids { display: grid; gap: var(--space-2); color: var(--text-muted); font-size: var(--fs-12); }
	.review-ids li { display: flex; flex-wrap: wrap; gap: 4px 12px; }
	.review-ids code { font-family: var(--font-mono); color: var(--text-secondary); overflow-wrap: anywhere; }
	.review-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
</style>
