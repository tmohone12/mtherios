<script lang="ts">
	/**
	 * A character's portrait. With an image it is a button that opens the full-size viewer; without one
	 * (or when the image fails to load) it is the plain initials avatar. The src is passed through as given,
	 * so data: URLs and /api/assets/... URLs both work.
	 */
	import { Avatar } from '$lib/components/ui';
	import PortraitViewer from './PortraitViewer.svelte';

	type Props = {
		name: string;
		src?: string | null;
		size: 24 | 32 | 40 | 56 | 72 | 96 | 128 | 160;
		shape?: 'circle' | 'portrait';
		subtitle?: string;
		onerror?: (event: Event) => void;
	};

	let { name, src = null, size, shape = 'portrait', subtitle, onerror }: Props = $props();

	let viewerOpen = $state(false);
	let failedSrc = $state<string | null>(null);
	const viewable = $derived(Boolean(src) && failedSrc !== src);

	function handleError(event: Event) {
		failedSrc = src;
		viewerOpen = false;
		onerror?.(event);
	}
</script>

{#if viewable && src}
	<button type="button" class="portrait-button portrait-button--{shape}" aria-label="View {name}'s portrait" onclick={() => viewerOpen = true}>
		<Avatar {name} {src} {size} {shape} onerror={handleError} />
	</button>
	<PortraitViewer bind:open={viewerOpen} {name} {src} {subtitle} />
{:else}
	<Avatar {name} src={null} {size} {shape} />
{/if}

<style>
	.portrait-button { display: inline-flex; flex-shrink: 0; padding: 0; border-radius: var(--r-md); cursor: zoom-in; transition: opacity var(--dur-1) var(--ease-out); }
	.portrait-button--circle { border-radius: var(--r-full); }
	.portrait-button:hover { opacity: 0.9; }
	.portrait-button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
</style>
