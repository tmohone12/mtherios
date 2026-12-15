<script lang="ts">
	import { Image, Paintbrush } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import type { StoryEntry } from '$lib/types';
	import type { DreaminaIllustration } from '$lib/contracts/dreamina';
	import { Button, EmptyState, Pill } from '$lib/components/ui';
	import DreaminaAccount from '../settings/DreaminaAccount.svelte';

	let { illustrations, onIllustrate }: { illustrations: DreaminaIllustration[]; onIllustrate?: (entry: StoryEntry) => void } = $props();
	const entries = $derived(story.entries.filter(entry => entry.type === 'narration').reverse());
	let limit = $state(6);
	const byPassage = $derived.by(() => {
		const result = new Map<string, { latest: DreaminaIllustration; saved?: string }>();
		for (const picture of illustrations) {
			const row = result.get(picture.entryId) ?? { latest: picture };
			if (picture.asset && !row.saved) row.saved = picture.asset;
			result.set(picture.entryId, row);
		}
		return result;
	});
</script>

<div class="art-desk">
	<DreaminaAccount compact />
	<header>
		<h3>Scene illustrations</h3>
		<p class="ui-hint">Choose a passage to edit the prompt and check its price. Only the text you approve goes to Dreamina.</p>
	</header>
	<div class="scenes">
		{#each entries.slice(0, limit) as entry (entry.id)}
			{@const row = byPassage.get(entry.id)}
			{@const state = row?.latest.state}
			<article>
				<div class="artwork" class:empty={!row?.saved}>
					{#if row?.saved}
						<img src={row.saved} alt="Saved illustration for passage {entry.position}" loading="lazy" />
					{:else}
						<Image size={24} aria-hidden="true" />
					{/if}
				</div>
				<div class="excerpt">
					<div class="caption">Passage {entry.position}
						{#if state === 'complete'}<Pill tone="success">Saved</Pill>
						{:else if state === 'quoted'}<Pill>Draft</Pill>
						{:else if state && state !== 'failed'}<Pill>In progress</Pill>{/if}
					</div>
					<p class="line-clamp-3">{entry.content}</p>
					<div>
						<Button size="sm" icon={Paintbrush} disabled={!story.currentStory?.serverStoryId || !onIllustrate}
							variant="secondary" onclick={() => onIllustrate?.(entry)}>
							{state === 'quoted' ? 'Review price' : state && !['failed','complete'].includes(state) ? 'Check request' : row?.saved ? 'New version' : 'Illustrate'}
						</Button>
					</div>
				</div>
			</article>
		{:else}
			<EmptyState title="No passages yet" description="Your first narrated scene will appear here." compact />
		{/each}
	</div>
	{#if entries.length > limit}<div><Button variant="ghost" onclick={() => limit += 6}>Earlier passages</Button></div>{/if}
</div>

<style>
	.art-desk { display: grid; gap: var(--space-5); }
	h3 { font: 600 1.6rem/1.15 var(--font-display); margin-bottom: var(--space-1); }
	.scenes { display: grid; gap: var(--space-3); }
	article { display: grid; grid-template-columns: minmax(160px, 30%) minmax(0, 1fr); background: var(--bg-secondary); align-items: center;
		gap: var(--space-4); padding: var(--space-4); border-radius: var(--r-lg); border: 1px solid var(--border-secondary); }
	.artwork { display: grid; place-items: center; color: var(--text-muted); background: var(--bg-primary); border-radius: var(--r-md); aspect-ratio: 16/9; overflow: hidden; }
	.artwork img { width: 100%; height: 100%; object-fit: cover; }
	.excerpt { display: grid; gap: var(--space-2); min-width: 0; }
	.excerpt p { font: 400 var(--fs-14)/1.6 var(--font-story); color: var(--text-secondary); overflow-wrap: anywhere; }
	.caption { display: flex; align-items: center; gap: var(--space-2); font: 500 var(--fs-12)/1.4 var(--font-ui); color: var(--text-accent); }
	@media(max-width:639px) {
		article { grid-template-columns: minmax(0, 1fr); }
		.artwork.empty { display: none; }
	}
</style>
