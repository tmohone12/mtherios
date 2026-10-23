<script lang="ts">
	import { onMount } from 'svelte';
	import { RefreshCw } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { fetchBackendCommitments } from '$lib/services/backendMemory';
	import { isCurrentAgreement } from '$lib/contracts/agreements';
	import CommitmentEditor from './CommitmentEditor.svelte';
	import type { Agreement, Scheme } from '$lib/types';
	import { Button, EmptyState, Notice, Pill, Section, Switch } from '$lib/components/ui';

	let agreements = $state<(Agreement & { deleted: boolean })[]>([]);
	let schemes = $state<(Scheme & { deleted: boolean })[]>([]);
	let serverVersion = $state(0);
	let busy = $state(false);
	let error = $state('');
	let history = $state(false);
	let secrets = $state(false);
	let deleted = $state(false);
	async function refresh() {
		if (!story.currentStory) return;
		busy = true; error = '';
		try {
			const result = await fetchBackendCommitments(story.currentStory);
			agreements = result.agreements; schemes = result.schemes; serverVersion = result.serverVersion;
		} catch (e) { error = e instanceof Error ? e.message : String(e); }
		finally { busy = false; }
	}
	onMount(() => { void refresh(); });
	const visibleAgreements = $derived(agreements.filter(row => (secrets || row.secrecy !== 'secret') && (row.deleted ? deleted : history || isCurrentAgreement(row))));
	const visibleSchemes = $derived(schemes.filter(row => (secrets || row.secrecy !== 'secret') && (row.deleted ? deleted : history || !['resolved', 'foiled', 'abandoned'].includes(row.status))));
</script>

<Section title="Agreements and schemes" level={3} count={visibleAgreements.length + visibleSchemes.length}>
	{#snippet actions()}
		<Button variant="ghost" size="sm" icon={RefreshCw} loading={busy} onclick={refresh}>Refresh records</Button>
	{/snippet}
	<div class="commitments">
		<div class="commitment-filters">
			<Switch label="Show history and resolved records" bind:checked={history} />
			<Switch label="Show secret records (author view)" bind:checked={secrets} />
			<Switch label="Show deleted records" bind:checked={deleted} />
		</div>
		{#if error}<Notice tone="danger">{error}</Notice>{/if}
		{#if busy}<p class="ui-hint" role="status">Loading campaign records…</p>{/if}
		{#each visibleSchemes as scheme (scheme.id)}
			<article class="commitment">
				<p class="ui-meta"><span>Scheme</span><span>{scheme.ownerName}</span>{#if scheme.secrecy === 'secret'}<span><Pill tone="warning">Secret</Pill></span>{/if}</p>
				<p class="commitment-text">{scheme.goal}</p>
				<p class="ui-meta"><span>{scheme.deleted ? 'deleted' : scheme.status}</span><span>{scheme.pressure}% pressure</span><span>{scheme.secrecy}</span></p>
				<CommitmentEditor {scheme} deleted={scheme.deleted} {serverVersion} onSaved={refresh} />
			</article>
		{/each}
		{#each visibleAgreements as agreement (agreement.id)}
			<article class="commitment">
				<p class="ui-meta"><span>{agreement.category}</span><span>{agreement.status}</span>{#if agreement.secrecy === 'secret'}<span><Pill tone="warning">Secret</Pill></span>{:else}<span>{agreement.secrecy}</span>{/if}</p>
				<p class="commitment-text">{agreement.terms}</p>
				<p class="ui-meta"><span>{agreement.parties.join(' · ')}</span></p>
				<CommitmentEditor {agreement} deleted={agreement.deleted} {serverVersion} onSaved={refresh} />
			</article>
		{/each}
		{#if !busy && !error && !visibleAgreements.length && !visibleSchemes.length}<EmptyState compact title="No records match these filters." />{/if}
	</div>
</Section>

<style>
	.commitments { display: grid; gap: var(--space-5); min-width: 0; }
	.commitment-filters { display: grid; gap: var(--space-2); }
	.commitment { display: grid; gap: var(--space-1); min-width: 0; }
	.commitment-text { color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); overflow-wrap: anywhere; }
</style>
