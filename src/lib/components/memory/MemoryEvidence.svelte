<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { ArrowUpRight, BookOpenText, Eye, Feather, Hourglass, Network, RefreshCw, Search, X } from 'lucide-svelte';
	import type { GraphEntity, MemoryGraph } from '$lib/contracts/memoryGraph';
	import { app } from '$lib/stores/app.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { buildBackendClientContext } from '$lib/services/backendClientContext';
	import { fetchMemoryGraph } from '$lib/services/backendMemory';
	import { entityVisibilityIndex, isPlayerVisible } from '../story/world/playerVisibility';
	import { Button, IconButton, Notice } from '$lib/components/ui';
	import MemoryEvidenceView from './MemoryEvidenceView.svelte';
	import { createLatestRequest, memoryEvidenceRequest, selectEntity, selectMemory, type EvidenceSelection } from './evidence';

	let graph = $state.raw<MemoryGraph | null>(null);
	let busy = $state(false);
	let failure = $state('');
	const initialQuery = app.takeMemoryQuery();
	let query = $state(initialQuery);
	let submitted = $state(initialQuery);
	let actorId = $state('');
	let historyOpen = $state(false);
	let extraActor = $state<GraphEntity | null>(null);
	let selection = $state<EvidenceSelection>({ selectedKey: '', entityId: '' });
	let reload = $state(0);
	let inspector = $state<HTMLElement | undefined>(undefined);
	let lastStoryId = '';
	const requests = createLatestRequest();
	const storyId = $derived(story.currentStory?.serverStoryId);
	const visibility = $derived(entityVisibilityIndex(story.campaignProjection?.entities));
	const cast = $derived(story.characters.filter(person => isPlayerVisible(person, visibility)
		&& person.id !== story.protagonist?.id).sort((a, b) => a.name.localeCompare(b.name)));
	const portrait = $derived(new Map(story.characters.filter(person => isPlayerVisible(person, visibility) && person.portrait)
		.map(person => [person.id, person.portrait as string])));
	const mode = $derived(settings.uiSettings.economyMode === true);
	const memoryBudget = $derived(settings.uiSettings.backendMemoryTokenBudget);
	const changed = $derived(query.trim() !== submitted);

	// Switching stories drops a viewpoint and filters that belonged to the old story.
	$effect(() => {
		const current = storyId ?? '';
		if (!current) return;
		if (lastStoryId && lastStoryId !== current) {
			actorId = '';
			extraActor = null;
			historyOpen = false;
			query = '';
			submitted = '';
		}
		lastStoryId = current;
	});

	$effect(() => {
		const target = storyId;
		const actor = actorId;
		const history = historyOpen;
		const search = history ? '' : submitted;
		const economyMode = mode;
		const budget = memoryBudget;
		const waiting = story.hydratingWorld;
		// Re-read after a committed turn, lore edit or explicit refresh. Typing is local.
		void story.currentStory?.serverVersion;
		void reload;
		graph = null;
		selection = { selectedKey: '', entityId: '' };
		failure = '';
		busy = Boolean(target);
		if (!target || waiting) return () => { requests.invalidate(); };
		const context = untrack(() => buildBackendClientContext({
			characters: story.characters, locations: story.locations, entries: story.entries,
			promptEntries: story.promptEntries, currentActionText: search, economyMode, backendMemoryTokenBudget: budget,
		}));
		const request = memoryEvidenceRequest({
			history, actorId: actor, submitted,
			sceneEntityIds: context.sceneEntityIds, presentNpcIds: context.presentNpcIds,
			tokenBudget: context.memoryTokenBudget,
		});
		void requests.start(
			() => fetchMemoryGraph(target, request),
			result => {
				graph = result;
				selection = { selectedKey: result.memories[0]?.key ?? '', entityId: '' };
			},
			() => { failure = 'Could not read this viewpoint. Try again or choose another character.'; },
			() => { busy = false; },
		);
		return () => { requests.invalidate(); };
	});

	function recall(event: SubmitEvent) {
		event.preventDefault();
		submitted = query.trim();
		reload++;
	}

	function seeThrough(person: GraphEntity) {
		extraActor = person;
		historyOpen = false;
		actorId = person.id;
		query = '';
		submitted = '';
		void inspector?.closest('.memory-page')?.scrollTo({ top: 0 });
	}

	function reset() {
		historyOpen = false;
		query = '';
		submitted = '';
		actorId = '';
		reload++;
	}

	function inspect(memory: Parameters<typeof selectMemory>[1]) {
		selection = selectMemory(selection, memory);
		void revealInspector();
	}

	function inspectEntity(entity: GraphEntity) {
		selection = selectEntity(selection, entity);
		void revealInspector();
	}

	async function revealInspector() {
		await tick();
		if (!inspector) return;
		inspector.scrollTop = 0;
		const rect = inspector.getBoundingClientRect();
		if (rect.top > window.innerHeight * 0.48) inspector.scrollIntoView({ block: 'start', behavior: 'instant' });
		inspector.focus({ preventScroll: true });
	}

	function openRecord(section: string, id: string) {
		app.openLore({ storyId: story.currentStory?.id, section, recordId: id });
	}

	function openSourceEntry(entryId: string) {
		const id = story.currentStory?.id;
		if (id) app.openStorySource(id, entryId);
	}

	function openLastTurnEntry(entryId: string) {
		if (entryId) openSourceEntry(entryId);
	}
