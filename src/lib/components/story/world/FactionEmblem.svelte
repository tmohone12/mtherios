<script lang="ts">
	import { monogram } from './factionDisplay';

	/** A square monogram, so a faction never reads as one of the round people avatars. Decorative: the name sits beside it. */
	type Props = { name: string; size?: 24 | 40 };

	let { name, size = 40 }: Props = $props();
</script>

<span class="emblem" class:is-small={size === 24} aria-hidden="true">{monogram(name)}</span>

<style>
	.emblem { display: inline-grid; flex-shrink: 0; place-items: center; width: 40px; height: 40px; border-radius: var(--r-md); background: var(--bg-tertiary); box-shadow: inset 0 0 0 1px var(--border-secondary); color: var(--text-accent); font: var(--weight-medium) var(--fs-16) / 1 var(--font-display); letter-spacing: 0.02em; }
	.emblem.is-small { width: 24px; height: 24px; border-radius: var(--r-sm); font-size: var(--fs-12); letter-spacing: 0; }
</style>
