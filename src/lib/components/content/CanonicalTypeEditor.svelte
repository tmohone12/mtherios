<script lang="ts">
	import { onMount } from 'svelte';
	import { Eye, History, RotateCcw } from 'lucide-svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import type { CanonicalKind, CanonicalTypeDefinition, CanonicalTypeSettings } from '$lib/contracts/canonicalTypes';
	import { Button, Notice, Switch } from '$lib/components/ui';
	import GmContextSelect, { type GmContextValue } from './GmContextSelect.svelte';
	import RevisionHistory, { type HistoryReview } from './RevisionHistory.svelte';

	let { projectId, kind, onDirtyChange, onBusyChange }: { projectId: string; kind: CanonicalKind; onDirtyChange: (value: boolean) => void; onBusyChange: (value: boolean) => void } = $props();
	let context = $state<GmContextValue>('searchable');
	let saved = $state<CanonicalTypeSettings | null>(null), baseline = $state(''), busy = $state(false), message = $state(''), failed = $state(false);
	let impact = $state<{ total: number; inherited: number; pinned: number; partial: number; estimatedTokens: number } | null>(null);
	let revisions = $state<Array<{ revision: number; definition: CanonicalTypeDefinition; reason: string }>>([]), older = $state<number | null>(null), historyOpen = $state(false);
	let restoreReview = $state<{ targetRevision: number; expectedSnapshot: string; compatible: boolean; conflicts: { name: string; error: string }[]; changes: { field: string; from: unknown; to: unknown }[]; migrationCount: number; revision: number } | null>(null), restoreMigrate = $state(false);
	const snapshot = () => JSON.stringify({ context });
	const dirty = $derived(!!saved && baseline !== snapshot());
	const kindLabel = $derived(kind[0].toUpperCase() + kind.slice(1));
	$effect(() => onDirtyChange(dirty || busy)); $effect(() => onBusyChange(busy));
	const historyReview: HistoryReview | null = $derived(restoreReview ? {
		revision: restoreReview.targetRevision,
		title: `Restore type revision ${restoreReview.targetRevision}?`,
		summary: `${restoreReview.migrationCount} existing records would receive missing defaults.`,
		diff: restoreReview.changes.map(change => ({ field: change.field, current: change.from, restored: change.to })),
		conflicts: restoreReview.conflicts.map(conflict => `${conflict.name}: ${conflict.error}`),
		compatible: restoreReview.compatible,
	} : null);

	// Same command names and arguments as before: storyId '__app__', 'content.canonicalTypes.' + command, { projectId, kind, ...args }.
	async function call(command: string, args: Record<string, unknown> = {}) {
		return await postEngineCommand('__app__', 'content.canonicalTypes.' + command, { projectId, kind, ...args }) as any;
	}
	async function act(fn: () => Promise<void>) { busy = true; message = ''; failed = false; try { await fn(); } catch (error) { message = error instanceof Error ? error.message : String(error); failed = true; } finally { busy = false; } }
	function accept(value: CanonicalTypeSettings) { saved = value; context = value.definition.gmContextMode; baseline = snapshot(); revisions = []; older = null; restoreReview = null; historyOpen = false; }
	async function reload() { await act(async () => { accept(await call('read')); impact = null; }); }
	onMount(() => { void reload(); return () => { onDirtyChange(false); onBusyChange(false); }; });
	const requestedDefinition = (): CanonicalTypeDefinition => ({ ...saved!.definition, gmContextMode: context as CanonicalTypeDefinition['gmContextMode'] });
	async function previewCurrent() {
		const checked = await call('preview', { expectedRevision: saved!.revision, definition: requestedDefinition(), migrateDefaults: false });
		impact = checked.impact;
		if (!checked.compatible) throw new Error(checked.conflicts.map((r: { name: string; error: string }) => r.name + ': ' + r.error).join('\n'));
		return checked;
	}
	async function previewImpact() { if (!saved) return; await act(async () => { await previewCurrent(); message = 'GM context default impact previewed. No changes saved.'; }); }
	async function save() {
		if (!saved) return;
		await act(async () => {
			const checked = await previewCurrent();
			accept(await call('save', { expectedRevision: saved!.revision, definition: checked.definition, migrateDefaults: false, expectedSnapshot: checked.expectedSnapshot }));
			message = 'GM context default saved.';
		});
	}
	async function history(more = false) { await act(async () => { const result = await call('history', { limit: 20, ...(more && older !== null ? { beforeRevision: older } : {}) }); revisions = more ? [...revisions, ...result.revisions] : result.revisions; older = result.nextBeforeRevision; restoreReview = null; historyOpen = true; }); }
	async function previewRestore(targetRevision: number) { if (!saved) return; await act(async () => { restoreReview = await call('previewRestore', { targetRevision, expectedRevision: saved!.revision, migrateDefaults: restoreMigrate }); }); }
	async function applyRestore() { if (!saved || !restoreReview || !restoreReview.compatible || dirty || busy) return; const reviewed = restoreReview; await act(async () => { accept(await call('restore', { targetRevision: reviewed.targetRevision, expectedRevision: reviewed.revision, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true, migrateDefaults: restoreMigrate })); impact = null; message = 'Historical built-in type restored as a new revision.'; }); }
