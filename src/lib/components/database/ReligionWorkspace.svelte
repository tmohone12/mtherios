<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { ArrowLeft, BookOpen, ChevronRight, Flame, Loader2, Plus, RefreshCw, Save, Users } from 'lucide-svelte';
	import { Button, ConfirmDialog, EmptyState, IconButton, Notice, SearchInput, Segmented } from '$lib/components/ui';
	import { RELIGION_STALE, religionError, type ReligionAffiliation, type ReligionChange, type ReligionView } from '$lib/contracts/religion';
	import { characterOptions } from './heritageEditor';
	import { emptyAffiliation, religionRecords, sameReligionLibrary } from './religionEditor';
	import { runEngineCommand } from './loreCommand';
	import HeritageDefinitionEditor from './HeritageDefinitionEditor.svelte';
	import ReligionRecord from './ReligionRecord.svelte';

	let { storyId, focusId = '', onDirty, onOpen, onSelect }: {
		storyId: string;
		focusId?: string;
		onDirty: (dirty: boolean) => void;
		onOpen: (id: string) => void;
		onSelect?: (id: string) => void;
	} = $props();

	type Definition = ReligionView['definitions'][number];
	const sections = [{value:'people', label:'Characters', icon:Users}, {value:'library', label:'Religions', icon:BookOpen}];
	let section = $state('people');
	let view = $state.raw<ReligionView>();
	let filter = $state('');
	let selected = $state('');
	let draft = $state<ReligionAffiliation[]>([]);
	let editor = $state.raw<{ row?: Definition; assign?: boolean }>();
	let busy = $state(false);
	let message = $state('');
	let error = $state('');
	let conflict = $state(false);
	let confirmReload = $state(false);
	let cards = $state<HTMLFieldSetElement>();
	let generation = 0;
	const options = $derived(view ? characterOptions(view) : []);
	const person = $derived(view?.character);
	const definitions = $derived(view?.definitions ?? []);
	const matches = $derived(definitions.filter(row => row.label.toLowerCase().includes(filter.trim().toLowerCase())));
	const records = $derived(religionRecords(draft));
	const dirty = $derived(JSON.stringify(records) !== JSON.stringify(religionRecords(person?.affiliations ?? [])));
	const problem = $derived(religionError(records, person?.protectedRefs ?? []));
	const changed = $derived(dirty || !!editor || busy);
	$effect(() => onDirty(changed));
	onMount(() => { void reload(focusId); });
	onDestroy(() => { generation += 1; onDirty(false); });

	function resetDraft() {
		draft = religionRecords(person?.affiliations ?? []);
		if (!conflict) error = '';
		message = '';
	}

	async function reload(id = selected) {
		confirmReload = false;
		const request = ++generation;
		selected = id;
		view = undefined;
		error = message = '';
		conflict = false;
		draft = [];
		try {
			const result = await runEngineCommand<ReligionView>(storyId,'lore.religion.get',id ? {entityId:id} : {});
			if (request !== generation) return;
			view = result;
			if (!result.characters.length) section = 'library';
			selected = result.character?.id ?? '';
			if (selected) onSelect?.(selected);
			resetDraft();
		} catch (e) {
			if (request === generation) error = e instanceof Error ? e.message : 'Could not load religions.';
		}
	}

	function openDefinition(row?: Definition, assign = false) {
		const inDraft = row && records.some(record => record.ref === row.id);
		editor = {row: row && inDraft ? {...row, inUse:true} : row, assign};
		error = message = '';
	}

	function addRecord(row: ReligionAffiliation) {
		if (draft.length >= 64) return;
		draft.push(row);
		message = '';
		void tick().then(() => cards?.lastElementChild?.scrollIntoView({block:'nearest'}));
	}

	async function save(change: ReligionChange) {
		if (!view || busy || conflict || (change.action === 'character' && (problem || !dirty))) return;
		const base = view;
		const request = ++generation;
		busy = true;
		error = message = '';
		try {
			const next = await runEngineCommand<ReligionView>(storyId,'lore.religion.save',{
				expectedRevision:base.revision, entityId:selected || undefined, change,
			});
			if (request !== generation) return;
			view = next;
			if (change.action === 'character') {
				resetDraft();
				message = 'Saved for ' + person?.name + '.';
			} else if (change.action === 'definition') {
				filter = '';
				const added = !change.id && next.definitions.find(row => !base.definitions.some(old => old.id === row.id));
				if (editor?.assign && added && person) {
					addRecord(emptyAffiliation(added.id));
					message = added.label + ' added. Review the record and save the character.';
				} else message = change.label + ' saved to this story.';
			} else message = 'Removed the unused religion.';
			editor = undefined;
		} catch (e) {
			if (request !== generation) return;
			error = e instanceof Error ? e.message : 'Unable to save. Your changes are still here.';
			if (error === RELIGION_STALE) {
				const latest = await runEngineCommand<ReligionView>(storyId,'lore.religion.get', selected ? {entityId:selected} : {}).catch(() => null);
				if (request !== generation) return;
				if (latest && sameReligionLibrary(base, latest)) {
					view = latest;
					error = 'The story advanced. Your draft is intact. Review the positions and save again.';
				} else {
					conflict = true;
					error = 'The library changed. Your draft is still here. Close any open form and reload before editing again.';
				}
			}
		} finally {
			if (request === generation) busy = false;
		}
	}
