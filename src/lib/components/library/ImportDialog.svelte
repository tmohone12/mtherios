<script lang="ts">
	/**
	 * One import path for the Library header and the wizard's 'Import instead': a story file, a world
	 * database (reviewed against a destination shelf before anything is written) or a wiki archive.
	 * The service calls are the ones LibraryPanel made before: importStoryFromJson (with the reviewed
	 * merge pair), the /api/database/import/preview review, and importStoryFromWiki.
	 */
	import { untrack } from 'svelte';
	import { FileUp } from 'lucide-svelte';
	import { Button, EmptyState, Field, Notice, ReviewPanel, Sheet, media } from '$lib/components/ui';
	import { listBackendShelves } from '$lib/services/serverStories';
	import { importStoryFromJson } from '$lib/services/storySync';
	import { importStoryFromWiki } from '$lib/services/wikiImport';
	import { settings } from '$lib/stores/settings.svelte';
	import type { ShelfSummary } from '$lib/contracts/shelves';
	import { IMPORT_ACCEPT, mergeTarget, readImportFile, requestCampaignReview, reviewCounts, sameReview, type CampaignImportReview, type ImportKind } from './importFlow';

	type Props = {
		open: boolean;
		onClose: () => void;
		/** Runs after a successful import; storyId is the new story's local id. */
		onImported: (result: { storyId?: string; kind: ImportKind }) => void | Promise<void>;
	};

	let { open, onClose, onImported }: Props = $props();

	let shelves = $state<ShelfSummary[]>([]);
	let importing = $state(false);
	let importFile = $state.raw<File | null>(null);
	let importBundle = $state.raw<unknown>(null);
	let importTitle = $state<string | null>(null);
	let importPreview = $state<CampaignImportReview | null>(null);
	let importDestination = $state('');
	let importSourceProjectId = $state('');
	let importError = $state('');
	let successMessage = $state('');
	let dragOver = $state(false);
	let fileInput: HTMLInputElement | null = $state(null);
	let shelfRequest = 0;

	// Each opening starts from the file picker.
	$effect(() => {
		if (!open) return;
		untrack(() => {
			resetReview();
			importError = '';
			successMessage = '';
			void loadShelves();
		});
	});

	async function loadShelves() {
		const request = ++shelfRequest;
		try {
			const result = await listBackendShelves();
			if (request === shelfRequest) shelves = result;
		} catch (error) {
			// Without shelves the review can still create a new shelf.
			console.warn('[Import] Shelves unavailable:', error);
			if (request === shelfRequest) shelves = [];
		}
	}

	function resetReview() {
		importFile = null;
		importBundle = null;
		importTitle = null;
		importPreview = null;
		importDestination = '';
		importSourceProjectId = '';
	}

	function close() {
		if (importing) return;
		onClose();
	}

	async function handleFile(file: File | null | undefined) {
		if (!file || importing) return;
		resetReview();
		importError = '';
		successMessage = '';
		importing = true;
		let failure = 'Import failed';
		try {
			const read = await readImportFile(file);
			if (read.kind === 'wiki') {
				failure = 'Wiki import failed';
				const result = await importStoryFromWiki(file);
				console.log(`[Wiki Import] Created story ${result.storyId}.`, result.counts);
				successMessage = `Created a story from the wiki archive: ${result.counts.entries} ${result.counts.entries === 1 ? 'entry' : 'entries'}, ${result.counts.chapters} ${result.counts.chapters === 1 ? 'chapter' : 'chapters'}.`;
				await onImported({ storyId: result.storyId, kind: 'wiki' });
			} else if (read.kind === 'campaign') {
				importFile = file;
				importBundle = read.bundle;
				importTitle = read.title;
				await reviewCampaignImport();
			} else {
				const storyId = await importStoryFromJson(file);
				await settings.init();
				successMessage = read.title ? `Imported “${read.title}”.` : 'Story imported.';
				await onImported({ storyId, kind: 'story' });
			}
		} catch (err) {
			console.error(`${failure}:`, err);
			importError = `${failure}: ${err instanceof Error ? err.message : 'Unknown error'}`;
		} finally {
			importing = false;
		}
	}

	async function reviewCampaignImport() {
		if (!importBundle) return;
		importing = true;
		importError = '';
		importPreview = null;
		try {
			importPreview = await requestCampaignReview({ bundle: importBundle, destinationShelfId: importDestination, sourceShelfId: importSourceProjectId });
			importSourceProjectId = importPreview.sourceProjectId;
		} catch (error) {
			importError = error instanceof Error ? error.message : String(error);
		} finally {
			importing = false;
		}
	}

	async function confirmCampaignImport() {
		if (!importFile || !importPreview?.ready || importing) return;
		const previous = $state.snapshot(importPreview);
		await reviewCampaignImport();
		if (!importPreview?.ready || !sameReview(previous, importPreview)) {
			if (!importError) importError = 'Destination changed. Review the updated import before continuing.';
			return;
		}
		importing = true;
		importError = '';
		try {
			const storyId = await importStoryFromJson(importFile, mergeTarget(importDestination, importPreview.sourceProjectId));
			const title = importPreview.storyTitle || importTitle;
			resetReview();
			await settings.init();
			successMessage = title ? `Imported “${title}”.` : 'World database imported.';
			await onImported({ storyId, kind: 'campaign' });
		} catch (error) {
			importError = error instanceof Error ? error.message : String(error);
		} finally {
			importing = false;
		}
	}

	function onPick(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		const file = input.files?.[0];
		void handleFile(file).finally(() => {
			input.value = '';
		});
	}

	function onDrop(event: DragEvent) {
		event.preventDefault();
		dragOver = false;
		void handleFile(event.dataTransfer?.files?.[0]);
	}
