<script lang="ts">
	import type { PersonalPeriod } from '$lib/contracts/personalLore';
	import { Disclosure, Field } from '$lib/components/ui';

	let { row = $bindable(), position }: { row: PersonalPeriod; position: number } = $props();
</script>

<div class="period">
	<Field label="Visibility">
		{#snippet children(f)}
			<select class="ui-select" id={f.id} value={row.visibility ?? 'public'}
				onchange={event => { row.visibility = event.currentTarget.value === 'holder_only' ? 'holder_only' : 'public'; }}>
				<option value="holder_only">Character only</option>
				<option value="public">Public</option>
			</select>
		{/snippet}
	</Field>
	<Disclosure summary="When it applies" meta={row.from == null && row.until == null ? 'Always' : (row.from ?? 0) + ' – ' + (row.until ?? 'ongoing')}>
		<div class="dates">
			<Field label="From position">
				{#snippet children(f)}<input class="ui-input" id={f.id} type="number" min="0" step="1" placeholder="Start" bind:value={row.from} />{/snippet}
			</Field>
			<Field label="Until position">
				{#snippet children(f)}<input class="ui-input" id={f.id} type="number" min="1" step="1" placeholder="Ongoing" bind:value={row.until} />{/snippet}
			</Field>
		</div>
		<p class="ui-hint">The story is at position {position}. The end position is the first one excluded. Leave either end blank for no limit.</p>
	</Disclosure>
</div>

<style>
	.period { display: grid; gap: var(--space-2); min-width: 0; }
	.dates { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: var(--space-2); }
</style>
