<script lang="ts">
	/**
	 * A short list of people on the map: portrait where there is one, initials where there is not, the name,
	 * and a mark on the player's own character. `unplaced` rows say what the record holds instead of a place.
	 */
	import CharacterPortrait from '$lib/components/story/world/CharacterPortrait.svelte';
	import { Pill } from '$lib/components/ui';
	import type { MapPerson } from './mapFramework';

	type Props = {
		people: readonly MapPerson[];
		label: string;
		layout?: 'list' | 'row';
		unplaced?: boolean;
	};

	let { people, label, layout = 'list', unplaced = false }: Props = $props();
</script>

<ul class="people people--{layout}" aria-label={label}>
	{#each people as person (person.id)}
		<li class={['person', person.isPlayer && 'is-player']}>
			<CharacterPortrait name={person.name} src={person.portrait} size={32} shape="circle" />
			<span class="person-text">
				<span class="person-name">{person.name}</span>
				{#if unplaced}
					<span class="person-note">{person.note ? `Recorded as “${person.note}”` : 'No place recorded'}</span>
					{#if person.lastPlace}<span class="person-note">Record still points at {person.lastPlace}</span>{/if}
				{:else if person.note}
					<span class="person-note">{person.note}</span>
				{/if}
			</span>
			{#if person.isPlayer}<Pill tone="success">You</Pill>{/if}
		</li>
	{/each}
</ul>

<style>
	.people { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; min-width: 0; }
	.people--row { display: flex; gap: var(--space-2); }
	.person { display: flex; align-items: center; gap: var(--space-2); min-width: 0; padding: 4px 8px 4px 4px; border-radius: var(--r-full); }
	.people--list .person { border-radius: var(--r-md); }
	.people--row .person { flex: 0 0 auto; max-width: 14rem; background: var(--bg-tertiary); }
	.person.is-player { background: var(--success-soft); box-shadow: inset 0 0 0 var(--border-w) var(--success); }
	.person-text { display: grid; min-width: 0; }
	.person-name { overflow: hidden; color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); text-overflow: ellipsis; white-space: nowrap; }
	.person-note { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.people--row .person-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
