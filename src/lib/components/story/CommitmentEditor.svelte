<script lang="ts">
	import { Pencil, RotateCcw, Save, Trash2 } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { saveBackendPlotEdit } from '$lib/services/backendMemory';
	import { AGREEMENT_STATUSES } from '$lib/contracts/agreements';
	import type { PlotEdit } from '$lib/contracts/plotEditing';
	import type { Agreement, Scheme } from '$lib/types';
	import { Button, Field, Notice } from '$lib/components/ui';

	let { agreement, scheme, deleted = false, serverVersion, onSaved }: { agreement?: Agreement; scheme?: Scheme; deleted?: boolean; serverVersion: number; onSaved: () => Promise<void> } = $props();
	let confirmingDelete = $state(false);
	let draft = $state<Extract<PlotEdit, { target: 'agreement' | 'scheme' }> | null>(null);
	let parties = $state('');
	let consequences = $state('');
	let stagesJson = $state<string | null>(null);
	let busy = $state(false);
	let error = $state('');
	let saved = $state(false);
	const kind = $derived(agreement ? 'agreement' : 'scheme');
	async function changeDeletion(action: 'delete' | 'restore') {
		if (!story.currentStory || (!agreement && !scheme)) return;
		busy = true; error = ''; saved = false;
		try {
			await saveBackendPlotEdit(story.currentStory, { target: 'commitment', kind: agreement ? 'agreement' : 'scheme', recordId: (agreement ?? scheme)!.id, action, serverVersion });
			await story.pullBackendProjection(); await onSaved(); confirmingDelete = false; draft = null;
		} catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { busy = false; }
	}
	function begin() {
		if (agreement) {
			const { id: recordId, terms, category, status, secrecy } = agreement;
			parties = agreement.parties.join('\n'); consequences = agreement.consequences.join('\n');
			draft = { target: 'agreement', serverVersion, recordId, terms, category, status, secrecy, parties: [...agreement.parties], consequences: [...agreement.consequences] };
		} else if (scheme) {
			const { id: recordId, goal, trigger, status, secrecy, pressure, currentStageIndex } = scheme;
			draft = { target: 'scheme', serverVersion, recordId, goal, trigger, status, secrecy, pressure, currentStageIndex, stages: structuredClone($state.snapshot(scheme.stages)) };
		}
		error = ''; saved = false; stagesJson = null;
	}
	async function save() {
		if (!draft || !story.currentStory) return;
		busy = true; error = '';
		try {
			const edit = $state.snapshot(draft);
			if (edit.target === 'agreement') {
				edit.parties = parties.split('\n').map(s => s.trim()).filter(Boolean);
				edit.consequences = consequences.split('\n').map(s => s.trim()).filter(Boolean);
			} else if (stagesJson !== null) edit.stages = JSON.parse(stagesJson);
			await saveBackendPlotEdit(story.currentStory, edit);
			await story.pullBackendProjection(); await onSaved(); draft = null; saved = true;
		} catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { busy = false; }
	}
</script>

