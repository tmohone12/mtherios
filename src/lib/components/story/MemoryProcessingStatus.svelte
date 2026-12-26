<script lang="ts">
	import { sendEngineCommand } from '$lib/services/serverStories';
	import { RefreshCw } from 'lucide-svelte';
	import { Button, IconButton, Notice, StatusDot } from '$lib/components/ui';
	let { storyId }: { storyId: string } = $props();
	const uid = $props.id();
	let counts = $state<{ complete: number; failed: number; waiting: number; running: number } | null>(null);
	let stages = $state<Record<string, { status: 'current' | 'updating' | 'attention' | 'unknown'; jobCount: number; completedCount: number; activeCount: number; failedCount: number; latestUpdatedAt: string | null }> | null>(null);
	let coverage = $state<{
		status: 'current' | 'updating' | 'attention';
		eligibleSources: number;
		completeSources: number;
		missingSources: number;
		failedSources: number;
		outdatedSources: number;
		waitingSources: number;
		runningSources: number;
		recentUnresolvedSources: number;
		lastContiguousPosition: number | null;
		oldestUnresolvedPosition: number | null;
		oldestUnresolvedReason: string | null;
	} | null>(null);
	let error = $state('');
	let providerCooldownMs = $state(0);
	let recoveryMessage = $state('');
	let recovering = $state(false);
	let loading = $state(false);
	let request = 0;

	// Clearing on story change keeps another story's status off screen without fetching automatically.
	$effect(() => {
		const id = storyId;
		if (!id) return;
		request += 1;
		counts = null;
		stages = null;
		coverage = null;
		providerCooldownMs = 0;
		recoveryMessage = '';
		error = '';
		loading = false;
	});

	async function load(): Promise<void> {
		const id = storyId;
		if (!id || loading) return;
		const requestId = ++request;
		loading = true;
		error = '';
		try {
			const response = await sendEngineCommand({ storyId: id, command: 'jobs.status', args: { limit: 1 } });
			if (requestId !== request) return;
			if (response.status !== 'succeeded') throw new Error('Memory processing status unavailable.');
			const stats = (response.result as Record<string, unknown> | undefined)?.stats as Record<string, unknown> | undefined;
			providerCooldownMs = typeof stats?.providerCooldownMs === 'number' ? stats.providerCooldownMs : 0;
			const value = stats?.memoryProcessing as Record<string, unknown> | undefined;
			if (!value || !['complete', 'failed', 'waiting', 'running'].every(key => typeof value[key] === 'number')) throw new Error('Memory processing status unavailable.');
			counts = { complete: value.complete as number, failed: value.failed as number, waiting: value.waiting as number, running: value.running as number };
			const stageValue = stats?.memoryStageFreshness as Record<string, unknown> | undefined;
			const parsedStages: Record<string, { status: 'current' | 'updating' | 'attention' | 'unknown'; jobCount: number; completedCount: number; activeCount: number; failedCount: number; latestUpdatedAt: string | null }> = {};
			for (const key of ['checkpoint', 'consolidation', 'optionalIndex']) {
				const stage = stageValue?.[key] as Record<string, unknown> | undefined;
				if (!stage || !['current', 'updating', 'attention', 'unknown'].includes(String(stage.status)) || !['jobCount', 'completedCount', 'activeCount', 'failedCount'].every(field => typeof stage[field] === 'number')) continue;
				parsedStages[key] = {
					status: stage.status as 'current' | 'updating' | 'attention' | 'unknown',
					jobCount: stage.jobCount as number,
					completedCount: stage.completedCount as number,
					activeCount: stage.activeCount as number,
					failedCount: stage.failedCount as number,
					latestUpdatedAt: typeof stage.latestUpdatedAt === 'string' ? stage.latestUpdatedAt : null,
				};
			}
			stages = Object.keys(parsedStages).length === 3 ? parsedStages : null;
			const derived = stats?.memoryCoverage as Record<string, unknown> | undefined;
			if (derived && ['current', 'updating', 'attention'].includes(String(derived.status))
				&& typeof derived.eligibleSources === 'number'
				&& typeof derived.completeSources === 'number'
				&& typeof derived.missingSources === 'number'
				&& typeof derived.failedSources === 'number'
				&& typeof derived.outdatedSources === 'number'
				&& typeof derived.waitingSources === 'number'
				&& typeof derived.runningSources === 'number'
				&& (typeof derived.lastContiguousPosition === 'number' || derived.lastContiguousPosition === null)
				&& (typeof derived.oldestUnresolvedPosition === 'number' || derived.oldestUnresolvedPosition === null)
			) {
				coverage = {
					status: derived.status as 'current' | 'updating' | 'attention',
					eligibleSources: derived.eligibleSources as number,
					completeSources: derived.completeSources as number,
					missingSources: derived.missingSources as number,
					failedSources: derived.failedSources as number,
					outdatedSources: derived.outdatedSources as number,
					waitingSources: derived.waitingSources as number,
					runningSources: derived.runningSources as number,
					recentUnresolvedSources: typeof derived.recentUnresolvedSources === 'number' ? derived.recentUnresolvedSources : 0,
					lastContiguousPosition: derived.lastContiguousPosition as number | null,
					oldestUnresolvedPosition: derived.oldestUnresolvedPosition as number | null,
					oldestUnresolvedReason: typeof derived.oldestUnresolvedReason === 'string' ? derived.oldestUnresolvedReason : null,
				};
			}
			error = '';
		} catch {
			if (requestId === request) error = 'Could not refresh memory processing. Choose Refresh to try again.';
		} finally {
			if (requestId === request) loading = false;
		}
	}

	async function recoverMissingSource(order: 'oldest' | 'recent' = 'oldest'): Promise<void> {
		if (recovering) return;
		recovering = true;
		recoveryMessage = '';
		try {
			const response = await sendEngineCommand({ storyId, command: 'jobs.recoverMemory', args: { limit: order === 'recent' ? 3 : 1, order } });
			if (response.status !== 'succeeded') throw new Error('Recovery command failed.');
			const result = response.result as Record<string, unknown> | undefined;
			const queued = Array.isArray(result?.queued) ? result.queued.length : 0;
			recoveryMessage = queued > 0 ? `${queued} unresolved source${queued === 1 ? '' : 's'} queued for recovery.` : 'No recoverable source was queued; review the unresolved item below.';
		} catch (cause) {
			recoveryMessage = cause instanceof Error ? cause.message : String(cause);
		} finally {
			recovering = false;
		}
	}

	function stageDot(status: 'current' | 'updating' | 'attention' | 'unknown'): 'ok' | 'busy' | 'warn' | 'off' {
		return status === 'current' ? 'ok' : status === 'updating' ? 'busy' : status === 'attention' ? 'warn' : 'off';
	}

	function stageLabel(status: 'current' | 'updating' | 'attention' | 'unknown'): string {
		return status === 'current' ? 'Current' : status === 'updating' ? 'Updating' : status === 'attention' ? 'Needs attention' : 'Not run yet';
	}
