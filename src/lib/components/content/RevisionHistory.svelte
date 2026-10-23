<script module lang="ts">
	export type HistoryRevision = {
		revision: number;
		/** ISO time or a preformatted string. */
		at?: string | null;
		/** The recorded reason, such as 'write' or 'restore'. */
		summary?: string;
		/** A short extra line, such as 'Type revision 3' or 'gm / author'. */
		meta?: string;
		snapshot?: unknown;
	};
	export type HistoryDiffRow = { field: string; current: unknown; restored: unknown };
	export type HistoryReview = {
		revision: number;
		title?: string;
		summary?: string;
		diff: HistoryDiffRow[];
		conflicts: string[];
		compatible: boolean;
	};

	/** Strings as-is, null/undefined as an em dash, everything else as indented JSON. */
	export function historyValue(value: unknown): string {
		if (value === undefined || value === null) return '—';
		if (typeof value === 'string') return value;
		try {
			return JSON.stringify(value, null, 2) ?? String(value);
		} catch {
			return String(value);
		}
	}

	export function historyTime(value: string | null | undefined): string {
		if (!value) return '';
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
	}
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import { tick } from 'svelte';
	import { History } from 'lucide-svelte';
	import { Button, CodeBlock, Disclosure, EmptyState, Notice, Sheet } from '$lib/components/ui';

	type Props = {
		open: boolean;
		onClose: () => void;
		title: string;
		subtitle?: string;
		revisions: HistoryRevision[];
		/** A revision to show expanded, such as the one a ?source= link names. */
		selected?: number | null;
		review?: HistoryReview | null;
		busy?: boolean;
		/** True while the editor has unsaved changes: previews and restores wait. */
		locked?: boolean;
		lockedReason?: string;
		hasMore?: boolean;
		onloadmore?: () => void;
		/** Extra restore choices above the list, such as 'Fill missing defaults when restoring'. */
		restoreOptions?: Snippet;
		message?: string;
		onselect: (revision: number) => void;
		onrestore: () => void;
		oncancelreview: () => void;
	};

	let {
		open,
		onClose,
		title,
		subtitle,
		revisions,
		selected = null,
		review = null,
		busy = false,
		locked = false,
		lockedReason = 'Save or discard your edits before restoring a revision.',
		hasMore = false,
		onloadmore,
		restoreOptions,
		message = '',
		onselect,
		onrestore,
		oncancelreview,
	}: Props = $props();

	let reviewEl: HTMLElement | null = $state(null);
	let shownReview = 0;

	// Move to the review when a new one arrives, since the request came from a row further down.
	$effect(() => {
		const revision = review?.revision ?? 0;
		if (!revision || revision === shownReview) {
			if (!revision) shownReview = 0;
			return;
		}
		shownReview = revision;
		void tick().then(() => {
			reviewEl?.scrollIntoView({ block: 'start' });
			reviewEl?.focus({ preventScroll: true });
		});
	});
</script>

<Sheet {open} {onClose} {title} subtitle={subtitle ?? 'Restoring creates a new revision. Earlier history is kept.'} size="lg" beforeClose={() => !busy}>
	<div class="history">
		{#if locked}<Notice tone="warning">{lockedReason}</Notice>{/if}
		{#if message}<Notice tone="danger">{message}</Notice>{/if}

		{#if review}
			<section class="review" aria-label="Restore review" tabindex="-1" bind:this={reviewEl}>
				<h3 class="review-title">{review.title ?? `Restore revision ${review.revision}?`}</h3>
				{#if review.summary}<p class="ui-hint">{review.summary}</p>{/if}
				{#if review.diff.length}
					<ul class="diff">
						{#each review.diff as row, index (`${index}:${row.field}`)}
							<li class="diff-row">
								<p class="ui-label">{row.field}</p>
								<div class="diff-values">
									<div><p class="ui-hint">Current</p><pre class="ui-code">{historyValue(row.current)}</pre></div>
									<div><p class="ui-hint">Restored</p><pre class="ui-code">{historyValue(row.restored)}</pre></div>
								</div>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="ui-hint">No field changes.</p>
				{/if}
				{#if review.conflicts.length}
					<Notice tone="danger" title="This revision cannot be restored">
						<ul class="conflicts">{#each review.conflicts as conflict, index (index)}<li>{conflict}</li>{/each}</ul>
					</Notice>
				{/if}
			</section>
		{/if}

		{#if restoreOptions}<div class="options">{@render restoreOptions()}</div>{/if}

		{#if revisions.length}
			<ol class="revisions">
				{#each revisions as entry}
					<li>
						<Disclosure summary={`Revision ${entry.revision}${entry.summary ? ` · ${entry.summary}` : ''}`} meta={historyTime(entry.at)} open={entry.revision === selected}>
							<div class="revision-body">
								{#if entry.meta}<p class="ui-hint">{entry.meta}</p>{/if}
								<div class="revision-actions">
									<Button size="sm" variant={review?.revision === entry.revision ? 'secondary' : 'ghost'} disabled={busy || locked} onclick={() => onselect(entry.revision)}>Preview restore of revision {entry.revision}</Button>
								</div>
								{#if entry.snapshot !== undefined}<CodeBlock value={entry.snapshot} label="Snapshot" />{/if}
							</div>
						</Disclosure>
					</li>
				{/each}
			</ol>
			{#if hasMore && onloadmore}<Button variant="ghost" size="sm" disabled={busy} onclick={onloadmore}>Older revisions</Button>{/if}
		{:else}
			<EmptyState compact icon={History} title={busy ? 'Loading revisions…' : 'No retained revisions yet.'} />
		{/if}
	</div>

	{#snippet footer()}
		{#if review}
			<Button variant="ghost" disabled={busy} onclick={oncancelreview}>Cancel</Button>
			<Button variant="primary" loading={busy} disabled={locked || !review.compatible} onclick={onrestore}>Restore as new revision</Button>
		{:else}
			<Button variant="ghost" onclick={onClose}>Close</Button>
		{/if}
	{/snippet}
</Sheet>

<style>
	.history { display: grid; gap: var(--space-4); min-width: 0; }
	.review { display: grid; gap: var(--space-3); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--tint-1); }
	.review:focus { outline: none; }
	.review:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
	.review-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.diff { display: grid; gap: var(--space-3); }
	.diff-row { display: grid; gap: 6px; min-width: 0; }
	.diff-values { display: grid; gap: var(--space-2); min-width: 0; }
	.diff-values > div { display: grid; gap: 4px; min-width: 0; }
	.diff-values .ui-code { max-height: 16rem; }
	.conflicts { display: grid; gap: 2px; padding-left: 1.1em; list-style: disc; }
	.options { min-width: 0; }
	.revisions { display: grid; gap: var(--space-2); }
	.revision-body { display: grid; gap: var(--space-2); padding-top: var(--space-1); }
	.revision-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	@media (min-width: 640px) {
		.diff-values { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
	}
</style>
