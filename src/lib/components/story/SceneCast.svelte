<script lang="ts">
	/**
	 * "In this scene": the player and the characters present now, as small round portraits at the foot of the
	 * transcript. A character without a portrait shows initials in the same shape. Tapping one opens that
	 * character in the World panel's Player view. The strip is absent when nobody but the player is present.
	 *
	 * When someone present has no portrait, the strip ends with one "Add portrait" offer: the existing
	 * PortraitMenu (generate, upload, image URL) for that character. Nothing is generated without a tap on
	 * "Generate portrait" inside that menu, because generating costs money.
	 *
	 * Off entirely when the reader preference "Portraits in the story" (uiSettings.storyPortraits) is off.
	 *
	 * Player-facing: the cast comes from sceneCast(), which applies the World panel's player-visibility rule,
	 * so a hidden character contributes neither a name nor a face.
	 */
	import { onDestroy } from 'svelte';
	import { story } from '$lib/stores/story.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { Avatar } from '$lib/components/ui';
	import { entityVisibilityIndex } from './world/playerVisibility';
	import PortraitMenu from './world/PortraitMenu.svelte';
	import { castLongPress, portraitNudgeTarget, sceneCast, type CastMember } from './sceneCast';

	/** How long a press must last to show the name instead of opening the character. */
	const LONG_PRESS_MS = 450;
	/** How long the name stays after a long press ends. */
	const NAME_LINGER_MS = 1600;
	/** How long after a long press ends its closing click is still expected; after that the press is forgotten. */
	const CLICK_GRACE_MS = 350;

	const currentPlace = $derived(story.locations.find(location => location.current) ?? null);
	/** Settings > Interface > "Portraits in the story" turns the whole strip off. */
	const enabled = $derived(settings.uiSettings.storyPortraits !== false);
	const cast = $derived(enabled ? sceneCast(story.characters, entityVisibilityIndex(story.campaignProjection?.entities), currentPlace) : []);
	/** The one character "Add portrait" is offered for; the store record, because PortraitMenu saves through it. */
	const nudgeTargetId = $derived(portraitNudgeTarget(cast)?.id ?? null);
	const nudgeCharacter = $derived(nudgeTargetId ? story.characters.find(character => character.id === nudgeTargetId) ?? null : null);

	/** The member whose name shows beside the strip: hovered, focused or long-pressed. */
	let namedId = $state<string | null>(null);
	const named = $derived(cast.find(member => member.id === namedId) ?? null);
	let lingerTimer: ReturnType<typeof setTimeout> | undefined;
	/** The member under the finger, for the name a long press shows. */
	let pressed: CastMember | null = null;
	/** A long press shows the name; the click that ends it must not also open the World panel (castLongPress). */
	const press = castLongPress({ delayMs: LONG_PRESS_MS, graceMs: CLICK_GRACE_MS, onLongPress: () => { if (pressed) showName(pressed); } });

	function showName(member: CastMember) {
		clearTimeout(lingerTimer);
		namedId = member.id;
	}

	function hideName(member: CastMember) {
		if (namedId === member.id) namedId = null;
	}

	function pressStart(event: PointerEvent, member: CastMember) {
		pressed = member;
		press.start(event.pointerType);
	}

	/** The finger came up or slid off: after a long press the name lingers a moment. */
	function pressEnd(member: CastMember) {
		if (!press.release()) return;
		clearTimeout(lingerTimer);
		lingerTimer = setTimeout(() => hideName(member), NAME_LINGER_MS);
	}

	function open(event: MouseEvent, member: CastMember) {
		if (press.swallowsClick(event.detail)) return;
		namedId = null;
		if (member.isPlayer) storyUi.openWorld('player', 'character');
		else storyUi.openWorld('player', 'scene', { characterId: member.id });
	}

	onDestroy(() => {
		press.cancel();
		clearTimeout(lingerTimer);
	});
</script>

{#if cast.length}
	<section class="scene-cast" aria-label="In this scene">
		<ul class="cast-list ui-scroll-x">
			{#each cast as member (member.id)}
				<li>
					<button
						type="button"
						class="cast-member"
						aria-label={member.isPlayer ? `Open ${member.name}, your character` : `Open ${member.name}`}
						onclick={(event) => open(event, member)}
						onpointerdown={(event) => pressStart(event, member)}
						onpointerup={() => pressEnd(member)}
						onpointercancel={press.cancel}
						onpointerenter={(event) => { if (event.pointerType === 'mouse') showName(member); }}
						onpointerleave={(event) => { if (event.pointerType === 'mouse') hideName(member); else pressEnd(member); }}
						onfocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showName(member); }}
						onblur={() => { press.cancel(); hideName(member); }}
						oncontextmenu={(event) => { if (press.long) event.preventDefault(); }}
					>
						<Avatar name={member.name} src={member.portrait} size={32} />
					</button>
				</li>
			{/each}
		</ul>
		<!-- Sighted readers get the name here on hover, focus or a long press; assistive tech has it on each button. -->
		<span class="cast-name" aria-hidden="true">{named?.name ?? ''}</span>
		{#if nudgeCharacter}<div class="cast-nudge"><PortraitMenu character={nudgeCharacter} mode="add" /></div>{/if}
	</section>
{/if}

<style>
	/* One quiet row: the portraits, the name of the one under the pointer, and the portrait offer when there is one. */
	.scene-cast { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr) auto; align-items: center; column-gap: var(--space-2); min-width: 0; }
	/* The menu's own status, error and URL field open under its button and may be wider than it. */
	.cast-nudge { grid-column: 3; min-width: 0; max-width: min(16rem, 60vw); }
	.cast-list { display: flex; align-items: center; gap: var(--space-1); min-width: 0; margin: 0; padding: 0; list-style: none; }
	.cast-list li { display: flex; flex-shrink: 0; }
	.cast-member { display: grid; flex-shrink: 0; place-items: center; min-width: 32px; min-height: 32px; padding: 0; border-radius: var(--r-full); touch-action: manipulation; -webkit-touch-callout: none; user-select: none; transition: opacity var(--dur-1) var(--ease-out); }
	.cast-member:hover { opacity: 0.85; }
	.cast-member:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
	/* The button takes the press, so a long press shows the name rather than the image menu. */
	.cast-member :global(.avatar) { pointer-events: none; }
	.cast-name { min-width: 0; overflow: hidden; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); text-overflow: ellipsis; white-space: nowrap; }
	/* 44px targets around the 32px portraits; the negative margin keeps the row 32px tall in the transcript. */
	@media (max-width: 639px), (pointer: coarse) {
		.scene-cast { margin-block: calc((var(--tap) - 32px) / -2); }
		.cast-list { gap: 0; margin-inline-start: calc((var(--tap) - 32px) / -2); }
		.cast-member { min-width: var(--tap); min-height: var(--tap); }
	}
</style>