</script>

<div class="workspace">
	{#if !editor && error}
		<Notice tone="danger">
			{error}
			{#snippet actions()}
				<Button size="sm" disabled={busy} onclick={() => { if (dirty) confirmReload = true; else void reload(); }}>Reload religions</Button>
				{#if !view && selected}<Button variant="ghost" size="sm" onclick={() => void reload('')}>Choose another character</Button>{/if}
			{/snippet}
		</Notice>
	{:else if message}
		<Notice tone="success" onDismiss={() => { message = ''; }}>{message}</Notice>
	{/if}
	{#if !view}
		{#if !error}<p class="loading" role="status"><Loader2 size={16} class="animate-spin" /> Loading religions…</p>{/if}
	{:else if !view.enabled}
		<Notice>Scene evidence is turned off on this server. Saved records are unchanged.</Notice>
	{:else}
		<div class="compact"><Segmented label="Religion" options={sections} bind:value={section} /></div>
		<div class="panes">
			<section class="library" class:inactive={section !== 'library'} aria-label="Story religions">
				<div class="head">
					<h3>Religions</h3>
					<IconButton icon={RefreshCw} label="Reload religions" size="sm" disabled={changed} onclick={() => void reload()} />
				</div>
				<p class="ui-hint">Keep shared rites, vows and taboos here. Each character has their own beliefs.</p>
				<div><Button icon={Plus} size="sm" disabled={busy || conflict} onclick={() => openDefinition()}>New religion</Button></div>
				{#if definitions.length}
					<SearchInput label="Find a religion" placeholder="Find a religion…" bind:value={filter} />
					<div>
						{#each matches as row (row.id)}
							<button class="entry" type="button" disabled={busy || conflict} onclick={() => openDefinition(row)}>
								<span>{row.label}</span>
								{#if row.cues.length}<span class="ui-hint">{row.cues.length} {row.cues.length === 1 ? 'note' : 'notes'}</span>{/if}
								<ChevronRight size={16} aria-hidden="true" />
							</button>
						{:else}
							<p class="ui-hint">No matching religions.</p>
						{/each}
					</div>
				{:else}
					<p class="ui-hint">You can also import a library in Races &amp; cultures. Religions from that file appear here.</p>
				{/if}
			</section>
			<section class="person" class:inactive={section !== 'people'} aria-label="Character religion">
				<div class="body">
					{#if view.characters.length}
						<div class="head">
							<h3>Belief &amp; practice</h3>
							{#if person}
								<Button variant="ghost" size="sm" icon={ArrowLeft} disabled={changed} onclick={() => onOpen(selected)}>Open entry</Button>
							{/if}
						</div>
						<select class="ui-select character" aria-label="Choose a character" value={selected} disabled={dirty || busy || conflict}
							onchange={e => void reload(e.currentTarget.value)}>
							{#if !person}<option value="">Choose a character</option>{/if}
							{#each options as option (option.id)}<option value={option.id}>{option.name}</option>{/each}
						</select>
						{#if person}
							<p class="ui-hint">A character can take part in a public rite and privately doubt it. Use separate records for each.</p>
							{#if !draft.length}
								<div class="starter">
									<Flame size={21} aria-hidden="true" />
									<div>
										<h4>{person.affiliations.length ? 'All records removed' : 'No religious affiliation recorded'}</h4>
										<p>{person.affiliations.length ? 'Save to apply the removal or discard to restore the records.' : 'New records start private. You decide what becomes public.'}</p>
									</div>
								</div>
							{/if}
							<fieldset bind:this={cards} disabled={busy || conflict} oninput={() => { message = ''; }}>
								{#each draft as row, i (row)}
									<ReligionRecord bind:row={draft[i]} index={i} {definitions} position={view.position}
										onRemove={() => { draft.splice(i,1); message = ''; }} />
								{/each}
							</fieldset>
							<div class="actions">
								{#if definitions.length}
									<Button icon={Plus} size="sm" disabled={busy || conflict || draft.length >= 64}
										onclick={() => addRecord(emptyAffiliation(definitions.length === 1 ? definitions[0].id : undefined))}>Add record</Button>
								{/if}
								<Button icon={Plus} size="sm" variant={definitions.length ? 'ghost' : 'secondary'} disabled={busy || conflict || draft.length >= 64}
									onclick={() => openDefinition(undefined,true)}>Create religion</Button>
								{#if !definitions.length}
									<Button size="sm" variant="ghost" disabled={busy || conflict || draft.length >= 64}
										onclick={() => addRecord({...emptyAffiliation(), status:'unknown'})}>Record as unknown</Button>
								{/if}
							</div>
						{:else}
							<Notice tone="warning">That character is unavailable. Choose a character above.</Notice>
						{/if}
					{:else}
						<EmptyState icon={Users} title="No characters available" description="You can create religions now and assign them after adding a character in Lore." />
					{/if}
				</div>
				{#if person}
					<div class="save-bar">
						{#if problem}<p role="alert" class="ui-error">{problem}</p>{/if}
						<div class="actions">
							{#if dirty}<Button variant="ghost" disabled={busy} onclick={resetDraft}>Discard</Button>{/if}
							<Button icon={Save} variant="primary" loading={busy && !editor} disabled={!dirty || !!problem || conflict}
								onclick={() => void save({action:'character',entityId:selected,affiliations:records})}>Save character</Button>
						</div>
					</div>
				{/if}
			</section>
		</div>
	{/if}
</div>

{#if editor}
	<HeritageDefinitionEditor kind="religion" row={editor.row} {definitions} {busy} {error} onSave={save}
		onClose={() => { editor = undefined; if (!conflict) error = ''; }} />
{/if}
<ConfirmDialog open={confirmReload} title="Discard your draft and reload?" body="The saved records will replace any unsaved changes here."
	confirmLabel="Discard and reload" onConfirm={() => reload()} onCancel={() => { confirmReload = false; }} />

<style>
	.workspace {
		display: flex; flex-direction: column; flex: 1; gap: var(--space-3); min-height: 0; min-width: 0;
		container: religion / inline-size; padding: 0 var(--gutter) var(--space-3); color: var(--text-primary);
	}
	.loading, .head, .actions { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
	.head { justify-content: space-between; }
	.compact, fieldset:empty { display: none; }
	.panes { display: grid; flex: 1; min-height: 0; grid-template-columns: minmax(15rem,0.42fr) minmax(0,1fr); gap: var(--space-5); }
	.library, .body {
		display: grid; gap: var(--space-3); align-content: start; min-width: 0; min-height: 0;
		grid-template-columns: minmax(0,1fr); overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain;
	}
	.library { padding: var(--space-2) var(--space-2) var(--space-6) 0; }
	h3 { font: 600 var(--fs-26)/1.15 var(--font-display); }
	h4 { font: 600 var(--fs-18)/1.25 var(--font-display); }
	.entry {
		display: grid; align-items: center; grid-template-columns: minmax(0,1fr) auto auto; gap: var(--space-2);
		width: 100%; min-height: var(--control-h); padding: var(--space-2); border-radius: var(--r-sm);
		text-align: left; font-size: var(--fs-14); overflow-wrap: anywhere;
	}
	.entry :global(svg) { grid-column: 3; color: var(--text-muted); }
	.entry:hover { background: var(--tint-2); }
	.person {
		display: flex; flex-direction: column; min-width: 0; min-height: 0; container: religion-person / inline-size;
		overflow: hidden; background: var(--bg-secondary); border-radius: var(--r-lg); border: 1px solid var(--border-secondary);
	}
	.body { flex: 1; padding: var(--space-5) var(--space-6); }
	.character { min-width: 0; max-width: 100%; text-overflow: ellipsis; font-weight: var(--weight-strong); }
	.starter {
		display: flex; align-items: flex-start; gap: var(--space-3); background: var(--accent-soft); color: var(--text-accent);
		border-radius: var(--r-lg); padding: var(--space-4);
	}
	.starter :global(svg) { flex-shrink: 0; }
	.starter p { margin-top: var(--space-1); font-size: var(--fs-14); color: var(--text-secondary); }
	fieldset { display: grid; grid-template-columns: minmax(0,1fr); gap: var(--space-3); min-width: 0; padding: 0; margin: 0; border: 0; }
	.save-bar { display: grid; gap: var(--space-2); padding: var(--space-3) var(--space-6); border-top: 1px solid var(--border-secondary); }
	.save-bar .actions { justify-content: flex-end; }
	@container lore (min-width: 1100px) {
		.workspace { padding-inline: var(--space-2) var(--space-4); }
	}
	@container religion (max-width: 750px) {
		.compact { display: flex; }
		.compact :global(.ui-segmented), .compact :global(button) { flex: 1; }
		.panes { grid-template-columns: minmax(0,1fr); }
		.inactive { display: none; }
	}
	@container religion-person (max-width: 480px) {
		.body, .starter, .save-bar { padding: var(--space-3); }
		h3 { font-size: var(--fs-22); }
	}
</style>
