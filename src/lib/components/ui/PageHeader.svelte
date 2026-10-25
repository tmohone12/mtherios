<script lang="ts">
	import type { Snippet } from 'svelte';

	type Props = {
		title: string;
		/** 14px muted, at most 60ch; hidden on phone when long. */
		subtitle?: string;
		level?: 1 | 2;
		/** Small trailing meta, such as 'Checked 11:44 PM'. */
		meta?: Snippet;
		/** Stays on the title row; use IconButtons on phone. */
		actions?: Snippet;
		/** A filter row under the title. */
		below?: Snippet;
		class?: string;
	};

	let { title, subtitle, level = 1, meta, actions, below, class: className = '' }: Props = $props();

	const longSubtitle = $derived((subtitle?.length ?? 0) > 72);
</script>

<header class="page-header {className}">
	<div class="page-header-row">
		<div class="page-header-text">
			<svelte:element this={level === 1 ? 'h1' : 'h2'} class="page-title">{title}</svelte:element>
			{#if subtitle}<p class="page-subtitle" class:is-long={longSubtitle}>{subtitle}</p>{/if}
		</div>
		{#if meta}<div class="page-meta ui-meta">{@render meta()}</div>{/if}
		{#if actions}<div class="page-actions">{@render actions()}</div>{/if}
	</div>
	{#if below}<div class="page-below">{@render below()}</div>{/if}
</header>

<style>
	/* minmax(0, 1fr) keeps a long filter label in `below` from widening the header past the page. */
	.page-header { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); min-width: 0; }
	.page-header-row { display: flex; align-items: flex-start; gap: var(--space-3); min-width: 0; }
	.page-header-text { flex: 1 1 auto; min-width: 0; }
	.page-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-26) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.page-subtitle { max-width: 60ch; margin-top: 6px; color: var(--text-muted); font-size: var(--fs-14); line-height: var(--lh-ui); }
	.page-meta { flex-shrink: 0; align-self: center; }
	.page-actions { display: flex; flex-shrink: 0; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-2); }
	.page-below { min-width: 0; }
	@media (max-width: 639px) {
		.page-header-row { align-items: center; }
		.page-title { font-size: var(--fs-22); }
		.page-subtitle.is-long { display: none; }
		.page-meta { display: none; }
		.page-actions { flex-wrap: nowrap; gap: var(--space-1); }
	}
</style>
