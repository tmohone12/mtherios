<script lang="ts">
	import { CalendarClock, MapPin, ChevronDown } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { runBackendWorldChronicle } from '$lib/services/backendMemory';
	import type { WorldChronicleSpan } from '$lib/contracts/worldChronicle';
	import { describeChronicleOutcome } from './worldChronicleView';

	interface Props {
		/** The world clock's label: one time for every character and scene. */
		time: string | null;
		location: string | null;
	}

	let { time, location }: Props = $props();

	const serverStoryId = $derived(story.currentStory?.serverStoryId?.trim() || null);
	const spans: Array<{ span: WorldChronicleSpan; label: string }> = [
		{ span: 'day', label: '1 day' },
		{ span: 'week', label: '1 week' },
		{ span: 'season', label: '1 season' },
	];
	let open = $state(false);
	let advancing = $state<WorldChronicleSpan | null>(null);
	let notice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);

	/** "12:40 | Day 59, Seventh Moon, 298 AC" reads as date then time in the collapsed chip. */
	const parts = $derived.by(() => {
		const label = time?.trim() ?? '';
		const segments = label.split('|').map(part => part.trim()).filter(Boolean);
		const clock = segments.find(part => /^\d{1,2}:\d{2}\b/.test(part)) ?? null;
		// The clock label's "Day " prefix stays only for a bare day count ("Day 3").
		const date = segments.filter(part => part !== clock).join(' · ').replace(/^Day\s+(?!\d+$)/i, '') || null;
		return { date, clock };
	});

	/**
	 * Advancing time runs the World Chronicle for the span: the clock moves, off-screen happenings are
	 * written, and the next turn opens after the gap. Every system reads that one clock.
	 */
	async function advance(span: WorldChronicleSpan) {
		const storyId = serverStoryId;
		if (!storyId || advancing) return;
		advancing = span;
		notice = null;
		try {
			const outcome = await runBackendWorldChronicle(storyId, { span });
			if (serverStoryId !== storyId) return;
			notice = describeChronicleOutcome(outcome);
			await story.refreshCampaignProjection();
		} catch (error) {
			if (serverStoryId === storyId) notice = { tone: 'error', text: error instanceof Error ? error.message : String(error) };
		} finally {
			advancing = null;
		}
	}
</script>

{#if time || location}
	<div class="clock-chip" class:is-open={open}>
		<button type="button" class="clock-summary" aria-expanded={open} aria-controls="world-clock-panel" onclick={() => { open = !open; }}>
			<CalendarClock size={14} aria-hidden="true" />
			<span class="clock-text">
				{#if parts.date}<span class="clock-date">{parts.date}</span>{/if}
				{#if parts.clock}<span class="clock-time">{parts.clock}</span>{/if}
				{#if location}<span class="clock-place">{location}</span>{/if}
			</span>
			<ChevronDown size={14} aria-hidden="true" class="clock-caret" />
			<span class="sr-only">World time and place. {open ? 'Hide' : 'Show'} time controls</span>
		</button>
		{#if open}
			<div id="world-clock-panel" class="clock-panel">
				<p class="clock-line"><CalendarClock size={14} aria-hidden="true" /><span>{time ?? 'No world time yet'}</span></p>
				{#if location}<p class="clock-line"><MapPin size={14} aria-hidden="true" /><span>{location}</span></p>{/if}
				{#if serverStoryId}
					<p class="clock-hint">One clock runs the whole story. Advancing it moves the world on: events elsewhere happen, and your next turn opens after the gap.</p>
					<div class="clock-actions">
						{#each spans as option (option.span)}
							<button type="button" class="clock-advance" disabled={advancing !== null} onclick={() => advance(option.span)}>
								{advancing === option.span ? 'Advancing…' : `+ ${option.label}`}<span class="sr-only"> of world time</span>
							</button>
						{/each}
					</div>
					{#if notice}<p class="clock-notice" class:is-error={notice.tone === 'error'} role="status">{notice.text}</p>{/if}
					<button type="button" class="clock-link" onclick={() => { open = false; storyUi.openWorld('player', 'scene'); }}>Open the World scene</button>
				{/if}
			</div>
		{/if}
	</div>
{/if}

<style>
	.clock-chip { position: absolute; top: var(--space-2); right: var(--gutter); z-index: var(--z-sticky); display: flex; flex-direction: column; align-items: flex-end; max-width: min(360px, calc(100% - 2 * var(--gutter))); }
	.clock-summary { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: var(--control-h); padding: 0 12px; border-radius: var(--r-full); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-tight) var(--font-ui); transition: color var(--dur-1) var(--ease-out); }
	.clock-summary:hover, .is-open .clock-summary { color: var(--text-primary); }
	.clock-text { display: flex; align-items: baseline; min-width: 0; overflow: hidden; white-space: nowrap; }
	.clock-date, .clock-place { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.clock-place { flex: 0 1000 auto; color: var(--text-muted); }
	.clock-time { flex-shrink: 0; color: var(--text-accent); }
	.clock-date + .clock-time::before, .clock-text > span + .clock-place::before { content: '\00B7'; padding: 0 6px; color: var(--text-muted); }
	.is-open :global(.clock-caret) { transform: rotate(180deg); }
	.clock-panel { display: flex; flex-direction: column; gap: var(--space-2); width: min(320px, calc(100vw - 2 * var(--gutter))); margin-top: var(--space-2); padding: var(--space-3); border-radius: var(--r-md); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-primary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.clock-line { display: flex; align-items: flex-start; gap: var(--space-2); }
	.clock-line :global(svg) { flex-shrink: 0; margin-top: 3px; color: var(--text-muted); }
	.clock-hint { color: var(--text-muted); font-size: var(--fs-12); }
	.clock-actions { display: flex; gap: var(--space-2); }
	.clock-advance { flex: 1 1 0; min-height: var(--control-h); border-radius: var(--r-sm); background: var(--bg-tertiary); color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); transition: background-color var(--dur-1) var(--ease-out); }
	.clock-advance:hover:not(:disabled) { background: var(--bg-secondary); }
	.clock-advance:disabled { color: var(--text-muted); cursor: progress; }
	.clock-notice { color: var(--text-secondary); font-size: var(--fs-12); }
	.clock-notice.is-error { color: var(--danger); }
	.clock-link { align-self: flex-start; border-radius: var(--r-sm); color: var(--text-accent); font: var(--weight-medium) var(--fs-12) / var(--lh-tight) var(--font-ui); }
	.clock-link:hover { text-decoration: underline; }
</style>
