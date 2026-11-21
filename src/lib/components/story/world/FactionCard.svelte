<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Coins, Crown, MapPin, Ship, Swords } from 'lucide-svelte';
	import type { FactionHoldings } from '$lib/contracts/factionHoldings';
	import { Avatar, Meter, Pill } from '$lib/components/ui';
	import type { IconComponent } from '$lib/components/ui';
	import FactionEmblem from './FactionEmblem.svelte';
	import StandingBar from './StandingBar.svelte';
	import { legacyScoreTiles, pressureLabel, progressPercent, statusLabel, statusTone, strengthTiles, type FactionPerson, type StrengthTileKey } from './factionDisplay';

	/**
	 * One faction in the World panel, shared by the Player and GM views. It reads no store: the caller decides what
	 * the viewer may see and passes only that. Every part is optional and leaves no trace when it is missing.
	 * GM-only material goes through `showNotes` (holding notes) and the `gm` snippet.
	 */
	type Props = {
		name: string;
		status?: string | null;
		disposition?: string | null;
		/** Shown only while the faction has no goal to show. */
		description?: string | null;
		leader?: string | null;
		territory?: readonly string[];
		holdings?: FactionHoldings | null;
		/** Older 0-100 scores of a browser-only faction; used only without counted holdings. */
		resources?: object | null;
		/** GM only: the note recorded on each counted holding. */
		showNotes?: boolean;
		/** -100 to 100. */
		standing?: number | null;
		/** `progress` is 0-100; leave it out to show the goal text alone. */
		goal?: { text: string; progress?: number | null } | null;
		/** `progress` is 0-100. */
		project?: { text: string; progress?: number | null } | null;
		/** 0 to 100. */
		pressure?: number | null;
		/** Known members, already resolved and filtered for the viewer. */
		people?: readonly FactionPerson[];
		move?: { action: string; motivation?: string | null } | null;
		actions?: Snippet;
		gm?: Snippet;
	};

	let {
		name, status = null, disposition = null, description = null, leader = null, territory = [], holdings = null, resources = null,
		showNotes = false, standing = null, goal = null, project = null, pressure = null, people = [], move = null, actions, gm,
	}: Props = $props();

	const PEOPLE_SHOWN = 5;
	const TERRITORY_SHOWN = 4;
	const TILE_ICONS: Record<StrengthTileKey, IconComponent> = { soldiers: Swords, ships: Ship, gold: Coins, influence: Crown };

	const text = (value: string | null | undefined) => typeof value === 'string' ? value.trim() : '';
	const finite = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);

	// "Unknown" and "Neutral" are the defaults for a faction nobody has judged yet; a pill for them is noise.
	const statusText = $derived(text(status).toLowerCase() === 'unknown' ? '' : statusLabel(status));
	const dispositionText = $derived(text(disposition).toLowerCase() === 'neutral' ? '' : statusLabel(disposition));
	/** Below this the faction is quiet, which is the normal state and not worth a meter. */
	const PRESSURE_SHOWN_FROM = 15;
	const leaderName = $derived(text(leader));
	const places = $derived(territory.map(place => text(place)).filter(Boolean));
	const tiles = $derived(strengthTiles(holdings));
	const scores = $derived(legacyScoreTiles(holdings, resources));
	const goalText = $derived(text(goal?.text));
	const goalPercent = $derived(goalText ? progressPercent(goal?.progress) : null);
	const projectText = $derived(text(project?.text));
	const projectPercent = $derived(projectText ? progressPercent(project?.progress) : null);
	const about = $derived(goalText ? '' : text(description));
	const members = $derived(people.filter(person => text(person.name)));
	const moveText = $derived(text(move?.action));
</script>

