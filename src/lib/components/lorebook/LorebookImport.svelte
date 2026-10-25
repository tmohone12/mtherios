<script lang="ts">
	import { AlertTriangle, CalendarDays, FileJson, FileText, Flag, Lightbulb, MapPin, Sword, Upload, User } from 'lucide-svelte';
	import { parseLorebook, getImportSummary, convertToEntries, type ImportedEntry, type LorebookImportResult } from '$lib/services/lorebookImporter';
	import { saveCanonicalLorebookEntry } from '$lib/services/canonicalWrites';
	import { uuid } from '$lib/utils/uuid';
	import type { Entry } from '$lib/types';
	import { Button, Disclosure, EmptyState, Notice, Pill, type IconComponent } from '$lib/components/ui';

	interface Props {
		/** Pass a real storyId to save immediately, or 'buffer' to defer (wizard mode). */
		storyId: string;
		/** Called with count when saving directly, or with the raw ImportedEntry[] when buffered. */
		onImported?: (countOrEntries: number | ImportedEntry[]) => void;
	}

	let { storyId, onImported }: Props = $props();

	const isBuffered = $derived(storyId === 'buffer');

	let dragOver = $state(false);
	let importResult = $state<LorebookImportResult | null>(null);
	let importedEntries = $state<ImportedEntry[]>([]);
	let saving = $state(false);
	let saved = $state(false);
	let savedCount = $state(0);
	let selectedEntries = $state<Set<number>>(new Set());
	let errorMsg = $state('');
	let fileInput: HTMLInputElement | null = $state(null);

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		dragOver = false;
		const file = e.dataTransfer?.files?.[0];
		if (file) processFile(file);
	}

	function handleFileSelect(e: Event) {
		const input = e.target as HTMLInputElement;
		const file = input.files?.[0];
		if (file) processFile(file);
		input.value = '';
	}

	async function processFile(file: File) {
		importResult = null;
		importedEntries = [];
		saved = false;
		errorMsg = '';

		try {
			const text = await file.text();
			const result = parseLorebook(text);
			importResult = result;

			if (result.success) {
				importedEntries = result.entries;
				// Select all by default
				selectedEntries = new Set(result.entries.map((_, i) => i));
			}
		} catch (e) {
			importResult = {
				success: false,
				entries: [],
				errors: [e instanceof Error ? e.message : 'Failed to read file'],
				warnings: [],
				metadata: { format: 'unknown', totalEntries: 0, importedEntries: 0, skippedEntries: 0 },
			};
		}
	}

	function reset() {
		importResult = null;
		importedEntries = [];
		saved = false;
		errorMsg = '';
	}

	function toggleEntry(index: number) {
		const next = new Set(selectedEntries);
		if (next.has(index)) next.delete(index);
		else next.add(index);
		selectedEntries = next;
	}

	function selectAll() {
		selectedEntries = new Set(importedEntries.map((_, i) => i));
	}

	function deselectAll() {
		selectedEntries = new Set();
	}

	async function saveSelected() {
		saving = true;
		errorMsg = '';

		// Debug: Check DB status
		const { debugDatabaseStatus } = await import('$lib/services/database');
		await debugDatabaseStatus();

		const selected = $state.snapshot(importedEntries).filter((_, i: number) => selectedEntries.has(i));

		if (isBuffered) {
			// Wizard mode: hand entries back to parent, don't write to DB yet
			saving = false;
			saved = true;
			savedCount = selected.length;
			onImported?.(selected);
		} else {
			// Direct mode: write to DB immediately
			try {
				const converted = convertToEntries(selected, 'import');
				let successCount = 0;

				for (const entry of converted) {
					try {
						const id = uuid();
						console.log('Creating lorebook entry:', { name: entry.name, id, storyId });

						const fullEntry: Entry = {
							...entry,
							id,
							storyId,
						};

						// Debug: log the full entry structure
						console.log('Full entry structure:', {
							id: fullEntry.id,
							storyId: fullEntry.storyId,
							name: fullEntry.name,
							type: fullEntry.type,
							stateType: fullEntry.state?.type,
							hasDescription: !!fullEntry.description,
							hasInjection: !!fullEntry.injection,
							injectionMode: fullEntry.injection?.mode,
							createdAt: fullEntry.createdAt,
							updatedAt: fullEntry.updatedAt,
						});

						await saveCanonicalLorebookEntry(fullEntry, 'create');
						successCount++;
					} catch (entryErr) {
						console.error('Failed to save lorebook entry:', entry.name, entryErr);
						// Log the actual entry data to diagnose schema issues
						console.error('Entry data:', JSON.stringify({
							name: entry.name,
							type: entry.type,
							stateType: entry.state?.type,
							hasInjection: !!entry.injection,
							injectionMode: entry.injection?.mode
						}, null, 2));
					}
				}

				saved = true;
				savedCount = successCount;
				onImported?.(successCount);
			} catch (e) {
				console.error('Lorebook import failed:', e);
				errorMsg = e instanceof Error ? e.message : 'Import failed — check the console for details.';
			}
			saving = false;
		}
	}

	const summary = $derived(importedEntries.length > 0 ? getImportSummary(importedEntries) : null);
	const selectedCount = $derived(selectedEntries.size);

	const typeIcons: Record<string, IconComponent> = {
		character: User,
		location: MapPin,
		item: Sword,
		faction: Flag,
		concept: Lightbulb,
		event: CalendarDays,
	};

	function entriesLabel(count: number): string {
		return `${count} ${count === 1 ? 'entry' : 'entries'}`;
	}

	function typeLabel(type: string): string {
		return type ? type[0].toUpperCase() + type.slice(1) : 'Other';
	}
