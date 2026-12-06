<script lang="ts">
	import { ArchiveRestore, ArrowRight, BookOpen, FileText, Plus, RefreshCw, Search, Trash2, Upload } from 'lucide-svelte';
	import { app } from '$lib/stores/app.svelte';
	import {
		createBackendShelf,
		deleteStoryEverywhere,
		listBackendShelves,
		listBackendStories,
		restoreBackendStory,
		refreshStoryCatalog,
	} from '$lib/services/serverStories';
	import type { ShelfSummary } from '$lib/contracts/shelves';
	import { downloadStoryAsJson } from '$lib/services/storySync';
	import type { Story } from '$lib/types';
	import { onMount } from 'svelte';
	import { Button, ConfirmButton, EmptyState, Field, IconButton, Notice, PageHeader, Pill, SearchInput, Sheet, media } from '$lib/components/ui';
	import StoryCard, { formatStoryDate, updatedLabel } from './StoryCard.svelte';
	import ImportDialog from './ImportDialog.svelte';

	type NoticeTone = 'info' | 'success' | 'warning' | 'danger';

	let shelves = $state<ShelfSummary[]>([]);
	let stories = $state<Story[]>([]);
	let archivedStories = $state<Story[]>([]);
	let showTrash = $state(false);
	/** The trashed story whose confirmed 'Delete forever' is running (ConfirmButton asks the second time). */
	let confirmPurge = $state<string | null>(null);
	let restoring = $state<string | null>(null);
	let importOpen = $state(false);
	let creatingShelf = $state(false);
	let newShelfName = $state('');
	let newShelfGenre = $state('');
	let searchQuery = $state('');
	let sortOrder = $state('recent');
	let shelfOpen = $state(false);
	let createShelfOpen = $state(false);
	let loadingStories = $state(true);
	let shelvesError = $state('');
	let storiesError = $state('');
	let catalogWarning = $state('');
	let pageNotice = $state<{ tone: NoticeTone; message: string } | null>(null);
	/** Stories in the last unfiltered load, so the All chip keeps its count while a shelf is chosen. */
	let allStoryCount = $state<number | null>(null);
	let storyRequest = 0;
	let shelfRequest = 0;
	let alive = true;

	const selectedShelf = $derived(shelves.find((shelf) => shelf.id === app.activeShelfId) ?? shelves[0] ?? null);
	const selectedShelfId = $derived(selectedShelf?.id ?? app.activeShelfId ?? null);
	const shelfNames = $derived(new Map(shelves.map((shelf) => [shelf.id, shelf.name])));
	const visibleStories = $derived(shelfOpen && selectedShelfId ? stories.filter((story) => (story.shelfId ?? 'shelf_default') === selectedShelfId) : stories);
	const latestStory = $derived(stories.reduce<Story | null>((latest, story) => !isArchived(story) && (!latest || story.updatedAt > latest.updatedAt) ? story : latest, null));
	const latestShelf = $derived(shelves.find((shelf) => shelf.id === (latestStory?.shelfId ?? 'shelf_default')));
	const filteredStories = $derived(visibleStories
		.filter((story) => `${story.title} ${story.description ?? ''} ${story.genre ?? ''}`.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase()))
		.sort((a, b) => sortOrder === 'title' ? a.title.localeCompare(b.title) : sortOrder === 'oldest' ? a.updatedAt - b.updatedAt : b.updatedAt - a.updatedAt));
	const allView = $derived(!shelfOpen && !showTrash);

	$effect(() => {
		if (!shelfOpen && !loadingStories && !storiesError) allStoryCount = stories.filter((story) => !isArchived(story)).length;
	});

	onMount(() => {
		void loadLibrary();
		void loadTrash();
		return () => { alive = false; storyRequest += 1; shelfRequest += 1; };
	});

	/** The page's one message line, in place of browser alert dialogs. */
	function notify(tone: NoticeTone, message: string) {
		pageNotice = { tone, message };
	}

	async function loadLibrary() {
		const request = ++shelfRequest;
		shelvesError = '';
		try {
			const result = await listBackendShelves();
			if (!alive || request !== shelfRequest) return;
			shelves = result;
		} catch (error) {
			if (!alive || request !== shelfRequest) return;
			shelvesError = 'Could not refresh shelves. Check the runtime connection and try again.';
			console.warn('[Library] Backend shelves unavailable; using compatibility shelf:', error);
			if (shelves.length === 0) shelves = [{
				id: 'shelf_default',
				name: 'Default Shelf',
				slug: 'default_shelf',
				description: 'Local cached stories and migrated canon.',
				genre: null,
				coverImageUrl: null,
				settings: {},
				metadata: {},
				storyCount: 0,
				canonRecordCount: 0,
				sourceCount: 0,
				serverVersion: 1,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}];
		}
		if (!app.activeShelfId && shelves[0]) app.openShelf(shelves[0].id);
		await loadStories(shelfOpen ? selectedShelfId : null);
	}

	async function loadStories(shelfId: string | null = selectedShelfId) {
		const request = ++storyRequest;
		loadingStories = true;
		storiesError = '';
		catalogWarning = '';
		try {
			let unavailable = false;
			const result = await refreshStoryCatalog(shelfId ? { shelfId } : {}, () => { unavailable = true; });
			if (!alive || request !== storyRequest) return;
			stories = result;
			if (unavailable) catalogWarning = 'Showing cached stories. The backend is unavailable; recent changes may be missing.';
		} catch (error) {
			if (alive && request === storyRequest) storiesError = error instanceof Error ? error.message : 'Could not load stories.';
		} finally {
			if (alive && request === storyRequest) loadingStories = false;
		}
	}

	function openStory(story: Story) {
		app.openShelf(story.shelfId ?? 'shelf_default');
		app.openStory(story.id);
	}

	/** The All chip. */
	async function showShelves() {
		shelfOpen = false;
		searchQuery = '';
		showTrash = false;
		await loadStories(null);
	}

	/** A shelf chip; app.openShelf keeps the rail's New story on the same shelf. */
	async function selectShelf(shelfId: string) {
		shelfOpen = true;
		searchQuery = '';
		showTrash = false;
		app.openShelf(shelfId);
		await loadStories();
	}

	async function handleCreateShelf() {
		const name = newShelfName.trim();
		if (!name || creatingShelf) return;
		creatingShelf = true;
		try {
			const result = await createBackendShelf({
				name,
				genre: newShelfGenre.trim() || null,
				description: null,
				tags: [],
				settings: {},
			});
			newShelfName = '';
			newShelfGenre = '';
			shelves = [result.shelf, ...shelves.filter((shelf) => shelf.id !== result.shelfId)];
			app.openShelf(result.shelfId);
			shelfOpen = true;
			showTrash = false;
			createShelfOpen = false;
			await loadStories();
		} catch (error) {
			console.error('Shelf creation failed:', error);
			notify('danger', `Shelf creation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
		} finally {
			creatingShelf = false;
		}
	}

	async function handleDelete(id: string) {
		const target = stories.find(s => s.id === id);
		if (!target) return;
		try {
			await deleteStoryEverywhere(target);
			stories = stories.filter(s => s.id !== id);
			notify('success', `Moved “${target.title}” to trash.`);
			await loadLibrary();
			await loadTrash();
		} catch (err) {
			console.error('Delete failed:', err);
			notify('danger', `Delete failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
		}
	}

	function isArchived(story: Story): boolean {
		const metadata = story.settings as Record<string, unknown> | null;
		return metadata?.archived === true || ((story as Story & { archived?: boolean }).archived === true);
	}

	async function loadTrash() {
		try {
			const rows = await listBackendStories({ includeArchived: true });
			archivedStories = rows
				.filter((row) => row.metadata?.archived === true && Boolean(row.id))
				.map((row): Story => ({
					id: row.clientStoryId ?? row.id,
					shelfId: row.shelfId ?? 'shelf_default',
					title: row.title ?? 'Untitled Chronicle',
					description: row.description ?? null,
					genre: row.genre ?? null,
					serverStoryId: row.id,
					updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : Date.parse(String(row.updatedAt)) || 0,
				} as unknown as Story));
		} catch (err) {
			console.error('Failed to load trash:', err);
			archivedStories = [];
		}
	}

	/** The Trash chip. */
	async function showTrashView() {
		showTrash = true;
		await loadTrash();
	}

	async function handleRestore(serverStoryId: string) {
		if (restoring) return;
		const target = archivedStories.find(s => s.serverStoryId === serverStoryId);
		restoring = serverStoryId;
		try {
			await restoreBackendStory(serverStoryId);
			archivedStories = archivedStories.filter(s => s.serverStoryId !== serverStoryId);
			notify('success', `Restored “${target?.title ?? 'the story'}”.`);
			await loadLibrary();
		} catch (err) {
			console.error('Restore failed:', err);
			notify('danger', `Restore failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
		} finally {
			restoring = null;
		}
	}

	async function handlePurgeForever(id: string | null | undefined) {
		if (!id || confirmPurge) return;
		const target = archivedStories.find(s => s.serverStoryId === id);
		if (!target?.serverStoryId) return;
		confirmPurge = id;
		try {
			await deleteStoryEverywhere(target as Story, { mode: 'purge' });
			archivedStories = archivedStories.filter(s => s.serverStoryId !== id);
		} catch (err) {
			console.error('Permanent delete failed:', err);
			notify('danger', `Permanent delete failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
		} finally {
			confirmPurge = null;
		}
	}

	/** The card's ⋯ menu passes no event: a menu item sits outside the card, so nothing can bubble into it. */
	async function handleExport(e: Event | null, storyId: string) {
		e?.stopPropagation();
		try {
			await downloadStoryAsJson(storyId);
		} catch (err) {
			notify('danger', `Export failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
		}
	}

	async function handleImported() {
		await loadLibrary();
	}
</script>

{#snippet createActions()}
	<Button variant="primary" icon={Plus} disabled={!selectedShelfId} onclick={() => app.startNewStory(selectedShelfId)}>Create a story</Button>
	<Button variant="secondary" icon={Upload} onclick={() => (importOpen = true)}>Import</Button>
{/snippet}

{#snippet shelfFooter()}
	<Button variant="ghost" onclick={() => (createShelfOpen = false)} disabled={creatingShelf}>Cancel</Button>
	<Button variant="primary" type="submit" form="library-new-shelf" loading={creatingShelf} disabled={!newShelfName.trim()}>Create shelf</Button>
{/snippet}

<div class="library-scroll">
	<div class="library-page">
		<PageHeader title="Library">
			{#snippet actions()}
				{#if media.phone}
					<IconButton label="Import" icon={Upload} onclick={() => (importOpen = true)} />
					<Button variant="primary" icon={Plus} disabled={!selectedShelfId} onclick={() => app.startNewStory(selectedShelfId)}>New story</Button>
				{:else}
					<Button variant="ghost" icon={Upload} onclick={() => (importOpen = true)}>Import</Button>
				{/if}
			{/snippet}
		</PageHeader>

		{#if pageNotice}
			<Notice tone={pageNotice.tone} onDismiss={() => (pageNotice = null)}>{pageNotice.message}</Notice>
		{/if}
		{#if shelvesError || storiesError || catalogWarning}
			<Notice tone="warning">
				{#if shelvesError}<p>{shelvesError}</p>{/if}
				{#if storiesError}<p>{storiesError}</p>{/if}
				{#if catalogWarning}<p>{catalogWarning}</p>{/if}
				{#snippet actions()}<Button variant="secondary" size="sm" icon={RefreshCw} onclick={loadLibrary} disabled={loadingStories}>Retry</Button>{/snippet}
			</Notice>
		{/if}

		{#if allView && latestStory}
			{@const latest = latestStory}
			<section class="continue ui-card" aria-labelledby="continue-title">
				<div class="continue-text">
					<div class="continue-eyebrow">
						<Pill tone="accent">Continue reading</Pill>
						{#if !media.phone && latest.genre}<Pill>{latest.genre}</Pill>{/if}
					</div>
					<h2 id="continue-title" class="continue-title">{latest.title}</h2>
					<p class="ui-meta">
						{#if !media.phone && latestShelf && latestShelf.name !== latest.title}<span>{latestShelf.name}</span>{/if}
						<span>{updatedLabel(latest.updatedAt)}</span>
					</p>
					{#if !media.phone && latest.description}<p class="continue-description">{latest.description}</p>{/if}
				</div>
				<Button variant="primary" iconEnd={ArrowRight} aria-label="Continue {latest.title}" onclick={() => openStory(latest)}>Continue</Button>
			</section>
		{/if}

		<div class="filters">
			<div class="chips ui-scroll-x">
				<button type="button" class="chip" aria-pressed={allView} onclick={showShelves}>All{#if allStoryCount !== null}<span class="chip-count">{allStoryCount}</span>{/if}</button>
				{#each shelves as shelf (shelf.id)}
					<button type="button" class="chip" aria-pressed={shelfOpen && !showTrash && selectedShelfId === shelf.id} onclick={() => selectShelf(shelf.id)}>{shelf.name}<span class="chip-count">{shelf.storyCount}</span></button>
				{/each}
				<button type="button" class="chip chip-new" onclick={() => (createShelfOpen = true)}><Plus size={14} aria-hidden="true" />New shelf</button>
				<button type="button" class="chip" aria-pressed={showTrash} onclick={showTrashView}><Trash2 size={14} aria-hidden="true" />Trash<span class="chip-count">{archivedStories.length}</span></button>
			</div>
			{#if !showTrash}
				<div class="tools">
					<SearchInput label="Search stories" placeholder="Search stories" bind:value={searchQuery} class="tools-search" />
					<select class="ui-select tools-sort" aria-label="Sort stories" bind:value={sortOrder}>
						<option value="recent">Recent</option>
						<option value="title">Title</option>
						<option value="oldest">Oldest</option>
					</select>
				</div>
			{/if}
		</div>

		{#if shelfOpen && !showTrash && selectedShelf}
			<section class="project-banner ui-card" aria-label="Project overview">
				<div class="project-banner-body">
					<div class="project-banner-head">
						<h2 class="project-banner-title">{selectedShelf.name}</h2>
						{#if selectedShelf.genre}<Pill tone="accent">{selectedShelf.genre}</Pill>{/if}
					</div>
					{#if selectedShelf.description}<p class="project-banner-desc">{selectedShelf.description}</p>{/if}
					<div class="project-stats">
						<Pill>{selectedShelf.storyCount} {selectedShelf.storyCount === 1 ? 'story' : 'stories'}</Pill>
						<Pill>{selectedShelf.canonRecordCount} canon {selectedShelf.canonRecordCount === 1 ? 'record' : 'records'}</Pill>
						<Pill>{selectedShelf.sourceCount} {selectedShelf.sourceCount === 1 ? 'source' : 'sources'}</Pill>
					</div>
				</div>
				<div class="project-banner-actions">
					<Button variant="secondary" size="sm" icon={FileText} onclick={() => app.selectWorkspace('content')}>Documents</Button>
					<Button variant="primary" size="sm" icon={Plus} onclick={() => app.startNewStory(selectedShelf.id)}>New story</Button>
				</div>
			</section>
		{/if}

		{#if showTrash}
			<section class="trash" aria-labelledby="library-trash-title">
				<div class="trash-head">
					<h2 id="library-trash-title" class="trash-title">Trash</h2>
					<p class="ui-hint">Stories you move to trash keep their canon and can be restored. Deleting forever is permanent.</p>
				</div>
				{#if archivedStories.length === 0}
					<EmptyState compact icon={Trash2} title="Trash is empty." />
				{:else}
					<ul class="trash-list">
						{#each archivedStories as story (story.serverStoryId)}
							<li class="trash-row">
								<div class="trash-text">
									<p class="trash-name">{story.title}</p>
									<p class="ui-meta"><span>Moved to trash {formatStoryDate(story.updatedAt)}</span></p>
								</div>
								<div class="trash-actions">
									<Button variant="ghost" size="sm" icon={ArchiveRestore} loading={restoring === story.serverStoryId} disabled={confirmPurge === story.serverStoryId} onclick={() => handleRestore(story.serverStoryId as string)}>Restore</Button>
									<ConfirmButton label="Delete forever" confirmLabel="Delete forever" icon={Trash2} disabled={restoring === story.serverStoryId} onconfirm={() => handlePurgeForever(story.serverStoryId)} />
								</div>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{:else if loadingStories}
			<EmptyState compact icon={RefreshCw} title="Loading stories…" />
		{:else if visibleStories.length === 0 && (shelvesError || storiesError || catalogWarning)}
			<EmptyState icon={BookOpen} title="Stories are unavailable" description="Reconnect and retry to refresh your collection." />
		{:else if visibleStories.length === 0}
			<EmptyState
				icon={BookOpen}
				title={shelfOpen ? 'No stories on this shelf yet' : 'No stories yet'}
				description="Create a story, or import one to bring an existing world with you."
				actions={createActions}
			/>
		{:else if filteredStories.length === 0}
			<EmptyState icon={Search} title="No stories match “{searchQuery.trim()}”" description="Try another title, genre or word from the story.">
				{#snippet actions()}<Button variant="secondary" onclick={() => (searchQuery = '')}>Clear search</Button>{/snippet}
			</EmptyState>
		{:else}
			<div class="story-grid">
				{#each filteredStories as story (story.id)}
					<StoryCard
						{story}
						shelfName={shelfNames.get(story.shelfId ?? 'shelf_default') ?? null}
						showShelf={!shelfOpen}
						onopen={() => openStory(story)}
						onexport={() => handleExport(null, story.id)}
						ontrash={() => handleDelete(story.id)}
					/>
				{/each}
			</div>
		{/if}
		{#if searchQuery.trim() && !loadingStories && !showTrash && filteredStories.length > 0}
			<p class="ui-meta" aria-live="polite"><span>{filteredStories.length} {filteredStories.length === 1 ? 'story' : 'stories'} matching “{searchQuery.trim()}”</span></p>
		{/if}
	</div>
</div>

<ImportDialog open={importOpen} onClose={() => (importOpen = false)} onImported={handleImported} />

<Sheet
	open={createShelfOpen}
	onClose={() => (createShelfOpen = false)}
	beforeClose={() => !creatingShelf}
	title="New shelf"
	subtitle="Group stories that share a setting or theme."
	side={media.phone ? 'bottom' : 'center'}
	size="sm"
	footer={shelfFooter}
>
	<form id="library-new-shelf" class="shelf-form" onsubmit={(event) => { event.preventDefault(); void handleCreateShelf(); }}>
		<Field label="Name" required>
			{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={newShelfName} placeholder="The Northern Kingdoms" required data-autofocus />{/snippet}
		</Field>
		<Field label="Genre" hint="Optional.">
			{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={newShelfGenre} placeholder="Epic fantasy" />{/snippet}
		</Field>
	</form>
</Sheet>

<style>
	.library-scroll { height: 100%; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
	.library-page { display: grid; gap: var(--space-5); max-width: 72rem; margin: 0 auto; padding: var(--space-8) var(--gutter) var(--space-12); }

	.continue { position: relative; display: flex; align-items: center; gap: var(--space-5); padding: var(--space-6); background: var(--surface-hero); border-left: 3px solid var(--text-accent); }
	.continue-text { display: grid; flex: 1 1 auto; gap: var(--space-2); min-width: 0; }
	.continue-eyebrow { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.continue-title { overflow: hidden; color: var(--text-primary); font: var(--weight-medium) var(--fs-22) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; text-overflow: ellipsis; white-space: nowrap; }
	.continue-description { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; max-width: 60ch; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.project-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-4); padding: var(--space-5); background: var(--surface-hero); }
	.project-banner-body { display: grid; flex: 1 1 20rem; gap: var(--space-2); min-width: 0; }
	.project-banner-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.project-banner-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); }
	.project-banner-desc { max-width: 62ch; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.project-stats { display: flex; flex-wrap: wrap; gap: 6px; padding-top: var(--space-1); }
	.project-banner-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }

	.filters { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); min-width: 0; }
	.chips { display: flex; flex: 1 1 24rem; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
	.chip-count { margin-left: 2px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
	.chip-new { border-style: dashed; color: var(--text-secondary); }
	.tools { display: flex; flex: 0 1 24rem; gap: var(--space-2); min-width: 0; }
	.tools :global(.tools-search) { flex: 1 1 auto; }
	.tools-sort { width: auto; flex: 0 0 auto; }

	.story-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); }

	.trash { display: grid; gap: var(--space-3); min-width: 0; }
	.trash-head { display: grid; gap: var(--space-1); }
	.trash-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.trash-list { display: grid; min-width: 0; }
	.trash-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); padding: var(--space-3) 0; }
	.trash-row + .trash-row { border-top: var(--border-w) solid var(--border-secondary); }
	.trash-text { display: grid; flex: 1 1 14rem; gap: 2px; min-width: 0; }
	.trash-name { overflow: hidden; color: var(--text-primary); font-size: var(--fs-14); font-weight: var(--weight-medium); text-overflow: ellipsis; white-space: nowrap; }
	.trash-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); margin-left: auto; }

	.shelf-form { display: grid; gap: var(--space-4); }

	@media (max-width: 1023px) {
		.story-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
	}
	@media (max-width: 639px) {
		.library-page { gap: var(--space-4); padding-top: var(--space-5); padding-bottom: var(--space-8); }
		.continue { padding: var(--space-3) var(--space-3) var(--space-3) var(--space-4); }
		.continue-title { font-size: var(--fs-16); }
		.chips { flex: 1 1 100%; flex-wrap: nowrap; margin-inline: calc(var(--gutter) * -1); padding-inline: var(--gutter); }
		.chips .chip { flex-shrink: 0; }
		.tools { flex: 1 1 100%; }
		.story-grid { grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
	}
</style>
