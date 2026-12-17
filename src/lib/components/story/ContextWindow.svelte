<script lang="ts">
	import { story } from '$lib/stores/story.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { normalizeBackendContextBudget, recordedDynamicContextBudget } from '$lib/services/backendTurnContext';
	import { formatTokenBudgetCompact } from '$lib/services/memorySettings';
	import { ECONOMY } from '$lib/contracts/economy';
	const dialogueTurns = $derived(settings.uiSettings.economyMode
		? Math.min(settings.uiSettings.recentDialogueTurns, ECONOMY.recentTurns) : settings.uiSettings.recentDialogueTurns);
	import { gmTurnReceiptSchema } from '$lib/contracts/memory';
	import { Meter, Pill } from '$lib/components/ui';

	/**
	 * The last request the server recorded for this story. The next-turn budget is edited only
	 * in Settings → Memory, just above this card; 0 is Auto, sized by the server from the
	 * GameMaster model's capacity. What reached the narrator is shown once, in the passage's
	 * Turn details, which the link below opens.
	 */
	const nextBudget = $derived(settings.uiSettings.economyMode ? Math.min(settings.contextBudget || ECONOMY.sceneTokens, ECONOMY.sceneTokens) : normalizeBackendContextBudget(settings.contextBudget));

	function formatBudget(val: number): string {
		return formatTokenBudgetCompact(val);
	}

	const backendReceipt = $derived(story.currentStory?.serverStoryId && story.lastContextReceipt?.storyId === story.currentStory.serverStoryId ? story.lastContextReceipt : null);
	const activeRecall = $derived.by(() => {
		for (const entry of [...story.entries].reverse()) {
			const metadata = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata as Record<string, unknown> : {};
			const parsed = gmTurnReceiptSchema.safeParse(metadata.gmTurnReceipt);
			if (parsed.success && parsed.data.activeRecall.status !== 'not_requested') return parsed.data.activeRecall;
		}
		return null;
	});
	const actorDecisions = $derived.by(() => {
		for (const entry of [...story.entries].reverse()) {
			const metadata = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata as Record<string, unknown> : {};
			const parsed = gmTurnReceiptSchema.safeParse(metadata.gmTurnReceipt);
			if (parsed.success) return parsed.data.actorDecisions;
		}
		return [];
	});

	/** Token counts from the last recorded server request. Browser-only saves have no receipt. */
	const stats = $derived.by(() => {
		if (!backendReceipt) return null;
		const sectionTokens = (id: string) => backendReceipt.selection?.sections.find(section => section.id === id)?.tokens ?? 0;
		return { history: sectionTokens('history'), total: backendReceipt.included.totalTokens ?? 0 };
	});

	const brief = $derived(backendReceipt?.budgets.continuity);
	const firstInput = $derived(brief?.wire?.firstInput ?? brief?.estimated ?? 0);
	const allocation = $derived.by(() => {
		if (!brief) return [];
		const content = [
			{ label: 'GM instructions', tokens: brief.instructions },
			{ label: 'Premise and character sheet', tokens: brief.reference },
			{ label: 'History and world state', tokens: brief.history },
			{ label: 'Recent dialogue', tokens: brief.dialogue },
			{ label: 'Scene and recalled evidence', tokens: brief.scene },
		];
		return [...content, { label: brief.wire ? 'Action, tools and reply format' : 'Reserved for action and tools',
			tokens: Math.max(0, firstInput - content.reduce((sum, item) => sum + item.tokens, 0)) }];
	});
	const recordedBudget = $derived(recordedDynamicContextBudget(backendReceipt));
	const usagePercent = $derived(recordedBudget?.percent ?? 0);

	const sections = $derived((backendReceipt?.selection?.sections ?? []).filter(section => section.tokens > 0)
		.map((section, index) => ({ key: section.id, label: section.label, tokens: section.tokens,
			color: ['bg-fg-muted', 'bg-brass', 'bg-success', 'bg-info'][index % 4] })));

	function openTurnDetails() {
		storyUi.requestTurnDetails();
	}
</script>

