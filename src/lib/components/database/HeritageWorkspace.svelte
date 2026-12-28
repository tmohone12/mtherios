<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { ArrowLeft, BookOpen, ChevronRight, Dna, FileUp, Plus, RefreshCw, Save, Users, X } from 'lucide-svelte';
	import { Button, EmptyState, Field, IconButton, Notice, Pill, SearchInput, Segmented } from '$lib/components/ui';
	import type { HeritageChange, HeritageDefinition, HeritageImportSource, HeritageKind, HeritagePreview, HeritageView } from '$lib/contracts/heritage';
	import { assignmentError, characterEdit, characterOptions, cultureRoles, kinds, type CharacterEdit } from './heritageEditor';
	import HeritageDefinitionEditor from './HeritageDefinitionEditor.svelte';
	import HeritageImport from './HeritageImport.svelte';

	let { view, focusId = '', onDirty, onSave, onPreview, onRefresh, onOpen, onSelect, onPersonal }: {
		view: HeritageView;
		focusId?: string;
		onDirty: (value: boolean) => void;
		onSave: (revision: number, change: HeritageChange) => Promise<HeritageView>;
		onPreview: (source: HeritageImportSource) => Promise<HeritagePreview>;
		onRefresh: (id: string) => void;
		onOpen: (id: string) => void;
		onSelect: (id: string) => void;
		onPersonal: (id: string) => void;
	} = $props();

	const options = $derived(characterOptions(view));
	const catalog = $derived(view.definitions);
	const races = $derived(catalog.filter(row => row.kind === 'ancestry'));
	const lines = $derived(catalog.filter(row => row.kind === 'bloodline'));
	const cultures = $derived(catalog.filter(row => row.kind === 'culture'));
	let filter = $state('');
	const matches = $derived(catalog.filter(row => row.label.toLowerCase().includes(filter.trim().toLowerCase())));
	let section = $state(untrack(() => view.characters.length ? 'assign' : 'definitions'));
	const sections = [{ value: 'assign', label: 'Characters', icon: Users }, { value: 'definitions', label: 'Story library', icon: BookOpen }];
	let personId = $state(untrack(() => focusId || view.characters.find(p => p.isPlayer)?.id || view.characters[0]?.id || ''));
	const person = $derived(view.characters.find(row => row.id === personId));
	const saved = $derived(person && characterEdit(person));
	let draft = $state<CharacterEdit | undefined>(untrack(() => saved));
	const dirty = $derived(JSON.stringify(draft) !== JSON.stringify(saved));
	const invalid = $derived(draft ? assignmentError(draft) : '');
	let busy = $state(false);
	let editor = $state.raw<{ kind: HeritageKind; row?: HeritageDefinition; assign?: boolean }>();
	let importing = $state<'sample' | 'file'>();
	let error = $state('');
	let message = $state('');
	const protectedFields = $derived(person?.locked ?? []);
	const preset = $derived(view.presets.find(row => row.ancestry === draft?.ancestry && row.bloodline === draft?.bloodline));
	const changed = $derived(dirty || busy || !!editor || !!importing);
	$effect(() => onDirty(changed));
	$effect(() => onSelect(person?.id ?? ''));
	onDestroy(() => onDirty(false));

	function select(id: string) {
		if (busy) return;
		personId = id;
		const row = view.characters.find(p => p.id === id);
		draft = row && characterEdit(row);
		error = '';
		message = '';
	}

	function create(kind: HeritageKind, assign = false) {
		editor = {kind, assign};
		error = message = '';
	}

	function close() {
		editor = importing = undefined;
		error = '';
	}

	function openImport(sample: boolean) {
		importing = sample ? 'sample' : 'file';
		error = message = '';
	}

	function addCulture(ref = '') {
		if (!draft) return;
		draft.cultures.push({ref, role:null});
		message = '';
	}

	async function save(change: HeritageChange) {
		if (busy || (change.action === 'character' && (invalid || !dirty))) return;
		busy = true;
		error = message = '';
		const before = catalog;
		try {
			const updated = await onSave(view.revision, change);
			if (change.action === 'character') {
				const fresh = updated.characters.find(row => row.id === change.entityId);
				if (!fresh) throw new Error('This character is no longer available. Reload the story library.');
				draft = characterEdit(fresh);
				message = 'Saved for ' + fresh.name + '.';
			} else if (change.action === 'definition') {
				const added = updated.definitions.find(row => !before.some(item => item.id === row.id));
				filter = '';
				message = change.label + ' saved to this story.';
				if (editor?.assign && draft && added) {
					if (added.kind === 'culture') addCulture(added.id);
					else draft[added.kind] = added.id;
					message = added.label + ' added. Save the character to apply it.';
				}
			} else if (change.action === 'import') {
				filter = '';
				const count = updated.definitions.length - before.length;
				message = count ? 'Added ' + count + ' options. No character assignments changed.' : 'Library reviewed. No character assignments changed.';
			} else {
				message = 'Removed the unused definition.';
			}
			close();
		} catch (e) {
			error = e instanceof Error ? e.message : 'Unable to save. Your changes are still here.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="workspace">
	<div class="compact">
		<Segmented label="Races and cultures" options={sections} bind:value={section} />
	</div>
	{#if !editor && !importing}
		{#if error}
			<Notice tone="danger" onDismiss={() => { error = ''; }}>
				{error}
				{#snippet actions()}
					{#if !dirty}<Button size="sm" onclick={() => onRefresh(personId)}>Reload library</Button>{/if}
				{/snippet}
			</Notice>
		{:else if message}
			<Notice tone="success" onDismiss={() => { message = ''; }}>{message}</Notice>
		{/if}
	{/if}
	<div class="panes">
		<section class="catalog" class:inactive={section !== 'definitions'} aria-label="Story library">
			<div class="head">
				<h3>Story library</h3>
				<IconButton icon={RefreshCw} size="sm" label="Reload library" disabled={changed} onclick={() => onRefresh(personId)} />
			</div>
			{#if catalog.length}
				<SearchInput label="Find a race, bloodline or culture" placeholder="Find an option…" bind:value={filter} />
			{/if}
			{#if filter && !matches.length}<p class="ui-hint">No matching options.</p>{/if}
			{#each kinds as item (item.kind)}
				{@const records = matches.filter(row => row.kind === item.kind)}
				<div class="collection">
					<div class="head">
						<h4>{item.plural}</h4>
						<Button size="sm" variant="ghost" icon={Plus} aria-label={'New ' + item.singular.toLowerCase()} disabled={busy} onclick={() => create(item.kind)}>New</Button>
					</div>
					{#each records as row (row.id)}
						<button class="entry" type="button" disabled={busy} onclick={() => {
							error = message = '';
							const used = draft && (draft.ancestry === row.id || draft.bloodline === row.id || draft.cultures.some(c => c.ref === row.id));
							editor = {kind: row.kind, row: used && !row.inUse ? {...row, inUse:true} : row};
						}}>
							<span>{row.label}</span>
							{#if row.cues.length}<span class="ui-hint">{row.cues.length} {row.cues.length === 1 ? 'note' : 'notes'}</span>{/if}
							<ChevronRight size={15} aria-hidden="true" />
						</button>
					{:else}
						{#if !filter}<p class="ui-hint">No {item.plural.toLowerCase()} yet.</p>{/if}
					{/each}
				</div>
			{/each}
			<div class="imports">
				<Button icon={FileUp} size="sm" disabled={busy} onclick={() => openImport(false)}>Import definitions</Button>
				{#if !catalog.length}
					<Button variant="ghost" icon={BookOpen} size="sm" disabled={busy} onclick={() => openImport(true)}>Preview examples</Button>
				{/if}
			</div>
		</section>
		<section class="person" class:inactive={section !== 'assign'} aria-label="Character assignments">
			<div class="person-body">
				{#if options.length}
					<div class="head">
						<h3>Character</h3>
						{#if person}<Button variant="ghost" size="sm" icon={ArrowLeft} disabled={changed} onclick={() => onOpen(personId)}>Open entry</Button>{/if}
					</div>
					<select class="ui-select character" aria-label="Choose a character" value={person?.id ?? ''} disabled={busy || dirty} onchange={e => select(e.currentTarget.value)}>
						{#if !person}<option value="">Choose a character</option>{/if}
						{#each options as option (option.id)}<option value={option.id}>{option.name}</option>{/each}
					</select>
					{#if draft && person}
						{#if !catalog.length}
							<div class="starter">
								<Dna size={22} aria-hidden="true" />
								<div>
									<h4>Start your library</h4>
									<p>Create options below, or review the example races and cultures before adding them.</p>
									<Button size="sm" icon={BookOpen} onclick={() => openImport(true)}>Review examples</Button>
								</div>
							</div>
						{/if}
						{#if protectedFields.length}
							<Notice variant="inline">Some assignments have dates, private details or personal exceptions.
								{#snippet actions()}<Button size="sm" disabled={changed} onclick={() => onPersonal(personId)}>Edit in Personal lore</Button>{/snippet}
							</Notice>
						{/if}
						<fieldset disabled={busy} oninput={() => { message = ''; }}>
							{#if view.presets.length && !protectedFields.includes('ancestry') && !protectedFields.includes('bloodline')}
								<Field label="Race and bloodline preset" hint="A shortcut for the two fields below. You can change either one separately.">
									{#snippet children(f)}
										<select class="ui-select" id={f.id} aria-describedby={f.describedBy} value={preset?.id ?? ''} onchange={event => {
											const next = view.presets.find(row => row.id === event.currentTarget.value);
											if (next && draft) { draft.ancestry = next.ancestry; draft.bloodline = next.bloodline; }
										}}>
											<option value="" disabled>Choose separately</option>
											{#each view.presets as row (row.id)}<option value={row.id}>{row.label}</option>{/each}
										</select>
									{/snippet}
								</Field>
							{/if}
							<div class="axes">
								{#each ['ancestry','bloodline'] as key}
									{@const kind = key === 'ancestry' ? 'ancestry' : 'bloodline'}
									{@const list = kind === 'ancestry' ? races : lines}
									{@const label = kind === 'ancestry' ? 'Race' : 'Bloodline'}
									{@const locked = protectedFields.includes(kind)}
									<Field {label}>
										{#snippet children(f)}
											<div class="picker">
												<select class="ui-select" id={f.id} disabled={!list.length || locked} value={draft?.[kind] ?? ''} onchange={e => {
													if (draft) draft[kind] = e.currentTarget.value || null;
												}}>
													<option value="">{locked ? 'Protected' : 'Unassigned'}</option>
													{#each list as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
												</select>
												{#if !locked}<IconButton icon={Plus} variant="outline" label={'Create ' + label.toLowerCase()} onclick={() => create(kind, true)} />{/if}
											</div>
										{/snippet}
									</Field>
								{/each}
							</div>
							<section class="influences">
								<div class="head">
									<h4>Cultural influences</h4>
									{#if !protectedFields.includes('culture')}
										<Button size="sm" icon={Plus} variant="ghost" onclick={() => create('culture', true)}>Create culture</Button>
									{:else}<Pill>Protected</Pill>{/if}
								</div>
								<p class="ui-hint">Choose where they grew up, whose household they joined, or which customs they adopted.</p>
								{#each draft.cultures as influence, i}
									<div class="influence">
										<Field label={'Culture ' + (i + 1)}>
											{#snippet children(f)}
												<select class="ui-select" id={f.id} disabled={protectedFields.includes('culture')} bind:value={influence.ref}>
													<option value="">Choose a culture</option>
													{#each cultures as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
												</select>
											{/snippet}
										</Field>
										<Field label="Role">
											{#snippet children(f)}
												<select class="ui-select" id={f.id} aria-label={'Role for culture ' + (i + 1)} disabled={protectedFields.includes('culture')} bind:value={influence.role}>
													<option value={null}>Unspecified</option>
													{#each cultureRoles as role (role.value)}<option value={role.value}>{role.label}</option>{/each}
												</select>
											{/snippet}
										</Field>
										<IconButton icon={X} label={'Remove culture ' + (i + 1)} disabled={protectedFields.includes('culture')} onclick={() => {
											draft?.cultures.splice(i, 1); message = '';
										}} />
									</div>
								{/each}
								{#if cultures.length && !protectedFields.includes('culture')}
									<div><Button icon={Plus} size="sm" disabled={draft.cultures.length >= 64 || !!draft.cultures.some(c => !c.ref)} onclick={() => addCulture()}>Add culture</Button></div>
								{/if}
							</section>
						</fieldset>
						<p class="ui-hint">These are public details for the GM. They don’t change appearance, powers, beliefs or loyalties.</p>
					{:else}
						<Notice tone="warning">That character isn’t available for public assignments. Choose a character above.</Notice>
					{/if}
				{:else}
					<EmptyState icon={Users} title="No characters available" description="You can build the story library now. Add a character in Lore to assign a race and cultures." />
				{/if}
			</div>
			{#if draft && person}
				<div class="save-bar">
					{#if invalid}<p class="ui-error" role="alert">{invalid}</p>{/if}
					<div class="actions">
						{#if dirty}<Button variant="ghost" disabled={busy} onclick={() => select(personId)}>Discard</Button>{/if}
						<Button icon={Save} variant="primary" disabled={!dirty || !!invalid} loading={busy && !editor && !importing}
							onclick={() => { if (draft) void save(draft); }}>Save character</Button>
					</div>
				</div>
			{/if}
		</section>
	</div>
</div>

{#if editor}
	<HeritageDefinitionEditor {...editor} definitions={catalog} {busy} {error} onSave={save} onClose={close} />
{:else if importing}
	<HeritageImport sample={importing === 'sample'} {busy} {error} {onPreview} onSave={save} onClose={close} />
{/if}

<style>
	.workspace {
		display: flex; flex: 1; flex-direction: column; gap: var(--space-3);
		container: heritage / inline-size; min-width: 0; min-height: 0;
		padding: 0 var(--gutter) var(--space-3); color: var(--text-primary);
	}
	.compact { display: none; }
	.panes { display: grid; flex: 1; min-height: 0; grid-template-columns: minmax(15rem, 0.42fr) minmax(0, 1fr); gap: var(--space-5); }
	.catalog, .person-body { overflow-y: auto; scrollbar-gutter: stable; overscroll-behavior: contain; min-height: 0; min-width: 0; }
	.catalog { padding: var(--space-2) var(--space-2) var(--space-6) 0; }
	.catalog > .head { margin-bottom: var(--space-4); }
	.head, .actions, .imports { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
	.head { justify-content: space-between; }
	h3 { font: 600 var(--fs-26)/1.15 var(--font-display); }
	h4 { font: 600 var(--fs-18)/1.25 var(--font-display); }
	.collection { margin-top: var(--space-4); padding-top: var(--space-2); border-top: 1px solid var(--story-rule); }
	.collection h4 { color: var(--text-accent); }
	.entry {
		display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) auto auto; gap: var(--space-2);
		width: 100%; min-height: var(--control-h); padding: var(--space-2);
		text-align: left; font-size: var(--fs-14); border-radius: var(--r-sm); overflow-wrap: anywhere;
	}
	.entry :global(svg) { grid-column: 3; color: var(--text-muted); }
	.entry:hover { background: var(--tint-2); }
	.imports { margin-top: var(--space-5); }
	.person {
		display: flex; flex-direction: column; min-width: 0; min-height: 0;
		background: linear-gradient(160deg, color-mix(in srgb, var(--jade) 4%, var(--bg-secondary)), var(--bg-secondary) 38%);
		border: 1px solid var(--border-secondary); border-radius: var(--r-lg); overflow: hidden;
		container: assignment / inline-size;
	}
	.person-body { flex: 1; display: grid; align-content: start; gap: var(--space-4); padding: var(--space-5) var(--space-6); }
	.person-body > *, .axes > *, .influences, .picker { min-width: 0; }
	.person-body :global(.ui-select) { min-width: 0; max-width: 100%; text-overflow: ellipsis; }
	.character { font-weight: var(--weight-strong); }
	.starter {
		display: flex; gap: var(--space-3); padding: var(--space-4); background: var(--accent-soft);
		border-radius: var(--r-lg); font-size: var(--fs-14); color: var(--text-secondary);
	}
	.starter :global(svg) { flex-shrink: 0; }
	.starter > :global(svg), .starter h4 { color: var(--text-accent); }
	.starter p { margin: var(--space-1) 0 var(--space-3); }
	fieldset, .influences { display: grid; gap: var(--space-4); border: 0; padding: 0; margin: 0; min-width: 0; }
	.axes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
	.picker { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1); }
	.influences { padding-top: var(--space-3); border-top: 1px solid var(--story-rule); gap: var(--space-3); }
	.influence { display: grid; align-items: end; gap: var(--space-2); grid-template-columns: minmax(0, 1.5fr) minmax(8.5rem, 1fr) auto; }
	.save-bar { display: grid; gap: var(--space-2); padding: var(--space-3) var(--space-6); border-top: 1px solid var(--border-secondary); }
	.actions { justify-content: flex-end; }
	@container lore (min-width: 1100px) {
		.workspace { padding-inline: var(--space-2) var(--space-4); }
	}
	@container heritage (max-width: 750px) {
		.compact { display: flex; }
		.compact :global(.ui-segmented) { flex: 1; }
		.compact :global(button) { flex: 1; }
		.panes { grid-template-columns: minmax(0, 1fr); }
		.inactive { display: none; }
	}
	@container assignment (max-width: 490px) {
		.person-body { padding: var(--space-3); gap: var(--space-3); }
		.axes { grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
		.influence { grid-template-columns: minmax(0, 1fr) auto; padding-bottom: var(--space-3); border-bottom: 1px solid var(--border-secondary); }
		.influence :global(.field) { grid-column: 1; }
		.influence :global(.ui-icon-btn) { grid-column: 2; grid-row: 1; }
		.starter, .save-bar { padding: var(--space-3); }
		h3 { font-size: var(--fs-22); }
	}
</style>
