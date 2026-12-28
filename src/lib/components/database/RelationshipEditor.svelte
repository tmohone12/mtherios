<script lang="ts">
	import { untrack } from 'svelte';
	import { ArrowLeftRight, BookOpen, Check, Plus, Save, X } from 'lucide-svelte';
	import { Button, ConfirmDialog, Disclosure, Field, IconButton, Notice, SearchInput, Segmented, Sheet } from '$lib/components/ui';
	import type { LorePredicate, LoreRelationshipChange, LoreRelationshipView } from '$lib/contracts/loreRelationships';
	import {
		changeEndpoints, displayNames, draftFor, endpointAllowed, proofRequired, relationshipError, relationshipGroups, relationshipTitle,
		relationshipTypes, saveRelationship, type RelationshipDraft, type RelationshipNames, type RelationshipSeed,
	} from './relationshipEditor';
	import RelationshipEvidence from './RelationshipEvidence.svelte';

	let { storyId, view, names, seed, busy, error, blocked, onClose, onSave, onStale }: {
		storyId: string;
		view: LoreRelationshipView;
		names: RelationshipNames;
		seed: RelationshipSeed;
		busy: boolean;
		error: string;
		blocked: boolean;
		onClose: () => void;
		onSave: (change: LoreRelationshipChange) => Promise<void>;
		onStale: () => void;
	} = $props();

	const initial = untrack(() => draftFor(view, seed));
	let draft = $state<RelationshipDraft>(untrack(() => draftFor(view, seed)));
	let discard = $state(false);
	let picking = $state(false);
	let filter = $state('');
	let feedback = $state('');
	let timing = $state(untrack(() => initial.fromPosition !== view.position || initial.untilPosition != null || !!initial.topics));
	const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(initial));
	const from = $derived(view.targets.filter(row => endpointAllowed(draft.predicate, 'sourceId', row)));
	const to = $derived(view.targets.filter(row => row.id !== draft.sourceId && endpointAllowed(draft.predicate, 'targetId', row)));
	const recipients = $derived(view.people.filter(person => names.get(person.id)?.toLowerCase().includes(filter.trim().toLowerCase())));
	const endPeople = $derived(view.people.filter(person => person.id === draft.sourceId || person.id === draft.targetId));
	const labels = $derived(displayNames(view, names));
	const issue = $derived(relationshipError(view, draft, seed.link?.id));
	const complete = $derived(!!draft.predicate && from.some(row => row.id === draft.sourceId) && to.some(row => row.id === draft.targetId));
	const requiredProof = $derived(seed.link?.mode === 'reviewed' || proofRequired(draft.predicate));
	const agreement = $derived(['party','beneficiary'].includes(draft.predicate));
	const swapAllowed = $derived(complete && from.some(row => row.id === draft.targetId) && to.some(row => row.type === 'character')
		&& draft.predicate !== 'covers' && !agreement);
	const fromLabel = $derived(draft.predicate === 'covers' ? 'Agreement' : agreement ? 'Person or group' : 'From');
	const toLabel = $derived(draft.predicate === 'covers' ? 'Location' : agreement ? 'Agreement' : draft.predicate === 'heads' ? 'Group or place' : 'To');
	const modes = [{value:'author',label:'Author fact'}, {value:'reviewed',label:'Story evidence'}];

	function change(patch: Partial<Pick<RelationshipDraft, 'sourceId' | 'targetId' | 'predicate'>>) {
		const next = changeEndpoints(draft, patch, view.targets);
		feedback = draft.audienceIds.length && !next.audienceIds.length ? 'The people changed. Choose who knows again.' : '';
		draft = next;
	}

	function addPeople(ids: string[]) {
		draft.audienceIds = [...new Set([...draft.audienceIds, ...ids])];
		feedback = '';
	}

	function removePerson(id: string) {
		draft.audienceIds = draft.audienceIds.filter(row => row !== id);
	}

	function close() {
		if (busy) return;
		if (dirty) discard = true;
		else onClose();
	}

	function submit() {
		if (busy || blocked || issue || (!dirty && seed.link)) return;
		void onSave(saveRelationship(view, draft, seed.link?.id));
	}

	function pick(proof: NonNullable<RelationshipDraft['proof']>) {
		draft.proof = proof;
		if (proof.position != null && (!seed.link && draft.fromPosition === view.position || (draft.fromPosition ?? 0) < proof.position)) {
			draft.fromPosition = proof.position;
			timing = true;
		}
		picking = false;
	}
</script>

