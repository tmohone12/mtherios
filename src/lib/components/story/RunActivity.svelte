<script lang="ts">
	import { story } from '$lib/stores/story.svelte';
	import { readBackendAgentSource, type BackendAgentRun, type BackendAgentSource } from '$lib/services/backendAgentRuns';
	import { isRetiredMountSourceRef, retiredSourceMountMessage } from '$lib/contracts/sourceFiles';
	import { Button, Disclosure, Notice } from '$lib/components/ui';
	import { agentActivityLabel } from './actionInput';

	/** What one Game Master run did: runtime and budget, persisted activity, model requests and observed sources. */
	let { run }: { run: BackendAgentRun } = $props();

	let inspectedAgentSource = $state<{ source: BackendAgentSource; text: string } | null>(null);
	let sourceError = $state<string | null>(null);
	const runId = $derived(run.id);
	const budget = $derived(run.continuation?.budget ?? null);
	const receipts = $derived(run.continuation?.receipts ?? []);

	// A source opened for one run never shows under another.
	$effect(() => {
		void runId;
		inspectedAgentSource = null;
		sourceError = null;
	});

	async function openAgentSource(source: BackendAgentSource) {
		const current = run;
		const projectId = current.projectId ?? story.currentStory?.shelfId;
		if (!projectId) return;
		sourceError = null;
		if (isRetiredMountSourceRef(source.sourceRef)) { sourceError = retiredSourceMountMessage; return; }
		try {
			const read = await readBackendAgentSource(projectId, current.gameId, source);
			if (run.id === current.id) inspectedAgentSource = { source, text: read.text };
		} catch (error) {
			if (run.id === current.id) sourceError = error instanceof Error ? error.message : String(error);
		}
	}
</script>

<div class="run-activity">
	<p class="ui-meta"><span>Runtime: {run.continuation?.runtime ?? 'legacy'}</span><span>{run.status}</span><span>{run.activity.length} {run.activity.length === 1 ? 'event' : 'events'}</span></p>
	{#if budget}
		<p class="run-line">{budget.modelRequests ?? 0} model requests · {budget.toolCalls ?? 0} tool calls · {budget.consumedTokens ?? 0} accounted tokens · {budget.unknownUsage ? 'some usage unknown' : 'usage accounted'}</p>
		{#if budget.stopReason}<p class="run-line" role="status">Stopped: {String(budget.stopReason)}</p>{/if}
	{/if}
	{#if run.activity.length}
		<ol class="run-events" aria-label="Persisted tool activity">
			{#each run.activity as event (event.seq)}<li>{agentActivityLabel(event)}</li>{/each}
		</ol>
	{/if}
	{#if receipts.length}
		<Disclosure quiet summary="Model requests" meta={String(receipts.length)}>
			<ul class="run-list">
				{#each receipts as receipt, index (index)}
					<li>
						<p>{receipt.stage ?? 'agent'} · {receipt.model ?? 'configured model'} · {receipt.inputTokens ?? 'unknown'} input / {receipt.reservedOutputTokens ?? 'unknown'} output allowance · {receipt.requestBytes ?? 'unknown'} bytes</p>
						{#if receipt.requestHash}<code class="run-hash">{receipt.requestHash}</code>{/if}
					</li>
				{/each}
			</ul>
		</Disclosure>
	{/if}
	{#if run.sources.length}
		<Disclosure quiet summary="Observed sources" meta={String(run.sources.length)}>
			<ul class="run-list">
				{#each run.sources as source (source.callId)}
					<li>{#if isRetiredMountSourceRef(source.sourceRef)}<span>{source.path} · lines {source.startLine}–{source.endLine} · revision {source.revision} · unavailable — external source folders are retired</span>{:else}<button type="button" class="ui-link run-source" onclick={() => openAgentSource(source)}>{source.path} · lines {source.startLine}–{source.endLine} · revision {source.revision}</button>{/if}</li>
				{/each}
			</ul>
		</Disclosure>
	{/if}
	{#if inspectedAgentSource}
		<section class="run-source-viewer" aria-label="Observed source range">
			<p class="run-source-title">{inspectedAgentSource.source.path} · lines {inspectedAgentSource.source.startLine}–{inspectedAgentSource.source.endLine}</p>
			<p class="ui-hint">Revision {inspectedAgentSource.source.revision}</p>
			<pre class="ui-code run-source-text">{inspectedAgentSource.text}</pre>
			<Button variant="ghost" size="sm" onclick={() => { inspectedAgentSource = null; }}>Close source</Button>
		</section>
	{/if}
	{#if sourceError}<Notice tone="danger" variant="inline" onDismiss={() => { sourceError = null; }}>{sourceError}</Notice>{/if}
</div>

<style>
	.run-activity { display: grid; gap: var(--space-2); min-width: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.run-line { margin: 0; }
	.run-events { display: grid; gap: 2px; margin: 0; padding-left: var(--space-3); box-shadow: inset 1px 0 0 var(--border-secondary); list-style: none; }
	.run-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
	.run-list p { margin: 0; }
	.run-hash { display: block; color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-12); word-break: break-all; }
	.run-source { text-align: left; font-size: var(--fs-12); }
	.run-source-viewer { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-3); border-radius: var(--r-md); background: var(--bg-secondary); }
	.run-source-title { margin: 0; color: var(--text-primary); font-weight: var(--weight-medium); }
	.run-source-text { max-height: 16rem; margin: 0; overflow: auto; white-space: pre-wrap; }
	.run-source-viewer :global(.ui-btn) { justify-self: start; }
</style>
