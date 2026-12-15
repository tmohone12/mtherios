<script lang="ts">
	import { onMount } from 'svelte';
	import { BookOpenText, Network, CloudUpload, Layers, Loader2, MoreHorizontal, Pencil, RotateCcw, Save, ScrollText, Trash2 } from 'lucide-svelte';
	import {
		getArcs,
		getChapters,
		getSagas,
		getStoryThreads,
	} from '$lib/services/database';
	import { sagaBlocks, sagaSpan, splitSagaConsequence } from '$lib/utils/sagaDisplay';
	import { importLocalStoryToBackend, runBackendArcRollup } from '$lib/services/backendMemory';
	import { selectArcRollupBatches } from '$lib/services/chapterCadence';
	import { deleteCanonicalArc, deleteCanonicalChapter, saveCanonicalArc, saveCanonicalChapter } from '$lib/services/canonicalWrites';
	import {
		createContextCheckpoint,
		listContextCheckpoints,
		refreshStoryCatalog,
		revertToContextCheckpoint,
	} from '$lib/services/serverStories';
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import type { Arc, Chapter, Saga, Story, StoryThread } from '$lib/types';
	import { Button, ConfirmButton, ConfirmMenuItem, Disclosure, EmptyState, Field, IconButton, Menu, MenuItem, Notice, Pill, SearchInput, Section, Segmented, Sheet, Switch, media } from '$lib/components/ui';

	type SummaryBlock = { kind: 'text'; text: string } | { kind: 'list'; items: string[] };

	let { storyId = null }: { storyId?: string | null } = $props();
	let stories = $state<Story[]>([]);
	let selectedStoryId = $state<string | null>(null);
	let chapters = $state<Chapter[]>([]);
	let arcs = $state<Arc[]>([]);
	let sagas = $state<Saga[]>([]);
	let loading = $state(false);
	let searchQuery = $state('');
	let viewMode = $state<string>('chapters');
	let backendSyncing = $state(false);
	let backendMessage = $state<string | null>(null);
	let storyThreads = $state<StoryThread[]>([]);
	let editingChapter = $state<Chapter | null>(null);
	let editingArc = $state<Arc | null>(null);
	let savingEdit = $state(false);
	let editError = $state<string | null>(null);
	let deletingRecordId = $state<string | null>(null);
	let recordError = $state<string | null>(null);
	let contextCheckpoints = $state<Array<Record<string, unknown>>>([]);
	let checkpointLabel = $state('');
	let checkpointBusy = $state(false);
	let checkpointMessage = $state<string | null>(null);
	let checkpointsOpen = $state(false);
	let rollingUpArc = $state(false);
	let arcRollupNotice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);
	let expandedSummaries = $state<string[]>([]);

	let chapterTitleDraft = $state('');
	let chapterSummaryDraft = $state('');
	let chapterKeywordsDraft = $state('');
	let chapterCharactersDraft = $state('');
	let chapterLocationsDraft = $state('');
	let chapterThreadsDraft = $state('');
	let chapterToneDraft = $state('');
	let chapterPinnedDraft = $state(false);

	let arcTitleDraft = $state('');
	let arcSummaryDraft = $state('');
	let arcKeyPointsDraft = $state('');
	let arcCharacterArcsDraft = $state('');
	let arcThreadsDraft = $state('');
	let arcEmotionDraft = $state('');

	const VIEW_OPTIONS = [
		{ value: 'chapters', label: 'Chapters' },
		{ value: 'arcs', label: 'Arcs' },
		{ value: 'sagas', label: 'Sagas', hint: 'Two arcs each; the GM reads these instead of their arcs' },
	];

	onMount(async () => {
		stories = storyId && story.currentStory?.id === storyId ? [story.currentStory] : await refreshStoryCatalog();
		selectedStoryId = storyId ?? stories[0]?.id ?? null;
		await loadMemory();
	});

	// Keep newly published chapters visible without exposing scheduler controls
	// in the reading workspace. Generation belongs to the server's own timer.
	const chapterRefreshStoryId = $derived(story.currentStory?.id === selectedStoryId ? story.currentStory.serverStoryId : null);
	$effect(() => {
		const localStoryId = selectedStoryId;
		const serverStoryId = chapterRefreshStoryId;
		if (!localStoryId || !serverStoryId) return;
		let disposed = false;
		let busy = false;
		let previousNumber: number | undefined;
		async function refreshPublishedChapters() {
			if (busy || disposed) return;
			busy = true;
			try {
				const response = await fetch(`/api/app/chapters?storyId=${encodeURIComponent(serverStoryId!)}`);
				if (!response.ok) return;
				const status = await response.json();
				const number = status.boundary?.number;
				if (disposed || !Number.isInteger(number)) return;
				if (previousNumber !== undefined && number > previousNumber) {
					await story.refreshNewChapters();
					if (disposed) return;
					const updated = await getChapters(localStoryId!);
					if (disposed) return;
					chapters = updated;
				}
				previousNumber = number;
			} catch (error) {
				console.warn('[chapters] Could not refresh published chapters:', error);
			} finally {
				busy = false;
			}
		}
		void refreshPublishedChapters();
		const timer = setInterval(() => void refreshPublishedChapters(), 60_000);
		return () => { disposed = true; clearInterval(timer); };
	});

	async function loadMemory() {
		if (!selectedStoryId) {
			chapters = [];
			arcs = [];
			sagas = [];
			storyThreads = [];
			contextCheckpoints = [];
			return;
		}

		loading = true;
		try {
			if (story.currentStory?.id === selectedStoryId && story.currentStory.serverStoryId) {
				// This panel is a GM-facing memory view. Fetch the authoritative
				// projection directly, without waiting for local outbox sync work.
				await story.refreshCampaignProjection();
			}
			const terminalStoryId = story.currentStory?.id === selectedStoryId
				? story.currentStory.serverStoryId
				: selectedStory?.serverStoryId;
			const [loadedChapters, loadedArcs, loadedSagas, loadedThreads, loadedCheckpoints] = await Promise.all([
				getChapters(selectedStoryId),
				getArcs(selectedStoryId),
				getSagas(selectedStoryId),
				getStoryThreads(selectedStoryId),
				terminalStoryId ? listContextCheckpoints(terminalStoryId, 20).then((result) => result.checkpoints) : Promise.resolve([]),
			]);
			chapters = loadedChapters;
			arcs = loadedArcs;
			sagas = loadedSagas;
			storyThreads = loadedThreads;
			contextCheckpoints = loadedCheckpoints;
		} finally {
			loading = false;
		}
	}

	async function handleStoryChange(event: Event) {
		selectedStoryId = (event.currentTarget as HTMLSelectElement).value;
		await loadMemory();
	}

	function includesQuery(parts: Array<string | null | undefined>): boolean {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return true;
		return parts.some(part => (part ?? '').toLowerCase().includes(q));
	}

	const selectedStory = $derived(stories.find(s => s.id === selectedStoryId) ?? null);

	const coveredChapterIds = $derived.by(() => new Set(arcs.flatMap(arc => arc.chapterIds)));

	const filteredChapters = $derived.by(() => chapters.filter(chapter => includesQuery([
		chapter.title,
		chapter.summary,
		chapter.emotionalTone,
		...chapter.keywords,
		...chapter.characters,
		...chapter.locations,
		...chapter.plotThreads,
	])));

	const filteredArcs = $derived.by(() => arcs.filter(arc => includesQuery([
		arc.title,
		arc.summary,
		arc.chapterRange,
		arc.emotionalProgression,
		...arc.keyPlotPoints,
		...arc.unresolvedThreads,
		...arc.characterArcs.flatMap(characterArc => [characterArc.name, characterArc.development]),
	])));

	const filteredSagas = $derived.by(() => sagas.filter(saga => includesQuery([saga.title, saga.summary])));
	// Arcs a saga stands in for; the GM's canon timeline sends the saga instead.
	const sagaByArc = $derived(new Map(sagas.flatMap(saga => saga.arcIds.map(id => [id, saga.sagaNumber] as const))));

	const openThreads = $derived(storyThreads.filter(thread => thread.status !== 'closed' && thread.status !== 'abandoned'));
	const openThreadCount = $derived(openThreads.length || arcs.reduce((count, arc) => count + arc.unresolvedThreads.length, 0));
	const chapterLookup = $derived.by(() => new Map(chapters.map(chapter => [chapter.id, chapter])));

	// Chapters not yet condensed into an arc, and the worker's rule for the next arc:
	// exactly 10 consecutive chapters not yet in an arc.
	const uncoveredChapters = $derived(chapters.filter(chapter => !coveredChapterIds.has(chapter.id)));
	const nextArcChapters = $derived(selectArcRollupBatches([...chapters].sort((a, b) => a.number - b.number), arcs)[0] ?? []);
	const canWriteArc = $derived(Boolean(chapterRefreshStoryId) && nextArcChapters.length > 0 && !rollingUpArc);
	const writeArcHint = $derived(nextArcChapters.length
		? `Chapters ${nextArcChapters[0].number}–${nextArcChapters[nextArcChapters.length - 1].number}`
		: !chapterRefreshStoryId ? 'Needs a server story' : `${uncoveredChapters.length} of 10 chapters outside an arc`);

	function plural(count: number, word: string): string {
		return `${count} ${word}${count === 1 ? '' : 's'}`;
	}

	function applyBackendVersion(localStoryId: string, serverVersion: number) {
		stories = stories.map(s => s.id === localStoryId
			? { ...s, serverVersion, syncStatus: 'synced' }
			: s);
		if (story.currentStory?.id === localStoryId) {
			story.currentStory = {
				...story.currentStory,
				serverVersion,
				syncStatus: 'synced',
			};
		}
	}

	async function bindStoryToBackend() {
		if (!selectedStory || backendSyncing) return;
		backendSyncing = true;
		backendMessage = null;
		try {
			// The open story reloads from the server so the composer can continue it.
			const result = story.currentStory?.id === selectedStory.id && !story.currentStory.serverStoryId
				? await story.importCurrentStoryToServer()
				: await importLocalStoryToBackend(selectedStory.id);
			backendMessage = `Imported to the story server: ${Object.entries(result.counts).map(([key, value]) => `${key} ${value}`).join(', ')}`;
			stories = stories.map(story => story.id === selectedStory.id
				? { ...story, serverStoryId: result.serverStoryId, serverVersion: result.serverVersion, syncStatus: 'synced' }
				: story);
		} catch (error) {
			backendMessage = error instanceof Error ? error.message : 'Import failed.';
		} finally {
			backendSyncing = false;
		}
	}

	async function rollUpArcOnServer() {
		const current = story.currentStory;
		const serverStoryId = current?.serverStoryId?.trim();
		if (!current || current.id !== selectedStoryId || !serverStoryId || nextArcChapters.length === 0 || rollingUpArc) return;
		rollingUpArc = true;
		arcRollupNotice = null;
		try {
			const outcome = await runBackendArcRollup(serverStoryId);
			if (story.currentStory?.id !== current.id) return;
			if (outcome.error) {
				arcRollupNotice = { tone: 'error', text: `The arc job failed: ${outcome.error}` };
			} else if (!outcome.created) {
				arcRollupNotice = { tone: 'info', text: outcome.reason === 'arc_threshold_not_met'
					? 'The server does not have 10 consecutive chapters outside an arc yet.'
					: `No arc was written (${outcome.reason ?? 'no reason recorded'}). The saved chapters may have changed; try again after they refresh.` };
			} else {
				arcRollupNotice = { tone: 'info', text: outcome.arcNumber ? `Arc ${outcome.arcNumber} saved.` : 'Arc saved.' };
			}
			await story.refreshCampaignProjection();
			await loadMemory();
		} catch (error) {
			if (story.currentStory?.id === current.id) arcRollupNotice = { tone: 'error', text: error instanceof Error ? error.message : String(error) };
		} finally {
			rollingUpArc = false;
		}
	}

	async function saveChapterMemory(chapter: Chapter) {
		const serverVersion = await saveCanonicalChapter(chapter, 'update');
		if (serverVersion) applyBackendVersion(chapter.storyId, serverVersion);
	}

	async function saveArcMemory(arc: Arc) {
		const serverVersion = await saveCanonicalArc(arc, 'update');
		if (serverVersion) applyBackendVersion(arc.storyId, serverVersion);
	}

	// Confirmation happens in the row menu (ConfirmMenuItem) before these run.
	async function deleteChapterMemory(chapter: Chapter) {
		if (deletingRecordId) return;
		deletingRecordId = chapter.id;
		recordError = null;
		try {
			const serverVersion = await deleteCanonicalChapter(chapter.storyId, chapter.id);
			if (serverVersion) applyBackendVersion(chapter.storyId, serverVersion);
			chapters = chapters.filter(item => item.id !== chapter.id);
			arcs = arcs.map(arc => ({
				...arc,
				chapterIds: arc.chapterIds.filter(id => id !== chapter.id),
			}));
		} catch (error) {
			recordError = `Could not delete ${chapterTitle(chapter)}: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			deletingRecordId = null;
		}
	}

	async function deleteArcMemory(arc: Arc) {
		if (deletingRecordId) return;
		deletingRecordId = arc.id;
		recordError = null;
		try {
			const serverVersion = await deleteCanonicalArc(arc.storyId, arc.id);
			if (serverVersion) applyBackendVersion(arc.storyId, serverVersion);
			arcs = arcs.filter(item => item.id !== arc.id);
		} catch (error) {
			recordError = `Could not delete ${arc.title}: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			deletingRecordId = null;
		}
	}

	async function makeCheckpoint() {
		if (!selectedStory?.serverStoryId || checkpointBusy) return;
		checkpointBusy = true;
		checkpointMessage = null;
		try {
			const result = await createContextCheckpoint(selectedStory.serverStoryId, {
				label: checkpointLabel.trim() || undefined,
				reason: 'Manual context checkpoint',
			});
			applyBackendVersion(selectedStory.id, result.serverVersion);
			contextCheckpoints = [result.checkpoint, ...contextCheckpoints];
			checkpointLabel = '';
			checkpointMessage = 'Checkpoint saved.';
		} catch (error) {
			checkpointMessage = error instanceof Error ? error.message : String(error);
		} finally {
			checkpointBusy = false;
		}
	}

	// Confirmation happens in the row's ConfirmButton before this runs.
	async function revertCheckpoint(checkpoint: Record<string, unknown>) {
		if (!selectedStory?.serverStoryId || checkpointBusy) return;
		const checkpointId = typeof checkpoint.id === 'string' ? checkpoint.id : '';
		const label = checkpointName(checkpoint);
		if (!checkpointId) return;
		checkpointBusy = true;
		checkpointMessage = null;
		try {
			const result = await revertToContextCheckpoint(selectedStory.serverStoryId, checkpointId, 'Manual context checkpoint revert');
			applyBackendVersion(selectedStory.id, result.serverVersion);
			checkpointMessage = `Reverted to ${label}.`;
			await story.pullBackendProjection().catch(() => undefined);
			await loadMemory();
		} catch (error) {
			checkpointMessage = error instanceof Error ? error.message : String(error);
		} finally {
			checkpointBusy = false;
		}
	}

	function checkpointName(checkpoint: Record<string, unknown>): string {
		const checkpointId = typeof checkpoint.id === 'string' ? checkpoint.id : '';
		return typeof checkpoint.label === 'string' && checkpoint.label ? checkpoint.label : checkpointId || 'Checkpoint';
	}

	function chapterTitle(chapter: Chapter): string {
		return chapter.title?.trim() || `Chapter ${chapter.number}`;
	}

	function formatDate(ts: number): string {
		return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
	}

	function formatCheckpointDate(value: unknown): string {
		if (typeof value !== 'string') return '';
		const time = new Date(value).getTime();
		return Number.isFinite(time) ? new Date(time).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
	}

	/** Summary text as paragraphs, with runs of "- " lines as real lists. */
	function summaryBlocks(text: string): SummaryBlock[] {
		const blocks: SummaryBlock[] = [];
		for (const raw of text.split('\n')) {
			const line = raw.trim();
			if (!line) continue;
			if (line.startsWith('- ')) {
				const last = blocks[blocks.length - 1];
				if (last?.kind === 'list') last.items.push(line.slice(2).trim());
				else blocks.push({ kind: 'list', items: [line.slice(2).trim()] });
			} else {
				blocks.push({ kind: 'text', text: line });
			}
		}
		return blocks;
	}

	function isLongSummary(text: string): boolean {
		return text.length > 420 || text.split('\n').filter(line => line.trim()).length > 6;
	}

	function toggleSummary(id: string) {
		expandedSummaries = expandedSummaries.includes(id) ? expandedSummaries.filter(item => item !== id) : [...expandedSummaries, id];
	}

	function splitList(text: string): string[] {
		return text
			.split(/\n|,/)
			.map(item => item.trim())
			.filter(Boolean);
	}

	function splitLines(text: string): string[] {
		return text
			.split('\n')
			.map(item => item.trim())
			.filter(Boolean);
	}

	function openChapterEditor(chapter: Chapter) {
		editingChapter = chapter;
		editError = null;
		chapterTitleDraft = chapter.title ?? '';
		chapterSummaryDraft = chapter.summary;
		chapterKeywordsDraft = chapter.keywords.join(', ');
		chapterCharactersDraft = chapter.characters.join(', ');
		chapterLocationsDraft = chapter.locations.join(', ');
		chapterThreadsDraft = chapter.plotThreads.join('\n');
		chapterToneDraft = chapter.emotionalTone ?? '';
		chapterPinnedDraft = chapter.pinned ?? false;
	}

	function closeChapterEditor() {
		editingChapter = null;
		editError = null;
		chapterTitleDraft = '';
		chapterSummaryDraft = '';
		chapterKeywordsDraft = '';
		chapterCharactersDraft = '';
		chapterLocationsDraft = '';
		chapterThreadsDraft = '';
		chapterToneDraft = '';
		chapterPinnedDraft = false;
	}

	async function saveChapterEdit() {
		if (!editingChapter || savingEdit) return;
		savingEdit = true;
		editError = null;
		const updates: Partial<Chapter> = {
			title: chapterTitleDraft.trim() || null,
			summary: chapterSummaryDraft.trim(),
			keywords: splitList(chapterKeywordsDraft),
			characters: splitList(chapterCharactersDraft),
			locations: splitList(chapterLocationsDraft),
			plotThreads: splitLines(chapterThreadsDraft),
			emotionalTone: chapterToneDraft.trim() || null,
			pinned: chapterPinnedDraft,
		};
		try {
			const updatedChapter: Chapter = { ...editingChapter, ...updates };
			await saveChapterMemory(updatedChapter);
			chapters = chapters.map(chapter =>
				chapter.id === editingChapter?.id ? updatedChapter : chapter,
			);
			closeChapterEditor();
		} catch (error) {
			editError = error instanceof Error ? error.message : String(error);
		} finally {
			savingEdit = false;
		}
	}

	function openArcEditor(arc: Arc) {
		editingArc = arc;
		editError = null;
		arcTitleDraft = arc.title;
		arcSummaryDraft = arc.summary;
		arcKeyPointsDraft = arc.keyPlotPoints.join('\n');
		arcCharacterArcsDraft = arc.characterArcs.map(item => `${item.name}: ${item.development}`).join('\n');
		arcThreadsDraft = arc.unresolvedThreads.join('\n');
		arcEmotionDraft = arc.emotionalProgression;
	}

	function closeArcEditor() {
		editingArc = null;
		editError = null;
		arcTitleDraft = '';
		arcSummaryDraft = '';
		arcKeyPointsDraft = '';
		arcCharacterArcsDraft = '';
		arcThreadsDraft = '';
		arcEmotionDraft = '';
	}

	function parseCharacterArcs(text: string): Arc['characterArcs'] {
		return splitLines(text).map(line => {
			const separator = line.indexOf(':');
			if (separator < 0) return { name: line, development: '' };
			return {
				name: line.slice(0, separator).trim(),
				development: line.slice(separator + 1).trim(),
			};
		}).filter(item => item.name);
	}

	async function saveArcEdit() {
		if (!editingArc || savingEdit) return;
		savingEdit = true;
		editError = null;
		const updates: Partial<Arc> = {
			title: arcTitleDraft.trim() || `Arc ${editingArc.arcNumber}`,
			summary: arcSummaryDraft.trim(),
			keyPlotPoints: splitLines(arcKeyPointsDraft),
			characterArcs: parseCharacterArcs(arcCharacterArcsDraft),
			unresolvedThreads: splitLines(arcThreadsDraft),
			emotionalProgression: arcEmotionDraft.trim(),
		};
		try {
			const updatedArc: Arc = { ...editingArc, ...updates };
			await saveArcMemory(updatedArc);
			arcs = arcs.map(arc =>
				arc.id === editingArc?.id ? updatedArc : arc,
			);
			closeArcEditor();
		} catch (error) {
			editError = error instanceof Error ? error.message : String(error);
		} finally {
			savingEdit = false;
		}
	}
