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
		<span class="story-accent" aria-hidden="true"></span>
		<span class="story-head">
			<span class="story-title">{story.title}</span>
			{#if story.genre || syncLabel}
				<span class="story-badges">
					{#if story.genre}<Pill tone="accent">{story.genre}</Pill>{/if}
					{#if syncLabel}<Pill tone={story.syncStatus === 'conflict' ? 'warning' : 'neutral'}>{syncLabel}</Pill>{/if}
				</span>
			{/if}
		</span>
		{#if story.description}<span class="story-description">{story.description}</span>{/if}
		<span class="story-footer">
			<span class="ui-meta story-meta">
				<span>{updatedLabel(story.updatedAt)}</span>
			</span>
			{#if showShelf && shelfName}<span class="story-shelf"><Pill>{shelfName}</Pill></span>{/if}
		</span>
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
	.story-open { position: relative; display: flex; flex-direction: column; gap: var(--space-3); width: 100%; height: 100%; min-height: 10.5rem; padding: var(--space-5); padding-right: calc(var(--space-5) + 32px); overflow: hidden; }
	.story-accent { position: absolute; top: 0; left: 0; right: 0; height: 2px; background: var(--accent-line); opacity: 0; transition: opacity var(--dur-2) var(--ease-out); }
	.story-open:hover .story-accent, .story-open:focus-visible .story-accent { opacity: 1; }
	.story-head { display: grid; gap: var(--space-2); min-width: 0; }
	.story-title { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.story-badges { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
	.story-description { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.story-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); margin-top: auto; padding-top: var(--space-2); border-top: var(--border-w) solid var(--border-secondary); }
	.story-meta { min-width: 0; }
	.story-shelf { display: inline-flex; max-width: 100%; }
	.story-menu { position: absolute; top: var(--space-3); right: var(--space-3); }
	@media (max-width: 639px) {
		.story-open { min-height: 0; padding: var(--space-4); padding-right: calc(var(--space-4) + 40px); }
	}

	.story-open { border-radius: 14px; border: 1px solid var(--border-secondary); background: linear-gradient(140deg, var(--bg-secondary) 50%, var(--well)); }
	.story-title { font: 600 25px/1.18 var(--font-display); }
	.story-accent { background: linear-gradient(180deg, transparent, var(--text-accent), transparent); }
	.story-open:hover { border-color: var(--story-rule); }
</style>