</script>

<section class="memory-page" aria-label="Agent memory">
	<div class="memory-wrap">
		<div class="memory-intro">
			<div>
				<h2>Agent memory</h2>
				<p>{historyOpen ? 'Visible records behind the latest narrated turn, shown with their current text.' : 'Preview what the engine recalls for this scene. Select a memory to see its sources.'}</p>
			</div>
			<button type="button" class="mode-link" onclick={() => app.openSettings('memory')} title="Change the recall budget">
				<Feather size={15} aria-hidden="true" /> {mode ? 'Economy' : 'Custom limits'}
				<ArrowUpRight size={13} aria-hidden="true" />
			</button>
		</div>
		{#if !storyId}
			<Notice>Import this story to the local engine to explore its memory.</Notice>
		{:else}
			{#if historyOpen}
				<div class="history-bar">
					<Button size="sm" variant="secondary" icon={Network} onclick={() => historyOpen = false}>Scene recall</Button>
					{#if graph?.lastTurn}
						<button type="button" class="read-passage" onclick={() => openLastTurnEntry(graph?.lastTurn?.entryId ?? '')}>
							<BookOpenText size={16} aria-hidden="true" /> Read entry {graph.lastTurn.position + 1}
						</button>
					{/if}
				</div>
			{:else}
				<form class="recall-form" onsubmit={recall}>
					<label class="viewpoint">
						<Eye aria-hidden="true" size={17} />
						<select aria-label="Memory viewpoint" bind:value={actorId}>
							<option value="">Player view</option>
							{#if extraActor && !cast.some(person => person.id === extraActor?.id)}
								<option value={extraActor.id}>{extraActor.name}</option>
							{/if}
							{#each cast as person (person.id)}
								<option value={person.id}>{person.name}</option>
							{/each}
						</select>
					</label>
					<div class="query">
						<Search size={16} aria-hidden="true" />
						<input aria-label="Search memories" autocomplete="off" maxlength="500" placeholder="Recall a person, place or promise…" bind:value={query} />
						{#if query || submitted}
							<IconButton label="Clear search" icon={X} size="sm" onclick={() => { query = ''; submitted = ''; }} />
						{/if}
					</div>
					<Button type="submit" variant="primary" icon={changed ? Search : RefreshCw} disabled={busy}>{changed ? 'Recall' : 'Refresh'}</Button>
				</form>
				{#if graph?.lastTurn}
					<button type="button" class="read-passage history-link" onclick={() => historyOpen = true}>
						<Hourglass size={15} aria-hidden="true" /> What was recalled last turn? <ArrowUpRight size={14} aria-hidden="true" />
					</button>
				{/if}
			{/if}
			<MemoryEvidenceView
				{graph} {busy} {failure}
				selectedKey={selection.selectedKey}
				entityId={selection.entityId}
				{historyOpen} {actorId}
				protagonistId={story.protagonist?.id ?? ''}
				canReset={Boolean(submitted || actorId || historyOpen)}
				{portrait}
				bind:inspector
				onSelectMemory={inspect}
				onSelectEntity={inspectEntity}
				onSeeThrough={seeThrough}
				onOpenRecord={openRecord}
				onReadSource={openSourceEntry}
				onRetry={() => { reload++; }}
				onReset={reset}
				onReturnToStory={() => app.selectStoryTab('play')}
			/>
		{/if}
	</div>
</section>

<style>
	.memory-page { height: 100%; min-height: 0; flex: 1; overflow: auto; background: radial-gradient(ellipse at 23% 15%, color-mix(in srgb, var(--jade) 5%, transparent), transparent 60%); container-type: inline-size; }
	.memory-wrap { width: 100%; max-width: 1420px; margin-inline: auto; padding: clamp(18px, 3.2vw, 44px); padding-block-start: clamp(16px, 2.5vw, 32px); }
	.memory-intro, .recall-form, .viewpoint, .query, .mode-link { display: flex; align-items: center; gap: 10px; }
	.memory-intro { justify-content: space-between; }
	h2 { font: 600 clamp(32px, 4vw, 44px)/1.04 var(--font-display); color: var(--text-primary); }
	.memory-intro p { margin-top: 6px; font: 400 var(--fs-13)/1.55 var(--font-ui); color: var(--text-muted); }
	.mode-link { flex: none; color: var(--jade); background: color-mix(in srgb, var(--jade) 7%, transparent); border: 1px solid color-mix(in srgb, var(--jade) 25%, transparent); border-radius: 22px; min-height: 34px; padding: 6px 12px; gap: 6px; font-size: var(--fs-13); }
	.mode-link:hover { border-color: var(--jade); }
	.recall-form { margin: 22px 0; }
	.viewpoint, .query { border: 1px solid var(--border-primary); color: var(--text-muted); border-radius: var(--r-md); padding-inline: 12px; min-height: 42px; background: var(--bg-secondary); min-width: 0; }
	.viewpoint:focus-within, .query:focus-within { border-color: var(--text-accent); }
	.viewpoint { flex-basis: clamp(180px, 24%, 260px); }
	.query { flex: 1; padding-right: 4px; }
	.viewpoint select, .query input { color: var(--text-primary); font-size: var(--fs-14); border: 0; width: 100%; min-width: 0; padding: 0; background: transparent; outline: none; }
	.viewpoint select { cursor: pointer; }
	.viewpoint option { background: var(--bg-elevated); }
	.recall-form :global(svg) { flex-shrink: 0; }
	.history-bar { display: flex; gap: 16px; flex-wrap: wrap; align-items: center; margin: 16px 0; }
	.history-bar .read-passage, .read-passage.history-link { margin-top: 0; font-size: var(--fs-13); }
	.read-passage { display: flex; align-items: center; gap: 6px; margin-top: 6px; color: var(--text-accent); min-height: 32px; }
	.read-passage.history-link { margin: -10px 0 12px; }
	.read-passage:hover { text-decoration: underline; }
	@container (max-width: 640px) {
		.memory-wrap { padding: 16px 12px 28px; }
		.memory-intro { align-items: start; gap: 4px; }
		.memory-intro h2 { font-size: 29px; }
		.mode-link { padding-inline: 8px; }
		.recall-form { display: grid; grid-template-columns: 1fr auto; margin: 15px 0; gap: 8px; }
		.recall-form .viewpoint { grid-column: 1; grid-row: 1; }
		.query { grid-column: 1 / -1; grid-row: 2; }
		.viewpoint select, .query input { font-size: var(--fs-16); }
	}
</style>