</script>

{#snippet summaryText(id: string, text: string)}
	{@const long = isLongSummary(text)}
	{@const expanded = expandedSummaries.includes(id)}
	<div id="summary-{id}" class="summary" class:is-clamped={long && !expanded}>
		{#each summaryBlocks(text) as block, index (index)}
			{#if block.kind === 'list'}
				<ul class="summary-list">{#each block.items as item, itemIndex (itemIndex)}<li>{item}</li>{/each}</ul>
			{:else}
				<p>{block.text}</p>
			{/if}
		{/each}
	</div>
	{#if long}
		<button type="button" class="ui-link summary-toggle" aria-expanded={expanded} aria-controls="summary-{id}" onclick={() => toggleSummary(id)}>{expanded ? 'Show less' : 'Show more'}</button>
	{/if}
{/snippet}

{#snippet openQuestion(text: string)}
	<Pill title="Open question: {text}"><span class="status-dot is-warn tag-dot" aria-hidden="true"></span><span class="tag-text">{text}</span><span class="sr-only"> (open question)</span></Pill>
{/snippet}

<div class="memory-workspace h-full overflow-y-auto">
	<header class="chronicle-cover">
		<div>
			<span><ScrollText size={16} aria-hidden="true" /> {selectedStory?.title ?? 'Story journal'}</span>
			<h2>Chronicle</h2>
			<p>{plural(chapters.length, 'chapter')} · {plural(arcs.length, 'arc')} · {plural(sagas.length, 'saga')} · {plural(openThreadCount, 'open thread')}</p>
		</div>
	</header>
	<div class="memory-toolbar">
		<div class="memory-column toolbar-inner">
			<div class="toolbar-row">
				<Segmented label="Show" size="sm" options={VIEW_OPTIONS} bind:value={viewMode} />
				<SearchInput label="Search chapters, arcs and sagas" placeholder={viewMode === 'chapters' ? 'Find a chapter' : viewMode === 'sagas' ? 'Find a saga' : 'Find an arc'} bind:value={searchQuery} class="toolbar-search" />
				<Menu label="Chapter tools">
					{#snippet trigger({ props })}
						<IconButton label="Chapter tools" icon={MoreHorizontal} {...props} />
					{/snippet}
					<MenuItem label={rollingUpArc ? 'Writing arc…' : 'Write arc now'} icon={Layers} hint={writeArcHint} disabled={!canWriteArc} onselect={rollUpArcOnServer} />
					<MenuItem label="Checkpoints & sync…" icon={CloudUpload} disabled={!selectedStory} onselect={() => checkpointsOpen = true} />
				</Menu>
			</div>
			{#if uncoveredChapters.length && arcs.length}
				<p class="ui-meta"><span>{plural(uncoveredChapters.length, 'chapter')} awaiting an arc</span></p>
			{/if}
			{#if !storyId && stories.length > 1}
				<select class="ui-select" bind:value={selectedStoryId} aria-label="Story for chapters and arcs" onchange={handleStoryChange}>
					{#each stories as storyOption}
						<option value={storyOption.id}>{storyOption.title}</option>
					{/each}
				</select>
			{/if}
		</div>
	</div>

	<div class="memory-column memory-content">
		{#if rollingUpArc && nextArcChapters.length}
			<Notice tone="info">Writing the arc for chapters {nextArcChapters[0].number}–{nextArcChapters[nextArcChapters.length - 1].number}…</Notice>
		{/if}
		{#if arcRollupNotice}
			<Notice tone={arcRollupNotice.tone === 'error' ? 'danger' : 'info'} onDismiss={() => arcRollupNotice = null}>{arcRollupNotice.text}</Notice>
		{/if}
		{#if recordError}
			<Notice tone="danger" onDismiss={() => recordError = null}>{recordError}</Notice>
		{/if}

		{#if loading}
			<p class="memory-loading" role="status"><Loader2 size={16} class="animate-spin" aria-hidden="true" />Loading chapters…</p>
		{:else if stories.length === 0}
			<EmptyState icon={ScrollText} title="No story yet" description="Create a story first to build chapters and arcs." />
		{:else if viewMode === 'chapters'}
			{#if filteredChapters.length === 0}
				<EmptyState icon={ScrollText} title={searchQuery ? 'No chapter matches.' : 'No chapters yet'} description={searchQuery ? undefined : 'They appear after chapter analysis runs.'} />
			{:else}
				<div class="records">
					{#each filteredChapters as chapter (chapter.id)}
						<article class="record reveal-host">
							<div class="record-head">
								<p class="ui-meta"><span>Chapter {chapter.number}</span><span>{formatDate(chapter.createdAt)}</span><span>{chapter.entryCount} {chapter.entryCount === 1 ? 'entry' : 'entries'}</span></p>
								<div class="record-pills">
									{#if chapter.pinned}<Pill tone="accent">Pinned</Pill>{/if}
									<Pill>{coveredChapterIds.has(chapter.id) ? 'In arc' : 'Recent'}</Pill>
								</div>
								<Menu label="Chapter {chapter.number} actions">
									{#snippet trigger({ props })}
										<IconButton label="Actions for chapter {chapter.number}" icon={MoreHorizontal} size="sm" class="reveal" disabled={deletingRecordId === chapter.id} {...props} />
									{/snippet}
									<MenuItem label="Edit chapter" icon={Pencil} onselect={() => openChapterEditor(chapter)} />
									<ConfirmMenuItem label="Delete chapter…" confirmLabel="Delete {chapterTitle(chapter)}" icon={Trash2} onconfirm={() => deleteChapterMemory(chapter)} />
								</Menu>
							</div>
							<h3 class="record-title">{chapterTitle(chapter)}</h3>
							{@render summaryText(chapter.id, chapter.summary)}
							{#if chapter.characters.length > 0 || chapter.locations.length > 0 || chapter.plotThreads.length > 0}
								<div class="tag-row ui-scroll-x">
									{#each chapter.characters.slice(0, 5) as character, index (`c${index}`)}<Pill><span class="tag-text">{character}</span></Pill>{/each}
									{#each chapter.locations.slice(0, 4) as location, index (`l${index}`)}<Pill><span class="tag-text">{location}</span></Pill>{/each}
									{#each chapter.plotThreads.slice(0, 4) as thread, index (`t${index}`)}{@render openQuestion(thread)}{/each}
								</div>
							{/if}
							{#if selectedStoryId && story.currentStory?.id === selectedStoryId}
								<div class="chapter-links">
									{#if chapter.startEntryId}
										<Button variant="ghost" size="sm" icon={BookOpenText} onclick={() => selectedStoryId && app.openStorySource(selectedStoryId, chapter.startEntryId)}>Read in story</Button>
									{/if}
									<Button variant="ghost" size="sm" icon={Network} onclick={() => app.openRelatedMemory(chapter.title || chapter.summary)}>Related memories</Button>
								</div>
							{/if}
						</article>
					{/each}
				</div>
			{/if}
		{:else if viewMode === 'sagas'}
			{#if filteredSagas.length === 0}
				<EmptyState icon={ScrollText} title={searchQuery ? 'No saga matches.' : 'No sagas yet'} description={searchQuery ? undefined : 'Each saga condenses two arcs once both are written.'} />
			{:else}
				<div class="records">
					{#each filteredSagas as saga (saga.id)}
						{@const parts = splitSagaConsequence(sagaBlocks(saga.summary))}
						<article class="record">
							<div class="record-head">
								<p class="ui-meta"><span>Saga {saga.sagaNumber}</span><span>{sagaSpan(saga, arcs, chapters)}</span><span>{formatDate(saga.createdAt)}</span></p>
							</div>
							<h3 class="record-title">{saga.title}</h3>
							{#if parts.consequence}
								<p class="record-text"><span class="consequence-label">Saga consequence:</span> {parts.consequence}</p>
							{/if}
							<Disclosure summary="Read the full saga" quiet open={Boolean(searchQuery.trim())}>
								<div class="saga-blocks">
									{#each parts.rest as block, index (index)}
										<section class="saga-block">
											{#if block.heading}<h4 class="saga-heading">{block.heading}</h4>{/if}
											{#each block.lines as line, lineIndex (lineIndex)}
												{#if line.startsWith('- ')}
													<p class="saga-point">{line.slice(2)}</p>
												{:else}
													<p class="record-text">{line}</p>
												{/if}
											{/each}
										</section>
									{/each}
								</div>
							</Disclosure>
						</article>
					{/each}
				</div>
			{/if}
		{:else}
			{#if filteredArcs.length === 0}
				<EmptyState icon={ScrollText} title={searchQuery ? 'No arc matches.' : 'No arcs yet'} description={searchQuery ? undefined : 'Arcs appear after enough chapters are condensed.'} />
			{:else}
				<div class="records">
					{#each filteredArcs as arc (arc.id)}
						<article class="record reveal-host">
							<div class="record-head">
								<p class="ui-meta"><span>Arc {arc.arcNumber}</span><span>Chapters {arc.chapterRange}</span><span>{formatDate(arc.createdAt)}</span></p>
								<div class="record-pills">
									{#if sagaByArc.has(arc.id)}<Pill tone="accent" title="The GM reads this arc through its saga">In saga {sagaByArc.get(arc.id)}</Pill>{/if}
									<Pill>{plural(arc.chapterIds.length, 'chapter')}</Pill>
								</div>
								<Menu label="Arc {arc.arcNumber} actions">
									{#snippet trigger({ props })}
										<IconButton label="Actions for arc {arc.arcNumber}" icon={MoreHorizontal} size="sm" class="reveal" disabled={deletingRecordId === arc.id} {...props} />
									{/snippet}
									<MenuItem label="Edit arc" icon={Pencil} onselect={() => openArcEditor(arc)} />
									<ConfirmMenuItem label="Delete arc…" confirmLabel="Delete {arc.title}" icon={Trash2} onconfirm={() => deleteArcMemory(arc)} />
								</Menu>
							</div>
							<h3 class="record-title">{arc.title}</h3>
							{@render summaryText(arc.id, arc.summary)}

							{#if arc.keyPlotPoints.length > 0}
								<div class="record-block">
									<p class="ui-label">Key beats</p>
									<ul class="summary-list">
										{#each arc.keyPlotPoints.slice(0, 5) as point, index (index)}<li>{point}</li>{/each}
									</ul>
								</div>
							{/if}

							{#if arc.characterArcs.length > 0}
								<div class="record-block">
									<p class="ui-label">Character arcs</p>
									{#each arc.characterArcs.slice(0, 4) as characterArc, index (index)}
										<p class="record-text"><span class="character-name">{characterArc.name}:</span> {characterArc.development}</p>
									{/each}
								</div>
							{/if}

							{#if arc.unresolvedThreads.length > 0}
								<div class="tag-row ui-scroll-x">
									{#each arc.unresolvedThreads.slice(0, 6) as thread, index (index)}{@render openQuestion(thread)}{/each}
								</div>
							{/if}

							{#if arc.chapterIds.length > 0}
								<p class="ui-meta">
									{#each arc.chapterIds.slice(0, 8) as chapterId, index (index)}
										{@const linkedChapter = chapterLookup.get(chapterId)}
										<span>{linkedChapter ? `Ch. ${linkedChapter.number}` : 'Chapter'}</span>
									{/each}
									{#if arc.chapterIds.length > 8}<span>+{arc.chapterIds.length - 8}</span>{/if}
								</p>
							{/if}
						</article>
					{/each}
				</div>
			{/if}
		{/if}
	</div>
</div>

<Sheet open={checkpointsOpen} onClose={() => checkpointsOpen = false} beforeClose={() => !checkpointBusy && !backendSyncing} title="Checkpoints & sync" subtitle={selectedStory?.title} side={media.phone ? 'bottom' : 'center'} size="md">
	{#if selectedStory}
		<div class="sheet-sections">
			<Section title="GM memory source" level={3}>
				{#snippet actions()}
					<Button size="sm" icon={CloudUpload} loading={backendSyncing} title="Import this browser save to the story server" onclick={bindStoryToBackend}>{selectedStory.serverStoryId ? 'Reimport' : 'Import'}</Button>
				{/snippet}
				<div class="sheet-stack-tight">
					<p class="record-text">
						{selectedStory.serverStoryId
							? `Story server v${selectedStory.serverVersion ?? 0} (${selectedStory.syncStatus ?? 'synced'})`
							: 'Saved only in this browser. Import it to keep playing with server memory and sync.'}
					</p>
					{#if selectedStory.serverStoryId}
						<p class="ui-hint">These chapter and arc records are refreshed from the same database used to build GM context. Each narrated turn’s receipt shows its exact final selection.</p>
					{/if}
					{#if backendMessage}<Notice tone="info">{backendMessage}</Notice>{/if}
				</div>
			</Section>

			{#if selectedStory.serverStoryId}
				<Section title="Context checkpoints" level={3} count={contextCheckpoints.length}>
					<div class="sheet-stack-tight">
						<form class="checkpoint-form" onsubmit={(event) => { event.preventDefault(); void makeCheckpoint(); }}>
							<input class="ui-input" type="text" bind:value={checkpointLabel} placeholder="Checkpoint label" aria-label="Checkpoint label" />
							<Button type="submit" icon={Save} loading={checkpointBusy} title="Save context checkpoint">Save</Button>
						</form>
						{#if contextCheckpoints.length > 0}
							<ul class="checkpoints">
								{#each contextCheckpoints.slice(0, 5) as checkpoint, index (index)}
									<li class="checkpoint">
										<div class="checkpoint-text">
											<p class="checkpoint-name">{typeof checkpoint.label === 'string' && checkpoint.label ? checkpoint.label : 'Checkpoint'}</p>
											<p class="ui-meta"><span>{formatCheckpointDate(checkpoint.createdAt)}</span><span>Turn {typeof checkpoint.currentTurn === 'number' ? checkpoint.currentTurn : 0}</span></p>
										</div>
										<ConfirmButton label="Revert" confirmLabel="Revert context" icon={RotateCcw} disabled={checkpointBusy} onconfirm={() => revertCheckpoint(checkpoint)} />
									</li>
								{/each}
							</ul>
						{/if}
						{#if checkpointMessage}<p class="ui-hint" role="status">{checkpointMessage}</p>{/if}
					</div>
				</Section>
			{/if}
		</div>
	{/if}
</Sheet>

<Sheet open={Boolean(editingChapter)} onClose={closeChapterEditor} beforeClose={() => !savingEdit} title={editingChapter ? `Edit chapter ${editingChapter.number}` : 'Edit chapter'} side={media.phone ? 'bottom' : 'center'} size="lg">
	<div class="sheet-stack">
		<Field label="Title">{#snippet children({ id })}<input {id} class="ui-input" bind:value={chapterTitleDraft} />{/snippet}</Field>
		<Field label="Summary" required>{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="8" bind:value={chapterSummaryDraft}></textarea>{/snippet}</Field>
		<div class="form-grid">
			<Field label="Characters" hint="Separated by commas.">{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={chapterCharactersDraft} />{/snippet}</Field>
			<Field label="Locations" hint="Separated by commas.">{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={chapterLocationsDraft} />{/snippet}</Field>
		</div>
		<Field label="Keywords" hint="Separated by commas.">{#snippet children({ id, describedBy })}<input {id} class="ui-input" aria-describedby={describedBy} bind:value={chapterKeywordsDraft} />{/snippet}</Field>
		<Field label="Plot threads" hint="One thread per line.">{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={chapterThreadsDraft}></textarea>{/snippet}</Field>
		<Field label="Emotional tone">{#snippet children({ id })}<input {id} class="ui-input" bind:value={chapterToneDraft} />{/snippet}</Field>
		<Switch label="Pinned" bind:checked={chapterPinnedDraft} />
		{#if editError}<Notice tone="danger">Not saved: {editError}</Notice>{/if}
	</div>
	{#snippet footer()}
		<Button variant="ghost" disabled={savingEdit} onclick={closeChapterEditor}>Cancel</Button>
		<Button variant="primary" icon={Save} loading={savingEdit} disabled={!chapterSummaryDraft.trim()} onclick={saveChapterEdit}>Save chapter</Button>
	{/snippet}
</Sheet>

<Sheet open={Boolean(editingArc)} onClose={closeArcEditor} beforeClose={() => !savingEdit} title={editingArc ? `Edit arc ${editingArc.arcNumber}` : 'Edit arc'} side={media.phone ? 'bottom' : 'center'} size="lg">
	<div class="sheet-stack">
		<Field label="Title">{#snippet children({ id })}<input {id} class="ui-input" bind:value={arcTitleDraft} />{/snippet}</Field>
		<Field label="Summary" required>{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="8" bind:value={arcSummaryDraft}></textarea>{/snippet}</Field>
		<Field label="Key beats" hint="One beat per line.">{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={arcKeyPointsDraft}></textarea>{/snippet}</Field>
		<Field label="Character arcs" hint="One per line, as Name: development.">{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={arcCharacterArcsDraft}></textarea>{/snippet}</Field>
		<Field label="Open threads" hint="One thread per line.">{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} rows="4" bind:value={arcThreadsDraft}></textarea>{/snippet}</Field>
		<Field label="Emotional progression">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={arcEmotionDraft}></textarea>{/snippet}</Field>
		{#if editError}<Notice tone="danger">Not saved: {editError}</Notice>{/if}
	</div>
	{#snippet footer()}
		<Button variant="ghost" disabled={savingEdit} onclick={closeArcEditor}>Cancel</Button>
		<Button variant="primary" icon={Save} loading={savingEdit} disabled={!arcSummaryDraft.trim()} onclick={saveArcEdit}>Save arc</Button>
	{/snippet}
</Sheet>

<style>
	.memory-workspace { background: var(--bg-primary); }
	.memory-column { width: 100%; max-width: 54rem; margin: 0 auto; }
	.chronicle-cover { max-width: 54rem; margin: clamp(16px, 3vw, 38px) auto 0; padding: 0 var(--gutter); }
	.chronicle-cover > div { display: grid; gap: 7px; padding: clamp(20px, 3vw, 38px); background: linear-gradient(95deg, var(--cover-ink) 0%, color-mix(in srgb, var(--cover-ink) 85%, transparent) 34%, transparent 92%), url('/journal/scriptorium.webp') 50% 60% / cover; border: 1px solid var(--border-primary); border-radius: var(--r-lg); }
	.chronicle-cover h2 { color: var(--cover-title); font: var(--weight-medium) clamp(2.5rem, 5vw, 4.25rem)/1.05 var(--font-display); letter-spacing: -0.025em; }
	.chronicle-cover span { display: flex; align-items: center; gap: 8px; color: var(--cover-gold); font-size: var(--fs-13); overflow-wrap: anywhere; }
	.chronicle-cover p { font-size: var(--fs-13); color: var(--cover-text); text-shadow: 0 1px 4px var(--cover-ink); }
	.chapter-links { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 0 -9px; }
	.memory-toolbar .memory-column { max-width: calc(54rem - 2 * var(--gutter)); }
	@media (max-width: 600px) {
		.chronicle-cover > div { background-position: 50% 50%, 69% 50%; padding: 18px; }
		.chronicle-cover p { font-size: var(--fs-12); }
		.chapter-links { gap: 0; }
	}
	.memory-toolbar { position: sticky; top: 0; z-index: var(--z-sticky); padding: var(--space-4) var(--gutter) var(--space-3); background: var(--bg-primary); }
	.toolbar-inner { display: grid; gap: var(--space-2); }
	.toolbar-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.toolbar-row :global(.toolbar-search) { flex: 1 1 12rem; }
	.memory-content { display: grid; gap: var(--space-4); padding: var(--space-4) var(--gutter) var(--space-12); }
	.memory-loading { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--text-muted); font-size: var(--fs-13); }

	.records { display: grid; padding-left: 7px; }
	.record { position: relative; display: grid; gap: var(--space-2); min-width: 0; border-left: 1px solid var(--border-primary); padding: 0 0 36px clamp(18px, 3vw, 34px); }
	.record::before { content: ''; position: absolute; left: -5px; top: 10px; width: 9px; height: 9px; transform: rotate(45deg); background: var(--text-accent); box-shadow: 0 0 0 4px var(--bg-primary); }
	.record-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-height: 30px; }
	.record-head > .ui-meta { flex: 1 1 auto; }
	.record-pills { display: flex; flex-wrap: wrap; gap: 6px; }
	.record-title { color: var(--text-primary); font: var(--weight-medium) clamp(1.6rem, 3.2vw, 2.25rem) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.record-text { color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.7; overflow-wrap: anywhere; }
	.record-block { display: grid; gap: var(--space-1); }
	.consequence-label, .character-name { color: var(--text-primary); font-weight: var(--weight-medium); }

	.summary { display: grid; gap: var(--space-2); color: var(--text-secondary); font: 1rem/1.7 var(--font-story); max-width: 66ch; overflow-wrap: anywhere; }
	.summary.is-clamped { max-height: calc(6 * 1.7em); overflow: hidden; mask-image: linear-gradient(to bottom, var(--bg-primary) calc(100% - 1.7em), transparent); }
	.summary-list { display: grid; gap: var(--space-1); padding-left: 1.1em; color: var(--text-secondary); font-size: 0.9375rem; line-height: 1.7; list-style: disc; }
	.summary-toggle { justify-self: start; font-size: var(--fs-13); }
	.tag-row { display: flex; flex-wrap: nowrap; gap: 6px; padding-top: var(--space-1); }
	.tag-row :global(.ui-pill) { flex-shrink: 0; }
	.tag-text { display: inline-block; max-width: 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
	.tag-dot { width: 6px; height: 6px; }

	.saga-blocks { display: grid; gap: var(--space-3); }
	.saga-block { display: grid; gap: var(--space-1); }
	.saga-heading { color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.saga-point { padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.sheet-sections { display: grid; gap: var(--section-gap); min-width: 0; }
	.sheet-stack { display: grid; gap: var(--space-4); min-width: 0; }
	.sheet-stack-tight { display: grid; gap: var(--space-2); min-width: 0; }
	.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
	.checkpoint-form { display: flex; gap: var(--space-2); }
	.checkpoints { display: grid; gap: var(--space-3); }
	.checkpoint { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.checkpoint-text { display: grid; gap: 2px; min-width: 0; }
	.checkpoint-name { color: var(--text-primary); font-size: var(--fs-14); overflow-wrap: anywhere; }

	@media (max-width: 639px) {
		.form-grid { grid-template-columns: minmax(0, 1fr); }
		.records { gap: var(--space-6); }
	}
</style>
