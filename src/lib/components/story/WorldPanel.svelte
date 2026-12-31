<script lang="ts">
	/**
	 * The World panel: one Sheet (right drawer on desktop, bottom sheet on phone) with an explicit
	 * Player | GM view switch, driven by storyUi. The Player body (WorldSheet) never imports GM material;
	 * the GM body (WorldDrawer) holds campaign facts, secrets, the Director, raw character text,
	 * creation, presence and diagnostics. storyUi.reset() returns the view to Player on load and story change.
	 */
	import type { StoryEntry } from '$lib/types';
	import type { DreaminaIllustration } from '$lib/contracts/dreamina';
	import { Lock } from 'lucide-svelte';
	import { Segmented, Sheet } from '$lib/components/ui';
	import { storyUi, type WorldView } from '$lib/stores/storyUi.svelte';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import WorldSheet from './WorldSheet.svelte';
	import WorldDrawer from './WorldDrawer.svelte';

	let { onClose, illustrations = [], onIllustrate }: {
		onClose?: () => void; illustrations?: DreaminaIllustration[]; onIllustrate?: (entry: StoryEntry) => void;
	} = $props();

	const viewOptions = [
		{ value: 'player', label: 'Player' },
		{ value: 'gm', label: 'GM view', icon: Lock, hint: 'Includes hidden plot information' },
	];

	function close() {
		storyUi.closeWorld();
		onClose?.();
	}
</script>

<Sheet open={storyUi.worldOpen} onClose={close} title="World" side="auto" size={runnerDesk.toolsVisible && storyUi.worldView === 'gm' ? 'xl' : 'lg'} class={runnerDesk.toolsVisible && storyUi.worldView === 'gm' ? 'gm-journal' : ''}>
	{#snippet headerActions()}
		{#if runnerDesk.toolsVisible}
			<Segmented label="World view" size="sm" options={viewOptions} bind:value={() => storyUi.worldView, (view) => { storyUi.worldView = view as WorldView; }} />
		{/if}
	{/snippet}
	{#if runnerDesk.toolsVisible && storyUi.worldView === 'gm'}
		<WorldDrawer {illustrations} {onIllustrate} open={storyUi.worldOpen} bind:tab={storyUi.worldTab.gm} focus={storyUi.worldFocus} />
	{:else}
		<WorldSheet bind:tab={storyUi.worldTab.player} />
	{/if}
</Sheet>

<style>
	:global(.sheet.sheet--right.gm-journal) { --sheet-w: 61rem; width: min(100%, var(--sheet-w)); }
	:global(.sheet.gm-journal .sheet-body) { background: var(--bg-primary); }
	:global(.sheet.sheet--bottom.gm-journal) { height: 94svh; max-height: 94svh; }
</style>
