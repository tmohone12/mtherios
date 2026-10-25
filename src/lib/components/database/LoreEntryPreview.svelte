<script lang="ts">
	import { characterStateView } from '$lib/utils/characterState';
	import { formatProposalDescription, formatProposalSummary } from '$lib/services/canonProposalDisplay';
	import { Pill } from '$lib/components/ui';

	let { record }: { record: Record<string, unknown> } = $props();
	const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
	const text = (value: unknown): string => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
	const sentence = (value: string): string => value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
	const lines = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];
	const state = $derived(object(record.state));
	const character = $derived(characterStateView(record.state));
	const isCharacter = $derived(record.type === 'character');
	const isProposal = $derived(Boolean(record.proposalType || record.proposal_type));
	const description = $derived(isCharacter ? text(character.bio || record.description) : isProposal ? formatProposalDescription(record) : text(record.description || record.summary || record.content || record.terms || record.goal));
	const traits = $derived(isCharacter ? [
		{ label: 'Appearance', value: text(character.appearance) },
		{ label: 'Personality', value: text(character.personality) },
		{ label: 'Current presentation', value: text(character.presentation) },
		{ label: 'Voice & speech', value: text(character.speechStyle) },
	] : [
		{ label: 'Region', value: text(state.region) },
		{ label: 'Location', value: text(state.location) },
		{ label: 'Purpose', value: text(state.purpose) },
		{ label: 'Outcome', value: text(record.outcome) },
	]);
	const lists = $derived(isCharacter ? [
		{ label: 'Goals', values: lines(character.motivations) },
		{ label: 'Known facts', values: lines(character.knownFacts) },
	] : [
		{ label: 'Connections', values: lines(state.connections) },
		{ label: 'Known facts', values: lines(state.knownFacts) },
	]);
	const affinity = $derived(object(character.relationship).level);
</script>

<article class="entry-preview">
	{#if isCharacter && (character.rank || character.currentDisposition || typeof affinity === 'number')}
		<dl class="at-a-glance">
			{#if character.rank}<div><dt>Rank</dt><dd>{text(character.rank)}</dd></div>{/if}
			{#if character.currentDisposition}<div><dt>Disposition</dt><dd>{text(character.currentDisposition)}</dd></div>{/if}
			{#if typeof affinity === 'number'}<div><dt>Affinity</dt><dd class="affinity">{Number(affinity) > 0 ? '+' : ''}{text(affinity)}</dd></div>{/if}
		</dl>
	{/if}
	<section>
		<h3>{isCharacter ? 'Biography' : isProposal ? formatProposalSummary(record) : 'Overview'}</h3>
		{#if description}
			<p class="description">{description}</p>
		{:else}
			<p class="empty-description">No description yet. Edit this entry to add one.</p>
		{/if}
	</section>
	{#if traits.some((trait) => trait.value)}
		<div class="traits">
			{#each traits.filter((trait) => trait.value) as trait}
				<section><h3>{trait.label}</h3><p>{trait.value}</p></section>
			{/each}
		</div>
	{/if}
	{#each lists.filter((list) => list.values.length) as list}
		<section><h3>{list.label}</h3><ul>{#each list.values as value}<li>{value}</li>{/each}</ul></section>
	{/each}
	{#if isCharacter && lines(character.factionTags).length}
		<section><h3>Factions</h3><div class="tags">{#each lines(character.factionTags) as tag}<Pill>{tag}</Pill>{/each}</div></section>
	{/if}
	{#if record.type === 'concept'}
		<dl class="at-a-glance">
			<div><dt>Knowledge</dt><dd>{state.revealed === true ? 'Revealed to player' : 'Unrevealed'}</dd></div>
			<div><dt>Comprehension</dt><dd>{sentence(text(state.comprehensionLevel)) || 'Unknown'}</dd></div>
		</dl>
	{/if}
</article>

<style>
	/* Label and value pairs separated by space, not rules; labels are 12px sentence case. */
	.entry-preview { display: grid; gap: var(--space-6); min-width: 0; }
	h3, dt { margin: 0 0 6px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); letter-spacing: 0; text-wrap: wrap; }
	p { margin: 0; color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
	.description { max-width: 44rem; color: var(--text-reader); font: var(--weight-regular) 1.0625rem / 1.75 var(--font-story); }
	.empty-description { color: var(--text-muted); }
	.at-a-glance { display: flex; flex-wrap: wrap; gap: var(--space-4) var(--space-8); margin: 0; }
	.at-a-glance > div { min-width: 6rem; }
	dd { margin: 0; color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.affinity { font-variant-numeric: tabular-nums; }
	.traits { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: var(--space-6); }
	ul { display: grid; gap: 6px; margin: 0; padding-left: 18px; color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.6; list-style: disc; }
	li { padding-left: 2px; overflow-wrap: anywhere; }
	li::marker { color: var(--text-muted); }
	.tags { display: flex; flex-wrap: wrap; gap: 6px; }
	@media (max-width: 639px) { .description { font-size: 1rem; } }
</style>
