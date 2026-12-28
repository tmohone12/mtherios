<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { ArrowLeft, BookOpen, CalendarMinus, Check, Loader2, Network, Pencil, Plus, RefreshCw, Unlink } from 'lucide-svelte';
	import { Button, Disclosure, EmptyState, Field, IconButton, Notice, Pill, SearchInput, Segmented, Sheet } from '$lib/components/ui';
	import {
		RELATIONSHIPS_STALE, type LoreRelationshipChange, type LoreRelationshipLink, type LoreRelationshipView,
	} from '$lib/contracts/loreRelationships';
	import { runEngineCommand } from './loreCommand';
	import {
		audienceNames, displayNames, namesFor, relationshipLists, relationshipTitle, sameRelationshipView, type RelationshipSeed,
	} from './relationshipEditor';
	import RelationshipEditor from './RelationshipEditor.svelte';

	let { storyId, focusId = '', onDirty, onOpen, onSelect }: {
		storyId: string;
		focusId?: string;
		onDirty: (value: boolean) => void;
		onOpen: (id: string) => void;
		onSelect?: (id: string) => void;
	} = $props();

	let view = $state.raw<LoreRelationshipView>();
	let focus = $state(untrack(() => focusId));
	let query = $state('');
	let tab = $state('current');
	let more = $state(0);
	let editor = $state.raw<RelationshipSeed>();
	let confirm = $state.raw<{ row: LoreRelationshipLink; action: 'close' | 'revoke' }>();
	let end = $state<number>();
	let busy = $state(false);
	let blocked = $state(false);
	let error = $state('');
	let message = $state('');
	let serial = 0;
	const choices = $derived(view ? namesFor(view) : new Map<string, string>());
	const names = $derived(view ? displayNames(view, choices) : new Map<string, string>());
	const links = $derived(new Map(view?.links.map(link => [link.id, link])));
	const lists = $derived(view && relationshipLists(view, names, focus, query));
	const visible = $derived(tab === 'current' ? lists?.current : tab === 'past' ? lists?.past : lists?.issues);
	const pending = $derived((lists?.issues.length ?? 0) + (lists?.review.length ?? 0));
	const options = $derived([
		{value:'current',label:'Current'}, {value:'past',label:'Past'}, {value:'review',label:'Review' + (pending ? ' (' + pending + ')' : '')},
	]);
	const limit = $derived(40 + more);
	const invalidEnd = $derived(!!confirm && confirm.action === 'close' && (!view || end == null || !Number.isSafeInteger(end)
		|| end < confirm.row.fromPosition || end > view.position));
	const editing = $derived(!!editor || !!confirm || busy);

	$effect(() => onDirty(editing));
	onMount(() => { if (storyId) void reload(); });
	onDestroy(() => { serial++; onDirty(false); });

	function select(id: string) {
		focus = id;
		query = '';
		more = 0;
		message = '';
		if (id) onSelect?.(id);
	}

	function reset() {
		error = message = '';
		blocked = false;
		editor = confirm = undefined;
	}

	async function reload() {
		const request = ++serial;
		reset();
		view = undefined;
		try {
			const next = await runEngineCommand<LoreRelationshipView>(storyId, 'lore.relationships.get');
			if (request !== serial) return;
			view = next;
			if (focus && !next.people.some(row => row.id === focus)) {
				select('');
				message = 'That character is unavailable. Showing all relationships.';
			}
		} catch (e) {
			if (request === serial) error = e instanceof Error ? e.message : 'Unable to load relationships.';
		}
	}

	function cancel() {
		if (busy) return;
		if (blocked) void reload();
		else reset();
	}

	// Preserve the draft. A concurrent change to the roster, sources or links requires a fresh review.
	async function stale() {
		const request = ++serial;
		busy = true;
		try {
			const next = await runEngineCommand<LoreRelationshipView>(storyId, 'lore.relationships.get');
			if (request !== serial || !view) return;
			if (sameRelationshipView(view, next)) {
				view = next;
				error = 'The story advanced. Check the timing and save again to confirm.';
				return;
			}
		} catch {
			// Keep the original draft visible if the fresh version could not be read.
		} finally {
			if (request === serial) busy = false;
		}
		if (request === serial) {
			blocked = true;
			error = 'The story changed. Your draft is still here. Close to reload the current relationships before editing again.';
		}
	}

	async function save(change: LoreRelationshipChange) {
		if (!view || busy || blocked) return;
		const request = ++serial;
		busy = true;
		error = '';
		try {
			const next = await runEngineCommand<LoreRelationshipView>(storyId, 'lore.relationships.save', {expectedRevision:view.revision, change});
			if (request !== serial) return;
			view = next;
			if (change.action === 'save' && focus && change.sourceId !== focus && change.targetId !== focus) select('');
			tab = change.action === 'save' && change.untilPosition == null ? 'current' : 'past';
			query = '';
			more = 0;
			reset();
			message = change.action === 'revoke' ? 'Relationship revoked.' : change.action === 'close' ? 'Relationship ended.' : 'Relationship saved.';
		} catch (e) {
			if (request !== serial) return;
			if (e instanceof Error && e.message === RELATIONSHIPS_STALE) await stale();
			else error = e instanceof Error ? e.message : 'Could not save this relationship.';
		} finally {
			if (request === serial) busy = false;
		}
	}

	function edit(seed: RelationshipSeed) {
		reset();
		editor = seed;
	}

	function requestEnd(row: LoreRelationshipLink, action: 'close' | 'revoke') {
		reset();
		confirm = {row, action};
		end = view?.position;
	}