<article class="faction-card" aria-label={name}>
	<header class="head">
		<FactionEmblem {name} />
		<div class="head-text">
			<h4 class="name">{name}</h4>
			{#if statusText || dispositionText}
				<p class="pills">
					{#if statusText}<Pill tone={statusTone(status)}>{statusText}</Pill>{/if}
					{#if dispositionText && dispositionText !== statusText}<Pill>{dispositionText}</Pill>{/if}
				</p>
			{/if}
		</div>
		{#if actions}<div class="head-actions">{@render actions()}</div>{/if}
	</header>

	{#if leaderName || places.length}
		<ul class="meta">
			{#if leaderName}<li><Crown size={14} aria-hidden="true" /><span><span class="meta-label">Led by</span> {leaderName}</span></li>{/if}
			{#if places.length}
				<li>
					<MapPin size={14} aria-hidden="true" />
					<span><span class="meta-label">Holds</span> {places.slice(0, TERRITORY_SHOWN).join(', ')}{#if places.length > TERRITORY_SHOWN}<span class="meta-label">, +{places.length - TERRITORY_SHOWN} more</span>{/if}</span>
				</li>
			{/if}
		</ul>
	{/if}

	{#if about}<p class="body-text about">{about}</p>{/if}

	{#if tiles.length}
		<section class="block">
			<h5 class="label">Strength</h5>
			<dl class="tiles">
				{#each tiles as tile (tile.key)}
					{@const Icon = TILE_ICONS[tile.key]}
					<div class="tile">
						<dt><Icon size={14} aria-hidden="true" />{tile.label}</dt>
						<dd class="tile-value">{tile.value}</dd>
						{#if tile.unit}<dd class="tile-note">{tile.unit}</dd>{/if}
						{#if showNotes && tile.note}<dd class="tile-note">{tile.note}</dd>{/if}
					</div>
				{/each}
			</dl>
		</section>
	{:else if scores.length}
		<section class="block">
			<h5 class="label">Strength, older 0 to 100 scores</h5>
			<dl class="tiles tiles--scores">
				{#each scores as score (score.key)}
					<div class="tile"><dt>{score.label}</dt><dd class="tile-value">{score.value}</dd></div>
				{/each}
			</dl>
		</section>
	{/if}

	{#if finite(standing) && Math.round(standing) !== 0}<StandingBar label="Standing with the player" value={standing} />{/if}

	{#if goalText}
		<section class="block">
			<h5 class="label">Top goal</h5>
			<p class="body-text">{goalText}</p>
			{#if goalPercent !== null}<div><Meter compact label="Goal progress" value={goalPercent} max={100} tone="accent" /></div>{/if}
		</section>
	{/if}

	{#if projectText}
		<section class="block">
			<h5 class="label">Current project</h5>
			<p class="body-text">{projectText}</p>
			{#if projectPercent !== null}<div><Meter compact label="Project progress" value={projectPercent} max={100} tone="accent" /></div>{/if}
		</section>
	{/if}

	{#if finite(pressure) && pressure >= PRESSURE_SHOWN_FROM}
		<div class="pressure">
			<Meter compact label="World pressure" value={pressure} max={100} tone="accent" />
			<span class="pressure-word">{pressureLabel(pressure)}</span>
		</div>
	{/if}

	{#if members.length}
		<section class="block">
			<h5 class="label">People</h5>
			<ul class="people">
				{#each members.slice(0, PEOPLE_SHOWN) as person (person.id)}
					<li class="person"><span class="person-face" aria-hidden="true"><Avatar name={person.name} src={person.portrait} size={24} /></span><span class="person-name">{person.name}</span></li>
				{/each}
				{#if members.length > PEOPLE_SHOWN}<li class="person person--more">+{members.length - PEOPLE_SHOWN} more</li>{/if}
			</ul>
		</section>
	{/if}

	{#if moveText}
		<section class="move">
			<h5 class="label">Latest move</h5>
			<p class="body-text">{moveText}</p>
			{#if text(move?.motivation)}<p class="why">Why: {text(move?.motivation)}</p>{/if}
		</section>
	{/if}

	{#if gm}<div class="gm">{@render gm()}</div>{/if}
</article>

<style>
	.faction-card { display: grid; gap: var(--space-4); min-width: 0; padding: var(--space-4); border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--tint-1); }

	.head { display: flex; align-items: flex-start; gap: var(--space-3); min-width: 0; }
	.head-text { display: grid; flex: 1 1 auto; align-content: center; gap: 6px; min-width: 0; min-height: 40px; }
	.name { color: var(--text-primary); font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-display); overflow-wrap: anywhere; }
	.pills { display: flex; flex-wrap: wrap; gap: 6px; }
	.head-actions { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-1); }

	.meta { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-4); min-width: 0; color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.meta li { display: flex; align-items: flex-start; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
	.meta li :global(svg) { flex-shrink: 0; margin-top: 3px; color: var(--text-accent); }
	.meta-label { color: var(--text-muted); }

	.block { display: grid; gap: var(--space-2); min-width: 0; }
	.label { color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.body-text { color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.55; white-space: pre-line; overflow-wrap: anywhere; }
	.about { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; }

	.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: var(--space-2); }
	.tiles--scores { grid-template-columns: repeat(auto-fit, minmax(5.5rem, 1fr)); }
	.tile { display: grid; align-content: start; gap: 2px; min-width: 0; padding: var(--space-2) var(--space-3); border-radius: var(--r-md); background: var(--bg-secondary); }
	.tile dt { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.tile dt :global(svg) { flex-shrink: 0; color: var(--text-accent); }
	.tile-value { color: var(--text-primary); font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-display); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	.tile-note { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); overflow-wrap: anywhere; }

	.pressure { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); min-width: 0; }
	.pressure-word { color: var(--text-secondary); font-size: var(--fs-13); }

	.people { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
	.person { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 32px; padding: 4px 10px 4px 4px; border-radius: var(--r-full); background: var(--tint-2); color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-tight); }
	.person-face { display: inline-flex; flex-shrink: 0; }
	.person-name { min-width: 0; overflow-wrap: anywhere; }
	.person--more { padding-left: 10px; background: transparent; color: var(--text-muted); }

	.move { display: grid; gap: 2px; min-width: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); }
	.why { color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }

	.gm { display: grid; gap: var(--space-3); min-width: 0; padding-top: var(--space-3); border-top: 1px solid var(--border-secondary); }
</style>
