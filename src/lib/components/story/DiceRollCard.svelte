<script lang="ts">
	import { Dices } from 'lucide-svelte';
	import type { BackendDiceRoll } from '$lib/services/backendAgentRuns';
	import { Disclosure } from '$lib/components/ui';

	type Props = {
		roll: BackendDiceRoll;
		actor: string;
		portrait?: string | null;
		/** inline: one line with the breakdown behind it. detail: the breakdown starts open. */
		variant?: 'inline' | 'detail';
	};

	let { roll, actor, portrait = null, variant = 'inline' }: Props = $props();
</script>

<!-- One dice line ('Torren · Persuasion · 1d20+3 → 17 · reason') with the dice breakdown one click away. -->
<Disclosure class="dice-roll-card" open={variant === 'detail'}>
	{#snippet summary()}
		<span class="dice-line">
			<Dices size={16} class="dice-roll-icon" aria-hidden="true" />
			{#if portrait}<img src={portrait} alt="" class="dice-portrait" />{/if}
			<span class="dice-part dice-roll-actor">{actor}</span>
			{#if roll.skillName}<span class="dice-part">{roll.skillName}</span>{/if}
			<span class="dice-part"><span class="dice-expression">{roll.diceExpression}</span> → <span class="dice-roll-total">{roll.total}</span></span>
			{#if roll.reason}<span class="dice-part dice-reason">{roll.reason}</span>{/if}
		</span>
	{/snippet}
	<ul class="dice-breakdown">
		{#each roll.groups as group, groupIndex (groupIndex)}
			<li>
				{group.label ? `${group.label}: ` : ''}{group.notation}:
				{#if group.rolls.length}
					{#each group.rolls as face, index (index)}
						<span class:is-dropped={!group.kept[index]}>{face}</span>{index < group.rolls.length - 1 ? ', ' : ''}
					{/each}
				{:else}modifier{/if}
				= {group.subtotal}
			</li>
		{/each}
	</ul>
</Disclosure>

<style>
	.dice-line { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 0; min-width: 0; padding-block: 6px; color: var(--text-secondary); font-weight: var(--weight-regular); font-variant-numeric: tabular-nums; line-height: var(--lh-ui); }
	.dice-line :global(.dice-roll-icon) { flex-shrink: 0; margin-right: var(--space-2); color: var(--text-muted); }
	.dice-portrait { flex-shrink: 0; width: 24px; height: 24px; margin-right: var(--space-2); border-radius: var(--r-full); object-fit: cover; }
	.dice-part + .dice-part::before { content: '·'; margin: 0 6px; color: var(--text-faint); }
	.dice-roll-actor { color: var(--text-primary); font-weight: var(--weight-medium); }
	.dice-expression { font-family: var(--font-mono); font-size: var(--fs-12); }
	.dice-roll-total { color: var(--text-primary); font-weight: var(--weight-strong); }
	.dice-reason { color: var(--text-muted); }
	.dice-breakdown { display: grid; gap: 2px; margin: 0; padding: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); font-variant-numeric: tabular-nums; list-style: none; }
	.is-dropped { color: var(--text-faint); text-decoration: line-through; }
</style>
