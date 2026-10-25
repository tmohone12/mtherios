<script lang="ts">
	import { onMount } from 'svelte';
	import { Eye, History, RotateCcw } from 'lucide-svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { canonicalLayoutRoots, type CanonicalKind, type CanonicalTypeDefinition, type CanonicalTypeSettings } from '$lib/contracts/canonicalTypes';
	import { Button, Field, Notice, Switch } from '$lib/components/ui';
	import CanonicalLayout from './CanonicalLayout.svelte';
	import GmContextSelect, { type GmContextValue } from './GmContextSelect.svelte';
	import RevisionHistory, { type HistoryReview } from './RevisionHistory.svelte';

	let { projectId, kind, onDirtyChange, onBusyChange }: { projectId: string; kind: CanonicalKind; onDirtyChange: (value: boolean) => void; onBusyChange: (value: boolean) => void } = $props();
	let fields = $state('{}'), defaults = $state('{}'), migrateDefaults = $state(false);
	let saved = $state<CanonicalTypeSettings | null>(null), layout = $state('[]'), context = $state<GmContextValue>('searchable'), baseline = $state(''), busy = $state(false), message = $state(''), failed = $state(false);
	let preview = $state<CanonicalTypeDefinition | null>(null), impact = $state<{ total: number; inherited: number; pinned: number; partial: number; estimatedTokens: number } | null>(null), confirmation = $state<{ definition: CanonicalTypeDefinition; expectedRevision: number; expectedSnapshot: string; migrateDefaults: boolean; migrationCount: number } | null>(null);
	let revisions = $state<Array<{ revision: number; definition: CanonicalTypeDefinition; reason: string }>>([]), older = $state<number | null>(null), historyOpen = $state(false);
	let restoreReview = $state<{ targetRevision: number; expectedSnapshot: string; compatible: boolean; conflicts: { name: string; error: string }[]; changes: { field: string; from: unknown; to: unknown }[]; migrationCount: number; revision: number } | null>(null), restoreMigrate = $state(false);
	const snapshot = () => JSON.stringify({ layout, context, fields, defaults, migrateDefaults });
	const dirty = $derived(!!saved && baseline !== snapshot());
	const kindLabel = $derived(kind[0].toUpperCase() + kind.slice(1));
	$effect(() => onDirtyChange(dirty || busy)); $effect(() => onBusyChange(busy));
	$effect(() => { if (confirmation && JSON.stringify({ layout: JSON.stringify(confirmation.definition.layout, null, 2), context: confirmation.definition.gmContextMode, fields: JSON.stringify(confirmation.definition.fields ?? {}, null, 2), defaults: JSON.stringify(confirmation.definition.defaults ?? {}, null, 2), migrateDefaults: confirmation.migrateDefaults }) !== snapshot()) confirmation = null; });
	const sample = $derived({ name: 'Example ' + kind, description: 'An example description', state: { bio: 'Example biography', stats: { hp: 12, ac: 16 } }, goals: ['An example goal'], resources: { gold: 20 }, pressure: 0, status: 'active', visibility: 'player_known', metadata: { contentFields: preview?.defaults ?? {} } });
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
	function accept(value: CanonicalTypeSettings) { saved = value; fields = JSON.stringify(value.definition.fields ?? {}, null, 2); defaults = JSON.stringify(value.definition.defaults ?? {}, null, 2); migrateDefaults = false; layout = JSON.stringify(value.definition.layout, null, 2); context = value.definition.gmContextMode; baseline = snapshot(); preview = value.definition; confirmation = null; revisions = []; older = null; restoreReview = null; historyOpen = false; }
	async function reload() { await act(async () => accept(await call('read'))); }
	onMount(() => { void reload(); return () => { onDirtyChange(false); onBusyChange(false); }; });
	async function save(previewOnly = false) {
		if (!saved) return;
		await act(async () => {
			const definition = { layout: JSON.parse(layout), gmContextMode: context, fields: JSON.parse(fields), defaults: JSON.parse(defaults) };
			const checked = await call('preview', { expectedRevision: saved!.revision, definition, migrateDefaults }); preview = checked.definition; impact = checked.impact;
			if (!checked.compatible) throw new Error(checked.conflicts.map((r: { name: string; error: string }) => r.name + ': ' + r.error).join('\n'));
			if (previewOnly) { message = 'Schema and layout are valid. ' + checked.migrationCount + ' records would receive missing defaults. The preview uses sample values.'; return; }
			if (checked.requiresClearConfirmation || checked.migrationCount > 0) { fields = JSON.stringify(checked.definition.fields ?? {}, null, 2); defaults = JSON.stringify(checked.definition.defaults ?? {}, null, 2); layout = JSON.stringify(checked.definition.layout, null, 2); confirmation = { definition: checked.definition, expectedRevision: saved!.revision, expectedSnapshot: checked.expectedSnapshot, migrateDefaults, migrationCount: checked.migrationCount }; return; }
			accept(await call('save', { expectedRevision: saved!.revision, definition: checked.definition, migrateDefaults, expectedSnapshot: checked.expectedSnapshot })); message = 'Built-in type settings saved.';
		});
	}
	async function history(more = false) { await act(async () => { const result = await call('history', { limit: 20, ...(more && older !== null ? { beforeRevision: older } : {}) }); revisions = more ? [...revisions, ...result.revisions] : result.revisions; older = result.nextBeforeRevision; restoreReview = null; historyOpen = true; }); }
	async function previewRestore(targetRevision: number) { if (!saved) return; await act(async () => { restoreReview = await call('previewRestore', { targetRevision, expectedRevision: saved!.revision, migrateDefaults: restoreMigrate }); }); }
	async function applyRestore() { if (!saved || !restoreReview || !restoreReview.compatible || dirty || busy) return; const reviewed = restoreReview; await act(async () => { accept(await call('restore', { targetRevision: reviewed.targetRevision, expectedRevision: reviewed.revision, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true, migrateDefaults: restoreMigrate })); message = 'Historical built-in type restored as a new revision.'; }); }
	async function confirmClear() { if (!confirmation) return; const approved = confirmation; await act(async () => { accept(await call('save', { definition: approved.definition, expectedRevision: approved.expectedRevision, expectedSnapshot: approved.expectedSnapshot, migrateDefaults: approved.migrateDefaults, confirmedClear: true })); message = 'Reviewed type changes applied; history kept.'; }); }
