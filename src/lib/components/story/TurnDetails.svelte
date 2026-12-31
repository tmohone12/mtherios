<script lang="ts">
	import { AlertTriangle, Check } from 'lucide-svelte';
	import type { GmTurnReceipt, TurnContextReceipt } from '$lib/contracts/memory';
	import type { BackendAgentRun } from '$lib/services/backendAgentRuns';
	import { Disclosure } from '$lib/components/ui';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import { playerProblemLine } from '$lib/utils/playerProblem';
	import ContextSelection from './ContextSelection.svelte';
	import RunActivity from './RunActivity.svelte';

	type Props = {
		receipt: GmTurnReceipt;
		contextReceipt?: TurnContextReceipt | null;
		/** The run that wrote this passage; set only on the newest narration. */
		run?: BackendAgentRun | null;
		projectId?: string;
		/** The server story id (serverStoryId), which source links need. */
		gameId?: string;
		open?: boolean;
		/** Element id, so a Turn details request can scroll here. */
		id: string;
	};

	let { receipt, contextReceipt = null, run = null, projectId, gameId, open = $bindable(false), id }: Props = $props();

	const changeCount = $derived(receipt.changes.statePatches + receipt.changes.events + receipt.changes.memoryNodes);
	const stateFailed = $derived(receipt.stateExtractionStatus === 'failed');

	function compactTokens(value: number): string {
		if (value < 1_000) return String(value);
		return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
	}

	function tokenLabel(value: number | null): string {
		return value === null ? 'context sized' : `${compactTokens(value)} tokens`;
	}

	function stateExtractionLabel(value: GmTurnReceipt): string {
		if (value.stateExtractionStatus === 'failed') return 'State update failed; narration kept';
		if (value.stateExtractionStatus === 'running') return 'State update running';
		if (value.stateExtractionStatus === 'queued') return 'State update queued';
		if (value.stateExtractionStatus === 'succeeded') return 'State checked';
		return value.stateExtractionMode === 'none' ? 'No durable update needed' : 'State update skipped';
	}
</script>

