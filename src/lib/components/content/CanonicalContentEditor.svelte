<script lang="ts">
	import { onMount } from 'svelte';
	import { Copy, History, RotateCcw } from 'lucide-svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import type { CanonicalTypeSettings } from '$lib/contracts/canonicalTypes';
	import type { CanonicalView } from '$lib/contracts/canonicalContent';
	import { Button, CodeBlock, Disclosure, Field, Notice, Switch } from '$lib/components/ui';
	import CanonicalLayout from './CanonicalLayout.svelte';
	import FactionProfileEditor from './FactionProfileEditor.svelte';
	import GmContextSelect, { type GmContextValue } from './GmContextSelect.svelte';
	import RevisionHistory, { type HistoryReview } from './RevisionHistory.svelte';

	let { projectId, gameId, kind, recordId, sourceRevision, onDirtyChange, onSaved, onBusyChange }: { projectId: string; gameId: string; kind: string; recordId: string; sourceRevision?: number; onDirtyChange: (dirty: boolean) => void; onSaved: (value: CanonicalView) => void; onBusyChange: (busy: boolean) => void } = $props();
	let view = $state<CanonicalView | null>(null), name = $state(''), description = $state(''), folder = $state(''), slug = $state(''), context = $state<GmContextValue>(''), branchId = $state(''), povCharacter = $state(''), hidden = $state(false), extra = $state('{}');
	let typeSettings = $state<CanonicalTypeSettings | null>(null);
	let customFields = $state('{}'), customBaseline = $state('{}');
	let copying = $state(false), copyName = $state(''), copyFolder = $state(''), copySlug = $state('');
	let baseline = $state(''), busy = $state(false), message = $state(''), failed = $state(false), factionDirty = $state(false), factionBusy = $state(false);
	let revisions = $state<Array<{ revision: number; reason: string; actor: Record<string, unknown>; created_at: string; snapshot: unknown }>>([]), next = $state<number | null>(null), historyOpen = $state(false);
	let restoreReview = $state<{ targetRevision: number; expectedSnapshot: string; compatible: boolean; conflicts: string[]; changes: { field: string; from: unknown; to: unknown }[] } | null>(null);
	const snapshot = () => JSON.stringify({ name, description, folder, slug, context, branchId, povCharacter, hidden, extra, customFields });
	const recordDirty = $derived(snapshot() !== baseline);
	const dirty = $derived(copying || recordDirty || factionDirty);
	const historyReview: HistoryReview | null = $derived(restoreReview ? {
		revision: restoreReview.targetRevision,
		title: `Restore canonical revision ${restoreReview.targetRevision}?`,
		diff: restoreReview.changes.map(change => ({ field: change.field, current: change.from, restored: change.to })),
		conflicts: restoreReview.conflicts,
		compatible: restoreReview.compatible,
	} : null);
	$effect(() => onDirtyChange(dirty || busy || factionBusy));
	$effect(() => onBusyChange(busy || factionBusy));

	// Same commands and arguments as before: storyId is the story (gameId) and every call carries { projectId, gameId, kind, id? }.
	async function call(command: string, args: Record<string, unknown> = {}) {
		return await postEngineCommand(gameId, command, { projectId, gameId, kind, ...(recordId ? { id: recordId } : {}), ...args }) as any;
	}
	function accept(value: CanonicalView) { view = value; customFields = JSON.stringify((value.record.metadata as Record<string, unknown> | undefined)?.contentFields ?? {}, null, 2); customBaseline = customFields; name = String(value.record.name ?? ''); description = String(value.record.description ?? ''); folder = value.envelope.folder; slug = value.envelope.slug; context = value.envelope.gm_context_mode ?? ''; branchId = value.envelope.branch_id ?? ''; povCharacter = value.envelope.pov_character ?? ''; hidden = value.envelope.hidden; extra = '{}'; baseline = snapshot(); revisions = []; next = null; restoreReview = null; historyOpen = false; }
	async function act(fn: () => Promise<void>) { busy = true; message = ''; failed = false; try { await fn(); } catch (error) { message = error instanceof Error ? error.message : String(error); failed = true; } finally { busy = false; } }
	async function reload() { await act(async () => { typeSettings = await postEngineCommand('__app__', 'content.canonicalTypes.read', { projectId, kind }) as CanonicalTypeSettings; if (recordId) accept(await call('content.canonical')); else { customFields = JSON.stringify(typeSettings?.definition.defaults ?? {}, null, 2); customBaseline = customFields; baseline = snapshot(); } }); }
	/** A new record has nothing to reload, so discarding clears the form back to its starting values. */
	async function discardNew() { name = ''; description = ''; folder = ''; slug = ''; context = ''; branchId = ''; povCharacter = ''; hidden = false; extra = '{}'; await reload(); }
	onMount(() => { baseline = snapshot(); void (async () => { await reload(); if (sourceRevision) await history(); })(); return () => { onDirtyChange(false); onBusyChange(false); }; });
	async function save() {
		await act(async () => {
			const changes = JSON.parse(extra); if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Additional updates must be an object.');
			if (customFields !== customBaseline || !view) changes.contentFields = JSON.parse(customFields);
			if (!view) { const saved = await call('content.canonical.create', { fields: { ...changes, name, ...(kind !== 'factions' ? { description } : {}) }, metadata: { folder, ...(slug ? { slug } : {}), gmContextMode: context || null, branchId: branchId || null, povCharacter: povCharacter || null, hidden } }); accept(saved); onSaved(saved); message = 'Canonical record created.'; return; }
			if (name !== view!.record.name) changes.name = name;
			if (kind !== 'factions' && description !== String(view!.record.description ?? '')) changes.description = description;
			const prior = view!.envelope; const metadata: Record<string, unknown> = {};
			if (folder !== prior.folder) metadata.folder = folder; if (slug !== prior.slug) metadata.slug = slug; if (context !== (prior.gm_context_mode ?? '')) metadata.gmContextMode = context || null; if (branchId !== (prior.branch_id ?? '')) metadata.branchId = branchId || null; if (povCharacter !== (prior.pov_character ?? '')) metadata.povCharacter = povCharacter || null; if (hidden !== prior.hidden) metadata.hidden = hidden;
			if (!Object.keys(changes).length && !Object.keys(metadata).length) { message = 'No changes to save.'; return; }
			const saved = await call('content.canonical.edit', { expected: view!.revision, updates: changes, metadata }); accept(saved); onSaved(saved); message = 'Canonical record and workspace metadata saved.';
		});
	}
	function beginCopy() { if (!view) return; copyName = name + ' copy'; copyFolder = folder; copySlug = (slug.slice(0, 59) + '-copy'); copying = true; message = ''; }
	async function copy() { if (!view) return; await act(async () => { const saved = await call('content.canonical.copy', { expected: view!.revision, name: copyName, metadata: { folder: copyFolder, slug: copySlug } }); copying = false; accept(saved); onSaved(saved); message = 'Canonical record copied with a new identity.'; }); }
	async function previewRestore(targetRevision: number) { if (!view) return; await act(async () => { restoreReview = await call('content.canonical.previewRestore', { targetRevision, expected: view!.revision }); }); }
	async function applyRestore() { if (!view || !restoreReview || !restoreReview.compatible || dirty) return; const reviewed = restoreReview; await act(async () => { const result = await call('content.canonical.restore', { targetRevision: reviewed.targetRevision, expected: view!.revision, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true }); accept(result.restored); onSaved(result.restored); message = 'Canonical revision restored; later history kept.'; }); }
	async function history(more = false) { await act(async () => { const result = await call('content.canonical.history', { limit: 10, ...(more && next ? { beforeRevision: next } : {}) }); revisions = more ? [...revisions, ...result.revisions] : result.revisions; next = result.nextBeforeRevision; historyOpen = true; }); }
