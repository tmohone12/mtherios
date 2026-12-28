<script lang="ts">
	import { onMount, onDestroy, tick } from 'svelte';
	import { ArrowLeft, BookOpen, Eye, Pencil, Plus, RefreshCw, Save, X } from 'lucide-svelte';
	import { Button, EmptyState, Field, IconButton, Notice, Segmented, Switch } from '$lib/components/ui';
	import { extraKinds, personalError, personalKinds, personalLabels, PERSONAL_STALE, type ExtraKind,
		type PersonalChange, type PersonalPreview, type PersonalView } from '$lib/contracts/personalLore';
	import type { SharedDefinition } from '$lib/contracts/heritage';
	import { characterOptions, cultureRoles, newCue } from './heritageEditor';
	import { activeDefinitions, editPersonal, personalDraft, setNoteEnabled } from './personalLoreEditor';
	import { runEngineCommand } from './loreCommand';
	import HeritageDefinitionEditor from './HeritageDefinitionEditor.svelte';
	import PersonalPeriod from './PersonalPeriod.svelte';

	let { storyId, focusId = '', onDirty, onOpen, onSelect }: {
		storyId: string;
		focusId?: string;
		onDirty: (dirty: boolean) => void;
		onOpen: (id: string) => void;
		onSelect: (id: string) => void;
	} = $props();

	let view = $state.raw<PersonalView>();
	let draft = $state(personalDraft(null));
	let original = $state('');
	let editor = $state.raw<{ kind: ExtraKind; row?: SharedDefinition<ExtraKind> }>();
	let section = $state('notes');
	let error = $state('');
	let message = $state('');
	let working = $state(false);
	let loading = $state(false);
	let stale = $state(false);
	let audience = $state<'public' | 'holder'>('holder');
	let position = $state<number | undefined>();
	let topics = $state('');
	let inspection = $state.raw<{key: string; result: PersonalPreview}>();
	let panel = $state<HTMLDivElement>();
	let previewCard = $state<HTMLElement>();
	const character = $derived(view?.character);
	const assigned = $derived(activeDefinitions(draft, character?.religions ?? []));
	const inherited = $derived(view?.definitions.filter(row => assigned.has(row.id) && row.cues.length) ?? []);
	const custom = $derived(view?.definitions.filter((row): row is SharedDefinition<ExtraKind> =>
		row.kind === 'language' || row.kind === 'houseTradition') ?? []);
	const details = $derived(editPersonal(draft, character?.religions ?? []));
	const problem = $derived(personalError(details));
	const dirty = $derived(!!character && JSON.stringify(draft) !== original);
	const key = $derived(JSON.stringify([view?.revision, character?.id, details, audience, position, topics]));
	const locked = $derived(working || loading || !!editor || dirty);
	const tabs = [{value:'notes',label:'Notes'}, {value:'background',label:'Background'}, {value:'preview',label:'Preview'}];
	let active = true;

	$effect(() => onDirty(locked));
	onMount(() => { void load(focusId); });
	onDestroy(() => { active = false; onDirty(false); });

	function resetScroll() {
		if (panel) panel.scrollTop = 0;
	}

	async function revealNewRow() {
		await tick();
		const rows = panel?.querySelectorAll<HTMLElement>('[data-personal-row]');
		if (!rows?.length) return;
		const row = rows[rows.length - 1];
		row.scrollIntoView({ block: 'nearest' });
		row.querySelector<HTMLElement>('input, select')?.focus({preventScroll:true});
	}

	function reset(current: PersonalView) {
		draft = personalDraft(current.character);
		original = JSON.stringify(draft);
		inspection = undefined;
		position = current.position;
		error = message = '';
	}

	async function load(id = '') {
		if (working || loading || editor) return;
		loading = true;
		error = message = '';
		try {
			const next = await runEngineCommand<PersonalView>(storyId, 'lore.personal.get', id ? {entityId:id} : {});
			if (!active) return;
			view = next;
			stale = false;
			reset(next);
			resetScroll();
			onSelect(next.character?.id ?? '');
			if (!next.character) section = 'background';
		} catch (err) {
			if (active) error = err instanceof Error ? err.message : 'Unable to load personal lore.';
		} finally { loading = false; }
	}

	function openDefinition(kind: ExtraKind, row?: SharedDefinition<ExtraKind>) {
		editor = { kind, row };
		error = message = '';
	}

	async function save(change: PersonalChange) {
		if (!view || working || loading || stale) return;
		working = true;
		error = message = '';
		const before = view;
		try {
			const next = await runEngineCommand<PersonalView>(storyId, 'lore.personal.save', {
				expectedRevision: before.revision, entityId: character?.id, change,
			});
			if (!active) return;
			view = next;
			editor = undefined;
			if (change.action === 'character') {
				reset(next);
				message = 'Saved personal lore for ' + next.character?.name + '.';
			} else {
				message = change.action === 'remove' ? 'Removed the unused option.' : 'Updated the story library.';
			}
		} catch (err) { showError(err); }
		finally { working = false; }
	}

	function showError(err: unknown) {
		if (!active) return;
		error = err instanceof Error ? err.message : 'Unable to update personal lore.';
		stale = error === PERSONAL_STALE;
	}

	async function preview() {
		if (!view || !character || problem || position == null || working || stale) return;
		error = message = '';
		working = true;
		const captured = key;
		try {
			const result = await runEngineCommand<PersonalPreview>(storyId, 'lore.personal.inspect', {
				entityId: character.id, expectedRevision: view.revision,
				change: { action: 'character', ...details }, view: audience, position, topics,
			});
			if (!active || key !== captured) return;
			inspection = {key:captured, result};
			await tick();
			previewCard?.scrollIntoView({block:'nearest'});
		} catch (err) { showError(err); }
		finally { working = false; }
	}
