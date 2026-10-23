<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ChevronRight } from 'lucide-svelte';

	type Props = {
		summary: string | Snippet;
		/** Muted trailing text in the summary row, such as a count. */
		meta?: string;
		open?: boolean;
		/** Text-only summary with no fill, for in-line detail such as raw IDs. */
		quiet?: boolean;
		class?: string;
		children: Snippet;
	};

	let { summary, meta, open = $bindable(false), quiet = false, class: className = '', children }: Props = $props();
</script>

<details class="disclosure {className}" class:is-quiet={quiet} bind:open>
	<summary class="disclosure-summary">
		<ChevronRight size={16} class="disclosure-chevron" aria-hidden="true" />
		<span class="disclosure-text">{#if typeof summary === 'string'}{summary}{:else}{@render summary()}{/if}</span>
		{#if meta}<span class="disclosure-meta">{meta}</span>{/if}
	</summary>
	<div class="disclosure-body">{@render children()}</div>
</details>

<style>
	.disclosure { min-width: 0; border-radius: var(--r-md); background: var(--bg-secondary); }
	.disclosure-summary {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		min-height: var(--control-h);
		padding: 0 var(--space-3);
		border-radius: inherit;
		color: var(--text-secondary);
		font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui);
		list-style: none;
		user-select: none;
	}
	.disclosure-summary::-webkit-details-marker { display: none; }
	.disclosure-summary::marker { content: ''; }
	.disclosure-summary:hover { color: var(--text-primary); }
	.disclosure-summary :global(.disclosure-chevron) { flex-shrink: 0; color: var(--text-muted); transition: transform var(--dur-2) var(--ease-out); }
	.disclosure[open] > .disclosure-summary :global(.disclosure-chevron) { transform: rotate(90deg); }
	.disclosure-text { flex: 1 1 auto; min-width: 0; }
	.disclosure-meta { flex-shrink: 0; color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-regular); }
	.disclosure-body { padding: 0 var(--space-3) var(--space-3); }
	.disclosure.is-quiet { background: transparent; }
	.disclosure.is-quiet > .disclosure-summary { min-height: 28px; padding: 0; color: var(--text-muted); font-size: var(--fs-12); }
	.disclosure.is-quiet > .disclosure-body { padding: var(--space-2) 0 0; }
	/* Quiet summaries stay 28px with a mouse and grow to the 44px target on phone and touch. */
	@media (max-width: 639px), (pointer: coarse) {
		.disclosure.is-quiet > .disclosure-summary { min-height: var(--tap); }
	}
</style>