</script>

<div class="relationships">
	{#if !storyId}
		<EmptyState icon={BookOpen} title="Choose a story first" description="Each story has its own relationships." />
	{:else if !view || !lists}
		{#if error}
			<Notice tone="danger">{error}
				{#snippet actions()}<Button size="sm" onclick={() => void reload()}>Try again</Button>{/snippet}
			</Notice>
		{:else}<p class="loading" role="status"><Loader2 class="animate-spin" size={16} aria-hidden="true" /> Loading relationships…</p>{/if}
	{:else if !view.enabled}
		<Notice>Scene evidence is turned off on this server. Saved relationships are unchanged.</Notice>
	{:else if !view.people.length}
		<EmptyState icon={Network} title="No characters yet" description="Create a character in Lore to start adding relationships." />
	{:else}
		<div class="tools">
			<select class="ui-select" aria-label="Show relationships for" value={focus} onchange={event => select(event.currentTarget.value)}>
				<option value="">All characters</option>
				{#each view.people as person (person.id)}<option value={person.id}>{choices.get(person.id)}</option>{/each}
			</select>
			<IconButton icon={RefreshCw} label="Reload relationships" disabled={editing} onclick={() => void reload()} />
			<Button variant="primary" icon={Plus} onclick={() => edit({focusId:focus})}>New relationship</Button>
		</div>
		{#if message}<Notice tone="success" onDismiss={() => { message = ''; }}>{message}</Notice>{/if}
		<div class="panel">
			<div class="filter">
				<Segmented label="Relationship list" {options} bind:value={tab} onchange={() => { more = 0; }} />
				<SearchInput label="Find a relationship" placeholder="Find a name or relationship…" bind:value={() => query, value => { query = value; more = 0; }} />
			</div>
			{#if focus}
				<div class="person">
					<h3>{names.get(focus)}</h3>
					<Button variant="ghost" icon={ArrowLeft} size="sm" onclick={() => onOpen(focus)}>Open entry</Button>
				</div>
			{/if}
			{#if tab === 'review' && pending}
				<Notice variant="inline">Check the people, dates and source before confirming a connection. Unverified records stay out of the GM’s relationship view.</Notice>
			{/if}
			{#each visible?.slice(0, limit) ?? [] as row (row.id)}
				<article class="row">
					<div class="meta">
						<Pill tone={row.issue ? 'warning' : 'neutral'}>{row.status === 'revoked' ? 'Revoked' : row.issue ? 'Check source' : row.status === 'closed' ? 'Ended' : row.origin === 'record' ? 'Story record' : row.mode === 'author' ? 'Author fact' : 'Story evidence'}</Pill>
						<span>From {row.fromPosition}{row.untilPosition != null ? ' · Ended at ' + row.untilPosition : ''}</span>
					</div>
					<h4>{relationshipTitle(names, row)}</h4>
					{#if row.note}<p>{row.note}</p>{/if}
					{#if row.issue && row.status !== 'revoked'}<p class="ui-hint">{row.issue}</p>{/if}
					<p class="known">{row.visibility === 'public' ? 'Public' : 'Private'} · Known by {audienceNames(names,row.audienceIds)}</p>
					{#if row.evidence || row.topics?.length}
						<Disclosure quiet summary={row.evidence ? 'View evidence' : 'View topics'}>
							{#if row.evidence}<blockquote>{row.evidence.quote}</blockquote>{/if}
							{#if row.clause}<p>Agreement · {row.clause}</p>{/if}
							{#if row.topics?.length}<p class="ui-hint">Topics · {row.topics.join(', ')}</p>{/if}
						</Disclosure>
					{/if}
					{#if row.status !== 'revoked'}
						<div class="actions">
							{#if row.status === 'active'}
								<Button size="sm" icon={Pencil} onclick={() => edit({link:row})}>Edit</Button>
								{#if !row.issue}<Button size="sm" variant="ghost" icon={CalendarMinus} onclick={() => requestEnd(row,'close')}>End</Button>{/if}
							{/if}
							<Button size="sm" variant="ghost" icon={Unlink} onclick={() => requestEnd(row,'revoke')}>Revoke</Button>
						</div>
					{/if}
				</article>
			{/each}
			{#if tab === 'current' && lists.derived.length}
				<h3 class="derived">Family through marriage</h3>
				{#each lists.derived.slice(0, limit) as path}
					<article class="row">
						<h4>{names.get(path.targetId)} is {names.get(path.sourceId)}’s {path.label}</h4>
						<p class="known">Known by {audienceNames(names,path.audienceIds)}</p>
						<Disclosure summary={'Through ' + (names.get(path.viaId) ?? 'family')} quiet>
							{#each path.linkIds as id}
								{@const link = links.get(id)}
								{#if link}<p>{relationshipTitle(names,link)}</p>{/if}
							{/each}
							<p class="ui-hint">This is calculated from the family links. Edit the supporting relationships to change it.</p>
						</Disclosure>
					</article>
				{/each}
			{:else if tab === 'review'}
				{#each lists.review.slice(0, limit) as row (row.id)}
					<article class="row">
						<p class="ui-label">{row.label}</p>
						<h4>{names.get(row.sourceId)} · {names.get(row.targetId)}</h4>
						<p class="known">{row.reason}</p>
						<div><Button size="sm" icon={Check} onclick={() => edit({review:row})}>Review relationship</Button></div>
					</article>
				{/each}
			{/if}
			{#if (visible?.length ?? 0) > limit || (tab === 'current' && lists.derived.length > limit) || (tab === 'review' && lists.review.length > limit)}
				<Button size="sm" onclick={() => { more += 40; }}>Show more</Button>
			{:else if !visible?.length && !(tab === 'current' && lists.derived.length) && !(tab === 'review' && lists.review.length)}
				<EmptyState icon={Network} title={query ? 'No matching relationships' : tab === 'review' ? 'Nothing needs review' : tab === 'past' ? 'No past relationships' : 'No current relationships'}
					description={query ? 'Try a different name or clear the search.' : tab === 'current' ? 'Choose New relationship to record a connection and decide who knows about it.' : undefined} />
			{/if}
		</div>
	{/if}
</div>

{#if editor && view}
	<RelationshipEditor {storyId} {view} names={choices} seed={editor} {busy} {error} {blocked}
		onClose={cancel} onSave={save} onStale={() => void stale()} />
{:else if confirm && view}
	{@const row = confirm.row}
	{@const latest = view.position}
	{@const revoke = confirm.action === 'revoke'}
	<Sheet open side="center" size="sm" title={revoke ? 'Revoke relationship?' : 'End relationship?'} role="alertdialog" onClose={cancel} beforeClose={() => !busy}>
		<div class="confirm">
			<strong>{relationshipTitle(names,row)}</strong>
			{#if revoke}
				<p>Use this to correct a mistake. The GM will stop using this link, including for earlier positions. Its original source and past narration will stay intact.</p>
			{:else}
				<p>Keep the relationship in history. It stops applying at the position you choose.</p>
				<Field label="End position" hint={'From ' + row.fromPosition + ' to ' + view.position + ' (now).'}>
					{#snippet children(f)}
						<input id={f.id} class="ui-input" type="number" min={row.fromPosition} max={latest} step="1" aria-describedby={f.describedBy} bind:value={end} disabled={busy || blocked} />
					{/snippet}
				</Field>
			{/if}
			{#if error}<Notice tone="warning">{error}</Notice>{/if}
		</div>
		{#snippet footer()}
			<Button variant="ghost" onclick={cancel} disabled={busy}>Cancel</Button>
			<Button variant={revoke ? 'danger' : 'primary'} loading={busy} disabled={blocked || invalidEnd}
				onclick={() => void save(revoke ? {action:'revoke',id:row.id} : {action:'close',id:row.id,untilPosition:end!})}>
				{revoke ? 'Revoke relationship' : 'End relationship'}
			</Button>
		{/snippet}
	</Sheet>
{/if}

<style>
	.relationships {
		display: flex; flex: 1; flex-direction: column; gap: var(--space-3); min-width: 0; min-height: 0;
		padding: 0 var(--gutter) var(--space-4); overflow: auto; overscroll-behavior: contain;
		container: relationships / inline-size; color: var(--text-primary); font-size: var(--fs-14);
	}
	.loading, .meta, .person, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
	.tools, .filter { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-2); }
	.tools .ui-select { text-overflow: ellipsis; font-weight: var(--weight-medium); }
	.panel, .row, .confirm { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: var(--space-3); overflow-wrap: anywhere; }
	.panel { align-content: start; padding: var(--space-5); background: var(--bg-secondary); border-radius: var(--r-lg); border: 1px solid var(--border-secondary); }
	.filter { grid-template-columns: auto minmax(0, 1fr); justify-content: space-between; gap: var(--space-4); }
	.filter :global(.ui-segmented button) { white-space: normal; }
	.person { justify-content: space-between; }
	.row { gap: var(--space-2); padding-top: var(--space-4); border-top: 1px solid var(--story-rule); }
	.meta, .known { font-size: var(--fs-13); color: var(--text-secondary); }
	h3, h4 { font: 600 var(--fs-18)/1.25 var(--font-display); }
	h3 { font-size: var(--fs-22); }
	.derived { margin-top: var(--space-4); color: var(--text-accent); }
	blockquote { padding-left: var(--space-3); border-left: 2px solid var(--accent-line); white-space: pre-wrap; }
	@container lore (min-width: 1100px) { .relationships { padding-inline: var(--space-2) var(--space-4); } }
	@container relationships (max-width: 580px) {
		.filter { grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
		.panel { padding: var(--space-3); }
		.filter :global(.ui-segmented button) { flex: 1; padding-inline: var(--space-1); }
	}
	@container relationships (max-width: 415px) {
		.tools { grid-template-columns: minmax(0, 1fr) auto; }
		.tools :global(.ui-btn) { grid-column: 1 / -1; }
		.actions { gap: var(--space-1); }
	}
</style>
