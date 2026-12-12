<script lang="ts">
	/**
	 * One flat list row for the World panel: optional leading avatar or icon, a title, a muted meta line,
	 * body text and trailing actions. With onclick, the title becomes a button whose hit area covers the
	 * row (a stretched link), so trailing actions stay separate buttons instead of nesting inside one.
	 */
	import type { Snippet } from 'svelte';

	type Props = {
		title: string;
		/** Accessible name of the row button when it differs from the title. */
		label?: string;
		/** Plain meta text, or a snippet of spans that .ui-meta separates with dots. */
		meta?: string | Snippet;
		current?: boolean;
		onclick?: () => void;
		leading?: Snippet;
		trailing?: Snippet;
		children?: Snippet;
		class?: string;
	};

	let { title, label, meta, current = false, onclick, leading, trailing, children, class: className = '' }: Props = $props();
</script>

<div class="list-row {className}" class:is-interactive={Boolean(onclick)} class:is-current={current}>
	{#if leading}<div class="list-row-leading">{@render leading()}</div>{/if}
	<div class="list-row-main">
		{#if onclick}
			<button type="button" class="list-row-title list-row-link" aria-label={label} aria-current={current ? 'true' : undefined} onclick={onclick}>{title}</button>
		{:else}
			<p class="list-row-title">{title}</p>
		{/if}
		{#if meta}
			<p class="ui-meta list-row-meta">{#if typeof meta === 'string'}<span>{meta}</span>{:else}{@render meta()}{/if}</p>
		{/if}
		{#if children}<div class="list-row-body">{@render children()}</div>{/if}
	</div>
	{#if trailing}<div class="list-row-trailing">{@render trailing()}</div>{/if}
</div>

<style>
	.list-row { position: relative; display: flex; align-items: flex-start; gap: var(--space-3); min-width: 0; padding: var(--space-2); margin-inline: calc(var(--space-2) * -1); border-radius: var(--r-md); }
	.list-row.is-interactive { transition: background-color var(--dur-1) var(--ease-out); }
	.list-row.is-interactive:hover { background: var(--tint-1); }
	.list-row-leading { display: flex; flex-shrink: 0; align-items: center; min-height: 24px; color: var(--text-muted); }
	.list-row-main { display: grid; flex: 1 1 auto; gap: 2px; min-width: 0; }
	.list-row-title { min-width: 0; overflow-wrap: anywhere; color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); text-align: left; }
	.is-current .list-row-title, .is-current .list-row-leading { color: var(--text-accent); }
	.list-row-link { justify-self: start; padding: 0; border-radius: var(--r-sm); }
	.list-row-link::after { content: ''; position: absolute; inset: 0; border-radius: var(--r-md); }
	.list-row-link:focus-visible { outline: none; }
	.list-row-link:focus-visible::after { outline: 2px solid var(--focus-ring); outline-offset: 0; }
	.list-row-meta { margin: 0; }
	.list-row-body { min-width: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.list-row-trailing { position: relative; z-index: 1; display: flex; flex-shrink: 0; align-items: center; gap: var(--space-1); max-width: 45%; }
	/* A badge longer than the trailing column is clipped rather than squeezing the title to one letter per line. */
	.list-row-trailing :global(.ui-pill) { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.list-row-body :global(a), .list-row-body :global(button) { position: relative; z-index: 1; }
</style>
