<script lang="ts">
	/**
	 * The Picture section of a location in Lore: the place's one picture in a landscape frame (tap to view it
	 * full size) and the menu to upload, link, generate or clear it. The frame keeps its shape with or without
	 * an image, so the page does not jump. It saves nothing itself: LocationWorkspace passes `onsave`, which goes
	 * through the revision-checked location save, and `ongenerate`, which asks the server for one image.
	 */
	import { onDestroy } from 'svelte';
	import { ConfirmDialog } from '$lib/components/ui';
	import PictureMenu from '$lib/components/story/world/PictureMenu.svelte';
	import PortraitViewer from '$lib/components/story/world/PortraitViewer.svelte';
	import { editablePictureUrl, pictureFileError, readPictureFile } from '$lib/components/story/world/pictureMenu';
	import { LOCATION_PICTURE_MEDIA_TYPES } from '$lib/contracts/locationLore';
	import { app } from '$lib/stores/app.svelte';

	type Props = {
		name: string;
		pictureUrl: string | null;
		/** Blocks every action while the workspace is saving or editing something else. */
		disabled?: boolean;
		/** Saves the picture: an http(s) address, an uploaded data: URL, or null to clear. Rejects with the reason on failure. */
		onsave: (picture: string | null) => Promise<void>;
		/** Asks the server to generate one picture. Never called except from the menu's Generate item. */
		ongenerate: () => Promise<{ applied?: boolean; reason?: string }>;
		onbusy?: (busy: boolean) => void;
	};

	let { name, pictureUrl, disabled = false, onsave, ongenerate, onbusy }: Props = $props();

	let saving = $state(false);
	let generating = $state(false);
	let pictureError = $state('');
	let message = $state('');
	let urlOpen = $state(false);
	let urlDraft = $state('');
	let confirmingClear = $state(false);
	let viewerOpen = $state(false);
	let failedSrc = $state<string | null>(null);

	const shown = $derived(Boolean(pictureUrl) && failedSrc !== pictureUrl);
	const statusMessage = $derived(generating ? 'Generating picture…' : message);

	onDestroy(() => { onbusy?.(false); });

	function setBusy(kind: 'saving' | 'generating', value: boolean) {
		if (kind === 'saving') saving = value;
		else generating = value;
		onbusy?.(value);
	}

	/** Saves the picture (null clears it). Returns whether it was saved. */
	async function savePicture(picture: string | null): Promise<boolean> {
		if (disabled || saving || generating) return false;
		setBusy('saving', true);
		pictureError = '';
		message = '';
		let saved = false;
		try {
			await onsave(picture);
			saved = true;
		} catch (error) {
			pictureError = error instanceof Error ? error.message : 'Could not save that picture.';
		}
		setBusy('saving', false);
		return saved;
	}

	async function loadPictureFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const invalid = pictureFileError(file, 'picture', LOCATION_PICTURE_MEDIA_TYPES);
		if (invalid) {
			pictureError = invalid;
			return;
		}
		try {
			await savePicture(await readPictureFile(file, new FileReader(), 'Could not read that picture.'));
		} catch (error) {
			pictureError = error instanceof Error ? error.message : 'Could not read that picture.';
		}
	}

	function openUrlEditor() {
		// A stored game image has no address worth retyping; only a real link is offered for editing.
		urlDraft = editablePictureUrl(pictureUrl, true);
		pictureError = '';
		urlOpen = true;
	}

	async function savePictureUrl() {
		const url = urlDraft.trim();
		if (!url) return;
		if (await savePicture(url)) urlOpen = false;
	}

	function requestClear() {
		confirmingClear = true;
	}

	async function clearPicture() {
		confirmingClear = false;
		if (await savePicture(null)) urlOpen = false;
	}

	async function generatePicture() {
		if (disabled || saving || generating) return;
		setBusy('generating', true);
		pictureError = '';
		message = '';
		try {
			const result = await ongenerate();
			message = result.applied ? 'Picture ready.'
				: result.reason === 'location_changed' ? 'This place changed while the picture was generating, so the new picture was not applied. Generate again to replace it.' : '';
		} catch (error) {
			pictureError = error instanceof Error ? error.message : 'Could not generate that picture.';
		}
		setBusy('generating', false);
	}
</script>

<div class="location-picture">
	<h3>Picture</h3>
	<div class="picture-frame">
		{#if shown && pictureUrl}
			<button type="button" class="picture-button" aria-label="View the picture of {name} at full size" onclick={() => viewerOpen = true}>
				<img class="picture-image" src={pictureUrl} alt="" width="1600" height="900" decoding="async" onerror={() => { failedSrc = pictureUrl; viewerOpen = false; }} />
			</button>
		{:else if pictureUrl}
			<p class="picture-empty">This picture could not be loaded. Replace it or clear it from the Picture menu.</p>
		{:else}
			<p class="picture-empty">No picture yet. Upload one, link to one, or generate one from this place’s description.</p>
		{/if}
	</div>
	<PictureMenu
		{name}
		noun="picture"
		changeLabel="Change the picture of {name}"
		hasPicture={Boolean(pictureUrl)}
		bind:urlOpen
		bind:urlDraft
		{saving}
		{generating}
		{disabled}
		message={statusMessage}
		error={pictureError}
		accept={LOCATION_PICTURE_MEDIA_TYPES.join(',')}
		onfile={(event) => void loadPictureFile(event)}
		ongenerate={() => void generatePicture()}
		onopenurl={openUrlEditor}
		onsaveurl={() => void savePictureUrl()}
		onclear={requestClear}
		onsettings={(target) => target === 'agents' ? app.openSettings('agents') : app.openSettings('models', 'image')}
	/>
</div>
{#if shown && pictureUrl}
	<PortraitViewer bind:open={viewerOpen} {name} src={pictureUrl} alt="Picture of {name}" />
{/if}
<ConfirmDialog
	open={confirmingClear}
	title="Clear this picture?"
	body="{name} will have no picture. The place and its lore stay as they are."
	confirmLabel="Clear picture"
	onConfirm={() => clearPicture()}
	onCancel={() => confirmingClear = false}
/>

<style>
	.location-picture { display: grid; gap: var(--space-3); min-width: 0; }
	h3 { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	/* The frame holds its landscape shape before the image arrives and when there is none. */
	.picture-frame { position: relative; display: grid; place-items: center; width: 100%; max-width: 48rem; aspect-ratio: 16 / 9; overflow: hidden; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.picture-button { position: absolute; inset: 0; display: block; padding: 0; cursor: zoom-in; }
	.picture-button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
	.picture-image { display: block; width: 100%; height: 100%; object-fit: cover; transition: opacity var(--dur-1) var(--ease-out); }
	.picture-button:hover .picture-image { opacity: 0.92; }
	.picture-empty { max-width: 30rem; margin: 0; padding: var(--space-4); color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); text-align: center; text-wrap: balance; }
</style>
