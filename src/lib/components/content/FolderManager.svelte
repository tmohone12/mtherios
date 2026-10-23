<script lang="ts">
	import { onMount } from 'svelte';
	import { FolderPlus } from 'lucide-svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { Button, Field, Notice, Section, Segmented, StatRow } from '$lib/components/ui';

	let { projectId, gameId, onChanged, onDirtyChange, onBusyChange }: { projectId: string; gameId?: string; onChanged: () => Promise<void>; onDirtyChange: (value: boolean) => void; onBusyChange: (value: boolean) => void } = $props();

	type Operation = 'move' | 'copy' | 'archive' | 'restore';
	type Preview = { skipped?: { id: string; kind: string; reason: string }[]; importedRecovery?: boolean; expectedSnapshot: string; counts: { folders: number; documents: number; canonical: number }; items: { id: string; kind: string; name?: string; from: string; to: string }[] };

	const operations: { value: Operation; label: string }[] = [
		{ value: 'move', label: 'Move' },
		{ value: 'copy', label: 'Copy' },
		{ value: 'archive', label: 'Archive' },
		{ value: 'restore', label: 'Restore' },
	];

	let operation = $state<Operation>('move');
	let archivedPaths = $state<string[]>([]);
	const organizing = $derived(operation === 'move' || operation === 'copy');

	let paths = $state<string[]>([]), path = $state(''), from = $state(''), to = $state(''), busy = $state(false), message = $state(''), failed = $state(false), review = $state<Preview | null>(null);
	const sourcePaths = $derived(operation === 'restore' ? archivedPaths : paths);
	const operationLabel = $derived(operation[0].toUpperCase() + operation.slice(1));
	$effect(() => onDirtyChange(Boolean(path || to || review)));
	$effect(() => onBusyChange(busy));

	// Same command and arguments as before: storyId '__app__', the shelf, and the story when one is chosen.
	async function command<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
		return await postEngineCommand('__app__', name, { projectId, ...(gameId ? { gameId } : {}), ...args }) as T;
	}
	async function act(action: () => Promise<void>) { busy = true; message = ''; failed = false; try { await action(); } catch (error) { review = null; message = error instanceof Error ? error.message : String(error); failed = true; } finally { busy = false; } }
	async function refresh() { const result = await command<{ paths: string[]; explicit: { path: string; archived_at: string | null }[] }>('content.folders.list'); paths = result.paths; archivedPaths = result.explicit.filter((row: { archived_at: string | null }) => row.archived_at).map((row: { path: string }) => row.path); }
	onMount(() => { void act(refresh); return () => { onDirtyChange(false); onBusyChange(false); }; });
	async function create() { await act(async () => { await command('content.folders.create', { path }); path = ''; await refresh(); await onChanged(); message = 'Folder created.'; }); }
	async function preview() { await act(async () => { review = await command<Preview>('content.folders.preview' + operation[0].toUpperCase() + operation.slice(1), organizing ? { from, to } : { path: from }); }); }
	async function move() { if (!review) return; const expectedSnapshot = review.expectedSnapshot; await act(async () => { await command('content.folders.' + operation, { ...(organizing ? { from, to } : { path: from }), expectedSnapshot }); from = ''; to = ''; review = null; await refresh(); await onChanged(); message = operation === 'copy' ? 'Folder copied with new identities. The source was kept.' : operation === 'move' ? 'Folder moved. Document identities and history were kept.' : operation === 'archive' ? 'Folder archived. Canonical records remain part of gameplay.' : 'Reviewed folder recovery applied. Changed records were left untouched.'; }); }
	function discard() { path = ''; from = ''; to = ''; review = null; message = ''; failed = false; }
</script>

