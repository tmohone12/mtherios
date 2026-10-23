<script module lang="ts">
	/** 'today', 'yesterday', 'Oct 3' or 'Oct 3, 2024'. */
	export function formatStoryDate(ts: number): string {
		const date = new Date(ts);
		if (!Number.isFinite(date.getTime())) return 'on an unknown date';
		const now = new Date();
		if (date.toDateString() === now.toDateString()) return 'today';
		const yesterday = new Date(now);
		yesterday.setDate(now.getDate() - 1);
		if (date.toDateString() === yesterday.toDateString()) return 'yesterday';
		return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}) });
	}

	/** 'Updated today', 'Updated Oct 3'. */
	export function updatedLabel(ts: number): string {
		return `Updated ${formatStoryDate(ts)}`;
	}
</script>

<script lang="ts">
	/** One story tile: open on click; Export and Move to trash in its ⋯ menu. */
	import { Download, MoreHorizontal, Trash2 } from 'lucide-svelte';
	import { ConfirmMenuItem, IconButton, Menu, MenuItem, Pill } from '$lib/components/ui';
	import type { Story } from '$lib/types';

	type Props = {
		story: Story;
		shelfName?: string | null;
		/** Show the shelf as a pill (the All view). */
		showShelf?: boolean;
		onopen: () => void;
		onexport: () => void;
		/** Runs after the second, confirming press. */
		ontrash: () => void | Promise<void>;
	};

	let { story, shelfName = null, showShelf = false, onopen, onexport, ontrash }: Props = $props();

	const SYNC_LABELS: Record<string, string> = { 'local-only': 'Browser only', syncing: 'Syncing', conflict: 'Sync conflict', offline: 'Offline' };
	/** Synced is the normal state, so only the exceptions show. */
	const syncLabel = $derived(story.syncStatus && story.syncStatus !== 'synced' ? SYNC_LABELS[story.syncStatus] ?? story.syncStatus : '');
</script>

<article class="story-card">
	<!-- Phrasing content only inside the button; the aria-label names it. -->
	<button type="button" class="story-open ui-card ui-card--interactive" aria-label="Open {story.title}" onclick={onopen}>
		<span class="story-title">{story.title}</span>
		<span class="ui-meta story-meta">
			{#if story.genre}<span>{story.genre}</span>{/if}
			<span>{updatedLabel(story.updatedAt)}</span>
			{#if syncLabel}<span>{syncLabel}</span>{/if}
		</span>
		{#if story.description}<span class="story-description">{story.description}</span>{/if}
		{#if showShelf && shelfName}<span class="story-shelf"><Pill>{shelfName}</Pill></span>{/if}
	</button>
	<div class="story-menu">
		<Menu label="Actions for {story.title}">
			{#snippet trigger({ props })}
				<IconButton label="Actions for {story.title}" icon={MoreHorizontal} size="sm" {...props} />
			{/snippet}
			<MenuItem label="Export story file" icon={Download} onselect={onexport} />
			<ConfirmMenuItem label="Move to trash…" confirmLabel="Move to trash" icon={Trash2} onconfirm={ontrash} />
		</Menu>
	</div>
</article>

<style>
	.story-card { position: relative; min-width: 0; }
	.story-open { display: grid; align-content: start; gap: var(--space-2); width: 100%; height: 100%; min-height: 9.5rem; padding-right: calc(var(--space-4) + 32px); }
	.story-title { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.story-meta { min-width: 0; }
	.story-description { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.story-shelf { display: flex; margin-top: auto; padding-top: var(--space-1); }
	.story-menu { position: absolute; top: var(--space-2); right: var(--space-2); }
	@media (max-width: 639px) {
		.story-open { min-height: 0; padding-right: calc(var(--space-4) + 40px); }
	}
</style>
