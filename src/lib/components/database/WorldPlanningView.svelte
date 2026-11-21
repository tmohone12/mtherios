<script lang="ts">
	/**
	 * GM Toolkit view of the World planning task: what the background planners last decided for this story,
	 * when they run again, and what they have cost. Read-only; it renders the `world.planning.status` result.
	 */
	import { Pill, StatRow } from '$lib/components/ui';
	import type { Tone } from '$lib/components/ui/types';

	type JsonRecord = Record<string, unknown>;
	type Props = { status: JsonRecord };

	let { status }: Props = $props();

	const rec = (value: unknown): JsonRecord => (value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {});
	const list = (value: unknown): JsonRecord[] => (Array.isArray(value) ? value.map(rec) : []);
	const str = (value: unknown): string => (typeof value === 'string' ? value : '');
	const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

	const story = $derived(rec(status.story));
	const forecaster = $derived(rec(status.forecaster));
	const forecasts = $derived(list(forecaster.forecasts));
	const factions = $derived(rec(status.factions));
	const factionRows = $derived(list(factions.rows));
	const planned = $derived(factionRows.filter((row) => row.intention));
	const waiting = $derived(factionRows.filter((row) => !row.intention));
	const usage = $derived(rec(status.usage));
	const jobs = $derived(list(usage.byJob));
	const calls = $derived(list(status.recentCalls));

	const STATUS_LABELS: Record<string, string> = {
		reviewed: 'Reviewed', held: 'Held', intended: 'Has a plan', failed: 'Failed', superseded: 'Replaced', never_run: 'Not run yet', skipped: 'Skipped',
	};
	const statusLabel = (value: unknown) => STATUS_LABELS[str(value)] ?? (str(value) || 'Unknown');
	const statusTone = (value: unknown): Tone => (str(value) === 'reviewed' || str(value) === 'intended' ? 'success' : str(value) === 'failed' ? 'danger' : str(value) === 'held' ? 'warning' : 'neutral');

	const money = (value: unknown) => `$${num(value).toFixed(2)}`;
	const when = (value: unknown) => {
		const date = new Date(str(value));
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	};
	const nextRun = $derived(
		forecaster.nextReviewTurn == null ? 'After the next turn' : num(forecaster.turnsUntilNext) === 0 ? 'Due now' : `In ${num(forecaster.turnsUntilNext)} turn${num(forecaster.turnsUntilNext) === 1 ? '' : 's'}`,
	);
</script>

