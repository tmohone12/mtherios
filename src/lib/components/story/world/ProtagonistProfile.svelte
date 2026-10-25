<script lang="ts">
	/**
	 * GM view › Cast › Protagonist profile. Raw fields the GM reads (name, description, prompt,
	 * reputation, assets), so it lives only in the GM view. Saves through story.saveProtagonist and
	 * story.updatePlayerReputation; the player sheet is passed through as loaded (Player › Character
	 * edits the ability scores).
	 */
	import { Save } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import type { Character } from '$lib/types';
	import { normalizePlayerSheet, type PlayerSheet } from '$lib/utils/playerSheet';
	import { Button, Field } from '$lib/components/ui';

	const protagonist = $derived(story.protagonist);
	let protagonistNameDraft = $state('');
	let protagonistDescriptionDraft = $state('');
	let protagonistPromptDraft = $state('');
	let protagonistReputationDraft = $state('');
	let protagonistAssetsDraft = $state('');
	let protagonistSheetDraft = $state<PlayerSheet>(normalizePlayerSheet(null));
	let protagonistSaving = $state(false);
	let protagonistSaveError = $state<string | null>(null);
	let protagonistSavedAt = $state<number | null>(null);
	let protagonistDraftKey = $state<string | null>(null);

	function characterMetadata(character?: Character | null): Record<string, unknown> {
		const metadata = character?.metadata && typeof character.metadata === 'object' ? character.metadata : {};
		const originalMetadata = metadata.originalMetadata && typeof metadata.originalMetadata === 'object'
			? metadata.originalMetadata as Record<string, unknown>
			: {};
		return { ...originalMetadata, ...metadata };
	}

	function protagonistPrompt(character?: Character | null): string {
		const metadata = characterMetadata(character);
		return typeof metadata.playerPrompt === 'string' ? metadata.playerPrompt : '';
	}

	const protagonistAssets = $derived.by(() => {
		const assets = characterMetadata(protagonist).assets;
		return Array.isArray(assets) ? assets.filter((asset): asset is string => typeof asset === 'string' && asset.trim().length > 0) : [];
	});

	$effect(() => {
		if (!story.currentStory) return;
		const key = [
			story.currentStory.id,
			protagonist?.id ?? 'none',
			protagonist?.name ?? '',
			protagonist?.description ?? '',
			protagonist?.traits?.join('|') ?? '',
			protagonistPrompt(protagonist),
			story.currentStory.playerReputation ?? '',
			protagonistAssets.join('|'),
			JSON.stringify(characterMetadata(protagonist).playerSheet ?? {}),
		].join(':');
		if (key === protagonistDraftKey) return;
		protagonistDraftKey = key;
		protagonistNameDraft = protagonist?.name ?? '';
		protagonistDescriptionDraft = protagonist?.description ?? '';
		protagonistPromptDraft = protagonistPrompt(protagonist);
		protagonistReputationDraft = story.currentStory.playerReputation ?? '';
		protagonistAssetsDraft = protagonistAssets.join('\n');
		protagonistSheetDraft = normalizePlayerSheet(characterMetadata(protagonist).playerSheet);
		protagonistSaveError = null;
		protagonistSavedAt = null;
	});

	function splitDraftLines(value: string): string[] {
		return [...new Set(value
			.split(/\r?\n|,/)
			.map((item) => item.trim())
			.filter(Boolean))];
	}

	function formatTimeMs(value?: number | null): string {
		if (!value) return 'unknown';
		return new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	}

	async function saveProtagonistControls() {
		if (!story.currentStory || protagonistSaving) return;
		const name = protagonistNameDraft.trim();
		if (!name) {
			protagonistSaveError = 'Name is required.';
			return;
		}
		protagonistSaving = true;
		protagonistSaveError = null;
		try {
			await story.saveProtagonist({
				name,
				description: protagonistDescriptionDraft.trim() || null,
				prompt: protagonistPromptDraft.trim() || null,
				assets: splitDraftLines(protagonistAssetsDraft),
				playerSheet: normalizePlayerSheet(protagonistSheetDraft),
			});
			await story.updatePlayerReputation(protagonistReputationDraft.trim() || null);
			protagonistSavedAt = Date.now();
		} catch (e) {
			protagonistSaveError = e instanceof Error ? e.message : 'Could not save protagonist controls.';
		}
		protagonistSaving = false;
	}
</script>

<form class="gm-form" onsubmit={(event) => { event.preventDefault(); void saveProtagonistControls(); }}>
	<Field label="Name" required>
		{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={protagonistNameDraft} placeholder="Player character" />{/snippet}
	</Field>
	<Field label="Description" hint="Raw text, including any GM-only notes. Player view hides [secret] and [gm-only] parts.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={protagonistDescriptionDraft} placeholder="Appearance, manner, role and current situation"></textarea>{/snippet}
	</Field>
	<Field label="Prompt" hint="Player-facing guidance for narration and agency.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={protagonistPromptDraft}></textarea>{/snippet}
	</Field>
	<Field label="Reputation">
		{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={protagonistReputationDraft} placeholder="Known standing, rumors, debts, titles and public pressure"></textarea>{/snippet}
	</Field>
	<Field label="Assets" hint="One per line, or separated by commas.">
		{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="3" bind:value={protagonistAssetsDraft} placeholder="Safehouse, contacts, gear, favors"></textarea>{/snippet}
	</Field>
	<div class="gm-form-footer">
		{#if protagonistSaveError}
			<p class="ui-error" role="alert">{protagonistSaveError}</p>
		{:else if protagonistSavedAt}
			<p class="ui-hint saved" role="status">Saved {formatTimeMs(protagonistSavedAt)}</p>
		{:else}
			<p class="ui-hint">AI reputation updates use turn cadence; manual saves apply now.</p>
		{/if}
		<Button type="submit" variant="primary" icon={Save} loading={protagonistSaving} disabled={!story.currentStory}>Save profile</Button>
	</div>
</form>

<style>
	.gm-form { display: grid; gap: var(--space-4); min-width: 0; }
	.gm-form-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
	.gm-form-footer p { flex: 1 1 14rem; min-width: 0; }
	.saved { color: var(--success); }
</style>
