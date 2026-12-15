<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { locationKindSchema, locationLoreSchema, locationPictureUrl, type LocationLore, type LocationLoreContext } from '$lib/contracts/locationLore';
	import { buildLocationPicturePrompt } from '$lib/services/ai/image/locationPrompt';
	import EntityIllustrator from '../story/EntityIllustrator.svelte';
	import LocationMapEditor from './LocationMapEditor.svelte';
	import LocationPicture from './LocationPicture.svelte';
	import { Button, Disclosure, Notice } from '$lib/components/ui';
	import { ChevronRight, Pencil, Plus } from 'lucide-svelte';
	type Row = Record<string, unknown>;
	type Fact = { id: string; title: string; statement: string; status: string; metadata: Row; sourceEntryIds: string[]; sourceEventIds: string[]; sourcePatchIds: string[] };
	type Workspace = { location: { id: string; name: string; state: Row }; pictureUrl?: string | null; projectId?: string; storyVersion: number; currentTurn: number; context: LocationLoreContext; children: Array<{ id: string; name: string }>; nextCursor: string | null; ownFacts: Fact[] };
	let { locationId, gameId, runCommand, navigate, openSource, onDirty }: {
		locationId: string;
		gameId: string;
		runCommand: (command: string, args: Row) => Promise<Row>;
		navigate: (id: string) => void;
		openSource: (type: string, id: string) => void;
		onDirty: (dirty: boolean) => void;
	} = $props();
	let artist = $state<EntityIllustrator>();
	let data = $state<Workspace | null>(null);
	let loading = $state(true);
	let saving = $state(false);
	let mapDirty = $state(false);
	let pictureBusy = $state(false);
	let error = $state('');
	let editingHierarchy = $state(false);
	let kind = $state('');
	let parentId = $state<string | null>(null);
	let parentName = $state('');
	let parentQuery = $state('');
	let parentResults = $state<Row[]>([]);
	let searching = $state(false);
	let atTurn = $state<number | undefined>(undefined);
	let editor = $state<{ id?: string; title: string; statement: string; locationLore: LocationLore; validFromTurn: number; validToTurn: number | null } | null>(null);
	let alive = true;
	let request = 0;
	/** Another edit in progress here; the picture waits for it, and it waits for the picture. */
	const editing = $derived(editingHierarchy || editor !== null || saving || mapDirty);
	const dirty = $derived(editing || pictureBusy);
	const orderedFacts = $derived([...(data?.context.facts ?? [])].sort((a, b) =>
		Number(b.lore.salience === 'core') - Number(a.lore.salience === 'core')
		|| Number(b.lore.origin === 'campaign') - Number(a.lore.origin === 'campaign')
		|| a.title.localeCompare(b.title)));
	$effect(() => onDirty(dirty));
	onDestroy(() => { alive = false; onDirty(false); });
	onMount(() => { void reload(); });

	// Only the visibility-filtered scene context can supply the editable public art brief.
	function placeBrief() {
		if (!data) return '';
		const { chain, facts } = data.context;
		const site = chain.at(-1);
		if (site?.id !== locationId) return data.location.name;
		return buildLocationPicturePrompt({
			name: site.name, description: site.description, kind: site.kind,
			containedIn: chain.slice(0, -1).map(parent => parent.name),
			lore: facts.map(fact => ({ title: fact.title, statement: fact.statement,
				category: fact.lore.category, inherited: fact.inherited })),
		});
	}

	async function reload(cursor?: string) {
		const sequence = ++request;
		loading = true; error = '';
		try {
			const result = await runCommand('world.location.get', { locationId, ...(atTurn !== undefined ? { atTurn } : {}), ...(cursor ? { cursor } : {}) });
			if (!alive || sequence !== request) return;
			const next = result as unknown as Workspace;
			if (cursor && data) next.children = [...data.children, ...next.children];
			data = next;
			kind = typeof next.location.state.locationKind === 'string' ? next.location.state.locationKind : '';
			const parent = next.context.chain.at(-2);
			parentId = parent?.id ?? null; parentName = parent?.name ?? '';
		} catch (caught) { if (alive && sequence === request) error = caught instanceof Error ? caught.message : String(caught); }
		finally { if (alive && sequence === request) loading = false; }
	}
	async function searchParents() {
		searching = true; error = '';
		const query = parentQuery;
		try {
			const result = await runCommand('world.records', { type: 'locations', q: query, limit: 30 });
			if (!alive || parentQuery !== query) return;
			parentResults = (Array.isArray(result.records) ? result.records as Row[] : []).filter(row => row.id !== locationId && row.status === 'active' && ['public', 'player_known'].includes(String(row.visibility)));
		} catch (caught) { if (alive) error = String(caught); }
		finally { if (alive) searching = false; }
	}
	async function save(updates: Row) {
		if (!data || saving) return;
		saving = true; error = '';
		try {
			await runCommand('world.location.save', { locationId, expectedVersion: data.storyVersion, ...updates });
			if (!alive) return;
			editingHierarchy = false; editor = null; parentResults = []; atTurn = undefined;
			await reload();
		} catch (caught) { if (alive) error = caught instanceof Error ? caught.message : String(caught); }
		finally { if (alive) saving = false; }
	}
	/** Saves the picture alone through the location save and its revision check; null clears it. Rejects with the server's reason. */
	async function savePicture(picture: string | null): Promise<void> {
		if (!data) throw new Error('Open this place again before changing its picture.');
		await runCommand('world.location.save', { locationId, expectedVersion: data.storyVersion, picture, reason: picture === null ? 'Cleared the location picture.' : 'Set the location picture.' });
		await reload();
	}
	async function generatePicture(): Promise<{ applied?: boolean; reason?: string }> {
		if (!data?.projectId || !artist) throw new Error('Save this story to the server before generating a picture.');
		return artist.open();
	}
	function editFact(fact?: Fact) {
		if (!data || saving) return;
		const parsed = locationLoreSchema.safeParse(fact?.metadata.locationLore);
		editor = { ...(fact ? { id: fact.id } : {}), title: fact?.title ?? '', statement: fact?.statement ?? '',
			locationLore: parsed.success ? parsed.data : { version: 1, category: 'identity', scope: 'descendants', origin: fact ? 'foundation' : 'campaign', salience: 'core', exceptionToFactIds: [] },
			validFromTurn: typeof fact?.metadata.validFromTurn === 'number' ? fact.metadata.validFromTurn : data.currentTurn,
			validToTurn: typeof fact?.metadata.validToTurn === 'number' ? fact.metadata.validToTurn : null };
	}
	/** Sentence-case display for schema values such as 'situational' or 'needs_review'. */
	function label(value: string): string {
		const text = value.replaceAll('_', ' ');
		return text.charAt(0).toUpperCase() + text.slice(1);
	}
	function toggleException(id: string, checked: boolean) {
		if (!editor) return;
		editor.locationLore.exceptionToFactIds = checked ? [...new Set([...editor.locationLore.exceptionToFactIds, id])] : editor.locationLore.exceptionToFactIds.filter(value => value !== id);
	}
