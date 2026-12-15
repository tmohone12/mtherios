<script lang="ts">
	import { ArrowUpRight, BookOpen, Feather, MapPin, Network, ScrollText, Settings, UsersRound } from 'lucide-svelte';
	import { app } from '$lib/stores/app.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { Avatar } from '$lib/components/ui';
	import { applyEconomyLimits } from '$lib/contracts/economy';
	import { sceneCast } from './sceneCast';
	import { entityVisibilityIndex, isPlayerVisible } from './world/playerVisibility';
	import WorldClockChip from './WorldClockChip.svelte';
	import CompassRose from '../ui/CompassRose.svelte';

	let { worldTime }: { worldTime: string | null } = $props();
	const visibility = $derived(entityVisibilityIndex(story.campaignProjection?.entities));
	const place = $derived(story.locations.find(location => location.current && isPlayerVisible(location, visibility)));
	const cast = $derived(sceneCast(story.characters, visibility, place));
	const limits = $derived(applyEconomyLimits({
		economyMode: settings.uiSettings.economyMode,
		memoryTokenBudget: settings.uiSettings.backendMemoryTokenBudget,
		recentDialogueTurns: settings.uiSettings.recentDialogueTurns,
	}));
	const turn = $derived(Number(story.campaignProjection?.story.currentTurn ?? 0));
	const people = $derived(new Map(story.characters.map(person => [person.id, person])));
	let expanded = $state(false);
</script>

