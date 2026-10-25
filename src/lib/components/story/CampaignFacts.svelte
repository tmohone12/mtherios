<script lang="ts">
	import { Trash2 } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { sendEngineCommand } from '$lib/services/serverStories';
	import { ConfirmButton, Disclosure, EmptyState, Notice, Section } from '$lib/components/ui';
	import ListRow from './world/ListRow.svelte';

	let removing = $state<string | null>(null);
	let error = $state('');

	async function removeFact(key: string, expectedSourceEntryId: string) {
		const storyId = story.currentStory?.serverStoryId;
		if (!storyId) return;
		removing = key;
		error = '';
		try {
			const response = await sendEngineCommand({ storyId, command: 'campaign.fact.remove', args: { key, expectedSourceEntryId } });
			if (response.status !== 'succeeded') throw new Error(response.error ?? 'Could not remove campaign fact.');
			await story.refreshCampaignProjection();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			removing = null;
		}
	}
</script>

<Section title="Campaign facts" level={3} count={story.currentStory?.campaignState?.length ?? 0} description="Durable state supplied to the GM before historical recall. Updated after state extraction; not shared NPC knowledge. Removing a fact takes it out of the GM brief; the source history remains.">
	<div class="facts">
		{#if error}<Notice tone="danger">{error}</Notice>{/if}
		{#if story.currentStory?.campaignState?.length}
			{#each story.currentStory.campaignState as fact (fact.key)}
				<ListRow title={fact.statement} meta="Entry {fact.sourcePosition} · {fact.kind.replaceAll('_', ' ')}">
					{#snippet trailing()}
						<ConfirmButton label="Remove" confirmLabel="Remove from brief" icon={Trash2} disabled={removing !== null} onconfirm={() => removeFact(fact.key, fact.sourceEntryId)} />
					{/snippet}
					<Disclosure summary="Source" quiet>
						<blockquote class="fact-evidence">{fact.evidence}</blockquote>
						<p class="ui-hint fact-source">{fact.sourceEntryId}</p>
					</Disclosure>
				</ListRow>
			{/each}
		{:else}
			<EmptyState compact title="No campaign facts recorded yet." description="Major durable changes are collected from new canonical turns; older history is not automatically backfilled." />
		{/if}
	</div>
</Section>

<style>
	.facts { display: grid; gap: var(--space-2); min-width: 0; }
	.fact-evidence { margin: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
	.fact-source { margin-top: var(--space-1); overflow-wrap: anywhere; }
</style>