</script>

<section class="location-workspace" aria-label="Location lore and containing places">
	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if loading && !data}<p class="note">Loading this place and its lore…</p>{/if}
	{#if data}
		{#key gameId + ':' + locationId}
			<EntityIllustrator bind:this={artist} storyId={gameId} target={{ kind: 'location', entityId: locationId }}
				name={data.location.name} brief={placeBrief} onSaved={() => reload()} />
		{/key}
		<LocationPicture name={data.location.name} pictureUrl={data.pictureUrl ?? locationPictureUrl(data.location)} disabled={editing || loading}
			onsave={savePicture} ongenerate={generatePicture} onbusy={(busy) => { pictureBusy = busy; }} />
		<nav aria-label="Containing places" class="breadcrumbs">
			{#each data.context.chain as place, index}
				{#if index > 0}<ChevronRight size={12} aria-hidden="true" />{/if}
				<button type="button" class="crumb" aria-current={place.id === locationId ? 'location' : undefined} disabled={dirty || place.id === locationId} onclick={() => navigate(place.id)}>{place.name}</button>
			{/each}
		</nav>

		<div class="block">
			<div class="section-heading">
				<h3>How this place works</h3>
				<Button size="sm" icon={Plus} disabled={dirty || loading} onclick={() => editFact()}>Add lore</Button>
			</div>
			<div class="time-filter">
				<label class="inline-field"><span class="ui-label">View at turn</span><input class="ui-input turn-input" type="number" min="0" bind:value={atTurn} placeholder={String(data.currentTurn)} disabled={dirty} /></label>
				<Button size="sm" disabled={dirty || loading} onclick={() => reload()}>View</Button>
				<Button size="sm" variant="ghost" disabled={dirty || loading} onclick={() => { atTurn = undefined; void reload(); }}>Current</Button>
			</div>
			{#if data.context.atTurn !== data.currentTurn}<p class="note">Saved lore and containment at turn {data.context.atTurn}. The overview above is the current place record.</p>{/if}
			{#each data.context.warnings as warning}<Notice tone="warning" variant="inline">{warning}</Notice>{/each}

			{#if editor}
				<form class="panel" onsubmit={(event) => { event.preventDefault(); if (editor) void save({ lore: editor }); }}>
					<div class="panel-head">
						<h4>{editor.id ? 'Revise local lore' : 'Add local lore'}</h4>
						<p class="note">Saved on {data.location.name}. Earlier versions and their evidence remain in history.</p>
					</div>
					<label class="field"><span class="ui-label">Title</span><input class="ui-input" required maxlength="240" bind:value={editor.title} /></label>
					<label class="field"><span class="ui-label">Rule or established detail</span><textarea class="ui-textarea" required rows="5" bind:value={editor.statement}></textarea></label>
					<div class="field-pair">
						<label class="field"><span class="ui-label">Category</span><select class="ui-select" bind:value={editor.locationLore.category}>{#each locationLoreSchema.shape.category.options as category}<option value={category}>{label(category)}</option>{/each}</select></label>
						<label class="field"><span class="ui-label">Applies to</span><select class="ui-select" bind:value={editor.locationLore.scope}><option value="descendants">This place and its sublocations</option><option value="self">This place only</option></select></label>
					</div>
					<div class="field-pair">
						<label class="field"><span class="ui-label">Origin</span><select class="ui-select" bind:value={editor.locationLore.origin}><option value="campaign">Established in this campaign</option><option value="foundation">Setting foundation</option></select></label>
						<label class="field"><span class="ui-label">Importance</span><select class="ui-select" bind:value={editor.locationLore.salience}><option value="core">Core to this place</option><option value="situational">Relevant in particular situations</option></select></label>
					</div>
					<div class="field-pair">
						<label class="field"><span class="ui-label">Effective from turn</span><input class="ui-input" required type="number" min="0" bind:value={editor.validFromTurn} /></label>
						<label class="field"><span class="ui-label">Until turn (optional)</span><input class="ui-input" type="number" min={editor.validFromTurn + 1} value={editor.validToTurn ?? ''} oninput={(event) => { if (editor) editor.validToTurn = event.currentTarget.value ? Number(event.currentTarget.value) : null; }} /></label>
					</div>
					{#if data.context.facts.some(fact => fact.inherited)}
						<fieldset class="exceptions">
							<legend class="ui-label">Explicit local exceptions (optional)</legend>
							{#each data.context.facts.filter(fact => fact.inherited) as fact}
								<label class="checkbox"><input type="checkbox" checked={editor.locationLore.exceptionToFactIds.includes(fact.id)} onchange={(event) => toggleException(fact.id, event.currentTarget.checked)} />{fact.title}</label>
							{/each}
							<p class="note">Describe the exception's conditions in the rule. An exception does not repeal the containing place's rule.</p>
						</fieldset>
					{/if}
					<div class="actions">
						<Button type="submit" variant="primary" loading={saving}>{saving ? 'Saving…' : 'Save lore'}</Button>
						<Button variant="ghost" disabled={saving} onclick={() => { editor = null; }}>Cancel</Button>
					</div>
				</form>
			{/if}

			<div class="rules">
				{#each orderedFacts as fact}
					<article class="rule">
						<p class="rule-meta">{label(fact.lore.category)} · {fact.lore.origin === 'campaign' ? 'Campaign canon' : 'Setting foundation'}</p>
						<h4>{fact.title}</h4>
						<p class="statement">{fact.statement}</p>
						{#if fact.inherited}
							<p class="note">Inherited from {data.context.chain.find(place => place.id === fact.ownerId)?.name} · <button type="button" class="ui-link" disabled={dirty} onclick={() => navigate(fact.ownerId)}>Open owner to edit</button></p>
						{:else}
							<div><Button variant="ghost" size="sm" icon={Pencil} disabled={dirty || atTurn !== undefined} onclick={() => editFact(data?.ownFacts.find(row => row.id === fact.id))}>Revise</Button></div>
						{/if}
						{#if fact.lore.exceptionToFactIds.length}<p class="note">Conditional local exception; keep its stated limits.</p>{/if}
						<Disclosure summary="Evidence" quiet>
							<div class="actions">
								{#each fact.sourceEntryIds as id}<Button variant="ghost" size="sm" disabled={dirty} onclick={() => openSource('transcript', id)}>Story source</Button>{/each}
								{#each fact.sourceEventIds as id}<Button variant="ghost" size="sm" disabled={dirty} onclick={() => openSource('events', id)}>Event source</Button>{/each}
								{#each fact.sourcePatchIds as id}<Button variant="ghost" size="sm" disabled={dirty} onclick={() => openSource('patches', id)}>Saved change</Button>{/each}
								<Button variant="ghost" size="sm" disabled={dirty} onclick={() => openSource('facts', fact.id)}>Full lore record</Button>
							</div>
						</Disclosure>
					</article>
				{:else}
					<p class="note">This place's overview remains its lore foundation. Add scoped details here to carry its rules into sublocations.</p>
				{/each}
			</div>

			{#if data.ownFacts.some(fact => !fact.metadata.locationLore || fact.status !== 'active')}
				<Disclosure summary="Existing lore and history">
					<div class="rules">
						{#each data.ownFacts.filter(fact => !fact.metadata.locationLore || fact.status !== 'active') as fact}
							<article class="rule">
								<h4>{fact.title}</h4>
								<p class="statement">{fact.statement}</p>
								<p class="note">{fact.status === 'active' ? 'Existing lore, scope not yet assigned' : label(fact.status)}</p>
								<div class="actions">
									<Button variant="ghost" size="sm" disabled={dirty} onclick={() => openSource('facts', fact.id)}>Sources and record</Button>
									{#if fact.status === 'active'}<Button variant="ghost" size="sm" disabled={dirty || atTurn !== undefined} onclick={() => editFact(fact)}>Set scope</Button>{/if}
								</div>
							</article>
						{/each}
					</div>
				</Disclosure>
			{/if}
		</div>

		<div class="block">
			<div class="section-heading">
				<h3>Containing place</h3>
				<Button size="sm" variant="ghost" icon={Pencil} disabled={dirty || loading || atTurn !== undefined} onclick={() => { editingHierarchy = true; }}>Edit</Button>
			</div>
			{#if editingHierarchy}
				<form class="panel" onsubmit={(event) => { event.preventDefault(); void save({ parentLocationId: parentId, locationKind: kind || null }); }}>
					<label class="field"><span class="ui-label">Kind</span><select class="ui-select" bind:value={kind}><option value="">Unspecified</option>{#each locationKindSchema.options as value}<option value={value}>{label(value)}</option>{/each}</select></label>
					<p class="note">Parent: {parentName || 'No containing place assigned'}</p>
					<div class="search">
						<label class="field grow"><span class="ui-label">Find parent</span><input class="ui-input" bind:value={parentQuery} placeholder="Search locations" /></label>
						<Button disabled={searching} onclick={searchParents}>{searching ? 'Searching…' : 'Search'}</Button>
					</div>
					{#if parentResults.length}
						<div class="results">{#each parentResults as row}<button type="button" class="chip" onclick={() => { parentId = String(row.id); parentName = String(row.name); parentResults = []; }}>{String(row.name)}</button>{/each}</div>
					{/if}
					<div class="actions">
						<Button type="submit" variant="primary" loading={saving}>{saving ? 'Saving…' : 'Save place'}</Button>
						<Button variant="ghost" onclick={() => { parentId = null; parentName = ''; }}>No parent</Button>
						<Button variant="ghost" disabled={saving} onclick={() => { editingHierarchy = false; void reload(); }}>Cancel</Button>
					</div>
				</form>
			{:else}
				<p class="note">{parentName || 'No containing place assigned'}{kind ? ` · ${label(kind)}` : ''}</p>
			{/if}
		</div>

		<div class="block">
			<h3>Sublocations</h3>
			<div class="children">
				{#each data.children as child}
					<button type="button" class="child" disabled={dirty} onclick={() => navigate(child.id)}><span>{child.name}</span><ChevronRight size={16} aria-hidden="true" /></button>
				{:else}
					<p class="note">No linked sublocations.</p>
				{/each}
			</div>
			{#if data.nextCursor}<div><Button size="sm" variant="ghost" disabled={loading || dirty} onclick={() => reload(data?.nextCursor ?? undefined)}>More sublocations</Button></div>{/if}
		</div>
		{#if !editingHierarchy && editor === null && !saving}<LocationMapEditor {locationId} {gameId} {runCommand} {navigate} onDirty={(value) => { mapDirty = value; }} />{/if}
	{/if}
</section>

<style>
	.location-workspace { display: grid; gap: var(--space-8); min-width: 0; color: var(--text-primary); }
	.block { display: grid; gap: var(--space-3); min-width: 0; }
	h3 { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	h4 { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	p { margin: 0; }
	.note, .rule-meta { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); white-space: pre-wrap; }
	.statement { color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
	.breadcrumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; color: var(--text-muted); font-size: var(--fs-13); }
	.crumb { padding: 2px 0; color: var(--text-secondary); }
	.crumb:hover:not(:disabled) { color: var(--text-primary); text-decoration: underline; text-underline-offset: 3px; }
	.crumb[aria-current] { color: var(--text-primary); font-weight: var(--weight-medium); }
	.crumb:disabled { cursor: default; }
	.crumb:disabled:not([aria-current]) { opacity: 0.5; }
	.section-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.time-filter, .actions, .search { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
	.inline-field { display: grid; gap: 6px; }
	.turn-input { width: 7rem; }
	.panel { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.panel-head { display: grid; gap: 4px; }
	.field { display: grid; gap: 6px; min-width: 0; }
	.grow { flex: 1 1 14rem; }
	.field-pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: var(--space-3); }
	.exceptions { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
	.checkbox { display: flex; align-items: center; gap: var(--space-2); min-height: 32px; color: var(--text-primary); font-size: var(--fs-13); }
	.rules { display: grid; gap: var(--space-5); }
	.rule { display: grid; gap: 6px; min-width: 0; }
	.results { display: flex; flex-wrap: wrap; gap: 6px; }
	.children { display: grid; gap: 2px; }
	.child { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 40px; padding: 0 10px; border-radius: var(--r-md); color: var(--text-primary); font-size: var(--fs-13); text-align: left; }
	.child:hover:not(:disabled) { background: var(--tint-1); }
	.child:disabled { opacity: 0.5; }
	.child :global(svg) { flex-shrink: 0; color: var(--text-muted); }
</style>