<div class="planning">
	<StatRow
		layout="tiles"
		items={[
			{ label: `Requests, last ${num(usage.days)} days`, value: num(usage.calls) },
			{ label: 'Failed', value: num(usage.failed), tone: num(usage.failed) ? 'warning' : 'neutral' },
			{ label: 'Tokens sent', value: num(usage.inputTokens) },
			{ label: 'Tokens written', value: num(usage.outputTokens) },
			{ label: usage.costIsPartial ? 'Cost reported (partial)' : 'Cost reported', value: money(usage.costUsd), hint: usage.costIsPartial ? 'Some providers report no price, so those requests are not counted here.' : undefined },
		]}
	/>

	<section class="planning-block" aria-label="Thread forecaster">
		<header class="planning-head">
			<h4 class="planning-title">Thread forecaster</h4>
			<Pill tone={statusTone(forecaster.status)}>{statusLabel(forecaster.status)}</Pill>
		</header>
		<p class="ui-hint">
			Reads the latest two chapters, open threads and recent public events, and writes up to two "if this, then that" forecasts. The narrator may be shown one when it touches the scene. A forecast has not happened.
		</p>
		<StatRow items={[{ label: 'Last run', value: forecaster.lastTurn == null ? 'Never' : `Turn ${num(forecaster.lastTurn)}` }, { label: 'Next run', value: nextRun }, { label: 'Story turn', value: num(story.currentTurn) }]} />
		{#if forecaster.reason}<p class="planning-note">{str(forecaster.reason)}</p>{/if}
		{#if forecasts.length}
			<ul class="planning-list">
				{#each forecasts as forecast (str(forecast.id))}
					<li class="planning-item">
						<p class="planning-main">{str(forecast.development)}</p>
						<dl class="planning-facts">
							{#if forecast.if}<div><dt>If</dt><dd>{str(forecast.if)}</dd></div>{/if}
							{#if forecast.unless}<div><dt>Unless</dt><dd>{str(forecast.unless)}</dd></div>{/if}
							{#if forecast.earliest}<div><dt>Earliest</dt><dd>{str(forecast.earliest)}</dd></div>{/if}
							{#if forecast.uncertainty}<div><dt>Unsure</dt><dd>{str(forecast.uncertainty)}</dd></div>{/if}
						</dl>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="planning-note">No forecasts are held right now.</p>
		{/if}
	</section>

	<section class="planning-block" aria-label="Faction planner">
		<header class="planning-head">
			<h4 class="planning-title">Faction planner</h4>
			<Pill>{num(factions.withIntention)} of {num(factions.reviewed)} with a plan</Pill>
		</header>
		<p class="ui-hint">
			For one faction at a time, using only what that faction knows, it proposes up to three things the faction could do next; the Decisions model picks one. A plan is an intention, never an applied result.
		</p>
		{#if planned.length}
			<ul class="planning-list">
				{#each planned as row (str(row.factionId))}
					{@const intention = rec(row.intention)}
					<li class="planning-item">
						<div class="planning-row">
							<span class="planning-name">{str(row.name)}</span>
							{#if intention.family}<Pill>{str(intention.family)}</Pill>{/if}
							<span class="planning-meta">Turn {num(row.lastTurn)}</span>
						</div>
						<p class="planning-main">{str(intention.action)}</p>
						<dl class="planning-facts">
							{#if intention.motive}<div><dt>Why</dt><dd>{str(intention.motive)}</dd></div>{/if}
							{#if intention.manner}<div><dt>How</dt><dd>{str(intention.manner)}</dd></div>{/if}
							{#if intention.earliestWorldTime}<div><dt>Earliest</dt><dd>{str(intention.earliestWorldTime)}</dd></div>{/if}
						</dl>
					</li>
				{/each}
			</ul>
		{/if}
		{#if waiting.length}
			<ul class="planning-list planning-list--compact">
				{#each waiting as row (str(row.factionId))}
					<li class="planning-item">
						<div class="planning-row">
							<span class="planning-name">{str(row.name)}</span>
							<Pill tone={statusTone(row.status)}>{statusLabel(row.status)}</Pill>
							<span class="planning-meta">{row.lastTurn == null ? '' : `Turn ${num(row.lastTurn)}`}</span>
						</div>
						{#if row.reason}<p class="planning-note">{str(row.reason)}</p>{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if !factionRows.length}<p class="planning-note">No faction has been reviewed yet.</p>{/if}
	</section>

	<section class="planning-block" aria-label="Requests">
		<header class="planning-head"><h4 class="planning-title">Requests</h4></header>
		{#if jobs.length}
			<table class="planning-table">
				<thead><tr><th>Job</th><th>Requests</th><th>Failed</th><th>Tokens sent</th><th>Average time</th><th>Cost</th></tr></thead>
				<tbody>
					{#each jobs as job (str(job.job))}
						<tr><td>{str(job.label)}</td><td>{num(job.calls).toLocaleString()}</td><td>{num(job.failed)}</td><td>{num(job.inputTokens).toLocaleString()}</td><td>{num(job.avgSeconds)} s</td><td>{money(job.costUsd)}</td></tr>
					{/each}
				</tbody>
			</table>
		{:else}
			<p class="planning-note">No world-planning requests in the last {num(usage.days)} days.</p>
		{/if}
		{#if calls.length}
			<table class="planning-table">
				<thead><tr><th>When</th><th>Job</th><th>Model</th><th>Tokens in / out</th><th>Time</th><th>Result</th></tr></thead>
				<tbody>
					{#each calls as call, index (`${index}:${str(call.at)}`)}
						<tr title={str(call.error)}>
							<td>{when(call.at)}</td><td>{str(call.label)}</td><td>{str(call.model)}</td>
							<td>{num(call.inputTokens).toLocaleString()} / {num(call.outputTokens).toLocaleString()}</td><td>{num(call.seconds)} s</td>
							<td>{str(call.status) === 'success' ? 'OK' : 'Failed'}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		{/if}
	</section>
</div>

<style>
	.planning { display: grid; gap: var(--space-6); min-width: 0; }
	.planning-block { display: grid; gap: var(--space-2); min-width: 0; }
	.planning-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.planning-title { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.planning-list { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
	.planning-list--compact { gap: var(--space-2); }
	.planning-item { display: grid; gap: 4px; min-width: 0; padding-top: var(--space-2); box-shadow: inset 0 1px 0 var(--border-secondary); }
	.planning-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.planning-name { color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); }
	.planning-meta { margin-left: auto; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.planning-main { margin: 0; color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.planning-note { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.planning-facts { display: grid; gap: 2px; margin: 0; font-size: var(--fs-13); line-height: var(--lh-ui); }
	.planning-facts div { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr); gap: var(--space-2); }
	.planning-facts dt { color: var(--text-muted); }
	.planning-facts dd { margin: 0; color: var(--text-secondary); }
	.planning-table { display: block; width: 100%; overflow-x: auto; border-collapse: collapse; font-size: var(--fs-13); font-variant-numeric: tabular-nums; }
	.planning-table th { padding: 4px var(--space-3) 4px 0; color: var(--text-muted); font-weight: var(--weight-medium); text-align: left; white-space: nowrap; }
	.planning-table td { padding: 4px var(--space-3) 4px 0; color: var(--text-secondary); white-space: nowrap; box-shadow: inset 0 1px 0 var(--border-secondary); }
</style>