<div class="folders" aria-label="Folder manager">
	<p class="ui-hint">{gameId ? 'Operations affect this story only. Shared documents keep their folders.' : 'Manage the shared folders of this shelf.'}</p>
	{#if message}<Notice tone={failed ? 'danger' : 'success'}>{message}</Notice>{/if}

	<fieldset disabled={busy}>
		<Section title="New folder" level={3}>
			<div class="row">
				<Field label="New folder path" hint="Folders are logical paths such as Rules/Core.">
					{#snippet children(f)}<input class="ui-input" id={f.id} aria-describedby={f.describedBy} bind:value={path} placeholder="Rules/Core" />{/snippet}
				</Field>
				<Button icon={FolderPlus} disabled={!path} onclick={create}>Create folder</Button>
			</div>
		</Section>

		<Section title="Organize a folder" level={3}>
			<div class="stack">
				<Segmented label="Folder operation" options={operations} value={operation} onchange={next => { operation = next as Operation; review = null; from = ''; to = ''; }} />
				<p class="ui-hint">
					{#if organizing}Nested folders, archived documents and kept canonical entries are included. Choose an unused destination path. Restore archived folders before moving or copying them.{:else if operation === 'archive'}Active custom documents become read-only archives. Canonical entries are hidden from this workspace only; they remain in gameplay and GM context. Previously archived documents and hidden or deleted canonical entries stay unchanged.{:else}Recover only records changed by the saved archive operation. Later edits are left untouched and listed in the preview. Review carefully before applying.{/if}
				</p>
				{#if operation === 'copy'}<p class="ui-hint">Copies receive new identities. Document references within this folder point to the copies; outside references keep their targets. Canonical copies keep links to original world records and do not duplicate linked tables or evidence. Player characters, merged records and deleted canonical sources block the whole copy.</p>{/if}
				<div class="row pair">
					<Field label="Source folder">
						{#snippet children(f)}
							<select class="ui-select" id={f.id} bind:value={from} onchange={() => review = null}>
								<option value="">Choose a folder</option>
								{#each sourcePaths as value}<option {value}>{value}</option>{/each}
							</select>
						{/snippet}
					</Field>
					{#if organizing}
						<Field label="Destination folder path">
							{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={to} oninput={() => review = null} placeholder="Archive/Rules" />{/snippet}
						</Field>
					{/if}
				</div>
				<div class="actions">
					<Button disabled={!from || (organizing && !to)} onclick={preview}>Preview folder {operation}</Button>
				</div>

				{#if review}
					<section class="preview" aria-label="Folder operation preview">
						<p class="preview-title">{operationLabel} {from}{#if organizing} to {to}{/if}</p>
						<StatRow items={[{ label: 'Saved folders', value: review.counts.folders }, { label: 'Documents', value: review.counts.documents }, { label: 'Canonical entries', value: review.counts.canonical }]} />
						{#if review.importedRecovery}<Notice tone="info">No saved recovery receipt exists here. This recovery restores folder paths only. Restore archived documents individually.</Notice>{/if}
						{#if review.skipped?.length}
							<Notice tone="warning" title="{review.skipped.length} changed {review.skipped.length === 1 ? 'record' : 'records'} will be left untouched">
								<ul class="list">{#each review.skipped as item}<li>{item.kind} {item.id}: {item.reason}</li>{/each}</ul>
							</Notice>
						{/if}
						<ul class="list entries">{#each review.items.slice(0, 50) as item}<li>{item.name ?? `${item.kind} ${item.id}`}: {item.from}{#if organizing} → {item.to}{/if}</li>{/each}</ul>
						{#if review.items.length > 50}<p class="ui-hint">Showing the first 50 of {review.items.length} entries. All counted entries will be included.</p>{/if}
						<div class="actions"><Button variant="primary" loading={busy} onclick={move}>Apply folder {operation}</Button></div>
					</section>
				{/if}
			</div>
		</Section>

		<div class="actions footer">
			<Button variant="ghost" disabled={!path && !from && !to && !review && !message} onclick={discard}>Discard folder edits</Button>
		</div>
	</fieldset>
	{#if busy}<p class="ui-hint" role="status">Loading…</p>{/if}
</div>

<style>
	.folders { display: grid; gap: var(--space-4); min-width: 0; }
	fieldset { display: grid; gap: var(--space-5); min-width: 0; margin: 0; padding: 0; border: 0; }
	.stack { display: grid; gap: var(--space-3); min-width: 0; }
	.row { display: grid; gap: var(--space-3); align-items: end; min-width: 0; }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.footer { padding-top: var(--space-3); box-shadow: 0 -1px 0 var(--border-secondary); }
	.preview { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.preview-title { color: var(--text-primary); font-weight: var(--weight-strong); overflow-wrap: anywhere; }
	.list { display: grid; gap: 2px; padding-left: 1.1em; color: var(--text-secondary); font-size: var(--fs-13); list-style: disc; }
	.list li { overflow-wrap: anywhere; }
	.entries { max-height: 18rem; overflow-y: auto; }
	@media (min-width: 640px) {
		.row { grid-template-columns: minmax(0, 1fr) auto; }
		.row.pair { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
	}
</style>
