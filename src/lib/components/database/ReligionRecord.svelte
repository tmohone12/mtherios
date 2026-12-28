<script lang="ts">
	import { Eye, LockKeyhole, X } from 'lucide-svelte';
	import { Button, Disclosure, Field, IconButton, Pill } from '$lib/components/ui';
	import { religionStatuses, statusLabels, type ReligionAffiliation, type ReligionView } from '$lib/contracts/religion';
	import { positionLabel } from './religionEditor';

	let { row = $bindable(), index, definitions, position, onRemove }: {
		row: ReligionAffiliation;
		index: number;
		definitions: ReligionView['definitions'];
		position: number;
		onRemove: () => void;
	} = $props();

	const hidden = $derived(row.visibility === 'holder_only');
	const unknown = $derived(row.status === 'unknown');
	const title = $derived(unknown ? 'Unknown affiliation' : definitions.find(def => def.id === row.ref)?.label ?? 'New record');
</script>

<section class="record" aria-label={'Religion record ' + (index + 1)}>
	<div class="heading">
		<h4>{title}</h4>
		<Pill icon={hidden ? LockKeyhole : Eye}>{hidden ? 'Private' : 'Public'}</Pill>
		<IconButton size="sm" label={'Remove record ' + (index + 1)} icon={X} onclick={onRemove} />
	</div>
	{#if !unknown}
		<Field label="Religion" required>
			{#snippet children(f)}
				<select class="ui-select" id={f.id} bind:value={row.ref}>
					<option value={undefined}>Choose a religion</option>
					{#each definitions as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
				</select>
			{/snippet}
		</Field>
	{/if}
	<div class="pair">
		<Field label="Status">
			{#snippet children(f)}
				<select class="ui-select" id={f.id} bind:value={row.status}>
					<option value={undefined}>Unspecified</option>
					{#each religionStatuses as status}<option value={status}>{statusLabels[status]}</option>{/each}
				</select>
			{/snippet}
		</Field>
		<Field label="Visibility">
			{#snippet children(f)}
				<select class="ui-select" id={f.id} value={row.visibility} onchange={e => {
					row.visibility = e.currentTarget.value === 'public' ? 'public' : 'holder_only';
					row.role = row.visibility === 'public' ? 'public' : 'private';
				}}>
					<option value="holder_only">Character only</option>
					<option value="public">Public</option>
				</select>
			{/snippet}
		</Field>
	</div>
	{#if unknown}
		<p class="ui-hint">Saving an unknown affiliation leaves out the religion and practice.</p>
	{:else}
		<Field label="Observance or belief" hint={hidden ? 'Visible in this character’s own context when relevant.' : 'This is public. Keep private beliefs in a separate record.'}>
			{#snippet children(f)}
				<textarea class="ui-textarea" id={f.id} aria-describedby={f.describedBy} rows="2" maxlength="480"
					placeholder={hidden ? 'She has begun to doubt the temple’s teachings.' : 'Lights a candle on the eve of a voyage.'}
					value={row.observance ?? ''} oninput={e => { row.observance = e.currentTarget.value; }}></textarea>
			{/snippet}
		</Field>
	{/if}
	<Disclosure summary="Story positions" meta={positionLabel(row,position)} quiet>
		<div class="dates">
			<p class="ui-hint">The transcript is at position {position}. Leave dates blank for an ongoing record. The end is the first position where this no longer applies.</p>
			<div class="pair">
				<Field label="From">
					{#snippet children(f)}
						<input class="ui-input" id={f.id} type="number" min="0" step="1" placeholder="Beginning" bind:value={row.from} />
					{/snippet}
				</Field>
				<Field label="Until">
					{#snippet children(f)}
						<input class="ui-input" id={f.id} type="number" min="1" step="1" placeholder="No end" bind:value={row.until} />
					{/snippet}
				</Field>
			</div>
			<div class="actions">
				<Button size="sm" onclick={() => { row.from = position; }}>Start here</Button>
				<Button size="sm" disabled={position <= (row.from ?? 0)} onclick={() => { row.until = position; }}>End here</Button>
				{#if row.from != null || row.until != null}
					<Button variant="ghost" size="sm" onclick={() => { row.from = row.until = undefined; }}>Clear dates</Button>
				{/if}
			</div>
		</div>
	</Disclosure>
</section>

<style>
	.record, .dates { display: grid; min-width: 0; gap: var(--space-3); }
	.record { background: var(--bg-primary); border-radius: var(--r-lg); border: 1px solid var(--border-secondary); padding: var(--space-4); }
	.heading, .actions { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
	.actions { flex-wrap: wrap; }
	h4 { flex: 1; color: var(--text-accent); font: 600 var(--fs-18)/1.25 var(--font-display); overflow-wrap: anywhere; min-width: 0; }
	.pair { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: var(--space-3); }
	.record :global(.field), .record :global(.ui-select) { min-width: 0; max-width: 100%; text-overflow: ellipsis; }
	.record :global(.disclosure-meta) { max-width: 53%; overflow-wrap: anywhere; }
	@container religion-person (max-width: 480px) {
		.record { padding: var(--space-3); }
		.pair { grid-template-columns: minmax(0,1fr); }
	}
</style>