</script>

<div class="personal">
	{#if error && !editor}
		<Notice tone="danger">
			{error}
			{#if stale && dirty} Your draft is still here. Discard it to load the newer version.{/if}
			{#snippet actions()}
				{#if !dirty}<Button size="sm" disabled={loading} onclick={() => load(stale ? character?.id : '')}>Reload</Button>{/if}
			{/snippet}
		</Notice>
	{:else if message && !dirty}
		<Notice tone="success" onDismiss={() => {message = '';}}>{message}</Notice>
	{/if}
	{#if !view}
		{#if loading}<p role="status">Loading personal lore…</p>{/if}
	{:else if !view.enabled}
		<Notice>Scene evidence is turned off on this server. Saved details are unchanged.</Notice>
	{:else}
		<div class="head">
			{#if character}
				<select class="ui-select selector" value={character.id} disabled={locked} aria-label="Choose a character"
					onchange={event => { const id = event.currentTarget.value; event.currentTarget.value = character?.id ?? ''; void load(id); }}>
					{#each characterOptions(view) as option (option.id)}<option value={option.id}>{option.name}</option>{/each}
				</select>
				<IconButton label="Open character" icon={ArrowLeft} disabled={locked} onclick={() => character && onOpen(character.id)} />
			{/if}
			<IconButton icon={RefreshCw} label="Reload personal lore" disabled={locked} onclick={() => load(character?.id)} />
		</div>
		{#if character}
			<Segmented size="sm" label="Personal lore sections" options={tabs} onchange={resetScroll} bind:value={section} />
		{:else}
			<EmptyState icon={BookOpen} title="No characters yet" description="Add a character in Lore to give them a background. You can create shared options here." />
		{/if}
		<div class="scroll" class:busy={loading} bind:this={panel}>
			<fieldset disabled={working || loading}>
				{#if section === 'notes' && character}
					<div class="row">
						<h3>Personal notes</h3>
						<Button size="sm" icon={Plus} disabled={draft.notes.length >= 64}
							onclick={() => { draft.notes.push({...newCue(), visibility:'holder_only'}); void revealNewRow(); }}>Add personal note</Button>
					</div>
					<p class="ui-hint">Give {character.name} a personal reason to keep or break a custom. A matching personal note takes priority over a shared one.</p>
					{#each draft.notes as note, index (note.id)}
						<section class="entry" data-personal-row>
							<div class="row"><h4>Note {index + 1}</h4>
								<IconButton label={'Remove personal note ' + (index + 1)} icon={X} onclick={() => draft.notes.splice(index, 1)} />
							</div>
							<Field label="Topics" hint="Separate words with commas or spaces.">
								{#snippet children(f)}<input class="ui-input" id={f.id} placeholder="oath, wedding" bind:value={note.topics} />{/snippet}
							</Field>
							<Field label="What matters to this person?">
								{#snippet children(f)}<textarea class="ui-textarea" rows="3" maxlength="480" id={f.id}
									placeholder="She keeps the ceremony out of respect for her sister." bind:value={note.text}></textarea>{/snippet}
							</Field>
							<PersonalPeriod row={note} position={view.position} />
						</section>
					{/each}
					<h3>Shared customs</h3>
					<p class="ui-hint">Turn off a note to leave it out for {character.name}. The original stays available to everyone else.</p>
					{#each inherited as definition (definition.id)}
						<section class="entry">
							<h4>{definition.label} · {personalLabels[definition.kind]}</h4>
							{#each definition.cues as note (note.id)}
								{@const allowed = !draft.suppress.some(item => item.ref === definition.id && item.cue === note.id)}
								<Switch label={note.topics.join(' · ')} description={note.text} checked={allowed}
									onchange={enabled => setNoteEnabled(draft, definition.id, note.id, enabled)} />
							{/each}
						</section>
					{:else}
						<p class="empty">No shared notes yet. Add a note to an assigned race, bloodline, culture, religion, language or house tradition.</p>
					{/each}
				{:else if section === 'background'}
					{#if character}
						<h3>Background</h3>
						<p class="ui-hint">Set dates and privacy for each influence. Languages and house traditions do not grant ancestry, powers or membership. Manage beliefs in Religion.</p>
						{#each draft.refs as ref, index}
							<section class="entry" data-personal-row>
								<div class="row">
									<h4>{personalLabels[ref.kind]}</h4>
									<IconButton label={'Remove ' + personalLabels[ref.kind].toLowerCase() + ' ' + (index + 1)} icon={X}
										onclick={() => draft.refs.splice(index,1)} />
								</div>
								<select class="ui-select" aria-label={personalLabels[ref.kind] + ' ' + (index + 1)} bind:value={ref.ref}>
									<option value="">Choose an option</option>
									{#each view.definitions.filter(d => d.kind === ref.kind) as item (item.id)}
										<option value={item.id}>{item.label}</option>
									{/each}
								</select>
								{#if ref.kind === 'culture'}
									<Field label="Culture role">
										{#snippet children(f)}
											<select class="ui-select" id={f.id} bind:value={ref.role}>
												<option value={undefined}>Unspecified</option>
												{#each cultureRoles as role}<option value={role.value}>{role.label}</option>{/each}
											</select>
										{/snippet}
									</Field>
								{:else if ref.kind === 'language'}
									<Field label="Fluency">
										{#snippet children(f)}<input class="ui-input" id={f.id} maxlength="480" placeholder="Conversational" bind:value={ref.level} />{/snippet}
									</Field>
								{/if}
								<PersonalPeriod row={ref} position={view.position} />
							</section>
						{/each}
						<div class="add">
							{#each personalKinds as kind}
								{@const options = view.definitions.filter(d => d.kind === kind)}
								{#if options.length}
									<Button size="sm" icon={Plus} disabled={draft.refs.length >= 64}
										onclick={() => { draft.refs.push({kind,ref:options.length === 1 ? options[0].id : ''}); void revealNewRow(); }}>Add {personalLabels[kind].toLowerCase()}</Button>
								{/if}
							{/each}
						</div>
						<p class="ui-hint">Create races, bloodlines and cultures in Races &amp; cultures. You can set them here once they exist.</p>
					{/if}
					<h3>Story library</h3>
					{#each extraKinds as kind}
						<section class="entry">
							<div class="row">
								<h4>{kind === 'language' ? 'Languages' : 'House traditions'}</h4>
								<Button size="sm" icon={Plus} disabled={dirty || stale} onclick={() => openDefinition(kind)}>New {personalLabels[kind].toLowerCase()}</Button>
							</div>
							{#each custom.filter(item => item.kind === kind) as row (row.id)}
								<button type="button" class="definition" disabled={dirty || stale} onclick={() => openDefinition(kind, row)}>
									<span>{row.label}</span><Pencil size={15} aria-hidden="true" />
								</button>
							{:else}<p class="ui-hint">No entries yet.</p>{/each}
						</section>
					{/each}
					{#if dirty}<p class="ui-hint">Save or discard your character changes before editing the story library.</p>{/if}
				{:else if section === 'preview' && character}
					<h3>Profile preview</h3>
					<p class="ui-hint">Check the details and up to two relevant notes available at a moment in the story. This includes your draft. It does not save, advance time or contact a model.</p>
					<div class="pair">
						<Field label="View as">
							{#snippet children(f)}
								<select class="ui-select" id={f.id} bind:value={audience}>
									<option value="holder">{character.name}</option>
									<option value="public">Public</option>
								</select>
							{/snippet}
						</Field>
						<Field label="Story position" hint={'Current position is ' + view.position + '.'}>
							{#snippet children(f)}<input class="ui-input" id={f.id} type="number" min="0" step="1" bind:value={position} />{/snippet}
						</Field>
					</div>
					<Field label="Scene topics" hint="Enter a few words that might come up in the scene.">
						{#snippet children(f)}
							<input class="ui-input" id={f.id} maxlength="500" bind:value={topics} placeholder="wedding, oath, witness" />
						{/snippet}
					</Field>
					<div>
						<Button icon={Eye} disabled={!!problem || stale || position == null || position < 0 || !Number.isInteger(position)}
							loading={working} onclick={preview}>Preview details</Button>
					</div>
					{#if inspection && inspection.key === key}
						<section class="entry" aria-live="polite" bind:this={previewCard}>
							<h4>{audience === 'public' ? 'Public details' : 'Known to ' + character.name}</h4>
							{#each inspection.result.labels as label}<p>{label}</p>{:else}<p class="ui-hint">No assignments in this view.</p>{/each}
							<h4>Matching notes</h4>
							{#each inspection.result.notes as note}
								<div><strong>{note.source}</strong><p>{note.text}</p></div>
							{:else}<p class="ui-hint">No notes match these topics at this position.</p>{/each}
						</section>
					{/if}
				{/if}
			</fieldset>
		</div>
		{#if character && (section !== 'preview' || dirty)}
			<div class="save-bar">
				{#if problem}<p class="ui-error" role="alert">{problem}</p>
				{:else if details.suppress.length < draft.suppress.length}
					<p class="ui-hint">Saving will also remove exceptions for options you removed.</p>
				{/if}
				<div class="actions">
					{#if dirty}
						<Button variant="ghost" disabled={working} onclick={() => { if (view) reset(view); if (stale) void load(character?.id); }}>Discard</Button>
					{/if}
					<Button variant="primary" icon={Save} disabled={!dirty || !!problem || working || stale || loading}
						onclick={() => save({action:'character', ...details})}>Save personal lore</Button>
				</div>
			</div>
		{/if}
	{/if}
</div>
{#if editor}
	<HeritageDefinitionEditor kind={editor.kind} row={editor.row} definitions={custom} busy={working} {error}
		onSave={save} onClose={() => { editor = undefined; if (!stale) error = ''; }} />
{/if}

<style>
	.personal {
		display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0;
		padding: 0 var(--gutter) var(--space-3); gap: var(--space-3); color: var(--text-primary);
	}
	.personal > :global(*) { width: min(100%, 48rem); max-width: 100%; }
	.head, .actions, .row, .add, .definition { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
	.selector { min-width: 0; flex: 1; }
	.row, .definition { justify-content: space-between; }
	.definition { width: 100%; text-align: left; min-height: var(--control-h); padding: var(--space-2); border-radius: var(--r-sm); }
	.definition:hover:not(:disabled) { background: var(--tint-2); }
	.scroll { min-height: 0; min-width: 0; overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; flex: 1; }
	.scroll.busy { opacity: 0.55; }
	fieldset, .entry, .save-bar { display: grid; min-width: 0; gap: var(--space-3); padding: 0; border: 0; margin: 0; }
	fieldset { padding: var(--space-2) var(--space-1) var(--space-6); overflow-wrap: anywhere; }
	.entry, .empty { padding: var(--space-4); border: 1px solid var(--story-rule); border-radius: var(--r-lg); font-size: var(--fs-14); }
	.empty { color: var(--text-secondary); }
	h3 { font: 600 var(--fs-22)/1.2 var(--font-display); }
	h3:not(:first-child) { margin-top: var(--space-3); }
	h4 { color: var(--text-accent); font-size: var(--fs-14); }
	.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: var(--space-3); }
	.save-bar { padding-top: var(--space-3); border-top: 1px solid var(--story-rule); }
	.actions { justify-content: flex-end; }
</style>