</script>

{#snippet destinationField()}
	<Field label="Destination shelf" hint="Merging adds the world's documents to a shelf you already have.">
		{#snippet children({ id, describedBy })}
			<select {id} class="ui-select" aria-describedby={describedBy} bind:value={importDestination} onchange={() => void reviewCampaignImport()} disabled={importing}>
				<option value="">Create a new shelf</option>
				{#each shelves as shelf (shelf.id)}<option value={shelf.id}>Merge into {shelf.name}</option>{/each}
			</select>
		{/snippet}
	</Field>
{/snippet}

{#snippet successFooter()}
	<Button variant="ghost" onclick={() => (successMessage = '')}>Import another</Button>
	<Button variant="primary" onclick={close}>Done</Button>
{/snippet}

<Sheet
	{open}
	onClose={close}
	beforeClose={() => !importing}
	title="Import"
	subtitle="A story or world database (.json), or a wiki archive (.zip)."
	side={media.phone ? 'bottom' : 'center'}
	size="md"
	footer={successMessage ? successFooter : undefined}
>
	<div class="import-body">
		{#if successMessage}
			<Notice tone="success">{successMessage}</Notice>
		{:else if importFile}
			{#if importPreview}
				{@const review = importPreview}
				<ReviewPanel
					title="Review world database import"
					counts={reviewCounts(review)}
					conflicts={review.conflicts}
					ready={review.ready}
					busy={importing}
					confirmLabel="Import world database"
					onconfirm={confirmCampaignImport}
					oncancel={resetReview}
				>
					{#snippet destination()}
						<p class="review-source">{review.storyTitle} from {review.sourceProjectName}</p>
						{@render destinationField()}
					{/snippet}
				</ReviewPanel>
			{:else}
				<div class="review-retry">
					<p class="review-source">{importTitle ?? importFile.name}</p>
					{@render destinationField()}
					<p class="ui-hint" role="status">{importing ? 'Checking the destination…' : 'Choose a destination to retry the review.'}</p>
					<div><Button variant="ghost" onclick={resetReview} disabled={importing}>Cancel</Button></div>
				</div>
			{/if}
		{:else}
			<div
				class="drop-zone"
				class:is-over={dragOver}
				class:is-busy={importing}
				role="region"
				aria-label="Drop a file to import"
				ondragover={(event) => { event.preventDefault(); dragOver = true; }}
				ondragleave={() => (dragOver = false)}
				ondrop={onDrop}
			>
				<input bind:this={fileInput} type="file" accept={IMPORT_ACCEPT} hidden onchange={onPick} />
				<EmptyState
					icon={FileUp}
					title={importing ? 'Importing…' : 'Drop a file here, or browse'}
					description="Story files (.mythengine.json or legacy .mtherios.json), world databases (.world-db.json) and wiki archives (.zip)."
				>
					{#snippet actions()}<Button variant="secondary" loading={importing} data-autofocus="" onclick={() => fileInput?.click()}>Browse…</Button>{/snippet}
				</EmptyState>
			</div>
		{/if}
		{#if importError}<Notice tone="danger">{importError}</Notice>{/if}
	</div>
</Sheet>

<style>
	.import-body { display: grid; gap: var(--space-4); min-width: 0; }
	.drop-zone { border: var(--border-w) dashed var(--border-primary); border-radius: var(--r-lg); transition: border-color var(--dur-1) var(--ease-out), background-color var(--dur-1) var(--ease-out); }
	.drop-zone.is-over { border-color: var(--accent-line); background: var(--accent-soft); }
	.drop-zone.is-busy { cursor: progress; }
	.review-source { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.review-retry { display: grid; gap: var(--space-3); }
</style>