</script>

<div class="type-editor" aria-label="Built-in type GM context and history">
	<p class="ui-hint">Applies to {kind} throughout this shelf. Records without an override inherit this GM context default. Saved fields and layouts are kept; use History to restore a saved revision.</p>
	{#if message && !historyOpen}<Notice tone={failed ? 'danger' : 'success'}><span class="pre">{message}</span></Notice>{/if}
	{#if !saved && busy}<p class="ui-hint" role="status">Loading…</p>{/if}

	{#if saved}
		<fieldset disabled={busy}>
			<div class="main">
				<p class="ui-meta"><span>{kindLabel}</span><span>Settings revision {saved.revision}</span></p>
				<GmContextSelect bind:value={context} label="Default GM context" hint="Records without an override inherit this preference." />
				{#if impact}<p class="ui-hint" role="status">This type has {impact.total} visible records across the shelf's stories; {impact.inherited} inherit its default. With the draft policy: {impact.pinned} Pinned, {impact.partial} Partial, about {impact.estimatedTokens.toLocaleString()} preload tokens before story, branch, and POV filtering.</p>{/if}
			</div>
			<div class="actions">
				<Button variant="primary" disabled={!dirty} loading={busy} onclick={() => save()}>Save GM context</Button>
				<Button icon={Eye} disabled={busy} onclick={() => previewImpact()}>Preview impact</Button>
				<Button variant="ghost" icon={RotateCcw} onclick={reload}>Discard and reload</Button>
				<Button variant="ghost" icon={History} disabled={dirty} onclick={() => history()}>History</Button>
			</div>
		</fieldset>
	{/if}
</div>

<RevisionHistory
	open={historyOpen}
	onClose={() => { historyOpen = false; restoreReview = null; }}
	title="{kindLabel} · GM context & history"
	revisions={revisions.map(entry => ({ revision: entry.revision, summary: entry.reason, snapshot: entry.definition }))}
	review={historyReview}
	{busy}
	locked={dirty}
	hasMore={older !== null}
	onloadmore={() => history(true)}
	message={failed ? message : ''}
	onselect={previewRestore}
	onrestore={applyRestore}
	oncancelreview={() => restoreReview = null}
>
	{#snippet restoreOptions()}
		<Switch bind:checked={restoreMigrate} label="Fill missing defaults when restoring" onchange={() => restoreReview = null} />
	{/snippet}
</RevisionHistory>

<style>
	.type-editor { display: grid; gap: var(--space-4); min-width: 0; }
	fieldset { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.main { display: grid; gap: var(--space-4); min-width: 0; }
	.actions { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0 calc(var(--space-5) * -1) calc(var(--space-5) * -1); padding: var(--space-3) var(--space-5); background: var(--bg-secondary); box-shadow: 0 -1px 0 var(--border-secondary); }
	.pre { white-space: pre-line; }
	@media (max-width: 639px) {
		.actions { margin: 0 calc(var(--space-4) * -1) calc(var(--space-4) * -1); padding-inline: var(--space-4); }
	}
</style>
