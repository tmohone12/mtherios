<script lang="ts">
	import { onMount } from 'svelte';
	import { RefreshCw, RotateCcw, Save } from 'lucide-svelte';
	import { Button, Notice, Pill, SearchInput } from '$lib/components/ui';
	import type { LlmServiceSetting } from '$lib/contracts/engine';
	import type { NarrativePromptPreview } from '$lib/contracts/prompts';
	import { SERVICE_DEFINITIONS, settings } from '$lib/stores/settings.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { listBackendStories, type BackendStorySummary } from '$lib/services/serverStories';
	import { getOnboardingGenreOptions, NEUTRAL_PROMPT_PACK_ID } from '$lib/components/wizard/storyPromptPacks';
	import NarrativePresetsEditor from './NarrativePresetsEditor.svelte';
	import {
		buildPromptOverridePatch,
		loadTerminalPromptSettings,
		loadNarrativePromptPreview,
		normalizePromptOverride,
		promptOverrideDrafts,
		saveTerminalPromptOverrides,
	} from '$lib/services/promptSettings';

	const SERVICE_ORDER = [
		'narrative',
		'dialogue',
		'classifier',
		'characterUpdate',
		'memory',
		'arcCondensation',
		'suggestions',
	];
	const RETIRED_SERVICES = new Set(['imageGeneration', 'sceneImagePrompt', 'styleReviewer', 'wikiLint', 'actionChoices', 'activeRecall', 'worldSimulation', 'sagaCondensation', 'loreManagement', 'entryRefinement', 'continuityReview']);

	let rows = $state<LlmServiceSetting[]>([]);
	let drafts = $state<Record<string, string>>({});
	let selectedServiceId = $state('narrative');
	let query = $state('');
	let loading = $state(false);
	let saving = $state(false);
	let error = $state('');
	let status = $state('');
	let preview = $state<NarrativePromptPreview | null>(null);
	let previewStories = $state<BackendStorySummary[]>([]);
	let previewStoryId = $state('');
	let storyListError = $state('');
	let previewPackId = $state(NEUTRAL_PROMPT_PACK_ID);
	let previewLoading = $state(false);
	let previewError = $state('');
	let previewRevision = $state(0);
	let editingNarrative = $state(false);
	const activeStoryId = $derived(story.currentStory?.serverStoryId || previewStoryId || null);
	const narrativeText = $derived(editingNarrative || hasOverride('narrative')
		? draftFor('narrative')
		: preview?.builtInPrompt ?? '');
	const showingBuiltIn = $derived(!editingNarrative && !hasOverride('narrative'));

	$effect(() => {
		const input = activeStoryId ? { storyId: activeStoryId } : { promptPackId: previewPackId };
		previewRevision;
		let cancelled = false;
		previewLoading = true;
		previewError = '';
		preview = null;
		void loadNarrativePromptPreview(input).then((result) => {
			if (!cancelled) preview = result;
		}).catch((e) => {
			if (!cancelled) previewError = e instanceof Error ? e.message : 'Failed to load the current prompt.';
		}).finally(() => {
			if (!cancelled) previewLoading = false;
		});
		return () => { cancelled = true; };
	});

	onMount(() => {
		void reload();
		void listBackendStories().then((result) => {
			previewStories = result;
		}).catch(() => {
			storyListError = 'Could not load stories. Genre previews are still available.';
		});
	});

	const orderedRows = $derived.by(() => {
		const order = new Map(SERVICE_ORDER.map((serviceId, index) => [serviceId, index]));
		const q = query.trim().toLowerCase();
		return rows.filter((row) => !RETIRED_SERVICES.has(row.serviceId))
			.sort((a, b) => (order.get(a.serviceId) ?? 999) - (order.get(b.serviceId) ?? 999) || a.serviceId.localeCompare(b.serviceId))
			.filter((row) => {
				if (!q) return true;
				const label = serviceLabel(row.serviceId).toLowerCase();
				return row.serviceId.toLowerCase().includes(q) || label.includes(q) || (row.model ?? '').toLowerCase().includes(q);
			});
	});

	const selectedRow = $derived.by(() =>
		rows.find((row) => row.serviceId === selectedServiceId) ?? orderedRows[0] ?? null
	);

	const changedRows = $derived.by(() => buildPromptOverridePatch(rows, drafts));

	function serviceLabel(serviceId: string): string {
		return SERVICE_DEFINITIONS[serviceId]?.label ?? serviceId;
	}

	function serviceDescription(serviceId: string): string {
		return SERVICE_DEFINITIONS[serviceId]?.description ?? 'Server model task';
	}

	function draftFor(serviceId: string): string {
		return drafts[serviceId] ?? '';
	}

	function hasOverride(serviceId: string): boolean {
		return Boolean(normalizePromptOverride(draftFor(serviceId)));
	}

	function promptModeLabel(serviceId: string): string {
		if (!hasOverride(serviceId)) return 'Built-in prompt';
		return serviceId === 'narrative' ? 'Custom + core GM authority' : serviceId === 'dialogue' ? 'Style guidance + core dialogue rules' : 'Full replacement';
	}

	function setDraft(serviceId: string, value: string): void {
		drafts = { ...drafts, [serviceId]: value };
		status = '';
	}

	function resetDraft(serviceId: string): void {
		if (serviceId === 'narrative') editingNarrative = false;
		setDraft(serviceId, '');
	}

	async function reload(): Promise<void> {
		loading = true;
		error = '';
		status = '';
		previewRevision += 1;
		try {
			const nextRows = await loadTerminalPromptSettings();
			rows = nextRows;
			drafts = promptOverrideDrafts(nextRows);
			editingNarrative = false;
			const narrative = nextRows.find((row) => row.serviceId === 'narrative');
			if (!nextRows.some((row) => row.serviceId === selectedServiceId)) {
				selectedServiceId = narrative?.serviceId ?? nextRows[0]?.serviceId ?? '';
			}
		} catch (e) {
			error = e instanceof Error ? e.message : 'Failed to load prompt settings.';
		} finally {
			loading = false;
		}
	}

	async function save(): Promise<void> {
		const patch = changedRows;
		if (patch.length === 0) {
			status = 'No prompt changes to save.';
			return;
		}
		saving = true;
		error = '';
		status = '';
		try {
			const savedRows = await saveTerminalPromptOverrides(rows, drafts);
			const savedByService = new Map(savedRows.map((row) => [row.serviceId, row]));
			rows = rows.map((row) => savedByService.get(row.serviceId) ?? row);
			for (const row of patch) {
				await settings.setServiceConfig(row.serviceId, {
					systemPromptOverride: normalizePromptOverride(drafts[row.serviceId]) ?? '',
				});
			}
			drafts = promptOverrideDrafts(rows);
			editingNarrative = false;
			status = `Saved ${patch.length} prompt override${patch.length === 1 ? '' : 's'}.`;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Failed to save prompt settings.';
		} finally {
			saving = false;
		}
	}