<section class="models-section context-window" aria-labelledby="context-window-title">
	<div class="cw-top">
		<div class="models-section-head">
			<h4 id="context-window-title">Last turn (recorded)</h4>
		</div>
		<Pill tone="accent" title="Scene and memory budget for the next turn, set above">Scene budget · {formatBudget(nextBudget)}</Pill>
	</div>

	{#if stats}
		{#if brief}
			<div class="cw-budget">
				<div class="cw-row">
					<span class="cw-strong">{brief.wire ? 'First GM request' : 'Planned GM input'}</span>
					<span class="cw-number">~{firstInput.toLocaleString()} tokens</span>
				</div>
				{#if firstInput <= brief.target}
					<Meter label="Input target" value={firstInput} max={brief.target} tone="accent" />
				{:else}
					<p class="cw-text">About {(firstInput - brief.target).toLocaleString()} tokens above the {brief.target.toLocaleString()} target. Check pinned text, required state and tools in turn details.</p>
				{/if}
			</div>
			<div class="cw-block cw-breakdown">
				{#each allocation as row}
					{#if row.tokens}
						<div class="cw-row"><span class="text-fg-muted">{row.label}</span><span>~{row.tokens.toLocaleString()}</span></div>
					{/if}
				{/each}
				<p class="ui-hint">Server estimates include up to {brief.turnLimit} recent turns. Short scenes can use less.</p>
			</div>
			{#if brief.wire}
				<div class="cw-block cw-breakdown">
					<div class="cw-row"><span class="cw-strong">GM input · {brief.wire.requests} {brief.wire.requests === 1 ? 'request' : 'requests'}</span>
						<span>{brief.wire.providerInput == null ? '~' : ''}{(brief.wire.providerInput ?? brief.wire.totalInput).toLocaleString()}</span></div>
					{#if brief.wire.cacheRead != null}
						<div class="cw-row"><span class="text-fg-muted">Read from cache</span><span>{brief.wire.cacheRead.toLocaleString()}</span></div>
					{/if}
					{#if brief.wire.costUsd != null}
						<div class="cw-row"><span class="text-fg-muted">Reported GM cost</span><span>${brief.wire.costUsd.toLocaleString('en-US', { maximumFractionDigits: 6 })}</span></div>
					{/if}
					<p class="ui-hint">Includes completed GM tool rounds. Separate services and background work are excluded.</p>
				</div>
			{/if}
		{:else}
			{#if backendReceipt?.budgets.recentDialogueTurnsMax !== undefined}
				<p class="cw-text">Recorded recent dialogue: ~{stats.history.toLocaleString()} tokens, up to {backendReceipt.budgets.recentDialogueTurnsMax} turns. Next turn allows {dialogueTurns} turns{settings.uiSettings.economyMode ? ' in Economy mode' : ''}.</p>
			{:else if backendReceipt?.budgets.recentDialogueTokensMax !== undefined}
				<p class="cw-text">Recorded recent dialogue: ~{stats.history.toLocaleString()} / {backendReceipt.budgets.recentDialogueTokensMax.toLocaleString()} tokens. Next turn allows {dialogueTurns} turns{settings.uiSettings.economyMode ? ' in Economy mode' : ''}.</p>
			{/if}
			<p class="ui-hint">{backendReceipt?.selection ? 'Last recorded narration request · token counts estimated by the server' : 'Older receipt · the final request selection was not recorded'}</p>

			{#if recordedBudget}
				<div class="cw-budget">
					<Meter label="Recorded scene and memory (tokens)" value={recordedBudget.used} max={recordedBudget.max} tone="accent" />
					<div class="cw-budget-line">
						<span>~{recordedBudget.used.toLocaleString()} / {formatBudget(recordedBudget.max)} tokens</span>
						<span class="cw-percent {usagePercent > 80 ? 'text-danger' : usagePercent > 50 ? 'text-brass' : 'text-success'}">{usagePercent.toFixed(1)}%</span>
					</div>
				</div>
			{/if}
			{#if backendReceipt}
				<p class="cw-text">Recorded request total: ~{stats.total.toLocaleString()} tokens, including instructions, dialogue and action.{#if !recordedBudget} No scene budget was recorded for this request.{/if}</p>
			{/if}
		{/if}

		{#if activeRecall}
			<div class="cw-block">
				<div class="cw-row"><span class="cw-strong">GM research</span><span class="cw-status">{activeRecall.status.replaceAll('_', ' ')}</span></div>
				{#if activeRecall.reason}<p class="cw-text">{activeRecall.reason}</p>{/if}
				{#if activeRecall.searchedSourceIds.length}<p class="ui-hint break-all">Evidence retained: {activeRecall.searchedSourceIds.join(', ')}</p>{/if}
				{#if activeRecall.omissions.length}<p class="ui-hint">Omitted: {activeRecall.omissions.join(' ')}</p>{/if}
				<p class="ui-hint">This runs only during submission; the next-turn preview contains preparation, not these observations.</p>
			</div>
		{/if}
		{#if actorDecisions.length}
			<div class="cw-block">
				<span class="cw-strong">Actor decision proposals</span>
				{#each actorDecisions as decision}
					<div class="cw-decision">
						<div class="cw-row"><span class="text-fg">{decision.actorName}</span><span class="cw-status">{decision.status.replaceAll('_', ' ')}</span></div>
						{#if decision.model}<p class="ui-hint">Model: {decision.model}</p>{/if}
						{#if decision.psychology}
							<div class="cw-text grid gap-1">
								<p>Perception: {decision.psychology.judgment ?? 'uncertain'} · Emotional impact: {decision.psychology.emotionalIntensity === null ? 'uncertain' : decision.psychology.emotionalIntensity + '/5'}</p>
								<p>Response style: {decision.psychology.actionTriage ?? 'uncertain'} · Confidence: {Math.round(decision.psychology.confidence * 100)}%</p>
								<p>Suggested relationship change: {decision.psychology.relationshipDelta === null ? 'uncertain' : (decision.psychology.relationshipDelta > 0 ? '+' : '') + decision.psychology.relationshipDelta} (not applied)</p>
							</div>
						{/if}
						{#if decision.rationale}<p class="ui-hint">{decision.rationale}</p>{/if}
						{#if decision.immediateAction}<p class="cw-text">{decision.immediateAction}</p>{/if}
						{#if decision.condition}<p class="cw-text">Condition: {decision.condition}</p>{/if}
						{#if decision.reason}<p class="ui-hint">{decision.reason}</p>{/if}
						{#if decision.knowledgeSourceIds.length}<p class="ui-hint break-all">Evidence: {decision.knowledgeSourceIds.join(', ')}</p>{/if}
					</div>
				{/each}
				<p class="ui-hint">These are submission-time proposals, not accepted canon or a replacement for player choice.</p>
			</div>
		{/if}

		{#if !brief && sections.length}
			<div class="cw-block cw-breakdown">
				{#each sections as section}
					<div class="cw-row">
						<span class="flex items-center gap-2">
							<span class="h-2 w-2 shrink-0 rounded-full {section.color}" aria-hidden="true"></span>
							<span class="text-fg-muted">{section.label}</span>
						</span>
						<span class="text-fg">~{section.tokens.toLocaleString()}</span>
					</div>
				{/each}
			</div>
		{/if}

		{#if backendReceipt}
			<div class="cw-block cw-details">
				<span class="ui-hint">What reached the narrator is listed in the passage's Turn details.</span>
				<button type="button" class="ui-link text-xs" onclick={openTurnDetails}>Open latest turn details</button>
			</div>
		{/if}
	{:else}
		<p class="ui-hint">{!story.currentStory ? 'No story loaded.' : story.currentStory.serverStoryId ? 'Send a turn to see the context recorded by the server.' : 'This story is saved only in this browser, so no request has been recorded. Import it to keep playing.'}</p>
	{/if}
</section>

<style>
	.cw-number { color: var(--text-accent); font-variant-numeric: tabular-nums; }
	.cw-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
	.cw-text { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.cw-budget { display: grid; gap: 6px; }
	.cw-budget-line { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.cw-percent { font-weight: var(--weight-strong); }
	.cw-block { display: grid; gap: 6px; padding-top: 12px; box-shadow: inset 0 1px 0 var(--border-secondary); font-size: var(--fs-13); }
	.cw-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
	.cw-strong { color: var(--text-primary); font-weight: var(--weight-medium); }
	.cw-status { display: inline-block; color: var(--text-accent); }
	.cw-status::first-letter { text-transform: uppercase; }
	.cw-decision { display: grid; gap: 4px; padding-top: 8px; }
	.cw-decision + .cw-decision { box-shadow: inset 0 1px 0 var(--border-secondary); }
	.cw-breakdown { gap: 8px; font-variant-numeric: tabular-nums; }
	.cw-details { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 6px 12px; }
</style>
