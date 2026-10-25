<script lang="ts">
	type Props = {
		/** The sigil only (the name stays available to screen readers). */
		compact?: boolean;
		size?: 'sm' | 'md';
		class?: string;
	};

	let { compact = false, size = 'md', class: className = '' }: Props = $props();
</script>

<!-- The single brand mark, simplified from static/icons/mythengine-sigil.svg. Not a button. -->
<span class="brand brand--{size} {className}">
	<svg class="brand-mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
		<path class="brand-hex" d="M24 5 7 14.5v19L24 43l17-9.5v-19L24 5Z" />
		<path class="brand-eye" d="M13.5 24c3.3-5.2 6.8-7.7 10.5-7.7s7.2 2.5 10.5 7.7c-3.3 5.2-6.8 7.7-10.5 7.7s-7.2-2.5-10.5-7.7Z" />
		<circle class="brand-pupil" cx="24" cy="24" r="4" />
		<circle class="brand-core" cx="24" cy="24" r="1.5" />
	</svg>
	{#if compact}<span class="sr-only">MythEngine</span>{:else}<span class="brand-name">MythEngine</span>{/if}
</span>

<style>
	.brand { display: inline-flex; align-items: center; gap: 10px; min-width: 0; color: var(--text-primary); }
	.brand-mark { flex-shrink: 0; width: 28px; height: 28px; }
	.brand--sm .brand-mark { width: 22px; height: 22px; }
	.brand-hex { fill: none; stroke: var(--text-accent); stroke-width: 2.25; stroke-linejoin: round; }
	.brand-eye { fill: none; stroke: var(--text-primary); stroke-width: 2; stroke-linejoin: round; }
	.brand-pupil { fill: var(--text-accent); }
	.brand-core { fill: var(--bg-primary); }
	.brand-name { font: var(--weight-medium) 1.0625rem / 1 var(--font-display); letter-spacing: -0.01em; white-space: nowrap; }
	.brand--sm .brand-name { font-size: var(--fs-16); }
</style>