<!-- Always visible as one quiet line, so "what reached the narrator" stays discoverable. -->
<div class="turn-details" {id}>
	<Disclosure quiet bind:open>
		{#snippet summary()}
			<span class="ui-meta turn-details-summary">
				<span>Turn details</span>
				<span>{receipt.tools.length} {receipt.tools.length === 1 ? 'tool' : 'tools'}</span>
				<span>{changeCount} {changeCount === 1 ? 'change' : 'changes'}</span>
				{#if runnerDesk.toolsVisible && receipt.context.totalTokens !== null}<span>{compactTokens(receipt.context.totalTokens)}<span class="sr-only"> tokens</span></span>{/if}
				{#if stateFailed}<span class="is-warning">State update failed</span>{/if}
			</span>
		{/snippet}
		<div class="turn-details-body">
			<div class="turn-details-grid">
				<section>
					<h3 class="turn-details-label">Explored</h3>
					{#if receipt.tools.length}
						<ul class="turn-details-list">
							{#each receipt.tools as tool, index (index)}
								<li class="tool-line" title={tool.failureReason ?? tool.omissionReason ?? undefined}>
									{#if tool.ok}<Check size={14} class="tool-icon is-success" aria-hidden="true" />{:else}<AlertTriangle size={14} class="tool-icon is-warning" aria-hidden="true" />{/if}
									<span><span class="sr-only">{tool.ok ? 'Succeeded: ' : 'Did not succeed: '}</span>{tool.label}</span>
								</li>
							{/each}
						</ul>
					{:else}<p class="is-muted">Prepared scene context was enough.</p>{/if}
				</section>
				<section>
					<h3 class="turn-details-label">Context</h3>
					<p>{receipt.context.recentEntries} recent · {receipt.context.memoryNodes} memories · {receipt.context.wikiChunks} lore · {receipt.context.timelineEvents} timeline</p>
					{#if runnerDesk.toolsVisible}
						<p class="is-muted">{tokenLabel(receipt.context.totalTokens)} · {receipt.context.truncated ? 'budget trimmed' : 'full selection'}</p>
					{:else if receipt.context.truncated}
						<p class="is-muted">Some older notes were left out so the narrator could stay with this scene.</p>
					{/if}
				</section>
				<section>
					<h3 class="turn-details-label">Canon</h3>
					<p>{receipt.changes.statePatches} patches · {receipt.changes.events} events · {receipt.changes.memoryNodes} memories</p>
					<p class={stateFailed ? 'is-warning' : 'is-muted'}>{stateExtractionLabel(receipt)}{receipt.warningCount ? ` · ${receipt.warningCount} notices` : ''}</p>
					{#if stateFailed && receipt.stateExtractionError}<p class="is-muted line-clamp-3">{playerProblemLine(receipt.stateExtractionError)}</p>{/if}
					{#if receipt.floor?.status === 'decided'}
						{@const floor = receipt.floor}
						{@const nameOf = (actorId: string) => floor.actors.find(actor => actor.id === actorId)?.name ?? actorId}
						<p>Floor{floor.mode === 'shadow' ? ' (recorded only)' : ''}: {floor.actors.filter(actor => actor.role === 'answer' || actor.role === 'speak').map(actor => `${actor.name} ${actor.role === 'answer' ? 'answers' : 'may speak'}`).join(' · ') || 'no one needed to speak'}</p>
						{#if floor.adherence?.unexpected.length || floor.adherence?.missing.length}
							<p class="is-warning">{[...(floor.adherence?.unexpected ?? []).map(actorId => `${nameOf(actorId)} spoke unprompted`), ...(floor.adherence?.missing ?? []).map(actorId => `${nameOf(actorId)} did not answer`)].join(' · ')}</p>
						{/if}
					{:else if receipt.floor && receipt.floor.status !== 'abstained'}
						<p class="is-muted">Floor {receipt.floor.status.replace('_', ' ')}{receipt.floor.reason ? `: ${receipt.floor.reason}` : ''}</p>
					{/if}
					{#if receipt.effects.length}
						<ul class="turn-details-list">
							{#each receipt.effects as effect, index (index)}
								<li class={effect.status === 'applied' ? '' : effect.status === 'rejected' || effect.status === 'unresolved' ? 'is-warning' : 'is-muted'}>{effect.summary}</li>
							{/each}
						</ul>
					{/if}
				</section>
			</div>
			{#if contextReceipt?.selection}<ContextSelection selection={contextReceipt.selection} {projectId} {gameId} />{/if}
			{#if run}
				<section class="turn-details-run">
					<h3 class="turn-details-label">Run activity</h3>
					<RunActivity {run} />
				</section>
			{/if}
		</div>
	</Disclosure>
</div>

<style>
	.turn-details { flex: 1 1 auto; min-width: 0; }
	.turn-details-summary { gap: 0; }
	.turn-details-summary .is-warning { color: var(--warning); }
	.turn-details-body { display: grid; gap: var(--space-4); padding-top: var(--space-2); color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.turn-details-grid { display: grid; gap: var(--space-4); }
	.turn-details-body p { margin: 0; overflow-wrap: anywhere; }
	.turn-details-body section { display: grid; align-content: start; gap: 2px; min-width: 0; }
	.turn-details-label { margin: 0 0 var(--space-1); color: var(--text-primary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); letter-spacing: 0; }
	.turn-details-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
	.tool-line { display: flex; align-items: flex-start; gap: 6px; }
	.tool-line :global(.tool-icon) { flex-shrink: 0; margin-top: 2px; }
	.turn-details-body :global(.is-success) { color: var(--success); }
	.turn-details-body .is-warning, .turn-details-body :global(.tool-icon.is-warning) { color: var(--warning); }
	.turn-details-body .is-muted { color: var(--text-muted); }
	.turn-details-run { padding-top: var(--space-1); }
	@media (min-width: 640px) { .turn-details-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
</style>