<aside class="journal" aria-label="Scene journal">
	<div class="place">
		<img src="/journal/haven.webp" alt="" />
		<div class="place-copy">
			<span class="scene-tag"><CompassRose size={18} /> {turn > 0 ? 'Turn ' + turn : 'Current scene'}</span>
			<button type="button" onclick={() => storyUi.openWorld('player', 'scene')}>
				<MapPin size={17} aria-hidden="true" /> <span>{place?.name || 'Scene journal'}</span>
			</button>
		</div>
	</div>
	{#if story.currentStory?.serverStoryId}
		<div class="journal-clock">
			<WorldClockChip time={worldTime} location={place?.name ?? null} />
		</div>
	{/if}
	{#if cast.length}
		<section class="people">
			<h2><UsersRound size={16} aria-hidden="true" /> In this scene <span>{cast.length}</span></h2>
			{#each cast.slice(0, expanded ? cast.length : 5) as member (member.id)}
				{@const meta = people.get(member.id)?.metadata}
				{@const role = member.isPlayer ? 'Your character' : String(meta?.role ?? meta?.rank ?? 'Character')}
				<button type="button" class="member" onclick={() => member.isPlayer
					? storyUi.openWorld('player', 'character')
					: storyUi.openWorld('player', 'scene', { characterId: member.id })}>
					{#if settings.uiSettings.storyPortraits !== false}
						<span class="face"><Avatar name={member.name} src={member.portrait} size={40} /></span>
					{/if}
					<span class="name"><strong>{member.name}</strong><small>{role}</small></span>
					<ArrowUpRight size={14} aria-hidden="true" />
				</button>
			{/each}
			{#if cast.length > 5}
				<button class="more" type="button" aria-expanded={expanded} onclick={() => { expanded = !expanded; }}>
					{expanded ? 'Show less' : 'Show all ' + cast.length}
				</button>
			{/if}
		</section>
	{/if}
	<section class="recall">
		<h2><Feather size={16} aria-hidden="true" /> Agent memory</h2>
		<button class="budget" type="button" onclick={() => app.openSettings('memory')}>
			<span>{limits.economyMode ? 'Economy' : 'Custom limits'} <Settings size={14} aria-hidden="true" /></span>
			<small>Up to {limits.recentDialogueTurns} recent turns<br />{limits.memoryTokenBudget.toLocaleString()} recall tokens</small>
		</button>
		<button class="jump" type="button" onclick={() => app.selectStoryTab('memory')}>
			<Network size={16} aria-hidden="true" /> Explore memory <ArrowUpRight size={14} aria-hidden="true" />
		</button>
	</section>
	<div class="journal-tools">
		<button type="button" onclick={() => app.selectStoryTab('lore')}><BookOpen size={15} aria-hidden="true" /> Lore</button>
		<button type="button" onclick={() => app.selectStoryTab('chapters')}><ScrollText size={15} aria-hidden="true" /> Chapters</button>
	</div>
</aside>

<style>
	.journal { flex: none; width: clamp(268px, 21vw, 324px); height: 100%; padding: 18px; overflow-y: auto; background: linear-gradient(170deg, var(--bg-secondary), var(--well)); border-left: 1px solid var(--border-secondary); }
	.place { position: relative; display: flex; align-items: end; height: clamp(145px, 19vh, 214px); overflow: hidden; border: 1px solid var(--story-rule); border-radius: 13px; }
	.place img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 78% center; }
	.place-copy { position: relative; padding: 32px 14px 13px; width: 100%; background: linear-gradient(transparent, color-mix(in srgb, var(--cover-ink) 85%, transparent) 60%, var(--cover-ink)); }
	.scene-tag, .place-copy button, h2, .member, .jump, .budget span, .journal-tools, .journal-tools button { display: flex; align-items: center; gap: 9px; }
	.scene-tag { gap: 6px; color: var(--cover-gold); font-size: var(--fs-12); font-weight: var(--weight-medium); }
	.place-copy button { text-align: left; margin-top: 5px; width: 100%; color: var(--cover-title); font: 600 25px/1.1 var(--font-display); }
	.place-copy button span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.place-copy button :global(svg) { flex-shrink: 0; }
	.journal-clock { margin-top: 6px; }
	.journal-clock :global(.clock-chip) { position: static; max-width: none; align-items: stretch; }
	.journal-clock :global(.clock-summary) { justify-content: start; padding: 0 8px; background: transparent; box-shadow: none; }
	.journal-clock :global(.clock-caret) { margin-left: auto; }
	.journal-clock :global(.clock-date + .clock-place), .journal-clock :global(.clock-time + .clock-place) { display: none; }
	.journal-clock :global(.clock-panel) { width: 100%; }
	section { padding: 17px 0; border-top: 1px solid var(--story-rule); margin-top: 8px; }
	h2 { font: 600 22px/1.2 var(--font-display); color: var(--text-primary); margin: 0 4px 12px; }
	h2 :global(svg) { color: var(--text-accent); }
	h2 span { margin-left: auto; color: var(--text-muted); font: var(--fs-13)/1 var(--font-ui); }
	.member { width: 100%; padding: 7px 5px; border-radius: var(--r-md); text-align: left; gap: 12px; }
	.member:hover, .more:hover, .budget:hover, .journal-tools button:hover { background: var(--tint-1); }
	.member > :global(svg) { color: var(--text-muted); margin-left: auto; flex-shrink: 0; }
	.face { flex-shrink: 0; display: flex; border-radius: 50%; box-shadow: 0 0 0 1px var(--accent-line); }
	.name { min-width: 0; }
	.name strong, small { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.name strong { font-size: var(--fs-14); font-weight: var(--weight-medium); }
	small { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.65; }
	.more { color: var(--text-accent); padding: 5px; font-size: var(--fs-13); }
	.budget { display: block; width: 100%; text-align: left; background: var(--tint-1); padding: 12px 14px; border-radius: var(--r-md); border: 1px solid var(--border-secondary); }
	.budget:hover { border-color: var(--accent-line); }
	.budget span { font-size: var(--fs-13); color: var(--jade); justify-content: space-between; margin-bottom: 4px; }
	.jump, .journal-tools button { border-radius: var(--r-md); font-size: var(--fs-13); min-height: 40px; justify-content: center; }
	.jump { width: 100%; margin-top: 9px; color: var(--text-accent); background: var(--accent-soft); border: 1px solid var(--story-rule); }
	.jump:hover { border-color: var(--text-accent); }
	.journal-tools { padding-top: 10px; border-top: 1px solid var(--border-secondary); }
	.journal-tools button { flex: 1; color: var(--text-muted); }
</style>
