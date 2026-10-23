<script lang="ts">
	/**
	 * GM view › Cast › New character. Writes a canonical character directly through story.createCharacter
	 * (no model call), which upserts it into story.characters so it appears in People at once.
	 * Lore keeps its own GM Toolkit create and the AI "Preview character" path.
	 */
	import { Plus } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import type { Character } from '$lib/types';
	import { Button, Field } from '$lib/components/ui';

	let { onCreated, onCancel }: { onCreated: (character: Character) => void; onCancel: () => void } = $props();

	let characterNameDraft = $state('');
	let characterBioDraft = $state('');
	let characterAppearanceDraft = $state('');
	let characterPersonalityDraft = $state('');
	let characterRankDraft = $state('');
	let characterDispositionDraft = $state('neutral');
	let characterAffinityDraft = $state('0');
	let characterGoalsDraft = $state('');
	let characterFactionTagsDraft = $state('');
	let characterKnownFactsDraft = $state('');
	let characterSaving = $state(false);
	let characterCreateError = $state<string | null>(null);

	function splitDraftLines(value: string): string[] {
		return [...new Set(value
			.split(/\r?\n|,/)
			.map((item) => item.trim())
			.filter(Boolean))];
	}

	function resetCharacterDraft() {
		characterNameDraft = '';
		characterBioDraft = '';
		characterAppearanceDraft = '';
		characterPersonalityDraft = '';
		characterRankDraft = '';
		characterDispositionDraft = 'neutral';
		characterAffinityDraft = '0';
		characterGoalsDraft = '';
		characterFactionTagsDraft = '';
		characterKnownFactsDraft = '';
	}

	async function createCharacterFromDrawer() {
		if (!story.currentStory || characterSaving) return;
		const name = characterNameDraft.trim();
		if (!name) {
			characterCreateError = 'Name is required.';
			return;
		}
		characterSaving = true;
		characterCreateError = null;
		try {
			const affinity = Number(characterAffinityDraft);
			if (!Number.isFinite(affinity)) throw new Error('Affinity must be a number.');
			const created = await story.createCharacter({
				name,
				bio: characterBioDraft,
				appearance: characterAppearanceDraft,
				personality: characterPersonalityDraft,
				rank: characterRankDraft,
				currentDisposition: characterDispositionDraft,
				affinity: Math.max(-100, Math.min(100, Math.round(affinity))),
				motivations: splitDraftLines(characterGoalsDraft),
				factionTags: splitDraftLines(characterFactionTagsDraft),
				knownFacts: splitDraftLines(characterKnownFactsDraft),
			});
			resetCharacterDraft();
			characterSaving = false;
			onCreated(created);
			return;
		} catch (e) {
			characterCreateError = e instanceof Error ? e.message : 'Could not create character.';
		}
		characterSaving = false;
	}
</script>

<form class="gm-form" onsubmit={(event) => { event.preventDefault(); void createCharacterFromDrawer(); }}>
	<p class="ui-hint">Creates a canonical character record now, with no model call.</p>
	<Field label="Name" required error={characterCreateError === 'Name is required.' ? characterCreateError : undefined}>
		{#snippet children({ id, describedBy, invalid })}<input {id} class="ui-input" aria-describedby={describedBy} aria-invalid={invalid} bind:value={characterNameDraft} placeholder="Character name" data-autofocus="" />{/snippet}
	</Field>
	<Field label="Bio" hint="Short public character summary.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="3" bind:value={characterBioDraft}></textarea>{/snippet}
	</Field>
	<Field label="Appearance">
		{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={characterAppearanceDraft} placeholder="Face, clothes, build, scars, weapons, heraldry"></textarea>{/snippet}
	</Field>
	<Field label="Personality">
		{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={characterPersonalityDraft} placeholder="Temperament, values, social style"></textarea>{/snippet}
	</Field>
	<Field label="Known facts" hint="One per line, or separated by commas.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="3" bind:value={characterKnownFactsDraft}></textarea>{/snippet}
	</Field>
	<div class="gm-form-grid">
		<Field label="Rank">
			{#snippet children({ id })}<input {id} class="ui-input" bind:value={characterRankDraft} />{/snippet}
		</Field>
		<Field label="Disposition">
			{#snippet children({ id })}<input {id} class="ui-input" bind:value={characterDispositionDraft} placeholder="neutral, ally, rival" />{/snippet}
		</Field>
		<Field label="Affinity" hint="From −100 to 100.">
			{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} type="number" min="-100" max="100" step="1" bind:value={characterAffinityDraft} />{/snippet}
		</Field>
	</div>
	<Field label="Goals" hint="One per line, or separated by commas.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="3" bind:value={characterGoalsDraft}></textarea>{/snippet}
	</Field>
	<Field label="Faction tags" hint="One per line, or separated by commas.">
		{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={characterFactionTagsDraft} />{/snippet}
	</Field>
	{#if characterCreateError && characterCreateError !== 'Name is required.'}<p class="ui-error" role="alert">{characterCreateError}</p>{/if}
	<div class="gm-form-actions">
		<Button type="submit" variant="primary" icon={Plus} loading={characterSaving} disabled={!story.currentStory}>Create character</Button>
		<Button variant="ghost" disabled={characterSaving} onclick={onCancel}>Cancel</Button>
	</div>
</form>

<style>
	.gm-form { display: grid; gap: var(--space-4); min-width: 0; }
	.gm-form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); }
	.gm-form-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	@media (max-width: 639px) { .gm-form-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
