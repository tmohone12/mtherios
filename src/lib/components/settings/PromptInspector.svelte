<script lang="ts">
	import { Trash2, ChevronDown, ChevronUp, AlertCircle, Clock, Cpu, Thermometer, Hash } from 'lucide-svelte';
	import { getApiLog, clearApiLog, onApiLogChange, type APILogEntry } from '$lib/services/ai/sdk/generate';
	import { Button } from '$lib/components/ui';

	let entries = $state<APILogEntry[]>([...getApiLog()]);
	let expandedId = $state<string | null>(null);
	let filter = $state<string>('all');

	// Subscribe to log changes
	$effect(() => {
		const unsub = onApiLogChange(() => {
			entries = [...getApiLog()];
		});
		return unsub;
	});

	const filteredEntries = $derived(
		filter === 'all'
			? entries
			: filter === 'errors'
				? entries.filter(e => e.error)
				: entries.filter(e => e.service === filter)
	);

	const uniqueServices = $derived([...new Set(entries.map(e => e.service))].sort());

	function formatTime(ts: number): string {
		return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
	}

	function truncate(s: string, len: number): string {
		return s.length > len ? s.slice(0, len) + '...' : s;
	}
</script>

<div class="inspector">
	<div class="inspector-intro">
		<span class="inspector-title">API log</span>
		<p class="ui-hint">Model calls made from this browser (suggestions and story setup help). Story turns run on the server and are recorded on each turn. Clears on page reload.</p>
	</div>

	{#if entries.length === 0}
		<p class="inspector-empty">No API calls yet. Generate some content to see logs here.</p>
	{:else}
		<!-- Filter bar + clear -->
		<div class="flex items-center gap-2">
			<select class="ui-select flex-1" aria-label="Filter API calls" bind:value={filter}>
				<option value="all">All services ({entries.length})</option>
				<option value="errors">Errors only ({entries.filter(e => e.error).length})</option>
				{#each uniqueServices as svc}
					<option value={svc}>{svc} ({entries.filter(e => e.service === svc).length})</option>
				{/each}
			</select>
			{#if entries.length > 0}
				<Button variant="ghost" class="is-danger" icon={Trash2} onclick={() => { clearApiLog(); expandedId = null; }}>Clear</Button>
			{/if}
		</div>

		<!-- Log entries (newest first) -->
		{#if filteredEntries.length === 0}
			<p class="inspector-empty">
				{#if filter !== 'all'}No matching entries.{:else}No API calls captured yet. Generate some content to see logs here.{/if}
			</p>
		{:else}
			<div class="inspector-list">
				{#each [...filteredEntries].reverse() as entry (entry.id)}
					{@const isExpanded = expandedId === entry.id}
					<div class="log-entry" class:is-error={Boolean(entry.error)}>

						<!-- Entry header -->
						<button type="button" class="log-head" aria-expanded={isExpanded}
							onclick={() => expandedId = isExpanded ? null : entry.id}>
							{#if entry.error}
								<AlertCircle class="h-3.5 w-3.5 shrink-0 text-danger" aria-label="Failed" />
							{:else}
								<span class="status-dot is-ready log-dot" aria-hidden="true"></span>
							{/if}
							<span class="log-service">{entry.service}</span>
							<span class="log-prompt">{truncate(entry.prompt, 60)}</span>
							<span class="log-duration">{entry.durationMs}ms</span>
							{#if isExpanded}<ChevronUp class="h-3.5 w-3.5 shrink-0 text-fg-muted" />{:else}<ChevronDown class="h-3.5 w-3.5 shrink-0 text-fg-muted" />{/if}
						</button>

						<!-- Expanded details -->
						{#if isExpanded}
							<div class="log-body">
								<!-- Meta row -->
								<div class="log-meta">
									<span class="flex items-center gap-1"><Clock class="h-3.5 w-3.5" /> {formatTime(entry.timestamp)}</span>
									<span class="flex items-center gap-1"><Cpu class="h-3.5 w-3.5" /> {entry.model}</span>
									<span class="flex items-center gap-1"><Thermometer class="h-3.5 w-3.5" /> {entry.temperature === null ? '—' : entry.temperature.toFixed(1)}</span>
									<span class="flex items-center gap-1"><Hash class="h-3.5 w-3.5" /> {entry.maxTokens === null ? '—' : `${entry.maxTokens} max`}</span>
									{#if entry.tokenEstimate}
										<span>~{entry.tokenEstimate} tokens</span>
									{/if}
								</div>

								<!-- System prompt -->
								<div class="log-part">
									<span class="ui-label">System prompt</span>
									<pre class="ui-code log-pre max-h-32">{entry.system}</pre>
								</div>

								<!-- Conversation history -->
								{#if entry.conversationHistory?.length}
									<div class="log-part">
										<span class="ui-label">Conversation history ({entry.conversationHistory.length} messages)</span>
										<div class="ui-code log-pre max-h-48 space-y-2">
											{#each entry.conversationHistory as msg}
												<div>
													<span class="log-role" class:is-user={msg.role === 'user'}>{msg.role}</span>
													<pre class="log-message">{truncate(msg.content, 500)}</pre>
												</div>
											{/each}
										</div>
									</div>
								{/if}

								<!-- User prompt -->
								<div class="log-part">
									<span class="ui-label">User prompt</span>
									<pre class="ui-code log-pre max-h-40">{entry.prompt}</pre>
								</div>

								<!-- Response -->
								<div class="log-part">
									<span class="ui-label">Response</span>
									{#if entry.error}
										<p class="ui-error log-error">{entry.error}</p>
									{/if}
									{#if entry.response}
										<pre class="ui-code log-pre max-h-48">{entry.response}</pre>
									{:else if !entry.error}
										<p class="ui-hint italic">Empty response</p>
									{/if}
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	{/if}
</div>

<style>
	.inspector { display: grid; gap: 16px; }
	.inspector-intro { display: grid; gap: 4px; padding: 14px 16px; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.inspector-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.inspector-empty { padding: 32px 0; color: var(--text-muted); font-size: var(--fs-14); text-align: center; }
	.inspector-list { display: grid; gap: 6px; max-height: 50vh; overflow-y: auto; padding-right: 4px; }
	.log-entry { overflow: hidden; border-radius: var(--r-md); background: var(--bg-tertiary); }
	.log-entry.is-error { background: var(--danger-soft); }
	.log-head { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; padding: 6px 12px; text-align: left; transition: background-color var(--dur-1) var(--ease-out); }
	.log-head:hover { background: var(--tint-1); }
	.log-dot { width: 8px; height: 8px; }
	.log-service { flex-shrink: 0; padding: 1px 6px; border-radius: var(--r-sm); background: var(--bg-primary); color: var(--text-accent); font: var(--weight-regular) var(--fs-12) / 1.5 var(--font-mono); }
	.log-prompt { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--text-muted); font-size: var(--fs-12); text-overflow: ellipsis; white-space: nowrap; }
	.log-duration { flex-shrink: 0; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / 1.5 var(--font-mono); font-variant-numeric: tabular-nums; }
	.log-body { display: grid; gap: 12px; padding: 12px; box-shadow: inset 0 1px 0 var(--border-secondary); }
	.log-meta { display: flex; flex-wrap: wrap; gap: 12px; color: var(--text-muted); font-size: var(--fs-12); }
	.log-part { display: grid; gap: 4px; min-width: 0; }
	.log-pre { overflow: auto; background: var(--bg-primary); color: var(--text-primary); }
	.log-role { color: var(--success); font: var(--weight-medium) var(--fs-12) / 1.5 var(--font-mono); }
	.log-role.is-user { color: var(--info); }
	.log-message { margin-top: 2px; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
	.log-error { padding: 8px 10px; border-radius: var(--r-md); background: var(--danger-soft); font-family: var(--font-mono); }
</style>