</script>

<div class="lorebook-import">
	{#if !importResult}
		<div
			class="drop-zone"
			class:is-over={dragOver}
			role="region"
			aria-label="Drop a lorebook file"
			ondragover={(e) => { e.preventDefault(); dragOver = true; }}
			ondragleave={() => (dragOver = false)}
			ondrop={handleDrop}
		>
			<input bind:this={fileInput} type="file" accept=".json,.jsonl" hidden onchange={handleFileSelect} />
			<EmptyState icon={Upload} title="Import a lorebook" description="Drop a JSON file here, or browse. SillyTavern and Aventura formats are supported.">
				{#snippet actions()}<Button variant="secondary" size="sm" onclick={() => fileInput?.click()}>Browse…</Button>{/snippet}
			</EmptyState>
		</div>
	{:else if !importResult.success}
		<Notice tone="danger" title="Import failed">
			{#each importResult.errors as error, index (index)}<p>{error}</p>{/each}
			{#snippet actions()}<Button variant="secondary" size="sm" onclick={reset}>Try another file</Button>{/snippet}
		</Notice>
	{:else if saved}
		<Notice tone="success">
			{isBuffered ? `${entriesLabel(savedCount)} ready — saved when you begin the story` : `${entriesLabel(savedCount)} imported.`}
			{#snippet actions()}<Button variant="ghost" size="sm" onclick={reset}>Import another</Button>{/snippet}
		</Notice>
	{:else}
		<div class="preview">
			<div class="preview-head">
				<FileJson size={18} class="preview-icon" aria-hidden="true" />
				<p class="preview-title">{entriesLabel(summary?.total ?? importedEntries.length)} found</p>
				<Pill>{importResult.metadata.format}</Pill>
			</div>

			{#if summary}
				<Disclosure summary="By type" quiet>
					<ul class="type-list">
						{#each Object.entries(summary.byType).filter(([, count]) => count > 0) as [type, count] (type)}
							{@const TypeIcon = typeIcons[type] ?? FileText}
							<li class="type-row"><TypeIcon size={14} aria-hidden="true" /><span class="type-name">{typeLabel(type)}</span><span class="type-count">{count}</span></li>
						{/each}
					</ul>
				</Disclosure>
			{/if}

			<div class="select-row">
				<span class="ui-meta"><span>{selectedCount} of {importedEntries.length} selected</span></span>
				<div class="select-actions">
					<Button variant="ghost" size="sm" onclick={selectAll}>All</Button>
					<Button variant="ghost" size="sm" onclick={deselectAll}>None</Button>
				</div>
			</div>

			<ul class="entry-list">
				{#each importedEntries as entry, i (i)}
					{@const TypeIcon = typeIcons[entry.type] ?? FileText}
					<li>
						<label class="entry-row">
							<input type="checkbox" class="entry-check" checked={selectedEntries.has(i)} onchange={() => toggleEntry(i)} />
							<TypeIcon size={16} class="entry-icon" aria-hidden="true" />
							<span class="entry-text">
								<span class="entry-name">{entry.name}</span>
								{#if entry.keywords.length}<span class="entry-keywords">{entry.keywords.slice(0, 3).join(', ')}</span>{/if}
							</span>
						</label>
					</li>
				{/each}
			</ul>

			<div class="preview-actions">
				<Button variant="ghost" onclick={reset}>Cancel</Button>
				<Button variant="primary" loading={saving} disabled={selectedCount === 0 || saving} onclick={saveSelected}>Import {entriesLabel(selectedCount)}</Button>
			</div>

			{#if errorMsg}<Notice tone="danger">{errorMsg}</Notice>{/if}

			{#if importResult.warnings.length > 0}
				<p class="warnings"><AlertTriangle size={14} aria-hidden="true" />{importResult.warnings.length} {importResult.warnings.length === 1 ? 'warning' : 'warnings'} during parsing</p>
			{/if}
		</div>
	{/if}
</div>

<style>
	.lorebook-import { min-width: 0; }
	.drop-zone { border: var(--border-w) dashed var(--border-primary); border-radius: var(--r-lg); transition: border-color var(--dur-1) var(--ease-out), background-color var(--dur-1) var(--ease-out); }
	.drop-zone.is-over { border-color: var(--accent-line); background: var(--accent-soft); }

	.preview { display: grid; gap: var(--space-3); min-width: 0; }
	.preview-head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
	.preview-head :global(.preview-icon) { flex-shrink: 0; color: var(--text-accent); }
	.preview-title { color: var(--text-primary); font-size: var(--fs-14); font-weight: var(--weight-medium); }
	.type-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr)); gap: var(--space-2) var(--space-4); }
	.type-row { display: flex; align-items: center; gap: var(--space-2); color: var(--text-muted); font-size: var(--fs-12); }
	.type-name { flex: 1 1 auto; color: var(--text-secondary); }
	.type-count { color: var(--text-primary); font-variant-numeric: tabular-nums; }
	.select-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.select-actions { display: flex; gap: var(--space-1); }

	.entry-list { display: grid; max-height: 16rem; overflow-y: auto; overscroll-behavior: contain; border-radius: var(--r-md); background: var(--bg-secondary); }
	.entry-row { display: flex; align-items: center; gap: var(--space-3); min-height: 44px; padding: var(--space-2) var(--space-3); cursor: pointer; }
	.entry-row:hover { background: var(--tint-1); }
	li + li .entry-row { box-shadow: inset 0 1px 0 var(--border-secondary); }
	.entry-check { flex-shrink: 0; width: 16px; height: 16px; accent-color: var(--text-accent); }
	.entry-row :global(.entry-icon) { flex-shrink: 0; color: var(--text-muted); }
	.entry-text { display: grid; min-width: 0; }
	.entry-name { overflow: hidden; color: var(--text-primary); font-size: var(--fs-13); text-overflow: ellipsis; white-space: nowrap; }
	.entry-keywords { overflow: hidden; color: var(--text-muted); font-size: var(--fs-12); text-overflow: ellipsis; white-space: nowrap; }

	.preview-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
	.warnings { display: flex; align-items: center; gap: 6px; color: var(--warning); font-size: var(--fs-12); }
</style>
