<script lang="ts">
	import Brand from './Brand.svelte';

	type Props = {
		title: string;
		subtitle?: string;
		/** Fill the parent instead of the whole visual viewport. */
		inline?: boolean;
	};

	let { title, subtitle, inline = false }: Props = $props();
</script>

<div class="splash" class:app-shell={!inline} class:is-inline={inline} role="status" aria-live="polite">
	<span class="splash-mark"><Brand compact /></span>
	<p class="splash-title">{title}</p>
	{#if subtitle}<p class="splash-subtitle">{subtitle}</p>{/if}
</div>

<style>
	.splash { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--space-3); padding: var(--space-6); background: var(--bg-primary); text-align: center; }
	.splash.is-inline { flex: 1 1 auto; min-height: 16rem; background: transparent; }
	.splash-mark { margin-bottom: var(--space-2); animation: splash-breathe 1.8s var(--ease-in-out) infinite; }
	.splash-mark :global(.brand-mark) { width: 44px; height: 44px; }
	.splash-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-22) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; }
	.splash-subtitle { color: var(--text-muted); font-size: var(--fs-14); }
	@keyframes splash-breathe {
		0%, 100% { opacity: 1; }
		50% { opacity: 0.55; }
	}
	@media (prefers-reduced-motion: reduce) { .splash-mark { animation: none; } }
</style>
