<script lang="ts">
	/**
	 * Sets one character's portrait: generate, upload a file (3 MB limit), paste an image URL, or clear.
	 * Shared by the Player and GM views. It keeps no portrait draft: every save goes straight to the story
	 * store, and callers show character.portrait from the store. Only the URL text field has local state.
	 * A save sends the portrait alone, so the character's party role and membership are left as they are.
	 */
	import { onDestroy, untrack } from 'svelte';
	import { Camera, ImagePlus, Link2, Save, Settings, Sparkles, Trash2 } from 'lucide-svelte';
	import { readBackendPortraitImageStatus, requestBackendPortraitImage, type BackendPortraitJobStatus } from '$lib/services/backendAgentRuns';
	import { app } from '$lib/stores/app.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { uuid } from '$lib/utils/uuid';
	import type { Character } from '$lib/types';
	import { Button, Menu, MenuItem, MenuSeparator } from '$lib/components/ui';

	type Props = {
		character: Character;
		/** Blocks every action while the caller is saving this character some other way. */
		disabled?: boolean;
		/** Told when a portrait save or generation starts and ends, so the caller can hold its own saves. */
		onbusy?: (busy: boolean, characterId: string) => void;
		/** 'add' is the story reader's quiet offer for a character with no portrait: the same menu behind an "Add portrait" trigger. */
		mode?: 'change' | 'add';
	};

	let { character, disabled = false, onbusy, mode = 'change' }: Props = $props();

	let saving = $state(false);
	let generating = $state(false);
	let portraitError = $state('');
	let urlOpen = $state(false);
	let urlDraft = $state('');
	let job = $state<BackendPortraitJobStatus | null>(null);
	let fileInput = $state<HTMLInputElement | null>(null);

	const characterId = $derived(character.id);
	const gameId = $derived(story.currentStory?.serverStoryId ?? '');
	const busy = $derived(saving || generating);
	const blocked = $derived(disabled || busy);
	const jobPending = $derived(['queued', 'retry', 'running'].includes(job?.status ?? ''));
	/** Whether a generation was started from this menu for this character since it was shown. */
	let startedHere = $state(false);
	const jobMessage = $derived.by(() => {
		if (generating) return 'Generating image…';
		// The reader's "Add portrait" offer reports only what the reader just asked for, never an older job's outcome.
		if (!job || (mode === 'add' && !startedHere)) return '';
		if (job.status === 'failed') return job.error || 'Portrait generation failed.';
		if (job.imageResult?.reason === 'character_changed') return 'The character changed during generation; the newer portrait was kept.';
		return job.imageResult?.applied ? 'Portrait ready.' : '';
	});

	/**
	 * Whether this menu is still mounted and still showing that character. A request can outlive the menu (the
	 * dossier is closed while a portrait generates); the caller's `character` may then be null, so it is not
	 * read once the menu is gone.
	 */
	let mounted = true;
	onDestroy(() => { mounted = false; });
	function showsCharacter(id: string): boolean {
		return mounted && character?.id === id;
	}

	function setBusy(kind: 'saving' | 'generating', value: boolean, id: string) {
		if (kind === 'saving') saving = value;
		else generating = value;
		onbusy?.(value, id);
	}

	/** Saves the portrait (null clears it). Returns whether it was saved. */
	async function savePortrait(portrait: string | null): Promise<boolean> {
		if (blocked) return false;
		const id = character.id;
		setBusy('saving', true, id);
		portraitError = '';
		let saved = false;
		try {
			await story.updateCharacterParty(id, { portrait });
			saved = true;
		} catch (error) {
			portraitError = error instanceof Error ? error.message : 'Could not save that portrait.';
		}
		setBusy('saving', false, id);
		return saved;
	}

	async function loadPortraitFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		if (!file.type.startsWith('image/')) {
			portraitError = 'Choose an image file.';
			return;
		}
		if (file.size > 3_000_000) {
			portraitError = 'Portrait files must be 3 MB or smaller.';
			return;
		}
		try {
			const portrait = await new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(String(reader.result ?? ''));
				reader.onerror = () => reject(new Error('Could not read that portrait.'));
				reader.readAsDataURL(file);
			});
			await savePortrait(portrait);
		} catch (error) {
			portraitError = error instanceof Error ? error.message : 'Could not read that portrait.';
		}
	}

	function openUrlEditor() {
		const current = character.portrait ?? '';
		// An uploaded portrait is a multi-megabyte data: URL; only a real address is worth editing.
		urlDraft = current.startsWith('data:') ? '' : current;
		portraitError = '';
		urlOpen = true;
	}

	async function savePortraitUrl() {
		const url = urlDraft.trim();
		if (!url) return;
		if (await savePortrait(url)) urlOpen = false;
	}

	async function clearPortrait() {
		if (await savePortrait(null)) urlOpen = false;
	}

	async function generatePortrait() {
		if (blocked) return;
		const id = character.id;
		setBusy('generating', true, id);
		startedHere = true;
		portraitError = '';
		try {
			const current = story.currentStory;
			if (!current?.serverStoryId || !current.shelfId) throw new Error('Save this story to the server before generating a portrait.');
			const generated = await requestBackendPortraitImage({ projectId: current.shelfId, gameId: current.serverStoryId, characterId: id, callId: uuid() });
			if (story.currentStory?.id === current.id) {
				if (showsCharacter(id)) job = { ...generated, error: null };
				if (generated.imageResult.applied) await story.refreshCampaignProjection();
			}
		} catch (error) {
			portraitError = error instanceof Error ? error.message : 'Could not generate that portrait.';
		}
		setBusy('generating', false, id);
	}

	async function refreshPortraitJob(id: string) {
		const current = story.currentStory;
		if (!current?.serverStoryId || !current.shelfId) return;
		const status = await readBackendPortraitImageStatus({ projectId: current.shelfId, gameId: current.serverStoryId, characterId: id });
		if (story.currentStory?.id !== current.id) return;
		if (showsCharacter(id)) job = status;
		if (status?.status === 'complete' && status.imageResult?.applied && status.imageResult.url
			&& story.characters.find(row => row.id === id)?.portrait !== status.imageResult.url)
			await story.refreshCampaignProjection();
	}

	// A different character or story starts clean, then reads that character's last generation job.
	$effect(() => {
		const id = characterId;
		const game = gameId;
		untrack(() => {
			job = null;
			startedHere = false;
			urlOpen = false;
			portraitError = '';
			if (game) void refreshPortraitJob(id).catch(() => undefined);
		});
	});
