<script lang="ts">
	import { Braces, Pencil, Save, Trash2 } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { saveBackendPlotEdit, retireBackendPlot } from '$lib/services/backendMemory';
	import { strategicWorldFrameSchema } from '$lib/services/ai/sdk/schemas/strategicWorldBrain';
	import type { StrategicWorldFrame } from '$lib/types';
	import { normalizeStrategicFrameActivations } from '$lib/services/ai/context/strategicFramePromptCard';
	import { Button, Field, Notice } from '$lib/components/ui';

	let { applied, pending, pendingFresh }: { applied: StrategicWorldFrame | null; pending: StrategicWorldFrame | null; pendingFresh: boolean } = $props();
	let draft = $state<StrategicWorldFrame | null>(null);
	let target = $state<'applied' | 'pending'>('applied');
	let version = $state(0);
	let frameId = $state('');
	let busy = $state(false);
	let error = $state('');
	let success = $state('');
	let confirmRetire = $state(false);
	let advanced = $state<string | null>(null);
	function begin(which: 'applied' | 'pending') {
		const frame = which === 'pending' ? pending : applied;
		if (!frame) return;
		draft = normalizeStrategicFrameActivations(structuredClone($state.snapshot(frame))); target = which; frameId = frame.id;
		version = Number(story.campaignProjection?.story.serverVersion); error = ''; success = ''; advanced = null;
	}
	async function save(retire = false) {
		if (!story.currentStory) return;
		busy = true; error = ''; success = '';
		try {
			if (retire) await retireBackendPlot(story.currentStory, Number(story.campaignProjection?.story.serverVersion));
			else {
				const frame = strategicWorldFrameSchema.parse(advanced === null ? $state.snapshot(draft) : JSON.parse(advanced));
				await saveBackendPlotEdit(story.currentStory, { target, serverVersion: version, frameId, frame });
			}
			await story.pullBackendProjection(); draft = null; confirmRetire = false;
			success = retire ? 'Director pressure retired. Automatic planning is quiet for five turns.' : target === 'pending' ? 'Draft saved. Apply it separately when ready.' : 'Applied guidance saved. Previous future Director beats cancelled; no past events changed.';
		} catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { busy = false; }
	}
</script>

<section class="director-editor" aria-label="Edit Plot Director">
	<div class="director-actions">
		{#if applied}<Button variant="ghost" size="sm" icon={Pencil} disabled={busy} onclick={() => begin('applied')}>Edit applied guidance</Button>{/if}
		{#if pending}<Button variant="ghost" size="sm" icon={Pencil} disabled={busy || !pendingFresh} title={pendingFresh ? undefined : 'The pending draft is out of date; it can be edited only while fresh.'} onclick={() => begin('pending')}>Edit pending draft</Button>{/if}
		{#if applied || pending}<Button variant="ghost" size="sm" icon={Trash2} class="is-danger" disabled={busy} onclick={() => confirmRetire = true}>Retire Director pressure</Button>{/if}
	</div>
	{#if !applied && !pending}<p class="ui-hint">No Director guidance to edit yet.</p>{/if}
	{#if confirmRetire}
		<Notice tone="warning">
			Retire current pressure, discard the pending draft, close its active threads, and cancel future Director events? Past events remain unchanged.
			{#snippet actions()}
				<Button variant="danger" size="sm" loading={busy} onclick={() => save(true)}>Confirm retirement</Button>
				<Button variant="ghost" size="sm" disabled={busy} onclick={() => confirmRetire = false}>Cancel retirement</Button>
			{/snippet}
		</Notice>
	{/if}
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if success}<Notice tone="success">{success}</Notice>{/if}
	{#if draft}
		{@const frameDraft = draft}
		<div class="director-form">
			<p class="ui-hint">Editing {target} guidance. {target === 'applied' ? 'Saving cancels old scheduled Director beats; it does not replay a write plan, revive retired pressure, or reset freshness.' : 'Saving does not activate the draft.'}</p>
			{#if advanced === null}
				<Field label="Public summary">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={frameDraft.publicSummary}></textarea>{/snippet}</Field>
				<Field label="Hidden strategy">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="3" bind:value={frameDraft.hiddenStrategicSummary}></textarea>{/snippet}</Field>
				{#each frameDraft.plotCards as card (card.id)}
					<div class="plot-card">
						<label class="check-row"><input type="checkbox" checked={frameDraft.activationPlan.activateNow.includes(card.id)} onchange={(event) => { frameDraft.activationPlan.activateNow = event.currentTarget.checked ? [...frameDraft.activationPlan.activateNow, card.id] : frameDraft.activationPlan.activateNow.filter(id => id !== card.id); }} /> Active spotlight</label>
						<Field label="Plot title">{#snippet children({ id })}<input {id} class="ui-input" bind:value={card.title} />{/snippet}</Field>
						<Field label="Plot guidance">{#snippet children({ id })}<textarea {id} class="ui-textarea" rows="4" bind:value={card.logline}></textarea>{/snippet}</Field>
						<Field label="Plot lifecycle">{#snippet children({ id })}<select {id} class="ui-select" bind:value={card.lifecycleStage}><option value="seed">Seed</option><option value="simmer">Simmer</option><option value="reveal">Reveal</option><option value="escalate">Escalate</option><option value="crisis">Crisis</option><option value="fallout">Fallout</option><option value="resolved">Closed / resolved</option><option value="dormant">Dormant</option></select>{/snippet}</Field>
						<div><Button variant="ghost" size="sm" icon={Trash2} class="is-danger" onclick={() => { frameDraft.activationPlan.activateNow = frameDraft.activationPlan.activateNow.filter(id => id !== card.id && id !== card.title); frameDraft.plotCards = frameDraft.plotCards.filter(row => row.id !== card.id); }}>Remove plot from draft</Button></div>
					</div>
				{/each}
				<div><Button variant="ghost" size="sm" icon={Braces} onclick={() => advanced = JSON.stringify($state.snapshot(draft), null, 2)}>Advanced: edit full Director JSON</Button></div>
			{:else}
				<Field label="Full Director frame (validated on save)">{#snippet children({ id })}<textarea {id} class="ui-code" rows="22" bind:value={advanced}></textarea>{/snippet}</Field>
			{/if}
			<div class="director-actions">
				<Button variant="primary" size="sm" icon={Save} loading={busy} onclick={() => save()}>Save Director edits</Button>
				<Button variant="ghost" size="sm" disabled={busy} onclick={() => draft = null}>Cancel edits</Button>
			</div>
		</div>
	{/if}
</section>

<style>
	.director-editor { display: grid; gap: var(--space-3); min-width: 0; }
	.director-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
	.director-form { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-3); border-radius: var(--r-lg); background: var(--tint-1); }
	.plot-card { display: grid; gap: var(--space-3); padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); }
	.check-row { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 32px; color: var(--text-secondary); font-size: var(--fs-13); }
	@media (max-width: 639px) { .check-row { min-height: 44px; } }
</style>