</script>

<div class="record-editor" aria-label="Canonical content editor">
	{#if message && !historyOpen}<Notice tone={failed ? 'danger' : 'success'}>{message}</Notice>{/if}
	{#if busy && !view && recordId}<p class="ui-hint" role="status">Loading…</p>{/if}

	{#if view || !recordId}
		<div class="layout" class:has-aside={!!(view && typeSettings)}>
			<div class="main">
				{#if view}<p class="ui-meta"><span>Record version {view.revision.recordVersion}</span><span>Workspace revision {view.revision.metadataRevision}</span></p>{/if}
				<fieldset disabled={busy || copying}>
					<Field label="Name" required>
						{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={name} />{/snippet}
					</Field>
					{#if kind !== 'factions'}
						<Field label="Description">
							{#snippet children(f)}<textarea class="ui-textarea" id={f.id} bind:value={description} rows="3"></textarea>{/snippet}
						</Field>
					{/if}
					<div class="pair">
						<Field label="Folder">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={folder} />{/snippet}</Field>
						<Field label="Slug">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={slug} />{/snippet}</Field>
					</div>
					<GmContextSelect bind:value={context} inherited={typeSettings?.definition.gmContextMode ?? 'searchable'} />
					<div class="pair">
						<Field label="Branch ID (optional)">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={branchId} placeholder="All branches" />{/snippet}</Field>
						<Field label="POV character (optional)">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={povCharacter} placeholder="All POVs" />{/snippet}</Field>
					</div>
					<Switch bind:checked={hidden} label="Hide from workspace browsing" description="Hiding changes only this workspace listing. The record stays available to gameplay and Lore." />
					{#if Object.keys(typeSettings?.definition.fields ?? {}).length}
						<Field label="Custom canonical fields" hint="Edits replace this custom-field object only. Other metadata stays intact. Required fields and the shelf schema are checked on save.">
							{#snippet children(f)}<textarea class="ui-code" id={f.id} aria-describedby={f.describedBy} bind:value={customFields} rows="8" spellcheck="false"></textarea>{/snippet}
						</Field>
					{/if}
					<Disclosure summary="Additional field updates">
						<Field label="Canonical field updates" hint="Supply only changed fields. Nested objects merge; arrays replace. Domain rules and source references are checked by the same owner as Lore.">
							{#snippet children(f)}<textarea class="ui-code" id={f.id} aria-describedby={f.describedBy} bind:value={extra} rows="8" spellcheck="false"></textarea>{/snippet}
						</Field>
					</Disclosure>
					<div class="actions">
						<Button variant="primary" loading={busy} disabled={!name.trim() || (!!view && !recordDirty)} onclick={save}>{view ? 'Save canonical changes' : 'Create canonical record'}</Button>
						{#if view}
							<Button variant="ghost" icon={RotateCcw} disabled={factionDirty || factionBusy} onclick={reload}>Discard and reload</Button>
							<Button variant="ghost" icon={History} disabled={dirty} onclick={() => history()}>History</Button>
							<Button variant="ghost" icon={Copy} disabled={dirty} onclick={beginCopy}>Copy…</Button>
						{:else}
							<Button variant="ghost" icon={RotateCcw} disabled={!recordDirty} onclick={discardNew}>Discard</Button>
						{/if}
					</div>
				</fieldset>

				{#if copying}
					<section class="panel" aria-label="Copy canonical record">
						<p class="panel-title">Copy within this story</p>
						<p class="ui-hint">The copy gets a new identity and its own history. Fields and same-story references are kept. Relationships, location containment, aliases, evidence and linked faction tables stay with the source. Player characters cannot be copied.</p>
						<fieldset disabled={busy}>
							<Field label="Copy name">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={copyName} />{/snippet}</Field>
							<div class="pair">
								<Field label="Copy folder">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={copyFolder} />{/snippet}</Field>
								<Field label="Copy slug">{#snippet children(f)}<input class="ui-input" id={f.id} bind:value={copySlug} />{/snippet}</Field>
							</div>
							<div class="row-actions">
								<Button variant="primary" disabled={!copyName.trim() || !copySlug} onclick={copy}>Create canonical copy</Button>
								<Button variant="ghost" onclick={() => copying = false}>Cancel copy</Button>
							</div>
						</fieldset>
					</section>
				{/if}

				{#if kind === 'factions' && view}<FactionProfileEditor {gameId} factionId={String(view.record.id)} disabled={busy || copying || recordDirty} onDirtyChange={value => factionDirty = value} onBusyChange={value => factionBusy = value} onSaved={reload} />{/if}
				{#if view}<CodeBlock value={view.record} label="Current canonical data" />{/if}
			</div>

			{#if view && typeSettings}
				<aside class="aside" aria-label="Record layout">
					<p class="aside-title">Record layout · type revision {typeSettings.revision}</p>
					<CanonicalLayout definition={typeSettings.definition} record={view.record} />
				</aside>
			{/if}
		</div>
	{/if}
</div>

<RevisionHistory
	open={historyOpen}
	onClose={() => { historyOpen = false; restoreReview = null; }}
	title="{name || 'Record'} history"
	subtitle="Versions are captured from the catalog cutover onward. Restoring changes editable domain and workspace fields through their current validators."
	revisions={revisions.map(entry => ({ revision: entry.revision, summary: entry.reason, at: entry.created_at, meta: `${String(entry.actor.role)} / ${String(entry.actor.id)}`, snapshot: entry.snapshot }))}
	selected={sourceRevision ?? null}
	review={historyReview}
	busy={busy}
	locked={dirty}
	hasMore={!!next}
	onloadmore={() => history(true)}
	message={failed ? message : ''}
	onselect={previewRestore}
	onrestore={applyRestore}
	oncancelreview={() => restoreReview = null}
/>

<style>
	.record-editor { display: grid; gap: var(--space-4); min-width: 0; }
	.layout { display: grid; gap: var(--space-6); min-width: 0; }
	.main { display: grid; gap: var(--space-4); min-width: 0; }
	fieldset { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.pair { display: grid; gap: var(--space-4); min-width: 0; }
	.actions { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: var(--space-2); margin-inline: calc(var(--space-5) * -1); padding: var(--space-3) var(--space-5); background: var(--bg-secondary); box-shadow: 0 -1px 0 var(--border-secondary); }
	.row-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.panel { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.panel-title { color: var(--text-primary); font-weight: var(--weight-strong); }
	.aside { display: grid; align-content: start; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.aside-title { color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	@media (min-width: 640px) {
		.pair { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
	}
	@media (min-width: 1280px) {
		.layout.has-aside { grid-template-columns: minmax(0, 1fr) minmax(15rem, 20rem); }
		.aside { position: sticky; top: var(--space-4); }
	}
	@media (max-width: 639px) {
		.actions { margin-inline: calc(var(--space-4) * -1); padding-inline: var(--space-4); }
	}
</style>