</script>

<div class="portrait-menu">
	<Menu label="{character.name} portrait">
		{#snippet trigger({ props })}
			{#if mode === 'add'}
				<Button variant="ghost" size="sm" icon={ImagePlus} loading={busy} aria-label="Add a portrait for {character.name}" title="Add a portrait for {character.name}" {...props}>Add portrait</Button>
			{:else}
				<Button variant="secondary" size="sm" icon={ImagePlus} loading={busy} aria-label="Change {character.name}'s portrait" {...props}>Portrait</Button>
			{/if}
		{/snippet}
		<MenuItem label="Generate portrait" icon={Sparkles} disabled={blocked || jobPending} onselect={() => generatePortrait()} />
		<MenuItem label="Upload image" icon={Camera} hint="Up to 3 MB" disabled={blocked} onselect={() => fileInput?.click()} />
		<MenuItem label="Paste image URL" icon={Link2} disabled={blocked} onselect={openUrlEditor} />
		{#if character.portrait}
			<MenuSeparator />
			<MenuItem label="Clear portrait" icon={Trash2} tone="danger" disabled={blocked} onselect={() => clearPortrait()} />
		{/if}
	</Menu>
	<input bind:this={fileInput} class="sr-only" type="file" accept="image/*" tabindex="-1" aria-hidden="true" onchange={(event) => void loadPortraitFile(event)} />
	{#if urlOpen}
		<form class="url-editor" onsubmit={(event) => { event.preventDefault(); void savePortraitUrl(); }}>
			<input class="ui-input" type="text" inputmode="url" autocomplete="off" bind:value={urlDraft} aria-label="{character.name} portrait URL" placeholder="https://…" />
			<div class="url-actions">
				<Button type="submit" variant="primary" size="sm" icon={Save} loading={saving} disabled={disabled || !urlDraft.trim()}>Save</Button>
				<Button variant="ghost" size="sm" onclick={() => urlOpen = false}>Cancel</Button>
			</div>
		</form>
	{/if}
	{#if jobMessage}<p class="ui-hint" role="status">{jobMessage}</p>{/if}
	{#if portraitError}
		{@const isDisabled = /disabled/i.test(portraitError)}
		<div class="portrait-error-block">
			<p class="ui-error" role="alert">{portraitError}</p>
			{#if /disabled|configure|provider|model|credits|404|402/i.test(portraitError)}
				<Button variant="ghost" size="sm" icon={Settings} onclick={() => isDisabled ? app.openSettings('agents') : app.openSettings('models', 'image')}>
					{isDisabled ? 'Enable images' : 'Image model settings'}
				</Button>
			{/if}
		</div>
	{/if}
</div>

<style>
	.portrait-menu { display: grid; justify-items: start; gap: var(--space-2); min-width: 0; }
	.portrait-error-block { display: grid; justify-items: start; gap: var(--space-1); min-width: 0; }
	.url-editor { display: grid; justify-self: stretch; gap: var(--space-2); min-width: 0; }
	.url-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
