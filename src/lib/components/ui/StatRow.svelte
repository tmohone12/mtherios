<script lang="ts">
	type Item = { label: string; value: string | number; hint?: string; tone?: 'neutral' | 'warning' | 'danger' };

	type Props = {
		items: Item[];
		/** inline: 'Label value · Label value'. tiles: a 12px muted label over a 20px tabular value. */
		layout?: 'inline' | 'tiles';
		class?: string;
	};

	let { items, layout = 'inline', class: className = '' }: Props = $props();

	const format = (value: string | number) => (typeof value === 'number' ? value.toLocaleString() : value);
</script>

<dl class="stats stats--{layout} {className}">
	{#each items as item, index (`${index}:${item.label}`)}
		<div class="stat" class:is-warning={item.tone === 'warning'} class:is-danger={item.tone === 'danger'} title={item.hint}>
			<dt class="stat-label">{item.label}</dt>
			<dd class="stat-value">{format(item.value)}</dd>
		</div>
	{/each}
</dl>

<style>
	.stats { min-width: 0; margin: 0; }
	.stats--inline { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; font-size: var(--fs-13); }
	.stats--inline .stat { display: inline-flex; align-items: baseline; gap: 6px; }
	.stats--inline .stat-label { color: var(--text-muted); }
	.stats--inline .stat-value { color: var(--text-primary); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; }
	.stats--tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr)); gap: var(--space-4) var(--space-6); }
	.stats--tiles .stat { display: grid; gap: 2px; min-width: 0; }
	.stats--tiles .stat-label { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.stats--tiles .stat-value { color: var(--text-primary); font-size: 1.25rem; font-weight: var(--weight-medium); line-height: var(--lh-tight); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	.stat-value { margin: 0; }
	.stat.is-warning .stat-value { color: var(--warning); }
	.stat.is-danger .stat-value { color: var(--danger); }
</style>