</script>

<div class="type-editor" aria-label="Built-in type editor">
	<p class="ui-hint">Applies to {kind} throughout this shelf. Extend built-in records with typed fields stored under metadata.contentFields. Core canonical fields keep their existing domain rules. Removing or changing fields must stay compatible with existing records.</p>
	{#if message && !historyOpen}<Notice tone={failed ? 'danger' : 'success'}><span class="pre">{message}</span></Notice>{/if}
	{#if !saved && busy}<p class="ui-hint" role="status">Loading…</p>{/if}

	{#if saved}
		<fieldset disabled={busy}>
			<div class="layout" class:has-aside={!!preview}>
				<div class="main">
					<p class="ui-meta"><span>{kindLabel}</span><span>Settings revision {saved.revision}</span></p>
					<GmContextSelect bind:value={context} label="Default GM context" hint="Records without an override inherit this preference." />
					<Field label="Field schema" hint="Values can be text, longtext, number, boolean, enum, array or object.">
						{#snippet children(f)}<textarea class="ui-code" id={f.id} aria-describedby={f.describedBy} bind:value={fields} rows="8" spellcheck="false"></textarea>{/snippet}
					</Field>
					<Field label="Field defaults">
						{#snippet children(f)}<textarea class="ui-code" id={f.id} bind:value={defaults} rows="6" spellcheck="false"></textarea>{/snippet}
					</Field>
					<Switch bind:checked={migrateDefaults} label="Apply missing defaults to existing records" description="Defaults always apply to new records. Migrating existing records fills missing values only and needs a reviewed apply." />
					<Field label="Layout" hint={`Each section has a title and fields with a path and label. Available roots: ${canonicalLayoutRoots[kind].join(', ')}. State, metadata and resources support dotted paths such as state.stats.hp.`}>
						{#snippet children(f)}<textarea class="ui-code" id={f.id} aria-describedby={f.describedBy} bind:value={layout} rows="16" spellcheck="false"></textarea>{/snippet}
					</Field>
					{#if confirmation}
						<Notice tone="warning" title="Apply the reviewed {kind} type?">
							Revision {confirmation.expectedRevision}. {confirmation.migrationCount} records receive missing defaults. {#if !confirmation.definition.layout.length}The display layout will be empty.{/if} Existing values and canonical identities are kept.
							{#snippet actions()}
								<Button variant="primary" size="sm" onclick={confirmClear}>Confirm type changes</Button>
								<Button variant="ghost" size="sm" onclick={() => confirmation = null}>Cancel type changes</Button>
							{/snippet}
						</Notice>
					{/if}
					{#if impact}<p class="ui-hint" role="status">This type has {impact.total} visible records across the shelf's stories; {impact.inherited} inherit its default. With the draft policy: {impact.pinned} Pinned, {impact.partial} Partial, about {impact.estimatedTokens.toLocaleString()} preload tokens before story, branch, and POV filtering.</p>{/if}
				</div>
				{#if preview}
					<aside class="aside" aria-label="Sample layout preview">
						<p class="aside-title">Sample layout preview</p>
						<CanonicalLayout definition={preview} record={sample} />
					</aside>
				{/if}
			</div>
			<div class="actions">
				<Button variant="primary" disabled={!dirty} loading={busy} onclick={() => save()}>Save built-in type settings</Button>
				<Button icon={Eye} onclick={() => save(true)}>Preview layout</Button>
				<Button variant="ghost" icon={RotateCcw} onclick={reload}>Discard and reload</Button>
				<Button variant="ghost" icon={History} disabled={dirty} onclick={() => history()}>History</Button>
			</div>
		</fieldset>
	{/if}
</div>

<RevisionHistory
	open={historyOpen}
	onClose={() => { historyOpen = false; restoreReview = null; }}
	title="{kindLabel} type history"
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
		<Switch bind:checked={restoreMigrate} label="Fill missing defaults when restoring a schema" onchange={() => restoreReview = null} />
	{/snippet}
</RevisionHistory>

<style>
	.type-editor { display: grid; gap: var(--space-4); min-width: 0; }
	fieldset { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.layout { display: grid; gap: var(--space-6); min-width: 0; }
	.main { display: grid; gap: var(--space-4); min-width: 0; }
	.aside { display: grid; align-content: start; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.aside-title { color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.actions { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0 calc(var(--space-5) * -1) calc(var(--space-5) * -1); padding: var(--space-3) var(--space-5); background: var(--bg-secondary); box-shadow: 0 -1px 0 var(--border-secondary); }
	.pre { white-space: pre-line; }
	@media (min-width: 1280px) {
		.layout.has-aside { grid-template-columns: minmax(0, 1fr) minmax(15rem, 20rem); }
		.aside { position: sticky; top: var(--space-4); }
	}
	@media (max-width: 639px) {
		.actions { margin: 0 calc(var(--space-4) * -1) calc(var(--space-4) * -1); padding-inline: var(--space-4); }
	}
</style>
