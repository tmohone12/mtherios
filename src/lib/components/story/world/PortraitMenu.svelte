<script lang="ts">
	/**
	 * Sets one character's portrait: generate, upload a file (3 MB limit), paste an image URL, or clear.
	 * Shared by the Player and GM views. It keeps no portrait draft: every save goes straight to the story
	 * store, and callers show character.portrait from the store. Only the URL text field has local state.
	 * A save sends the portrait alone, so the character's party role and membership are left as they are.
	 * The menu markup and the file checks are shared with location pictures (PictureMenu.svelte, pictureMenu.ts).
	 */
	import { onDestroy, untrack } from 'svelte';
	import { readBackendPortraitImageStatus, requestBackendPortraitImage, type BackendPortraitJobStatus } from '$lib/services/backendAgentRuns';
	import { app } from '$lib/stores/app.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { uuid } from '$lib/utils/uuid';
	import type { Character } from '$lib/types';
	import PictureMenu from './PictureMenu.svelte';
	import { editablePictureUrl, pictureFileError, readPictureFile } from './pictureMenu';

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
		const invalid = pictureFileError(file, 'portrait');
		if (invalid) {
			portraitError = invalid;
			return;
		}
		try {
			await savePortrait(await readPictureFile(file, new FileReader(), 'Could not read that portrait.'));
		} catch (error) {
			portraitError = error instanceof Error ? error.message : 'Could not read that portrait.';
		}
	}

	function openUrlEditor() {
		// An uploaded portrait is a multi-megabyte data: URL; only a real address is worth editing.
		urlDraft = editablePictureUrl(character.portrait);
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

<PictureMenu
	name={character.name}
	noun="portrait"
	changeLabel={mode === 'add' ? `Add a portrait for ${character.name}` : `Change ${character.name}'s portrait`}
	triggerText={mode === 'add' ? 'Add portrait' : undefined}
	triggerVariant={mode === 'add' ? 'ghost' : 'secondary'}
	triggerTitle={mode === 'add' ? `Add a portrait for ${character.name}` : undefined}
	hasPicture={Boolean(character.portrait)}
	bind:urlOpen
	bind:urlDraft
	{saving}
	{generating}
	{disabled}
	generatePending={jobPending}
	message={jobMessage}
	error={portraitError}
	onfile={(event) => void loadPortraitFile(event)}
	ongenerate={() => void generatePortrait()}
	onopenurl={openUrlEditor}
	onsaveurl={() => void savePortraitUrl()}
	onclear={() => void clearPortrait()}
	onsettings={(target) => target === 'agents' ? app.openSettings('agents') : app.openSettings('models', 'image')}
/>
