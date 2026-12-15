<script lang="ts">
	type Props = {
		/** The sigil only (the name stays available to screen readers). */
		compact?: boolean;
		size?: 'sm' | 'md';
		class?: string;
	};

	let { compact = false, size = 'md', class: className = '' }: Props = $props();
</script>

<!-- The all-seeing eye above the pages of an open book. -->
<span class="brand brand--{size} {className}">
	<svg class="brand-mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
		<path class="brand-hex" d="M24 1l2.5 7L34 5l-3 6 9 1-3 5M24 1l-2.5 7L14 5l3 6-9 1 3 5M24 41 7 34 3 18l6 4 2 8 13 11 13-11 2-8 6-4-4 16-17 7Zm0 0v-6m-20 2 15 6 5 3 5-3 15-6" />
		<path class="brand-eye" d="M13.5 24c3.3-5.2 6.8-7.7 10.5-7.7s7.2 2.5 10.5 7.7c-3.3 5.2-6.8 7.7-10.5 7.7s-7.2-2.5-10.5-7.7Z" />
		<circle class="brand-pupil" cx="24" cy="24" r="4" />
		<circle class="brand-core" cx="24" cy="24" r="1.5" />
	</svg>
	{#if compact}<span class="sr-only">MythEngine</span>{:else}<span class="brand-name">MythEngine</span>{/if}
</span>

<style>
	.brand { display: inline-flex; align-items: center; gap: 7px; min-width: 0; color: var(--text-primary); }
	.brand-mark { flex-shrink: 0; width: 35px; height: 35px; }
	.brand--sm .brand-mark { width: 31px; height: 31px; }
	.brand-hex { fill: none; stroke: var(--text-accent); stroke-width: 1.8; stroke-linejoin: round; }
	.brand-eye { fill: none; stroke: var(--text-primary); stroke-width: 2; stroke-linejoin: round; }
	.brand-pupil { fill: var(--text-accent); }
	.brand-core { fill: var(--bg-primary); }
	.brand-name { font: 700 1.45rem / 1 var(--font-display); letter-spacing: -0.01em; white-space: nowrap; }
	.brand--sm .brand-name { font-size: var(--fs-16); }
</style>