<div class="commitment-editor">
	{#if deleted}
		<p class="ui-hint">Deleted from current context. Historical transcript text is unchanged.</p>
		<div class="editor-actions"><Button variant="ghost" size="sm" icon={RotateCcw} loading={busy} onclick={() => changeDeletion('restore')}>Restore {kind}</Button></div>
	{:else if !draft}
		<div class="editor-actions">
			<Button variant="ghost" size="sm" icon={Pencil} disabled={busy} onclick={begin}>Edit {kind}</Button>
			<Button variant="ghost" size="sm" icon={Trash2} class="is-danger" disabled={busy} onclick={() => confirmingDelete = true}>Delete {kind}</Button>
		</div>
	{/if}
	{#if confirmingDelete && !deleted}
		<Notice tone="warning">
			Delete this record from current context and remove explicitly linked Director pressure? You can restore the record from deleted records; cancelled events will not restart.
			{#snippet actions()}
				<Button variant="danger" size="sm" loading={busy} onclick={() => changeDeletion('delete')}>Confirm deletion</Button>
				<Button variant="ghost" size="sm" disabled={busy} onclick={() => confirmingDelete = false}>Keep record</Button>
			{/snippet}
		</Notice>
	{/if}
	{#if saved}<Notice tone="success" variant="inline">Saved to campaign records.</Notice>{/if}
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if draft}
		<fieldset class="editor-form" disabled={busy}>
			<legend class="editor-legend">Edit {draft.target}</legend>
			{#if draft.target === 'agreement'}
				{@const agreementDraft = draft}
				<Field label="Agreement terms">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="4" bind:value={agreementDraft.terms}></textarea>{/snippet}</Field>
				<Field label="Parties (one per line)">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={parties}></textarea>{/snippet}</Field>
				<div class="editor-grid">
					<Field label="Category">{#snippet children({ id })}<select {id} class="ui-select" bind:value={agreementDraft.category}>{#each ['treaty','pact','alliance','oath','debt','promise','marriage','bond','contract','vassalage','bargain-with-entity'] as category}<option value={category}>{category}</option>{/each}</select>{/snippet}</Field>
					<Field label="Agreement status">{#snippet children({ id })}<select {id} class="ui-select" bind:value={agreementDraft.status}>{#each AGREEMENT_STATUSES as status}<option value={status}>{status}</option>{/each}</select>{/snippet}</Field>
					<Field label="Agreement visibility">{#snippet children({ id })}<select {id} class="ui-select" bind:value={agreementDraft.secrecy}><option>public</option><option>known</option><option>secret</option></select>{/snippet}</Field>
				</div>
				<Field label="Consequences (one per line)">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={consequences}></textarea>{/snippet}</Field>
				<p class="ui-hint">Only active and contested agreements remain current obligations. Other statuses preserve them as history.</p>
			{:else if draft.target === 'scheme'}
				{@const schemeDraft = draft}
				<Field label="Scheme goal">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={schemeDraft.goal}></textarea>{/snippet}</Field>
				<Field label="Scheme trigger">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="2" bind:value={schemeDraft.trigger}></textarea>{/snippet}</Field>
				<div class="editor-grid">
					<Field label="Scheme status">{#snippet children({ id })}<select {id} class="ui-select" bind:value={schemeDraft.status}>{#each ['incubating','active','climaxing','resolved','foiled','abandoned'] as status}<option value={status}>{status}</option>{/each}</select>{/snippet}</Field>
					<Field label="Scheme visibility">{#snippet children({ id })}<select {id} class="ui-select" bind:value={schemeDraft.secrecy}><option>secret</option><option>rumored</option><option>known</option></select>{/snippet}</Field>
					<Field label="Pressure (0–100)">{#snippet children({ id })}<input {id} class="ui-input" type="number" min="0" max="100" bind:value={schemeDraft.pressure} />{/snippet}</Field>
				</div>
				<Field label="Current stage">{#snippet children({ id })}<select {id} class="ui-select" bind:value={schemeDraft.currentStageIndex}>{#each schemeDraft.stages as stage, index}<option value={index}>{index + 1}: {stage.label}</option>{/each}</select>{/snippet}</Field>
				{#if stagesJson === null}
					{#each schemeDraft.stages as stage, index}
						<div class="stage">
							<Field label="Stage {index + 1} label">{#snippet children({ id })}<input {id} class="ui-input" bind:value={stage.label} />{/snippet}</Field>
							<Field label="Stage {index + 1} hook">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="2" bind:value={stage.hook}></textarea>{/snippet}</Field>
							<label class="check-row"><input type="checkbox" checked={stage.completed} onchange={event => { stage.completed = event.currentTarget.checked; stage.completedAt = stage.completed ? Date.now() : null; }} /> Completed</label>
						</div>
					{/each}
					<div><Button variant="ghost" size="sm" onclick={() => { if (draft?.target === 'scheme') stagesJson = JSON.stringify($state.snapshot(draft.stages), null, 2); }}>Advanced: edit stages and conditions</Button></div>
				{:else}
					<Field label="Stages JSON (including trigger conditions)">{#snippet children({ id })}<textarea {id} class="ui-code" rows="12" bind:value={stagesJson}></textarea>{/snippet}</Field>
				{/if}
				<p class="ui-hint">Saving updates the linked story thread and removes its old Director pressure. Resolved, foiled and abandoned schemes stop being active.</p>
			{/if}
			<div class="editor-actions">
				<Button variant="primary" size="sm" icon={Save} loading={busy} onclick={save}>Save changes</Button>
				<Button variant="ghost" size="sm" onclick={() => draft = null}>Cancel changes</Button>
			</div>
		</fieldset>
	{/if}
</div>

<style>
	.commitment-editor { display: grid; gap: var(--space-2); min-width: 0; margin-top: var(--space-1); }
	.editor-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
	.editor-form { display: grid; gap: var(--space-3); min-width: 0; margin: 0; padding: var(--space-3); border: 0; border-radius: var(--r-lg); background: var(--tint-1); }
	.editor-legend { padding: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); text-transform: capitalize; }
	.editor-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); }
	.stage { display: grid; gap: var(--space-2); padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); }
	.check-row { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 32px; color: var(--text-secondary); font-size: var(--fs-13); }
	@media (max-width: 639px) { .editor-grid { grid-template-columns: minmax(0, 1fr); } .check-row { min-height: 44px; } }
</style>
