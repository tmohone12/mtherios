<script lang="ts">
	/**
	 * The System page (panel id 'engine'; '?workspace=terminal' is an alias). No props.
	 * Runtime facts come from the systemHealth store. Job failures name their story through the
	 * server's story list (archived stories included), matched on the server story id.
	 */
	import { onMount } from 'svelte';
	import { ArrowRight, Check, Copy, RefreshCw } from 'lucide-svelte';
	import { app } from '$lib/stores/app.svelte';
	import { systemHealth } from '$lib/stores/systemHealth.svelte';
	import { listBackendStories } from '$lib/services/serverStories';
	import { Button, Disclosure, EmptyState, IconButton, Meter, Notice, PageHeader, Pill, Section, StatRow, StatusDot, type Tone } from '$lib/components/ui';
	import { causeLabel, compressRanges, groupFailures, jobTypeLabel, relativeTime, visibleGroups } from './failureGroups';

	type Fact = { label: string; value: string; tone: Tone };

	let titles = $state.raw<Map<string, string>>(new Map());
	let showAllGroups = $state(false);
	let repairMessage = $state('');
	let repairError = $state('');
	let copied = $state(false);
	let titleRequest = 0;
	let alive = true;
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	const projection = $derived(systemHealth.projection);
	const appStatus = $derived(systemHealth.app);
	const health = $derived(systemHealth.health);
	const wiki = $derived(systemHealth.wiki);
	const cache = $derived(systemHealth.cache);
	const verdict = $derived(systemHealth.verdict);
	/** Relative times read against the moment of the last check. */
	const checkedAt = $derived(systemHealth.checkedAt);
	const checkedLabel = $derived(systemHealth.loading
		? 'Checking…'
		: checkedAt ? `Checked ${new Date(checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '');
	const verdictText = $derived(verdict.state === 'ok'
		? 'All systems ready'
		: verdict.state === 'unknown'
			? systemHealth.loading ? 'Checking the server…' : 'Not checked yet'
			: verdict.attentionCount === 1 ? '1 needs attention' : `${verdict.attentionCount} need attention`);
	const dotState = $derived(verdict.state === 'unknown' ? (systemHealth.loading ? 'busy' : 'off') : verdict.state);

	const facts: Fact[] = $derived.by(() => {
		const wikiAttention = projection?.wikiAttention ?? 0;
		const healthOk = health?.ok === true;
		const configured = health?.configured === true;
		return [
			{
				label: 'Server',
				value: appStatus ? (appStatus.ok === true ? 'connected' : 'error') : systemHealth.error ? 'unreachable' : 'unknown',
				tone: appStatus ? (appStatus.ok === true ? 'success' : 'danger') : systemHealth.error ? 'danger' : 'neutral',
			},
			{
				label: 'Vector search (Qdrant)',
				value: projection ? (projection.qdrantOk ? 'ok' : 'down') : 'unknown',
				tone: projection ? (projection.qdrantOk ? 'success' : 'danger') : 'neutral',
			},
			projection?.embeddingProvider === 'transformers'
				// The in-process model has no separate service to probe; it loads in a worker thread on first use.
				? { label: 'Embeddings', value: 'local model', tone: 'success' }
				: {
					label: projection?.embeddingProvider && projection.embeddingProvider !== 'ollama' ? `Embeddings (${projection.embeddingProvider})` : 'Embeddings (Ollama)',
					value: projection ? (projection.embeddingProvider && projection.embeddingProvider !== 'ollama' ? 'remote' : projection.ollamaLabel) : 'unknown',
					tone: projection?.ollamaLabel === 'ok' ? 'success' : projection?.ollamaLabel === 'down' ? 'danger' : 'neutral',
				},
			{
				label: 'Wiki',
				value: wikiAttention > 0 ? `${wikiAttention} to repair` : wiki ? (wiki.ok === true ? 'ok' : 'offline') : 'unknown',
				tone: wikiAttention > 0 || (wiki && wiki.ok !== true) ? 'warning' : wiki ? 'success' : 'neutral',
			},
			{
				label: 'Health',
				value: health ? `${healthOk ? 'ok' : 'needs attention'} · ${configured ? 'configured' : 'not configured'}` : 'unknown',
				tone: health ? (healthOk && configured ? 'success' : 'danger') : 'neutral',
			},
		];
	});

	const jobTiles = $derived([
		{ label: 'Queued', value: projection ? projection.queued : '—' },
		{ label: 'Running', value: projection ? projection.running : '—' },
		{ label: 'Failed', value: projection ? projection.failedJobs : '—' },
	]);
	const groups = $derived(groupFailures(projection?.failureClasses ?? [], titles));
	const groupView = $derived(visibleGroups(groups, showAllGroups));

	const indexedCount = $derived(typeof wiki?.indexedCount === 'number' ? wiki.indexedCount : null);
	const knowledgeStats = $derived([
		{ label: 'Wiki', value: wiki ? (wiki.ok === true ? 'Online' : 'Offline') : 'Unknown' },
		...(indexedCount !== null ? [{ label: 'Indexed', value: indexedCount }] : []),
		{ label: 'Vault items to sync', value: projection?.vaultAttention ?? 0, tone: projection?.vaultAttention ? 'warning' as const : 'neutral' as const },
		{ label: 'Indexes to repair', value: projection?.indexAttention ?? 0, tone: projection?.indexAttention ? 'warning' as const : 'neutral' as const },
	]);
	const repairSummary = $derived.by(() => {
		if (!projection || projection.wikiAttention === 0) return '';
		if (projection.vaultAttention > 0) return `${projection.vaultAttention} wiki vault ${projection.vaultAttention === 1 ? 'item needs' : 'items need'} sync.`;
		return `${projection.indexAttention} wiki ${projection.indexAttention === 1 ? 'index needs' : 'indexes need'} repair.`;
	});

	const lookups = $derived(cache ? cache.hitCount + cache.missCount : 0);
	const hitRate = $derived(cache && lookups > 0 ? Math.round((cache.hitCount / lookups) * 100) : 0);
	/** Kinds with their entry counts; segment diagnostics only fill in when the per-kind summary is empty. */
	const cacheKinds = $derived.by(() => {
		if (!cache) return [];
		if (cache.byKind.length) return cache.byKind.map(kind => ({ kind: kind.kind, entries: kind.entryCount as number | null }));
		return [...new Set(cache.segments.map(segment => segment.kind))].map(kind => ({ kind, entries: null }));
	});
	const dataRoot = $derived(projection?.dataRoot ?? '');
	const hasDataRoot = $derived(Boolean(dataRoot) && dataRoot !== 'Data root unavailable');

	onMount(() => {
		void refresh();
		return () => {
			alive = false;
			titleRequest += 1;
			clearTimeout(copyTimer);
		};
	});

	async function refresh() {
		await Promise.all([systemHealth.refresh(), loadTitles()]);
	}

	async function loadTitles() {
		const request = ++titleRequest;
		try {
			const rows = await listBackendStories({ includeArchived: true });
			if (!alive || request !== titleRequest) return;
			titles = new Map(rows.flatMap(row => row.id && row.title ? [[row.id, row.title] as [string, string]] : []));
		} catch (error) {
			// Groups still render; their stories read 'Unknown story' until titles load.
			console.warn('[System] Story titles unavailable:', error);
		}
	}

	async function repairWiki() {
		if (systemHealth.repairing) return;
		repairMessage = '';
		repairError = '';
		try {
			repairMessage = await systemHealth.repairWiki();
		} catch (error) {
			repairError = error instanceof Error ? error.message : 'Failed to repair wiki index.';
		}
	}

	function openJobs(storyId: string) {
		app.openLore({ storyId, section: 'jobs' });
	}

	async function copyDataRoot() {
		try {
			await navigator.clipboard.writeText(dataRoot);
			copied = true;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => (copied = false), 2000);
		} catch (error) {
			console.warn('[System] Copy failed:', error);
		}
	}
</script>

<div class="system-scroll">
	<div class="system-page">
		<PageHeader title="System" subtitle="Server, background jobs and the knowledge index.">
			{#snippet meta()}{#if checkedLabel}<span>{checkedLabel}</span>{/if}{/snippet}
			{#snippet actions()}
				<IconButton label="Refresh status" icon={RefreshCw} disabled={systemHealth.loading} aria-busy={systemHealth.loading || undefined} onclick={() => void refresh()} />
			{/snippet}
		</PageHeader>

		<div class="overview">
			<p class="verdict" aria-live="polite"><StatusDot state={dotState} label="System status:" />{verdictText}</p>
			<div class="pill-row">
				{#each facts as fact (fact.label)}
					<Pill tone={fact.tone}><span class="fact-label">{fact.label}</span> {fact.value}</Pill>
				{/each}
			</div>
			{#if systemHealth.error}
				<Notice tone="danger" title="System status unavailable">{systemHealth.error}</Notice>
			{/if}
		</div>

		<Section title="Background jobs">
			<div class="stack">
				<StatRow layout="tiles" items={jobTiles} />
				{#if groups.length === 0}
					<EmptyState compact title={projection ? 'No failed jobs.' : 'Job status is unavailable.'} />
				{:else}
					<div class="groups">
						{#each groupView.shown as group (group.key)}
							<article class="failure-group" aria-labelledby="failure-group-{group.key}">
								<header class="group-head">
									<h3 id="failure-group-{group.key}" class="group-title">{group.title}</h3>
									{#if group.scope === 'unknown'}<code class="group-id">{group.storyId}</code>{/if}
									{#if group.storyId}
										{@const storyId = group.storyId}
										<Button variant="ghost" size="sm" iconEnd={ArrowRight} class="group-open" onclick={() => openJobs(storyId)}>Open jobs</Button>
									{/if}
								</header>
								<ul class="failure-list">
									{#each group.failures as row, index (`${row.type}:${row.cause}:${index}`)}
										<li class="failure-row">
											<p class="failure-head"><span class="failure-type">{jobTypeLabel(row.type)}</span><span class="failure-cause">{causeLabel(row.cause)}</span></p>
											<div class="failure-meta">
												<Pill>{row.count} {row.count === 1 ? 'failure' : 'failures'}</Pill>
												<Pill tone={row.retryable ? 'neutral' : 'warning'}>{row.retryable ? 'Retries automatically' : 'Won’t retry'}</Pill>
												<span class="ui-meta"><span>Last seen {relativeTime(row.latestUpdatedAt, checkedAt ?? Date.now())}</span></span>
											</div>
											{#if row.lastError}<p class="failure-error" title={row.lastError}>{row.lastError}</p>{/if}
											{#if row.sourceVersions.length}
												<Disclosure quiet summary="Affected entries {compressRanges(row.sourceVersions, { maxRuns: 3 })}">
													<p class="failure-versions">{compressRanges(row.sourceVersions, { count: false })}</p>
												</Disclosure>
											{/if}
										</li>
									{/each}
								</ul>
							</article>
						{/each}
					</div>
					{#if groupView.hidden > 0}
						<div><Button variant="ghost" size="sm" onclick={() => (showAllGroups = true)}>Show {groupView.hidden} more</Button></div>
					{/if}
				{/if}
			</div>
		</Section>

		<Section title="Knowledge index">
			<div class="stack">
				<StatRow items={knowledgeStats} />
				{#if repairSummary}
					<div class="repair-row">
						<p class="repair-text">{repairSummary}</p>
						<Button variant="secondary" size="sm" icon={RefreshCw} loading={systemHealth.repairing} onclick={repairWiki}>Repair wiki now</Button>
					</div>
				{:else if projection}
					<p class="ui-hint">The wiki vault and index are up to date.</p>
				{/if}
				{#if repairMessage}<Notice tone="success" onDismiss={() => (repairMessage = '')}>{repairMessage}</Notice>{/if}
				{#if repairError}<Notice tone="danger" onDismiss={() => (repairError = '')}>{repairError}</Notice>{/if}
			</div>
		</Section>

		<Section title="Prompt cache">
			{#if cache}
				<div class="stack">
					{#if lookups > 0}
						<Meter label="Hit rate {hitRate}%" value={cache.hitCount} max={lookups} tone="accent" class="cache-meter" />
					{:else}
						<p class="ui-hint">No cache lookups yet.</p>
					{/if}
					<StatRow items={[
						{ label: 'Entries', value: cache.entryCount },
						{ label: 'Tokens', value: cache.tokenEstimate },
						{ label: 'Hits', value: cache.hitCount },
						{ label: 'Misses', value: cache.missCount },
					]} />
					{#if cacheKinds.length}
						<div class="kinds">
							<span class="ui-label">Segment kinds</span>
							<div class="pill-row">
								{#each cacheKinds as item (item.kind)}<Pill>{item.kind}{#if item.entries !== null} · {item.entries.toLocaleString()}{/if}</Pill>{/each}
							</div>
						</div>
					{/if}
				</div>
			{:else}
				<EmptyState compact title="No cache data available." />
			{/if}
		</Section>

		<Section title="Data location">
			{#if hasDataRoot}
				<div class="data-root">
					<code class="data-path">{dataRoot}</code>
					<IconButton label={copied ? 'Copied' : 'Copy path'} icon={copied ? Check : Copy} size="sm" onclick={copyDataRoot} />
				</div>
			{:else}
				<EmptyState compact title="Data root unavailable." />
			{/if}
		</Section>
	</div>
</div>

<style>
	.system-scroll { height: 100%; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
	.system-page { display: grid; gap: var(--section-gap); max-width: 56rem; margin: 0 auto; padding: var(--space-8) var(--gutter) var(--space-12); }
	.overview { display: grid; gap: var(--space-3); min-width: 0; }
	.verdict { display: flex; align-items: center; gap: var(--space-2); color: var(--text-primary); font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-ui); }
	.pill-row { display: flex; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
	.fact-label { color: var(--text-secondary); }
	.stack { display: grid; gap: var(--space-4); min-width: 0; }

	.groups { display: grid; gap: var(--space-3); min-width: 0; }
	.failure-group { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-secondary); }
	.group-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
	.group-title { min-width: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; overflow-wrap: anywhere; }
	.group-id { color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); overflow-wrap: anywhere; }
	.group-head :global(.group-open) { margin-left: auto; }
	.failure-list { display: grid; min-width: 0; }
	.failure-row { display: grid; gap: 6px; min-width: 0; padding: var(--space-3) 0; }
	.failure-row + .failure-row { border-top: var(--border-w) solid var(--border-secondary); }
	.failure-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; min-width: 0; font-size: var(--fs-13); line-height: var(--lh-ui); }
	.failure-type { color: var(--text-primary); font-weight: var(--weight-medium); }
	.failure-cause { color: var(--text-secondary); }
	.failure-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.failure-error { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); overflow-wrap: anywhere; }
	.failure-versions { color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); overflow-wrap: anywhere; }

	.repair-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
	.repair-text { flex: 1 1 16rem; min-width: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.stack :global(.cache-meter) { max-width: 28rem; }
	.kinds { display: grid; gap: var(--space-2); }

	.data-root { display: flex; align-items: center; gap: var(--space-2); min-width: 0; padding: 6px 6px 6px var(--space-3); border-radius: var(--r-md); background: var(--bg-secondary); }
	.data-path { flex: 1 1 auto; min-width: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-mono); overflow-wrap: anywhere; }

	@media (max-width: 639px) {
		.system-page { padding-top: var(--space-5); padding-bottom: var(--space-8); }
		.group-head :global(.group-open) { margin-left: 0; }
	}
</style>
