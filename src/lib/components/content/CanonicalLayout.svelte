<script lang="ts">
	import { canonicalLayoutValue, type CanonicalTypeDefinition } from '$lib/contracts/canonicalTypes';
	let { definition, record }: { definition: CanonicalTypeDefinition; record: Record<string, unknown> } = $props();
	function display(value: unknown) { return value === undefined || value === null ? '—' : typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
</script>

<section aria-label="Canonical layout preview" class="layout-preview">
	{#if !definition.layout.length}<p class="ui-hint">No fields selected for this layout.</p>{/if}
	{#each definition.layout as section}
		<div class="layout-section">
			<p class="layout-title">{section.title}</p>
			<dl>
				{#each section.fields as field}
					<div class="layout-row"><dt>{field.label}</dt><dd>{display(canonicalLayoutValue(record, field.path))}</dd></div>
				{/each}
			</dl>
		</div>
	{/each}
</section>

<style>
	.layout-preview { display: grid; gap: var(--space-4); min-width: 0; }
	.layout-section { display: grid; gap: var(--space-2); min-width: 0; }
	.layout-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	dl { display: grid; gap: var(--space-2); margin: 0; }
	.layout-row { display: grid; gap: 2px; min-width: 0; }
	dt { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	dd { margin: 0; color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