</script>

<div class="grid min-h-0 gap-4 lg:grid-cols-[14rem_minmax(0,1fr)]">
	<aside class="min-h-0 space-y-3">
		<div class="flex items-center gap-2">
			<SearchInput class="min-w-0 flex-1" bind:value={query} label="Search prompts" placeholder="Search prompts" />
			<button type="button" class="ui-icon-btn" onclick={reload} disabled={loading || saving} aria-label="Reload prompts from the server" title="Reload prompts from the server">
				<RefreshCw class="h-4 w-4 {loading ? 'animate-spin' : ''}" />
			</button>
		</div>

		<div class="prompt-list">
			{#if loading && rows.length === 0}
				<p class="prompt-list-note">Loading prompts…</p>
			{:else if orderedRows.length === 0}
				<p class="prompt-list-note">No prompt services found.</p>
			{:else}
				{#each orderedRows as row}
					<button type="button" class="prompt-item" aria-pressed={selectedRow?.serviceId === row.serviceId} onclick={() => selectedServiceId = row.serviceId}>
						<span class="prompt-item-line">
							<span class="truncate">{serviceLabel(row.serviceId)}</span>
							<Pill tone={row.serviceId === 'narrative' ? 'info' : hasOverride(row.serviceId) ? 'accent' : 'neutral'}>{row.serviceId === 'narrative' ? 'Presets' : hasOverride(row.serviceId) ? 'Override' : 'Built-in'}</Pill>
						</span>
						<span class="prompt-model">{row.model ?? 'default model'}</span>
					</button>
				{/each}
			{/if}
		</div>
	</aside>

	<section class="prompt-detail" aria-label="Prompt">
		{#if selectedRow}
			<div class="prompt-detail-head">
				<div class="min-w-0">
					<div class="flex flex-wrap items-center gap-2">
						<h4 class="prompt-title">{serviceLabel(selectedRow.serviceId)}</h4>
						<Pill>{selectedRow.providerType}</Pill>
						<Pill tone={hasOverride(selectedRow.serviceId) ? 'accent' : 'neutral'}>{promptModeLabel(selectedRow.serviceId)}</Pill>
					</div>
					<p class="ui-hint mt-1 truncate">{serviceDescription(selectedRow.serviceId)}</p>
					<p class="prompt-model mt-0.5">{selectedRow.model ?? 'default model'}</p>
				</div>
				<div class="flex shrink-0 flex-wrap gap-2" class:hidden={selectedRow.serviceId === 'narrative'}>
					<Button size="sm" variant="ghost" icon={RotateCcw} onclick={() => resetDraft(selectedRow.serviceId)} disabled={loading || saving}>Use built-in</Button>
					<Button size="sm" variant="primary" icon={Save} onclick={save} disabled={loading || saving || changedRows.length === 0}>{saving ? 'Saving…' : `Save ${changedRows.length || ''}`}</Button>
				</div>
			</div>

			<div class="prompt-body">
				{#if selectedRow.serviceId === 'narrative'}
					<!-- Narration uses per-story presets; the old global override was migrated into a preset. -->
					<NarrativePresetsEditor storyId={activeStoryId} storyTitle={story.currentStory?.title ?? previewStories.find((row) => row.id === activeStoryId)?.title ?? null} />
				{:else}
				<label for="prompt-editor" class="ui-label">{serviceLabel(selectedRow.serviceId)} {selectedRow.serviceId === 'dialogue' ? 'style guidance' : 'system prompt'}</label>
				<textarea
					id="prompt-editor"
					value={draftFor(selectedRow.serviceId)}
					oninput={(e) => {
						if (selectedRow.serviceId === 'narrative') editingNarrative = true;
						setDraft(selectedRow.serviceId, (e.target as HTMLTextAreaElement).value);
					}}
					placeholder={selectedRow.serviceId === 'dialogue' ? 'Optional voice and style guidance; core dialogue rules stay active.' : 'Leave empty to use the built-in server prompt.'}
					disabled={loading || saving || (selectedRow.serviceId === 'narrative' && showingBuiltIn && (previewLoading || !preview))}
					spellcheck={false}
					class="ui-code prompt-editor"
					class:is-built-in={selectedRow.serviceId === 'narrative' && showingBuiltIn}
				></textarea>
				{#if selectedRow.serviceId === 'dialogue'}
					<p class="ui-hint">This guides NPC voices. The GameMaster keeps scene facts, decisions, and player agency.</p>
				{/if}

				<div class="prompt-meta">
					<span>{draftFor(selectedRow.serviceId).length.toLocaleString()} chars</span>
					<span>{changedRows.length.toLocaleString()} unsaved</span>
				</div>
				{/if}

				{#if error}<Notice tone="danger">{error}</Notice>{/if}
				{#if status}<Notice tone="success">{status}</Notice>{/if}
			</div>
		{:else}
			<p class="prompt-list-note {error ? 'text-danger' : ''}">{error || 'No prompt service selected.'}</p>
		{/if}
	</section>
</div>

<style>
	.prompt-list { display: grid; gap: 2px; max-height: 40dvh; overflow-y: auto; overscroll-behavior: contain; padding: 4px; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	@media (min-width: 640px) { .prompt-list { max-height: 52vh; } }
	.prompt-list-note { padding: 12px; color: var(--text-muted); font-size: var(--fs-13); }
	.prompt-item { display: grid; gap: 2px; width: 100%; min-width: 0; padding: 8px 10px; border-radius: var(--r-md); text-align: left; transition: background-color var(--dur-1) var(--ease-out); }
	.prompt-item:hover { background: var(--tint-1); }
	.prompt-item[aria-pressed='true'] { background: var(--accent-soft); }
	.prompt-item-line { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.prompt-model { overflow: hidden; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
	.prompt-detail { min-width: 0; min-height: 0; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.prompt-detail-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 14px 16px; box-shadow: inset 0 -1px 0 var(--border-secondary); }
	.prompt-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.prompt-body { display: grid; gap: 12px; padding: 16px; }
	.prompt-editor { min-height: 22rem; background: var(--bg-primary); color: var(--text-primary); }
	.prompt-editor.is-built-in { color: var(--text-muted); }
	.prompt-editor:disabled { opacity: 0.5; }
	.prompt-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
</style>
