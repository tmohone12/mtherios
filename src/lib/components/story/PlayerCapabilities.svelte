<script lang="ts">
	import { Pencil, Save, Shield, Sparkles } from 'lucide-svelte';
	import { playerCapabilitiesSchema, readPlayerCapabilities } from '$lib/contracts/playerCapabilities';
	import { story } from '$lib/stores/story.svelte';
	import type { Character } from '$lib/types';
	import { Button, Field, Section } from '$lib/components/ui';

	let { character }: { character: Character } = $props();
	const capabilities = $derived(readPlayerCapabilities(character.metadata?.playerCapabilities));
	let editing = $state(false);
	let saving = $state(false);
	let abilitiesDraft = $state('');
	let buffsDraft = $state('');
	let error = $state<string | null>(null);

	function edit() {
		abilitiesDraft = capabilities.abilities.join('\n');
		buffsDraft = capabilities.buffs.join('\n');
		error = null;
		editing = true;
	}

	async function save() {
		if (saving) return;
		const lines = (text: string) => [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
		const parsed = playerCapabilitiesSchema.safeParse({ abilities: lines(abilitiesDraft), buffs: lines(buffsDraft) });
		if (!parsed.success) {
			error = 'Use up to 12 entries per list, with 300 characters or fewer per entry.';
			return;
		}
		saving = true;
		error = null;
		try {
			await story.saveProtagonist({ name: character.name, playerCapabilities: parsed.data });
			editing = false;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not save buffs and abilities.';
		} finally {
			saving = false;
		}
	}
</script>

<Section title="Buffs and abilities" level={3} description="Effects, limits and duration notes for the GM.">
	{#snippet actions()}
		{#if !editing}<Button variant="ghost" size="sm" icon={Pencil} aria-label="Edit buffs and abilities" onclick={edit}>Edit</Button>{/if}
	{/snippet}
	{#if editing}
		<div class="capabilities-form">
			<p class="ui-hint">One entry per line, up to 12 in each list. Include a name and what it does. Remove buffs when they end.</p>
			<Field label="Active buffs">
				{#snippet children({ id })}<textarea {id} class="ui-textarea" bind:value={buffsDraft} disabled={saving} rows="4" placeholder="Blessing — resists cold until the next rest"></textarea>{/snippet}
			</Field>
			<Field label="Abilities">
				{#snippet children({ id })}<textarea {id} class="ui-textarea" bind:value={abilitiesDraft} disabled={saving} rows="4" placeholder="Keen senses — can track faint sounds in darkness"></textarea>{/snippet}
			</Field>
			<div class="capabilities-actions">
				<Button variant="primary" icon={Save} loading={saving} onclick={save}>Save buffs and abilities</Button>
				<Button variant="ghost" disabled={saving} onclick={() => { editing = false; error = null; }}>Cancel</Button>
			</div>
			{#if error}<p role="alert" class="ui-error">{error}</p>{/if}
		</div>
	{:else}
		<div class="capabilities-groups">
			{#each [{ title: 'Active buffs', notes: capabilities.buffs, icon: Shield, empty: 'No active buffs recorded.' }, { title: 'Abilities', notes: capabilities.abilities, icon: Sparkles, empty: 'No abilities recorded yet.' }] as group}
				<div class="capabilities-group">
					<h4 class="capabilities-title"><group.icon size={16} aria-hidden="true" />{group.title}<span class="capabilities-count">{group.notes.length}</span></h4>
					{#if group.notes.length}
						<ul class="capabilities-list">{#each group.notes as note}<li>{note}</li>{/each}</ul>
					{:else}
						<p class="ui-hint">{group.empty}</p>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</Section>

<style>
	.capabilities-form, .capabilities-groups { display: grid; gap: var(--space-4); min-width: 0; }
	.capabilities-group { display: grid; gap: var(--space-2); min-width: 0; }
	.capabilities-title { display: flex; align-items: center; gap: var(--space-2); color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.capabilities-title :global(svg) { color: var(--text-muted); }
	.capabilities-count { margin-left: auto; color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-regular); }
	.capabilities-list { display: grid; gap: var(--space-2); }
	.capabilities-list li { padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.55; overflow-wrap: anywhere; }
	.capabilities-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
