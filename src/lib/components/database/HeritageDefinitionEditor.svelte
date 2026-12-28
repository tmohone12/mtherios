<script lang="ts" generics="K extends DefinitionKind">
	import { untrack } from 'svelte';
	import { Plus, Save, Trash2, X } from 'lucide-svelte';
	import { Button, ConfirmDialog, Field, IconButton, Notice, Sheet } from '$lib/components/ui';
	import type { DefinitionKind, SharedDefinition, SharedDefinitionChange } from '$lib/contracts/heritage';
	import { definitionDraft, definitionEdit, definitionError, newCue, parentOptions } from './heritageEditor';

	let { kind, row, definitions, busy, error, onSave, onClose }: {
		kind: K;
		row?: SharedDefinition<K>;
		definitions: SharedDefinition<K>[];
		busy: boolean;
		error: string;
		onSave: (change: SharedDefinitionChange<K>) => Promise<void>;
		onClose: () => void;
	} = $props();

	const original = untrack(() => definitionDraft(row));
	let draft = $state(untrack(() => definitionDraft(row)));
	const noun = $derived(kind === 'ancestry' ? 'race' : kind === 'houseTradition' ? 'house tradition' : kind);
	const examples: Record<DefinitionKind, string> = {
		ancestry: 'Riverfolk', bloodline: 'House of Reed', culture: 'River court',
		religion: 'Keepers of the Flame', language: 'High Valyrian', houseTradition: 'House of Reed',
	};
	const parents = $derived(parentOptions(definitions, kind, row?.id));
	const parent = $derived(parents.find(item => item.id === draft.parent));
	const inherited = $derived(parent?.cues.filter(cue => !draft.cues.some(own => own.id === cue.id)) ?? []);
	const dirty = $derived(JSON.stringify(original) !== JSON.stringify(draft));
	let problem = $state('');
	let confirm = $state<'remove' | 'discard' | null>(null);

	function close() {
		if (busy) return;
		if (dirty) confirm = 'discard';
		else onClose();
	}

	function submit() {
		if (busy || !dirty) return;
		const change = definitionEdit(draft, kind, row?.id);
		problem = definitionError(change, definitions);
		if (!problem) void onSave(change);
	}
</script>

<Sheet open title={(row ? 'Edit ' : 'New ') + noun} size="lg" onClose={close} beforeClose={() => !busy}
	subtitle={row?.inUse ? 'Changes apply to everyone using this ' + noun + '. Past turns stay as written.' : 'Save this option for the story, then choose it for a character.'}>
	<form onsubmit={(event) => { event.preventDefault(); submit(); }}>
		<fieldset class="fields" disabled={busy}>
			<Field label="Name" required>
				{#snippet children(f)}
					<input class="ui-input" id={f.id} required maxlength="480" bind:value={draft.label}
						placeholder={examples[kind]} />
				{/snippet}
			</Field>
			{#if parents.length}
				<Field label="Inherit notes from" hint="A shared custom can have a different meaning here. Override it to change only this entry.">
					{#snippet children(f)}
						<select class="ui-select" id={f.id} aria-describedby={f.describedBy} bind:value={draft.parent}>
							<option value="">None</option>
							{#each parents as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
						</select>
					{/snippet}
				</Field>
			{/if}

			<div class="notes-heading">
				<h3>Notes for the GM</h3>
				<p class="ui-hint">{kind === 'religion' ? 'Describe shared rites, vows or taboos. A character’s personal beliefs belong on their own record.' : 'Optional. When a topic comes up, the GM can use the note to guide the scene. Characters still make their own choices.'}</p>
			</div>
			{#each inherited as cue (cue.id)}
				<div class="note">
					<div class="note-head">
						<span>From {definitions.find(item => item.id === cue.originId)?.label ?? parent?.label}</span>
						<Button size="sm" onclick={() => draft.cues.push(newCue(cue))}>Override</Button>
					</div>
					<p>{cue.text}</p>
					<p class="ui-hint">{cue.topics.join(' · ')}</p>
				</div>
			{/each}
			{#each draft.cues as cue, i (cue.id)}
				{@const replacement = parent?.cues.some(item => item.id === cue.id)}
				<div class="note">
					<div class="note-head">
						<span>{replacement ? 'Custom version' : 'Note ' + (i + 1)}</span>
						{#if replacement}
							<Button variant="ghost" size="sm" onclick={() => draft.cues.splice(i, 1)}>Restore inherited note</Button>
						{:else}
							<IconButton label={'Remove note ' + (i + 1)} icon={X} size="sm" onclick={() => draft.cues.splice(i, 1)} />
						{/if}
					</div>
					<Field label="Topics" hint="Separate words with commas or spaces." required>
						{#snippet children(f)}
							<input class="ui-input" id={f.id} aria-describedby={f.describedBy} bind:value={cue.topics} placeholder="marriage, wedding, ritual" />
						{/snippet}
					</Field>
					<Field label="What might matter in this scene?" required>
						{#snippet children(f)}
							<textarea class="ui-textarea" rows="3" id={f.id} maxlength="480" bind:value={cue.text}
								placeholder={kind === 'religion' ? 'Some worshippers light a candle before making a promise.' : 'A second ceremony may be for witnesses who missed the first.'}></textarea>
						{/snippet}
					</Field>
				</div>
			{/each}
			<div><Button icon={Plus} size="sm" onclick={() => draft.cues.push(newCue())}>Add note</Button></div>
			{#if row?.inUse}<p class="ui-hint">This {noun} is in use. Remove its references before deleting it.</p>{/if}
		</fieldset>
	</form>
	{#snippet footer()}
		<div class="footer">
			{#if problem || error}<Notice tone="danger">{problem || error}</Notice>{/if}
			<div class="actions">
				{#if row && !row.inUse}
					<Button variant="ghost" icon={Trash2} onclick={() => { confirm = 'remove'; }} disabled={busy}>Delete</Button>
				{/if}
				<span></span>
				<Button variant="ghost" onclick={close} disabled={busy}>Cancel</Button>
				<Button variant="primary" icon={Save} loading={busy} disabled={!dirty} onclick={submit}>Save {noun}</Button>
			</div>
		</div>
	{/snippet}
</Sheet>

<ConfirmDialog open={confirm !== null} title={confirm === 'remove' ? 'Delete this ' + noun + '?' : 'Discard changes?'}
	body={confirm === 'remove' ? 'Remove “' + row?.label + '” from this story’s options.' : 'Your edits to this ' + noun + ' will be lost.'}
	confirmLabel={confirm === 'remove' ? 'Delete' : 'Discard'}
	onCancel={() => { confirm = null; }}
	onConfirm={() => {
		const remove = confirm === 'remove';
		confirm = null;
		if (remove && row) void onSave({action: 'remove', id: row.id});
		else onClose();
	}} />

<style>
	.fields, .footer, .note { display: grid; min-width: 0; gap: var(--space-4); }
	.fields { border: 0; margin: 0; padding: 0; }
	.note { padding: var(--space-3); border-radius: var(--r-lg); border: 1px solid var(--border-secondary); gap: var(--space-3); overflow-wrap: anywhere; }
	.note-head, .actions { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; justify-content: space-between; }
	.note-head { color: var(--text-accent); font-size: var(--fs-13); font-weight: var(--weight-medium); }
	.notes-heading { display: grid; gap: var(--space-1); }
	.notes-heading h3 { font: 600 var(--fs-18)/1.25 var(--font-display); }
	.note p { font-size: var(--fs-14); }
	.footer { flex: 1; gap: var(--space-2); }
	.actions span { flex: 1; }
</style>
