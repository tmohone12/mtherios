<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowLeft, BookOpen, Check, ChevronRight, Loader2, Search } from 'lucide-svelte';
	import { Button, EmptyState, Field, Notice, SearchInput, Sheet } from '$lib/components/ui';
	import { RELATIONSHIPS_STALE, type LoreRelationshipEvidence, type LoreRelationshipSources } from '$lib/contracts/loreRelationships';
	import { acceptsReference, quoteMatches, type RelationshipDraft } from './relationshipEditor';
	import { runEngineCommand } from './loreCommand';

	type Entry = LoreRelationshipSources['entries'][number];
	let { storyId, revision, draft, initialEntry, original, onClose, onPick, onStale }: {
		storyId: string;
		revision: number;
		draft: RelationshipDraft;
		initialEntry?: string;
		original?: LoreRelationshipEvidence;
		onClose: () => void;
		onPick: (proof: NonNullable<RelationshipDraft['proof']>) => void;
		onStale: () => void;
	} = $props();

	let query = $state('');
	let previousQuery = $state('');
	let onlyCited = $state(false);
	let data = $state.raw<LoreRelationshipSources>();
	let entry = $state.raw<Entry>();
	let refIndex = $state(0);
	const choices = $derived(entry?.references.filter(ref => acceptsReference(ref, draft, original)) ?? []);
	const ref = $derived(choices[refIndex]);
	let passage = $state<HTMLTextAreaElement>();
	let quote = $state('');
	let offset = $state<number>();
	let clause = $state('');
	const matches = $derived(quoteMatches(entry?.content ?? '', quote));
	const exact = $derived(matches.length === 1 ? matches[0] : matches.find(match => match.offset === offset));
	const clauseMatch = $derived(quoteMatches(ref?.clauseText ?? '', clause)[0]);
	const problem = $derived(!ref ? 'Choose a supporting record.'
		: !quote.trim() ? 'Choose a passage from the narration.'
		: !matches.length ? 'The quote must match the narration exactly and fit within 1,200 characters.'
		: !exact ? 'That quote appears more than once. Select the occurrence you mean.'
		: clause.trim() && !clauseMatch ? 'Use an exact excerpt from the agreement or leave it empty.' : '');
	let error = $state('');
	let pending = $state(false);
	let serial = 0;
	const family = $derived(['spouse', 'parent', 'child', 'sibling'].includes(draft.predicate));
	const guidance = $derived(family ? 'Family links need a recorded relationship or, for spouses, a completed marriage event.'
		: ['party', 'beneficiary', 'covers'].includes(draft.predicate) ? 'Choose the narration cited by this agreement.'
		: 'Choose a passage showing what happened between these two entries.');

	onMount(() => {
		void search(undefined, initialEntry);
		return () => { serial++; };
	});

	function inspect(row: Entry) {
		entry = row;
		quote = clause = '';
		offset = undefined;
		refIndex = 0;
		const proof = draft.proof;
		if (proof && proof.evidence.entryId === row.id) {
			const {kind, id, start} = proof.evidence;
			const index = row.references.filter(item => acceptsReference(item, draft, original))
				.findIndex(item => item.kind === kind && item.id === id);
			if (index < 0) return;
			refIndex = index;
			quote = proof.evidence.quote;
			offset = row.content.slice(0, start).replace(/\r\n?/g, '\n').length;
			clause = proof.clause ?? '';
		}
	}

	async function search(before?: number, entryId?: string) {
		const request = ++serial;
		error = '';
		pending = true;
		entry = undefined;
		const term = (before == null ? query : previousQuery).trim();
		if (term.length > 160) {
			error = 'Search with up to 160 characters.';
			pending = false;
			return;
		}
		try {
			const response = await runEngineCommand<LoreRelationshipSources>(storyId, 'lore.relationships.sources', {
				expectedRevision: revision,
				...(entryId ? {entryId} : term ? {query: term} : {}),
				...(before != null ? {before} : {}),
			});
			if (serial !== request) return;
			if (response.revision !== revision) throw new Error(RELATIONSHIPS_STALE);
			previousQuery = term;
			onlyCited = !!entryId;
			data = before == null ? response : { ...response, entries: [...(data?.entries ?? []), ...response.entries] };
			const first = response.entries[0];
			if (entryId && first?.references.some(choice => acceptsReference(choice, draft, original))) inspect(first);
		} catch (e) {
			if (request !== serial) return;
			if (e instanceof Error && e.message === RELATIONSHIPS_STALE) onStale();
			else error = e instanceof Error ? e.message : 'Could not load narration.';
		} finally {
			if (request === serial) pending = false;
		}
	}

	function selectText() {
		if (!passage || passage.selectionStart === passage.selectionEnd) return;
		offset = passage.selectionStart;
		quote = passage.value.slice(offset, passage.selectionEnd);
	}

	function apply() {
		if (problem || !exact || !ref || !entry) return;
		onPick({
			position: entry.position,
			evidence: {kind: ref.kind, id: ref.id, entryId: entry.id, quote: exact.quote, start: exact.start},
			...(ref.kind === 'agreement' && clauseMatch ? {clause: clauseMatch.quote} : {}),
		});
	}
</script>