<Sheet open title={seed.link ? 'Edit relationship' : seed.review ? 'Review relationship' : 'New relationship'} size="lg"
	onClose={close} beforeClose={() => !busy && !picking}>
	<fieldset class="fields" disabled={busy || blocked}>
		<Field label="Relationship" required>
			{#snippet children(f)}
				<select class="ui-select" id={f.id} value={draft.predicate} onchange={event => change({predicate:event.currentTarget.value as LorePredicate})}>
					<option value="" disabled>Choose a relationship</option>
					{#each relationshipGroups as group (group.name)}
						<optgroup label={group.name}>
							{#each group.types as type}<option value={type}>{relationshipTypes[type][0]}</option>{/each}
						</optgroup>
					{/each}
				</select>
			{/snippet}
		</Field>
		<div class="pair">
			<Field label={fromLabel} required>
				{#snippet children(f)}
					<select class="ui-select" id={f.id} value={draft.sourceId} onchange={event => change({sourceId:event.currentTarget.value})}>
						<option value="">{from.length ? 'Choose…' : 'No matches'}</option>
						{#each from as row (row.id)}<option value={row.id}>{names.get(row.id)}</option>{/each}
					</select>
				{/snippet}
			</Field>
			<Field label={toLabel} required>
				{#snippet children(f)}
					<select class="ui-select" id={f.id} value={draft.targetId} onchange={event => change({targetId:event.currentTarget.value})}>
						<option value="">{to.length ? 'Choose…' : 'No matches'}</option>
						{#each to as row (row.id)}<option value={row.id}>{names.get(row.id)}</option>{/each}
					</select>
				{/snippet}
			</Field>
		</div>
		{#if complete && draft.predicate}
			<div class="summary">
				<span>{relationshipTitle(labels, {...draft, predicate: draft.predicate})}</span>
				{#if swapAllowed}
					<IconButton label="Swap direction" icon={ArrowLeftRight} onclick={() => change({sourceId:draft.targetId,targetId:draft.sourceId})} />
				{/if}
			</div>
		{:else if !from.length || !to.length}
			<p class="ui-hint">{agreement || draft.predicate === 'covers' ? 'This needs an agreement with a source in the story. Coverage also needs a location.' : 'Add another character in Lore first.'}</p>
		{/if}

		<div class="part">
			<h3>Source</h3>
			{#if requiredProof}
				<p class="ui-hint">This connection needs evidence from the story.</p>
			{:else}
				<Segmented label="Relationship source" options={modes} bind:value={draft.mode} />
			{/if}
			{#if draft.mode === 'author'}
				{#if seed.review}<Notice variant="inline">An author fact creates a separate link. The original record stays in review until you verify its source.</Notice>{/if}
				<Field label="Note" required={draft.predicate === 'other'} hint="This sets a story fact directly. Describe any detail the GM should know.">
					{#snippet children(f)}
						<input class="ui-input" id={f.id} aria-describedby={f.describedBy} maxlength="480" bind:value={draft.note}
							placeholder="They grew up in the same house." />
					{/snippet}
				</Field>
			{:else}
				{#if seed.link?.mode === 'author' && seed.link.note}<Notice variant="inline">Saving with a passage replaces the author note with the original wording.</Notice>{/if}
				{#if draft.proof}
					<div class="quotation">
						<p class="ui-label">Narration{draft.proof.position != null ? ' · Position ' + draft.proof.position : ''}</p>
						<blockquote>{draft.proof.evidence.quote}</blockquote>
						{#if draft.proof.clause}<p class="ui-label">Agreement</p><blockquote>{draft.proof.clause}</blockquote>{/if}
					</div>
				{:else}
					<p class="ui-hint">{complete ? 'Select a passage that establishes this connection.' : 'Choose the relationship and both sides before looking for evidence.'}</p>
				{/if}
				<div><Button size="sm" icon={BookOpen} disabled={!complete} onclick={() => { picking = true; }}>
					{draft.proof ? 'Change passage' : 'Choose passage'}
				</Button></div>
			{/if}
		</div>

		<div class="part">
			<h3>Who knows?</h3>
			<Field label="Visibility" hint="Only the people you select can use this information, even when the relationship is public.">
				{#snippet children(f)}
					<select class="ui-select" id={f.id} aria-describedby={f.describedBy} bind:value={draft.visibility}>
						<option value="audience">Private</option>
						<option value="public">Public</option>
					</select>
				{/snippet}
			</Field>
			{#if feedback}<p class="ui-hint" role="status">{feedback}</p>{/if}
			{#if draft.audienceIds.length}
				<ul class="selected" aria-label="People who know">
					{#each draft.audienceIds as id (id)}
						<li><button type="button" aria-label={'Remove ' + (names.get(id) ?? 'unavailable person')} onclick={() => removePerson(id)}>
							<span>{names.get(id) ?? 'Unavailable'}</span><X size={14} aria-hidden="true" />
						</button></li>
					{/each}
				</ul>
			{/if}
			{#if complete && endPeople.length === 2}
				<div><Button size="sm" variant="ghost" icon={Plus} disabled={endPeople.every(person => draft.audienceIds.includes(person.id))}
					onclick={() => addPeople(endPeople.map(person => person.id))}>Add both people</Button></div>
			{/if}
			{#if view.people.length > 7}
				<SearchInput label="Find people who know" placeholder="Find a person…" bind:value={filter} />
			{/if}
			<div class="audience">
				{#each recipients as row (row.id)}
					{@const selected = draft.audienceIds.includes(row.id)}
					<button type="button" class:chosen={selected} aria-pressed={selected} disabled={!selected && draft.audienceIds.length >= 128}
						onclick={() => selected ? removePerson(row.id) : addPeople([row.id])}>
						{#if selected}<Check size={16} aria-hidden="true" />{:else}<Plus size={16} aria-hidden="true" />{/if}
						<span>{names.get(row.id)}</span>
					</button>
				{:else}<p class="ui-hint">No matching people.</p>{/each}
			</div>
		</div>

		<Disclosure summary="Timing and topics" meta={timing ? undefined : 'From ' + (draft.fromPosition ?? '…')} bind:open={timing}>
			<div class="timing">
				<p class="ui-hint">Positions count messages in the transcript. Use 0 for the beginning or {view.position} for now. The end is the first position where this link no longer applies.</p>
				<div class="pair">
					<Field label="Start position" required>
						{#snippet children(f)}<input class="ui-input" id={f.id} type="number" step="1" min="0" max={view.position} bind:value={draft.fromPosition} />{/snippet}
					</Field>
					<Field label="End position">
						{#snippet children(f)}<input class="ui-input" id={f.id} type="number" step="1" min="0" max={view.position} placeholder="Ongoing" bind:value={draft.untilPosition} />{/snippet}
					</Field>
				</div>
				<Field label="Topics" hint="Separate topics with commas to help the GM find this link in a relevant scene.">
					{#snippet children(f)}<input class="ui-input" id={f.id} aria-describedby={f.describedBy} bind:value={draft.topics} placeholder="family, succession" />{/snippet}
				</Field>
			</div>
		</Disclosure>
	</fieldset>

	{#snippet footer()}
		<div class="footer">
			{#if error}<Notice tone={blocked ? 'warning' : 'danger'}>{error}</Notice>
			{:else if issue}<p class="ui-hint" role="status">{issue}</p>{/if}
			<div class="actions">
				<Button variant="ghost" disabled={busy} onclick={close}>{blocked ? 'Close' : 'Cancel'}</Button>
				<Button icon={Save} variant="primary" disabled={blocked || !!issue || (!!seed.link && !dirty)} loading={busy} onclick={submit}>Save relationship</Button>
			</div>
		</div>
	{/snippet}
</Sheet>

{#if picking}
	<RelationshipEvidence {storyId} revision={view.revision} {draft} original={seed.link?.evidence} initialEntry={draft.proof?.evidence.entryId ?? seed.review?.entryIds[0]}
		onClose={() => { picking = false; }} onPick={pick} onStale={() => { picking = false; onStale(); }} />
{/if}

<ConfirmDialog open={discard} title="Discard changes?" body="Your edits to this relationship will be lost."
	confirmLabel="Discard" onCancel={() => { discard = false; }} onConfirm={onClose} />

<style>
	.fields, .part, .timing, .footer, .quotation { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
	.fields { border: 0; padding: 0; margin: 0; container: editor / inline-size; overflow-wrap: anywhere; }
	.fields :global(.ui-select) { text-overflow: ellipsis; }
	.fields :global(.ui-segmented) { justify-self: start; max-width: 100%; }
	.fields :global(.ui-segmented button) { white-space: normal; }
	.part { border-top: 1px solid var(--story-rule); padding-top: var(--space-4); }
	.part h3 { font: 600 var(--fs-18)/1.25 var(--font-display); }
	.timing { padding-top: var(--space-2); }
	.pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
	.summary, .actions, .selected { display: flex; align-items: center; gap: var(--space-2); }
	.summary { border-radius: var(--r-md); padding: var(--space-2) var(--space-3); justify-content: space-between; color: var(--text-accent); background: var(--accent-soft); font-weight: var(--weight-medium); }
	.quotation { font-size: var(--fs-14); white-space: pre-wrap; border-inline-start: 2px solid var(--accent-line); padding-left: var(--space-3); gap: var(--space-2); }
	.selected { flex-wrap: wrap; list-style: none; margin: 0; padding: 0; }
	.selected li { min-width: 0; }
	.selected button, .audience button {
		display: flex; align-items: center; text-align: left; min-height: var(--control-h); padding: var(--space-1) var(--space-3);
		gap: var(--space-2); border-radius: var(--r-md); font-size: var(--fs-14); overflow-wrap: anywhere;
	}
	.selected button { color: var(--text-accent); background: var(--accent-soft); }
	.selected :global(svg), .audience :global(svg) { flex-shrink: 0; }
	.audience { max-height: 11rem; overflow-y: auto; overscroll-behavior: contain; border-radius: var(--r-md); border: 1px solid var(--border-secondary); }
	.audience button { width: 100%; }
	.audience button:hover { background: var(--tint-2); }
	.audience .chosen { color: var(--text-accent); }
	.audience .ui-hint { padding: var(--space-3); }
	.footer { flex: 1; gap: var(--space-2); }
	.actions { flex-wrap: wrap; justify-content: flex-end; }
	@container editor (max-width: 380px) { .pair { grid-template-columns: minmax(0, 1fr); } }
	@media (max-width: 360px) {
		.actions { gap: var(--space-1); }
		.actions :global(.ui-btn) { padding-inline: var(--space-2); }
	}
</style>