</script>

<section class="memory-processing" aria-labelledby="{uid}-title">
	<div class="memory-head">
		<h3 id="{uid}-title" class="memory-title">Memory processing</h3>
		<IconButton label="Refresh memory processing" icon={RefreshCw} size="sm" disabled={loading || !storyId} onclick={() => void load()} />
	</div>
	<div class="memory-body" aria-live="polite">
		{#if counts}
			{#if stages}
				<ul class="stage-list" aria-label="Memory stage freshness">
					{#each [['checkpoint', 'Checkpoint'], ['consolidation', 'Chapter / arc / saga'], ['optionalIndex', 'Optional vector / wiki index']] as [key, label]}
						{@const stage = stages[key]}
						<li class="stage-row">
							<StatusDot state={stageDot(stage.status)} label={stageLabel(stage.status)} />
							<span class="stage-name">{label}</span>
							<span class="stage-status" class:is-attention={stage.status === 'attention'}>{stageLabel(stage.status)}</span>
							<span class="stage-counts">{stage.jobCount === 0 ? 'No job recorded' : `${stage.completedCount} complete · ${stage.activeCount} active · ${stage.failedCount} failed`}</span>
						</li>
					{/each}
				</ul>
			{/if}
			{#if coverage}
				<Notice tone={coverage.status === 'current' ? 'success' : coverage.status === 'updating' ? 'info' : 'warning'} title={coverage.status === 'current' ? 'Memory current' : coverage.status === 'updating' ? 'Updating' : 'Needs attention'}>
					<span class="coverage-line">{coverage.completeSources.toLocaleString()}/{coverage.eligibleSources.toLocaleString()} eligible turn sources covered · contiguous through position {coverage.lastContiguousPosition ?? 'none'}</span>
					<span class="coverage-line">{coverage.recentUnresolvedSources} of the latest 5 turns awaiting memory processing</span>
				</Notice>
				{#if coverage.status !== 'current'}
					<p class="ui-hint">Oldest unresolved source: {coverage.oldestUnresolvedReason ?? 'unknown'}{coverage.oldestUnresolvedPosition === null ? '' : ` at position ${coverage.oldestUnresolvedPosition}`}. Recover missing sources below or choose Refresh to check again.</p>
				{/if}
				{#if coverage.missingSources > 0 || coverage.outdatedSources > 0}
					<div class="recover-actions">
						<Button variant="secondary" size="sm" loading={recovering} onclick={() => recoverMissingSource('recent')}>{recovering ? 'Queueing recovery…' : 'Recover 3 recent turns'}</Button>
						<Button variant="ghost" size="sm" disabled={recovering} onclick={() => recoverMissingSource('oldest')}>Recover oldest missing source</Button>
					</div>
				{/if}
			{/if}
			{#if providerCooldownMs > 0}<Notice tone="warning">Provider cooling down · retry in about {Math.ceil(providerCooldownMs / 1000)} seconds</Notice>{/if}
			<p class="ui-meta"><span>{counts.complete.toLocaleString()} turn extractions complete</span><span>{counts.waiting} waiting</span><span>{counts.running} running</span></p>
			{#if counts.failed > 0}
				<Notice tone="danger" title="Failed turn extractions: {counts.failed}">Some lasting facts may be missing from memory. The original transcript remains available for recall. Recover missing sources below or choose Refresh to check again.</Notice>
			{:else if !coverage}
				<p class="ui-hint">No failed turn extractions. Coverage is still being assessed.</p>
			{/if}
		{:else if loading}
			<p class="ui-hint">Refreshing memory processing…</p>
		{:else if !error}
			<p class="ui-hint">Memory processing not loaded. Choose Refresh to check.</p>
		{/if}
		{#if error}<Notice tone="warning">{error}</Notice>{/if}
		{#if recoveryMessage}<p class="ui-hint" role="status">{recoveryMessage}</p>{/if}
	</div>
</section>

<style>
	.memory-processing { display: grid; gap: var(--space-3); min-width: 0; }
	.memory-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: 28px; }
	.memory-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.memory-body { display: grid; gap: var(--space-3); min-width: 0; }
	.stage-list { display: grid; gap: var(--space-2); }
	.stage-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; column-gap: var(--space-2); row-gap: 2px; }
	.stage-name { min-width: 0; color: var(--text-primary); font-size: var(--fs-13); overflow-wrap: anywhere; }
	.stage-status { color: var(--text-secondary); font-size: var(--fs-12); }
	.stage-status.is-attention { color: var(--warning); }
	.stage-counts { grid-column: 2 / -1; color: var(--text-muted); font-size: var(--fs-12); }
	.coverage-line { display: block; color: var(--text-secondary); }
	.recover-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