<Sheet open size="lg" side="center" title="Choose story evidence" {onClose}>
	<div class="proof">
		{#if entry}
			{@const selected = entry}
			<div class="top">
				<Button size="sm" variant="ghost" icon={ArrowLeft} onclick={() => { entry = undefined; }}>Back to passages</Button>
				<span class="ui-label">Position {entry.position}</span>
			</div>
			<Field label="Supporting record">
				{#snippet children(f)}
					<select id={f.id} class="ui-select" bind:value={refIndex} onchange={() => { clause = ''; }}>
						{#each choices as item, i}<option value={i}>{item.label}</option>{/each}
					</select>
				{/snippet}
			</Field>
			<Field label="Narration" hint="Highlight a sentence to copy it into the quote, or enter the wording below.">
				{#snippet children(f)}
					<textarea class="ui-textarea" id={f.id} rows="6" readonly aria-describedby={f.describedBy}
						value={selected.content} bind:this={passage} onselect={selectText}></textarea>
				{/snippet}
			</Field>
			{#if entry.content.length <= 1200}
				<div><Button size="sm" onclick={() => { quote = entry?.content ?? ''; offset = 0; }}>Use full passage</Button></div>
			{/if}
			<Field label="Exact quote" required>
				{#snippet children(f)}
					<textarea class="ui-textarea" id={f.id} rows="3" maxlength="1200" bind:value={quote} oninput={() => { offset = undefined; }}></textarea>
				{/snippet}
			</Field>
			{#if matches.length > 1}
				<Field label="Occurrence">
					{#snippet children(f)}
						<select id={f.id} class="ui-select" bind:value={offset}>
							<option value={undefined}>Choose an occurrence</option>
							{#each matches as match, i}
								<option value={match.offset}>{i + 1} · {selected.content.slice(Math.max(0, match.start - 30), match.start + 55)}</option>
							{/each}
						</select>
					{/snippet}
				</Field>
			{/if}
			{#if ref?.kind === 'agreement' && ref.clauseText}
				<Field label="Agreement terms" hint="Highlight the relevant clause to include it.">
					{#snippet children(f)}
						<textarea class="ui-textarea" id={f.id} readonly rows="5" value={ref.clauseText} aria-describedby={f.describedBy}
							onselect={event => {
								const field = event.currentTarget;
								if (field.selectionStart !== field.selectionEnd) clause = field.value.slice(field.selectionStart, field.selectionEnd);
							}}></textarea>
					{/snippet}
				</Field>
				<Field label="Exact clause (optional)">
					{#snippet children(f)}<textarea id={f.id} class="ui-textarea" rows="3" maxlength="1200" bind:value={clause}></textarea>{/snippet}
				</Field>
			{/if}
		{:else}
			<div class="search">
				<SearchInput label="Search narration" placeholder="Find a passage…" bind:value={query} onsubmit={() => void search()} />
				<Button icon={Search} loading={pending} onclick={() => void search()}>Search</Button>
			</div>
			<p class="ui-hint">{guidance}</p>
			{#if onlyCited}
				<div><Button variant="ghost" size="sm" disabled={pending} onclick={() => { query = ''; void search(); }}>Browse all passages</Button></div>
			{:else if previousQuery}<p class="ui-label">Results for “{previousQuery}”</p>{/if}
			{#if error}<Notice tone="danger">{error}</Notice>{/if}
			{#if pending}<div class="top" role="status"><Loader2 class="animate-spin" size={16} aria-hidden="true" />Loading passages…</div>{/if}
			{#if data}
				{#each data.entries as row (row.id)}
					{@const legal = row.references.some(choice => acceptsReference(choice, draft, original))}
					<button class="passage" disabled={!legal || pending} type="button" onclick={() => inspect(row)}>
						<span class="ui-label">Position {row.position}{legal ? '' : ' · No matching record'}</span>
						<span>{row.content.trim().slice(0, 180)}{row.content.trim().length > 180 ? '…' : ''}</span>
						{#if legal}<ChevronRight size={16} aria-hidden="true" />{/if}
					</button>
				{:else}
					{#if !pending && !error}<EmptyState icon={BookOpen} title="No matching narration" description="Try a shorter search or clear the search to see recent passages." />{/if}
				{/each}
				{#if data.nextBefore != null}
					<Button size="sm" loading={pending} onclick={() => void search(data?.nextBefore)}>Load older passages</Button>
				{/if}
			{/if}
		{/if}
	</div>
	{#snippet footer()}
		<div class="footer">
			{#if entry && problem}<p class="ui-hint" role="status">{problem}</p>{/if}
			<div class="actions">
				<Button variant="ghost" onclick={onClose}>Cancel</Button>
				{#if entry}<Button icon={Check} variant="primary" disabled={!!problem} onclick={apply}>Use quote</Button>{/if}
			</div>
		</div>
	{/snippet}
</Sheet>

<style>
	.proof, .footer { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: var(--space-3); }
	.proof :global(.ui-select) { text-overflow: ellipsis; }
	.footer { flex: 1; gap: var(--space-2); }
	.top, .actions { display: flex; gap: var(--space-2); align-items: center; flex-wrap: wrap; justify-content: space-between; }
	.actions { justify-content: flex-end; }
	.search { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); }
	.proof .ui-label { overflow-wrap: anywhere; }
	.passage {
		display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-1) var(--space-3);
		padding: var(--space-3); text-align: left; overflow-wrap: anywhere; font-size: var(--fs-14);
		border: 1px solid var(--border-secondary); border-radius: var(--r-md);
	}
	.passage:not(:disabled):hover { background: var(--tint-2); }
	.passage:disabled { color: var(--text-muted); }
	.passage span { grid-column: 1; }
	.passage :global(svg) { grid-column: 2; grid-row: 1 / 3; align-self: center; color: var(--text-accent); }
</style>
