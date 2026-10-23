<script lang="ts">
	/**
	 * GM view › Cast › Edit. The NPC fields and saves that used to sit in the Player dossier's "GM edit":
	 * they load the raw description, so they belong to the GM view. Saves through
	 * story.updateCharacterDetails and, when the role changed, story.updateCharacterParty.
	 */
	import { untrack } from 'svelte';
	import { Save } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import type { Character } from '$lib/types';
	import { Button, Field, Notice } from '$lib/components/ui';

	interface NpcDraft {
		name: string;
		description: string;
		relationship: string;
		status: Character['status'];
		traits: string;
		factionTags: string;
		appearance: string;
		voice: string;
		partyRole: string;
	}

	let { character, onDone }: { character: Character; onDone: () => void } = $props();

	let savingNpc = $state(false);
	let npcError = $state<string | null>(null);
	let npcDraft = $state<NpcDraft>(untrack(() => beginNpcEdit(character)));

	function characterMetadata(target: Character): Record<string, unknown> {
		return target.metadata && typeof target.metadata === 'object' ? target.metadata : {};
	}

	function metadataString(target: Character, key: string): string {
		const value = characterMetadata(target)[key];
		return typeof value === 'string' ? value.trim() : '';
	}

	function metadataList(target: Character, key: string): string[] {
		const value = characterMetadata(target)[key];
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
	}

	function characterFactionTags(target: Character): string[] {
		return [...new Set([...metadataList(target, 'factionTags'), metadataString(target, 'factionName')].filter(Boolean))];
	}

	function characterAppearance(target: Character): string {
		return metadataString(target, 'appearance') || Object.values(target.visualDescriptors ?? {}).filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join(', ');
	}

	function characterPartyRole(target: Character): string {
		const value = characterMetadata(target).partyRole;
		if (typeof value === 'string' && value.trim()) return value.trim();
		if (target.relationship === 'self') return 'Player character';
		const relationship = target.relationship?.trim();
		return relationship && !['unknown', 'neutral'].includes(relationship.toLowerCase()) ? relationship : 'Companion';
	}

	function beginNpcEdit(target: Character): NpcDraft {
		return {
			name: target.name,
			description: target.description?.replace(/\\n/g, '\n') ?? '',
			relationship: metadataString(target, 'currentDisposition') || target.relationship || '',
			status: target.status,
			traits: target.traits.join(', '),
			factionTags: characterFactionTags(target).join(', '),
			appearance: characterAppearance(target),
			voice: metadataString(target, 'voice'),
			partyRole: characterPartyRole(target),
		};
	}

	async function saveNpcDetails() {
		if (savingNpc) return;
		savingNpc = true;
		npcError = null;
		try {
			await story.updateCharacterDetails(character.id, {
				name: npcDraft.name,
				description: npcDraft.description,
				relationship: npcDraft.relationship,
				status: npcDraft.status,
				traits: npcDraft.traits.split(',').map(value => value.trim()).filter(Boolean),
				factionTags: npcDraft.factionTags.split(',').map(value => value.trim()).filter(Boolean),
				appearance: npcDraft.appearance,
				voice: npcDraft.voice,
			});
			if (npcDraft.partyRole !== characterPartyRole(character)) {
				await story.updateCharacterParty(character.id, { role: npcDraft.partyRole });
			}
			savingNpc = false;
			onDone();
			return;
		} catch (error) {
			npcError = error instanceof Error ? error.message : 'Could not save the NPC sheet.';
		}
		savingNpc = false;
	}
</script>

<form class="gm-form" onsubmit={(event) => { event.preventDefault(); void saveNpcDetails(); }}>
	<div class="gm-form-grid">
		<Field label="Name" required>
			{#snippet children({ id })}<input {id} class="ui-input" bind:value={npcDraft.name} required />{/snippet}
		</Field>
		<Field label="Status">
			{#snippet children({ id })}<select {id} class="ui-select" bind:value={npcDraft.status}><option value="active">Active</option><option value="inactive">Inactive</option><option value="deceased">Deceased</option></select>{/snippet}
		</Field>
	</div>
	<Field label="Disposition toward player">
		{#snippet children({ id })}<input {id} class="ui-input" bind:value={npcDraft.relationship} placeholder="wary ally, rival, trusted friend…" />{/snippet}
	</Field>
	<Field label="About" hint="Raw text. Player view hides anything after a [secret], [hidden] or [gm-only] marker.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="6" bind:value={npcDraft.description}></textarea>{/snippet}
	</Field>
	<Field label="Appearance">
		{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={npcDraft.appearance}></textarea>{/snippet}
	</Field>
	<Field label="Voice">
		{#snippet children({ id })}<input {id} class="ui-input" bind:value={npcDraft.voice} placeholder="Low, clipped, never hurried…" />{/snippet}
	</Field>
	<Field label="Traits" hint="Separated by commas.">
		{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={npcDraft.traits} />{/snippet}
	</Field>
	<Field label="Faction tags" hint="Separated by commas.">
		{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={npcDraft.factionTags} placeholder="House Balaerys, Harbor Watch…" />{/snippet}
	</Field>
	<Field label="Party role">
		{#snippet children({ id })}<input {id} class="ui-input" bind:value={npcDraft.partyRole} placeholder="Scout, guide, healer…" />{/snippet}
	</Field>
	{#if npcError}<Notice tone="danger">{npcError}</Notice>{/if}
	<div class="gm-form-actions">
		<Button type="submit" variant="primary" icon={Save} loading={savingNpc}>Save character</Button>
		<Button variant="ghost" disabled={savingNpc} onclick={onDone}>Cancel</Button>
	</div>
</form>

<style>
	.gm-form { display: grid; gap: var(--space-4); min-width: 0; }
	.gm-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
	.gm-form-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	@media (max-width: 639px) { .gm-form-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
