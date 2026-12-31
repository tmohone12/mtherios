<script module lang="ts">
	export type UsageSummary = { totalTokens?: number | null; providerCostUsd?: number | null; estimatedCostUsd?: number | null; attemptedCalls?: number };

	/** 950 → '950', 1234 → '1.2k', 2_500_000 → '2.5M'. */
	export function compactTokens(value: number | null | undefined): string {
		if (value == null || !Number.isFinite(value)) return 'unknown';
		const trim = (text: string) => text.replace(/\.0$/, '');
		if (Math.abs(value) < 1000) return String(Math.round(value));
		if (Math.abs(value) < 1_000_000) return `${trim((value / 1000).toFixed(1))}k`;
		return `${trim((value / 1_000_000).toFixed(1))}M`;
	}

	/** Dollar amounts with enough precision for sub-cent model calls: $1.23, $0.012, $0.004. */
	export function formatUsd(value: number): string {
		if (!Number.isFinite(value) || value <= 0) return '$0';
		if (value >= 0.1) return `$${value.toFixed(2)}`;
		if (value >= 0.01) return `$${value.toFixed(3)}`;
		if (value < 0.0001) return '<$0.0001';
		return `$${value.toPrecision(1)}`;
	}

	/** Provider-reported cost when known, otherwise the conservative estimate marked with '~'. */
	export function shortCost(usage: UsageSummary): string {
		if (usage.attemptedCalls === 0) return 'no provider cost';
		if (usage.providerCostUsd != null) return formatUsd(usage.providerCostUsd);
		if (usage.estimatedCostUsd != null) return `~${formatUsd(usage.estimatedCostUsd)}`;
		return 'cost unknown';
	}

	/** One muted line per message: '1.2k tokens · ~$0.004'. */
	export function usageLine(usage: UsageSummary): string {
		return `${compactTokens(usage.totalTokens)} tokens · ${shortCost(usage)}`;
	}

	/** The full provider-reported versus estimated wording, kept for the details. */
	export function costLabel(usage: UsageSummary): string {
		if (usage.attemptedCalls === 0) return 'no provider cost';
		if (usage.providerCostUsd != null && usage.estimatedCostUsd != null) return `provider-reported ${usage.providerCostUsd} USD · conservative estimate ${usage.estimatedCostUsd} USD`;
		if (usage.providerCostUsd != null) return `provider-reported ${usage.providerCostUsd} USD`;
		if (usage.estimatedCostUsd != null) return `conservative estimate ${usage.estimatedCostUsd} USD`;
		return 'cost unknown';
	}
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import { ArrowUp, Check, ChevronDown, MessageCircle, Play, Plus, RotateCcw, Sparkles, Square, X } from 'lucide-svelte';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { isRetiredMountSourceRef, retiredSourceMountMessage } from '$lib/contracts/sourceFiles';
	import ChatgptConnection from './ChatgptConnection.svelte';
	import type {AssistantConnection,AssistantConnectionState} from '$lib/contracts/assistantConnection';
	import PrivateImagePreview from './PrivateImagePreview.svelte';
	import { imageUsageCostLabel } from '$lib/utils/imageUsage';
	import { Button, CodeBlock, Disclosure, EmptyState, IconButton, Notice, Pill, StatusDot } from '$lib/components/ui';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import { playerProblemLine } from '$lib/utils/playerProblem';

	type Conversation = { id: string; title: string; project_id: string; game_id: string | null };
	type Usage = { model?: string | null; totalTokens?: number | null; providerCostUsd?: number | null; estimatedCostUsd?: number | null; attemptedCalls?: number; completedCalls?: number; unaccountedCalls?: number };
	type Source = { kind: string; id: string; revision: number | string; sourceRef?: string; sha256?: string; startLine?: number; endLine?: number; runId?: string };
	type Message = { id: string; role: 'user' | 'assistant' | 'tool'; content: string; status: string; source_refs: Source[]; usage: Usage | null };
	type ToolCard = { run_id: string; call_id: string; tool: string; status: string; result: { applied?: boolean; itemId?: string; typeId?: string; title?: string; beforeRevision?: number | null; afterRevision?: number; changedFields?: string[]; jobId?: string; batchId?: string; targetCount?: number; childCount?: number; status?: string; operation?: string; path?: string; from?: string; to?: string; total?: number; counts?: { folders: number; documents: number; canonical: number } } | null; error: string | null; job_status: string | null; job_error: string | null; image_result: { assetId?: string; applied?: boolean; url?: string; reason?: string } | null; image_usage: { total_tokens?: number; totalTokens?: number; cost?: number; costUsd?: number; cost_usd?: number; estimatedCostUsd?: number } | null };
	type BatchTarget = { item_id: string; status: string; expected_revision: number; committed_revision: number | null; result: { changedFields?: string[]; reason?: string } | null; error: string | null };
	type BatchChild = { id: string; ordinal: number; status: string; usage: Usage | null; error: string | null; started_at: string | null; finished_at: string | null; targets: BatchTarget[] };
	type Batch = { id: string; run_id: string; user_message_id: string; status: string; model: string; objective: string; budget?: { maxCostUsd: number }; usage: Usage; finalReport?: string | null; reportSources?: Array<{ kind: string; id: string; revision: number }>; children: BatchChild[] };
	type CostBreakdown = { userMessageId: string; assistant: Usage; subagents: Usage; images: { requests: number; completed: number; providerCostUsd: number | null; estimatedCostUsd: number | null } };
	type Question = { id: string; run_id: string; prompt: string; options: Array<{ id: string; label: string }>; allow_custom: boolean; status: string; response: { optionId?: string; label?: string; text?: string } | null; revision: number };
	type Approval = { id: string; run_id: string; kind: 'restore' | 'layout_clear' | 'story_edit'; result?: { undone?: boolean }; request: { targetKind?: 'item' | 'type'; id: string; targetRevision?: number }; preview: { title?: string; currentRevision: number | { metadataRevision: number; recordVersion: number; adapterVersion: number }; storyId?: string; storyTitle?: string; kind?: string; reason?: string; targetRevision?: number; affectedDocuments?: number; impact?: { total: number; inherited: number; estimatedTokens: number }; compatible: boolean; conflicts: Array<string | { title: string; error: string }>; changes: Array<{ field: string; from: unknown; to: unknown }> }; status: string; revision: number };
	type Snapshot = { conversation: Conversation; messages: Message[]; run: { id: string; status: string; error: string | null; usage: Usage; recoverable?: boolean; runtimeVersion?: string; requestReceipts?: Array<{ index: number; status: string; model: string; inputTokens: number; reservedOutputTokens: number; contextWindowTokens: number; finishReason?: string; requestHash?: string }> } | null; tools: ToolCard[]; questions: Question[]; approvals: Approval[]; batches: Batch[]; costBreakdowns?: CostBreakdown[] };

	let { projectId, gameId, selectedStoryTitle, authoringDirty = false, onClose, onOpenStoryEntry, onStoryChanged }: { projectId: string; gameId: string; selectedStoryTitle?: string; authoringDirty?: boolean; onClose: () => void; onOpenStoryEntry?: (id: string) => void; onStoryChanged?: () => Promise<unknown> } = $props();
	let connection=$state<AssistantConnection|null>(null),connectionReady=$state(false);
	let connectionOpen = $state(false), connectionSummary = $state(''), connectionDot = $state<'ok' | 'warn' | 'error' | 'off' | 'busy'>('busy');
	function connectionState(value:AssistantConnectionState){
		if(value.scope!==JSON.stringify({projectId,gameId}))return;
		const changed=JSON.stringify(connection)!==JSON.stringify(value.connection);
		connection=value.connection;connectionReady=value.ready;
		if(changed){selectedId='';snapshot=null;conversations=[];loadVersion++;if(connection)void load();}
	}
	let conversations = $state<Conversation[]>([]);
	let selectedId = $state('');
	let snapshot = $state<Snapshot | null>(null);
	let draft = $state('');
	let busy = $state(false);
	let modal = $state(false);
	let error = $state('');
	let customAnswer = $state('');
	let inspectedSource = $state<{ source: Source; text: string } | null>(null);
	let closeButton = $state<HTMLButtonElement | null>(null);
	let returnFocus: HTMLElement | null = null;
	let loadVersion = 0;
	const scopeKey = $derived(`${projectId}:${gameId}`);
	const pendingResponseId = $derived(snapshot?.questions?.find(question => question.status === 'pending')?.id ?? snapshot?.approvals?.find(approval => approval.status === 'pending')?.id);
	const runWorking = $derived(busy || snapshot?.run?.status === 'running' || snapshot?.run?.status === 'committing');
	const runState = $derived<'ok' | 'warn' | 'error' | 'off' | 'busy'>(snapshot?.run?.recoverable || snapshot?.run?.status === 'awaiting_input' ? 'warn' : snapshot?.run?.status === 'cancelled' ? 'off' : snapshot?.run?.status === 'failed' ? 'error' : runWorking ? 'busy' : 'ok');
	const childBatches = $derived((snapshot?.batches ?? []).filter(batch => batch.children.length));
	const activityCount = $derived((snapshot?.tools?.length ?? 0) + (snapshot?.run?.requestReceipts?.length ?? 0) + childBatches.reduce((total, batch) => total + batch.children.length, 0));

	function focusPendingResponse() {
		if (!pendingResponseId) return;
		const target = document.getElementById(`assistant-response-${pendingResponseId}`);
		target?.scrollIntoView({ block: 'nearest' });
		target?.focus({ preventScroll: true });
	}
	const args = () => ({ projectId, ...(gameId ? { gameId } : {}) });
	const command = (name: string, data: Record<string, unknown>) => postEngineCommand(gameId || '__app__', name, ['assistant.conversation.create','assistant.message.send','assistant.run.resume','assistant.question.answer','assistant.approval.review'].includes(name)?{...data,connection}:data);

	onMount(() => {
		returnFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
			? document.activeElement
			: null;
		closeButton?.focus();
		const narrowLayout = window.matchMedia('(max-width: 1399px)');
		const updateLayout = () => { modal = narrowLayout.matches; };
		updateLayout();
		narrowLayout.addEventListener('change', updateLayout);
		return () => narrowLayout.removeEventListener('change', updateLayout);
	});

	function handlePanelKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
		if (event.key !== 'Tab' || !modal) return;
		const panel = event.currentTarget as HTMLElement;
		const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')].filter(control => control.getClientRects().length > 0);
		const first = controls[0], last = controls.at(-1);
		if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
		else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
	}

	function close() {
		onClose();
		requestAnimationFrame(() => {
			const fallback = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Open Assistant"], button[aria-label="Open story actions"]'))
				.find(button => button.getClientRects().length > 0);
			(returnFocus?.isConnected ? returnFocus : fallback)?.focus();
		});
	}

	async function load() {
		const version = ++loadVersion;
		const key = scopeKey;
		const scope = args();
		const storyId = gameId || '__app__';
		error = '';
		try {
			const rows = await postEngineCommand(storyId, 'assistant.conversation.list', scope) as Conversation[];
			if (version !== loadVersion || key !== scopeKey) return;
			conversations = rows;
			const id = rows.some(row => row.id === selectedId) ? selectedId : rows[0]?.id ?? '';
			selectedId = id;
			const value = id ? await postEngineCommand(storyId, 'assistant.conversation.read', { ...scope, conversationId: id }) as Snapshot : null;
			if (version === loadVersion && key === scopeKey) snapshot = value;
		} catch (cause) {
			if (version === loadVersion) error = cause instanceof Error ? cause.message : String(cause);
		}
	}

	$effect(() => {
		if (!scopeKey) return;
		selectedId = '';
		snapshot = null;
		inspectedSource = null;
		draft = '';
		error = '';
		busy = false;
		connection=null;connectionReady=false;
		return () => { loadVersion += 1; };
	});

	$effect(() => {
		if (snapshot?.run?.recoverable || (snapshot?.run?.status !== 'running' && snapshot?.run?.status !== 'committing' && !snapshot?.tools?.some(tool => tool.job_status && ['queued', 'retry', 'running'].includes(tool.job_status)) && !snapshot?.batches?.some(batch => batch.status === 'running'))) return;
		const id = snapshot.conversation.id;
		const key = scopeKey;
		const scope = args();
		const storyId = gameId || '__app__';
		const timer = setTimeout(() => {
			void postEngineCommand(storyId, 'assistant.conversation.read', { ...scope, conversationId: id })
				.then(value => { if (key === scopeKey && selectedId === id) snapshot = value as Snapshot; })
				.catch(cause => { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); });
		}, 2_000);
		return () => clearTimeout(timer);
	});

	async function create() {
		if (busy||!connectionReady) return;
		loadVersion += 1;
		busy = true; error = '';
		const key = scopeKey;
		try {
			const value = await command('assistant.conversation.create', args()) as Snapshot;
			if (key !== scopeKey) return;
			selectedId = value.conversation.id;
			snapshot = value;
			conversations = [value.conversation, ...conversations];
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
		finally { busy = false; }
	}

	async function select(id: string) {
		loadVersion += 1;
		selectedId = id; snapshot = null; error = '';
		const key = scopeKey;
		try {
			const value = await command('assistant.conversation.read', { ...args(), conversationId: id }) as Snapshot;
			if (key === scopeKey && selectedId === id) snapshot = value;
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
	}

	async function send() {
		const content = draft.trim();
		if (!content || busy || authoringDirty || !connectionReady) return;
		loadVersion += 1;
		const key = scopeKey;
		busy = true; error = '';
		try {
			let id = selectedId;
			if (!id) {
				const created = await command('assistant.conversation.create', args()) as Snapshot;
				if (key !== scopeKey) return;
				id = created.conversation.id;
				selectedId = id;
				snapshot = created;
				conversations = [created.conversation, ...conversations];
			}
			draft = '';
			const scope = args();
			const storyId = gameId || '__app__';
			const request = postEngineCommand(storyId, 'assistant.message.send', { ...scope, conversationId: id, clientMessageId: `assistant_user_${crypto.randomUUID()}`, content,connection });
			setTimeout(() => { if (key === scopeKey && selectedId === id) void select(id); }, 500);
			const value = await request as Snapshot;
			if (key === scopeKey && selectedId === id) {
				snapshot = value;
				conversations = conversations.map(row => row.id === id ? value.conversation : row);
			}
		} catch (cause) {
			if (key === scopeKey) { draft = content; error = cause instanceof Error ? cause.message : String(cause); }
		} finally { busy = false; }
	}

	async function cancel() {
		const id = selectedId;
		const runId = snapshot?.run?.id;
		if (!id || !runId) return;
		const key = scopeKey;
		try {
			const value = await command('assistant.run.cancel', { ...args(), conversationId: id, runId }) as Snapshot;
			if (key === scopeKey && selectedId === id) snapshot = value;
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
	}

	async function resume() {
		const id = selectedId, runId = snapshot?.run?.id;
		if (!id || !runId) return;
		const key = scopeKey;
		busy = true; error = '';
		try {
			const value = await command('assistant.run.resume', { ...args(), conversationId: id, runId }) as Snapshot;
			if (key === scopeKey && selectedId === id) snapshot = value;
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
		finally { busy = false; }
	}

	async function cancelBatch(batchId: string) {
		const id = selectedId;
		if (!id) return;
		const key = scopeKey;
		try {
			const value = await command('assistant.batch.cancel', { ...args(), conversationId: id, batchId }) as Snapshot;
			if (key === scopeKey && selectedId === id) snapshot = value;
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
	}

	async function answer(question: Question, response: { optionId?: string; text?: string }) {
		if (busy || !selectedId) return;
		const key = scopeKey;
		const id = selectedId;
		busy = true; error = '';
		try {
			const pending = command('assistant.question.answer', { ...args(), conversationId: id, runId: question.run_id, questionId: question.id, expectedRevision: question.revision, response });
			setTimeout(() => { if (key === scopeKey && selectedId === id) void select(id); }, 500);
			const value = await pending as Snapshot;
			if (key === scopeKey && selectedId === id) { snapshot = value; customAnswer = ''; }
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
		finally { busy = false; }
	}

	async function reviewApproval(approval: Approval, decision: 'approve' | 'decline') {
		if (busy || !selectedId) return;
		if (decision === 'approve' && authoringDirty) { error = 'Save or discard your editor changes before approving this change.'; return; }
		const key = scopeKey;
		const id = selectedId;
		busy = true; error = '';
		try {
			const pending = command('assistant.approval.review', { ...args(), conversationId: id, runId: approval.run_id, approvalId: approval.id, expectedRevision: approval.revision, decision });
			setTimeout(() => {
				if (key !== scopeKey || selectedId !== id) return;
				void command('assistant.conversation.read', { ...args(), conversationId: id })
					.then(value => { if (key === scopeKey && selectedId === id) snapshot = value as Snapshot; })
					.catch(() => {});
			}, 500);
			const value = await pending as Snapshot;
			if (key === scopeKey && selectedId === id) {
				snapshot = value;
				if (approval.kind === 'story_edit' && decision === 'approve') await onStoryChanged?.();
			}
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
		finally { busy = false; }
	}

	async function undoStoryEdit(approval: Approval) {
		if (busy || authoringDirty || !selectedId) return;
		const key = scopeKey, id = selectedId;
		busy = true; error = '';
		try {
			const value = await command('assistant.storyEdit.undo', { ...args(), conversationId: id, approvalId: approval.id, expectedRevision: approval.revision }) as Snapshot;
			if (key === scopeKey && selectedId === id) { snapshot = value; await onStoryChanged?.(); }
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
		finally { if (key === scopeKey) busy = false; }
	}

	function sourceUrl(source: Message['source_refs'][number]) {
		if (source.kind !== 'content' && source.kind !== 'content_type') return null;
		const params = new URLSearchParams({ project: projectId, source: `${source.kind === 'content_type' ? 'content-type' : 'content'}:${source.id}@${source.revision}` });
		if (gameId) params.set('game', gameId);
		return `/?${params}`;
	}

	async function openSource(source: Source) {
		const key = scopeKey;
		if (isRetiredMountSourceRef(source.sourceRef)) { error = retiredSourceMountMessage; return; }
		try {
			const result = await command('source.file.read', { ...args(), runId: source.runId, sourceRef: source.sourceRef,
				startLine: source.startLine, lineCount: Number(source.endLine) - Number(source.startLine) + 1,
				expectedHash: source.sha256, expectedRevision: source.revision }) as { text: string };
			if (key === scopeKey) inspectedSource = { source, text: result.text };
		} catch (cause) { if (key === scopeKey) error = cause instanceof Error ? cause.message : String(cause); }
	}

	function batchCount(batch: Batch, status: string) {
		return batch.children.reduce((total, child) => total + child.targets.filter(target => target.status === status).length, 0);
	}
</script>

{#if modal}<button class="assistant-backdrop" onclick={close} aria-label="Close Assistant overlay" tabindex="-1"></button>{/if}
<div class="assistant-panel" class:is-docked={!modal} role="dialog" aria-modal={modal} aria-labelledby="assistant-title" tabindex="-1" onkeydown={handlePanelKeydown}>
	<header class="assistant-header">
		<div class="assistant-title-row">
			<span class="assistant-mark" aria-hidden="true"><Sparkles size={18} /></span>
			<h2 id="assistant-title" class="assistant-title">Assistant</h2>
			<Pill>{gameId ? 'This story' : 'Shelf documents'}</Pill>
			<IconButton bind:element={closeButton} label="Close Assistant" icon={X} class="assistant-close" onclick={close} />
		</div>
		<button type="button" class="chip connection-chip" aria-expanded={connectionOpen} aria-controls="assistant-connection" onclick={() => connectionOpen = !connectionOpen}>
			<StatusDot state={connectionDot} label={connectionReady ? 'Connection ready' : 'Connection not ready'} />
			<span class="chip-text">{connectionSummary || 'Checking connection'}</span>
			<ChevronDown size={14} class="chip-chevron" aria-hidden="true" />
		</button>
	</header>
	<ChatgptConnection {projectId} {gameId} onState={connectionState} bind:open={connectionOpen} bind:label={connectionSummary} bind:dot={connectionDot} bodyId="assistant-connection" />

	<div class="conversation-picker">
		<label for="assistant-conversation" class="ui-label">Conversation</label>
		<div class="conversation-controls">
			<select id="assistant-conversation" class="ui-select" value={selectedId} onchange={event => { if (event.currentTarget.value) void select(event.currentTarget.value); else { selectedId = ''; snapshot = null; } }} disabled={busy}><option value="">Choose conversation</option>{#each conversations as conversation}<option value={conversation.id}>{conversation.title}</option>{/each}</select>
			<Button icon={Plus} aria-label="New conversation" onclick={create} disabled={busy||!connectionReady}>New</Button>
		</div>
	</div>

	{#if snapshot?.run || busy}
		<div class="run-status" class:needs-input={snapshot?.run?.recoverable || snapshot?.run?.status === 'awaiting_input'}>
			<StatusDot state={runState} label="Run status" />
			<div class="run-status-copy" role="status">
				<strong>{snapshot?.run?.recoverable ? 'Ready to resume' : snapshot?.run?.status === 'awaiting_input' ? 'Your input is needed' : snapshot?.run?.status === 'cancelled' ? 'Assistant stopped' : snapshot?.run?.status === 'failed' ? 'Run needs attention' : runWorking ? 'Assistant is working' : 'Run complete'}</strong>
				<span>{snapshot?.run?.recoverable ? 'Continue from the saved activity below.' : snapshot?.run?.status === 'awaiting_input' ? 'Review the question or approval before continuing.' : snapshot?.run?.status === 'cancelled' ? 'You can send a new message when ready.' : snapshot?.run?.status === 'failed' ? 'The details are shown in the conversation.' : runWorking ? 'Tool activity and replies appear in this conversation.' : 'Your conversation and source references are saved.'}</span>
			</div>
			<div class="run-actions">
				{#if snapshot?.run?.recoverable}<Button size="sm" icon={Play} onclick={resume} disabled={busy||!connectionReady}>Resume</Button>{/if}
				{#if snapshot?.run?.status === 'awaiting_input' && pendingResponseId}<Button size="sm" onclick={focusPendingResponse}>View request</Button>{/if}
				{#if snapshot?.run?.recoverable || snapshot?.run?.status === 'running' || snapshot?.run?.status === 'committing' || snapshot?.run?.status === 'awaiting_input'}<Button size="sm" variant="ghost" icon={Square} onclick={cancel}>Stop</Button>{/if}
			</div>
		</div>
	{/if}

	<div class="messages" role="log" aria-label="Assistant messages">
		{#if !snapshot && selectedId}<p class="loading-message ui-hint" role="status">Loading conversation…</p>
		{:else if !snapshot?.messages?.length}
			<EmptyState icon={MessageCircle} title="Start a conversation" description={`Explore ${gameId ? 'recent events and story material' : 'your shelf documents'}, develop an idea, or ask for a specific edit. Choose a starting point, then edit and send your message.`}>
				{#snippet actions()}
					<Button size="sm" disabled={busy} onclick={() => draft = gameId ? 'Summarize the recent events in this story, with sources.' : 'Help me develop an idea for this world.'}>{gameId ? 'Catch up on the story' : 'Develop an idea'}</Button>
					<Button size="sm" disabled={busy} onclick={() => draft = 'Help me review the shelf material for details that need clarification.'}>Review my material</Button>
				{/snippet}
			</EmptyState>
		{/if}
		{#each snapshot?.messages ?? [] as message (message.id)}
			{#if !message.id.startsWith('assistant_batch_report_') || !snapshot?.batches?.some(batch => `assistant_batch_report_${batch.id}` === message.id)}
			<article class="message" class:user={message.role === 'user'}>
				<span class="sr-only">{message.role === 'user' ? 'You' : 'Assistant'}:</span>
				{#if message.status === 'failed'}<span class="invalid" role="alert"><Pill tone="warning">Invalidated reply</Pill></span>{/if}
				<p class="message-text">{message.content}</p>
				{#if runnerDesk.toolsVisible && message.role === 'assistant' && message.usage}
					{@const calls = message.usage.attemptedCalls ?? message.usage.completedCalls ?? 1}
					<Disclosure quiet summary={usageLine(message.usage)} class="message-meta">
						<p class="ui-hint">{message.usage.model ?? 'Model'} · {message.usage.totalTokens ?? 'unknown'} tokens · {calls} provider {calls === 1 ? 'call' : 'calls'} · {costLabel(message.usage)}</p>
					</Disclosure>
				{/if}
				{#if message.role === 'assistant' && message.source_refs?.length}
					<Disclosure quiet summary="Sources" meta={String(message.source_refs.length)} class="message-meta">
						<ul class="source-list">
							{#each message.source_refs as source, index (index)}
								{@const url = sourceUrl(source)}
								<li>{#if url}<a class="ui-link" href={url} data-sveltekit-reload>{source.id} · revision {source.revision}</a>{:else if source.kind === 'file' && isRetiredMountSourceRef(source.sourceRef)}<span>{source.id} · revision {source.revision} · unavailable — external source folders are retired</span>{:else if source.kind === 'file'}<button type="button" class="ui-link source-link" onclick={() => openSource(source)}>Open {source.id} · lines {source.startLine}–{source.endLine} · revision {source.revision}</button>{:else if source.kind === 'story_entry' && onOpenStoryEntry}<button type="button" class="ui-link source-link" onclick={() => onOpenStoryEntry?.(source.id)}>Open story source {source.id} · version {source.revision}</button>{:else}<span>{source.id} · version {source.revision}</span>{/if}</li>
							{/each}
						</ul>
					</Disclosure>
				{/if}
				{#if message.role === 'user'}
					{@const breakdown = snapshot?.costBreakdowns?.find(row => row.userMessageId === message.id)}
					{#if runnerDesk.toolsVisible && breakdown}
						<Disclosure quiet summary="Cost breakdown" class="message-meta">
							<p class="ui-hint">Assistant · {breakdown.assistant.attemptedCalls ?? 0} provider calls · {breakdown.assistant.totalTokens ?? 'unknown'} tokens · {costLabel(breakdown.assistant)}</p>
							<p class="ui-hint">Subagents · {breakdown.subagents.attemptedCalls ?? 0} provider calls · {breakdown.subagents.totalTokens ?? 'unknown'} tokens · {costLabel(breakdown.subagents)}</p>
							<p class="ui-hint">Images · {breakdown.images.requests} requested · {breakdown.images.completed} completed · {breakdown.images.requests ? imageUsageCostLabel({ costUsd: breakdown.images.providerCostUsd, estimatedCostUsd: breakdown.images.estimatedCostUsd }) : 'no image cost'}</p>
						</Disclosure>
					{/if}
					{#each snapshot?.batches?.filter(batch => batch.user_message_id === message.id) ?? [] as batch (batch.id)}
						<section class="batch" aria-label="Assistant batch progress">
							<div class="batch-head">
								<StatusDot state={batch.status === 'running' || batch.status === 'planned' ? 'busy' : batch.status === 'failed' ? 'error' : batch.status === 'cancelled' ? 'off' : 'ok'} label={`Batch ${batch.status}`} />
								<strong>Subagents · {batch.status}</strong>
								{#if batch.status === 'running' || batch.status === 'planned'}<Button size="sm" variant="ghost" icon={Square} class="batch-stop" onclick={() => cancelBatch(batch.id)}>Stop batch</Button>{/if}
							</div>
							<p class="batch-objective">{batch.objective}</p>
							<p class="ui-hint">{batchCount(batch, 'applied')} applied · {batchCount(batch, 'conflict')} conflicted · {batchCount(batch, 'failed')} failed · {batchCount(batch, 'skipped')} skipped · {batchCount(batch, 'cancelled')} cancelled · {batchCount(batch, 'pending') + batchCount(batch, 'running')} pending</p>
							{#if runnerDesk.toolsVisible}<p class="ui-hint">{batch.model} · {compactTokens(batch.usage.totalTokens)} tokens · {costLabel(batch.usage)}{#if batch.budget?.maxCostUsd != null}{' · cap $'}{batch.budget.maxCostUsd}{/if}</p>{/if}
							{#if batch.finalReport}
								<p class="batch-report"><strong>Final report</strong> · {batch.finalReport}</p>
								{#if batch.reportSources?.length}
									<Disclosure quiet summary="Spot-check sources" meta={String(batch.reportSources.length)}>
										<ul class="source-list">{#each batch.reportSources as source, index (index)}{@const url = sourceUrl(source)}<li>{#if url}<a class="ui-link" href={url} data-sveltekit-reload>{source.id} · revision {source.revision}</a>{:else}<span>{source.id} · revision {source.revision}</span>{/if}</li>{/each}</ul>
									</Disclosure>
								{/if}
							{/if}
						</section>
					{/each}
				{/if}
			</article>
			{/if}
		{/each}

		{#if activityCount}
			<Disclosure summary="Activity" meta={String(activityCount)} class="activity">
				<div class="activity-body">
					{#each snapshot?.tools ?? [] as tool (tool.run_id + tool.call_id)}
						<div class="activity-row">
							<p class="activity-title">{tool.tool} · {tool.status}</p>
							{#if tool.tool === 'folder' && tool.result}<p class="ui-hint">{tool.result.applied ? 'Applied' : 'Reviewed'} folder {tool.result.operation ?? 'action'}{#if tool.result.path} · {tool.result.path}{:else if tool.result.from && tool.result.to} · {tool.result.from} → {tool.result.to}{/if}{#if tool.result.counts} · {tool.result.counts.folders} folders, {tool.result.counts.documents} documents, {tool.result.counts.canonical} canonical records{:else if tool.result.total != null} · {tool.result.total} paths{/if}</p>{/if}
							{#if tool.result?.applied && tool.tool !== 'folder'}
								<p class="ui-hint">Applied {tool.result.title ?? tool.result.itemId ?? tool.result.typeId} · revision {tool.result.beforeRevision ?? 'new'} → {tool.result.afterRevision}{#if tool.result.changedFields?.length} · {tool.result.changedFields.join(', ')}{/if}</p>
								{#if tool.result.afterRevision && (tool.result.itemId || tool.result.typeId)}{@const url = sourceUrl({ kind: tool.result.typeId ? 'content_type' : 'content', id: (tool.result.typeId ?? tool.result.itemId)!, revision: tool.result.afterRevision })}{#if url}<a class="ui-link" href={url} data-sveltekit-reload>Open {tool.result.typeId ? 'type' : 'document'}</a>{/if}{/if}
							{/if}
							{#if tool.tool === 'generateImage' && tool.result?.jobId}
								<p class="ui-hint">Image job {tool.job_status ?? 'queued'} · {tool.result.jobId}</p>
								{#if tool.image_result?.url}<img src={tool.image_result.url} alt="Assistant artwork" class="generated-image" />{:else if tool.image_result?.assetId}<PrivateImagePreview assetId={tool.image_result.assetId} {projectId} {gameId} alt="Assistant artwork" />{/if}
								{#if runnerDesk.toolsVisible && tool.job_status === 'complete'}<p class="ui-hint">{#if tool.image_usage?.total_tokens != null || tool.image_usage?.totalTokens != null}{tool.image_usage?.total_tokens ?? tool.image_usage?.totalTokens} image tokens · {/if}{imageUsageCostLabel(tool.image_usage)}</p>{/if}
								{#if tool.job_error}<p class="ui-error" role="alert">{playerProblemLine(tool.job_error)}</p>{/if}
							{/if}
							{#if tool.tool === 'subagent' && tool.result?.batchId}<p class="ui-hint">Batch {tool.result.batchId} · {tool.result.status}{#if tool.result.targetCount != null} · {tool.result.targetCount} targets in {tool.result.childCount} children{/if}</p>{/if}
							{#if runnerDesk.toolsVisible && tool.result}<CodeBlock value={tool.result} label="Raw" />{/if}
							{#if tool.error}<p class="ui-error" role="alert">{playerProblemLine(tool.error)}</p>{/if}
						</div>
					{/each}
					{#each childBatches as batch (batch.id)}
						<p class="activity-group">Subagents · {batch.objective}</p>
						{#each batch.children as child (child.id)}
							<Disclosure quiet summary={`Child ${child.ordinal + 1} · ${child.status} · ${child.targets.filter(target => target.status === 'applied').length}/${child.targets.length} applied${child.targets.some(target => target.status === 'conflict') ? ` · ${child.targets.filter(target => target.status === 'conflict').length} conflicted` : ''}${child.targets.some(target => target.status === 'skipped') ? ` · ${child.targets.filter(target => target.status === 'skipped').length} skipped` : ''}`}>
								{#if runnerDesk.toolsVisible}<p class="ui-hint">{compactTokens(child.usage?.totalTokens)} tokens · {child.usage ? costLabel(child.usage) : 'cost unknown'}{#if child.started_at} · started {new Date(child.started_at).toLocaleString()}{/if}{#if child.finished_at} · finished {new Date(child.finished_at).toLocaleString()}{/if}</p>{/if}
								{#if child.error}<p class="ui-error" role="alert">{playerProblemLine(child.error)}</p>{/if}
								<ul class="target-list">
									{#each child.targets as target (target.item_id)}
										{@const url = sourceUrl({ kind: 'content', id: target.item_id, revision: target.committed_revision ?? target.expected_revision })}
										<li>{#if url}<a class="ui-link" href={url} data-sveltekit-reload>{target.item_id}</a>{:else}<span>{target.item_id}</span>{/if} · {target.status}{#if target.committed_revision} · revision {target.committed_revision}{/if}{#if target.result?.changedFields?.length} · {target.result.changedFields.join(', ')}{/if}{#if target.result?.reason} · {target.result.reason}{/if}{#if target.error}<span class="ui-error" role="alert"> · {target.error}</span>{/if}</li>
									{/each}
								</ul>
							</Disclosure>
						{/each}
					{/each}
					{#if snapshot?.run?.requestReceipts?.length}
						<p class="activity-group">Model requests · {snapshot.run.runtimeVersion}</p>
						{#each snapshot.run.requestReceipts as receipt}
							<div class="activity-row">
								<p class="ui-hint">{receipt.index}. {receipt.model} · {receipt.status} · {receipt.inputTokens} input / {receipt.reservedOutputTokens} output allowance{receipt.finishReason ? ` · ${receipt.finishReason}` : ''}</p>
								<CodeBlock value={receipt} label="Raw" />
							</div>
						{/each}
					{/if}
				</div>
			</Disclosure>
		{/if}

		{#if inspectedSource}
			<section class="source-range" aria-label="Source range">
				<div class="source-range-head">
					<p class="activity-title">{inspectedSource.source.id} · lines {inspectedSource.source.startLine}–{inspectedSource.source.endLine}</p>
					<Button size="sm" variant="ghost" onclick={() => { inspectedSource = null; }}>Close source</Button>
				</div>
				<p class="ui-hint">Revision {inspectedSource.source.revision} · {inspectedSource.source.sha256}</p>
				<pre class="ui-code">{inspectedSource.text}</pre>
			</section>
		{/if}

		{#each snapshot?.questions ?? [] as question (question.id)}
			<section class="request" id={`assistant-response-${question.id}`} tabindex="-1" aria-label="Assistant question">
				<p class="request-title">{question.prompt}</p>
				{#if question.status === 'pending'}
					<div class="request-actions">{#each question.options as option}<Button onclick={() => answer(question, { optionId: option.id })} disabled={busy}>{option.label}</Button>{/each}</div>
					{#if question.allow_custom}
						<label for={`assistant-answer-${question.id}`} class="ui-label">Another answer</label>
						<textarea id={`assistant-answer-${question.id}`} class="ui-textarea" bind:value={customAnswer} rows="2" maxlength="1000"></textarea>
						<div class="request-actions"><Button variant="primary" size="sm" onclick={() => answer(question, { text: customAnswer.trim() })} disabled={busy || !customAnswer.trim()}>Submit answer</Button></div>
					{/if}
				{:else if question.status === 'answered'}<p class="ui-hint">Answered: {question.response?.label ?? question.response?.text ?? question.response?.optionId}</p>
				{:else if question.status === 'cancelled'}<p class="ui-hint">Question cancelled.</p>{/if}
			</section>
		{/each}
		{#each snapshot?.approvals ?? [] as approval (approval.id)}
			<section class="request" id={`assistant-response-${approval.id}`} tabindex="-1" aria-label={approval.kind === 'story_edit' ? 'Assistant story edit review' : approval.kind === 'layout_clear' ? 'Assistant layout clear review' : 'Assistant restore review'}>
				<p class="request-title">{approval.kind === 'story_edit' ? `Edit ${approval.preview.title ?? 'story entry'}` : approval.kind === 'layout_clear' ? `Clear layout of ${approval.preview.title ?? 'type'} (${approval.request.id})` : `Restore ${approval.preview.title ?? approval.request.targetKind} (${approval.request.id}) to revision ${approval.request.targetRevision}`}</p>
				{#if approval.kind === 'story_edit'}<p class="ui-hint">{approval.preview.kind} · {selectedStoryTitle ?? approval.preview.storyTitle ?? 'Selected story'}</p>{#if approval.preview.reason}<p class="request-text">{approval.preview.reason}</p>{/if}{/if}
				<p class="ui-hint">Current revision {typeof approval.preview.currentRevision === 'number' ? approval.preview.currentRevision : `${approval.preview.currentRevision.recordVersion} / workspace ${approval.preview.currentRevision.metadataRevision}`}. {approval.status === 'pending' ? 'Review the proposed changes before applying.' : approval.result?.undone ? 'Undone as a new revision.' : `Review ${approval.status}.`}</p>
				{#if runnerDesk.toolsVisible && approval.kind === 'layout_clear' && approval.preview.impact}<p class="ui-hint">{approval.preview.impact.inherited} documents inherit this type’s context mode; estimated preload {approval.preview.impact.estimatedTokens} tokens.</p>{/if}
				{#each approval.preview.changes as change, index (`${index}:${change.field}`)}
					<Disclosure summary={change.field} open={approval.kind === 'story_edit'}>
						<div class="diff">
							<div><p class="ui-hint">Current</p><pre class="ui-code">{JSON.stringify(change.from, null, 2)}</pre></div>
							<div><p class="ui-hint">After approval</p><pre class="ui-code">{JSON.stringify(change.to, null, 2)}</pre></div>
						</div>
					</Disclosure>
				{/each}
				{#each approval.preview.conflicts as conflict, index (index)}<p class="ui-error" role="alert">{typeof conflict === 'string' ? conflict : `${conflict.title}: ${conflict.error}`}</p>{/each}
				{#if approval.status === 'pending'}
					<div class="request-actions">
						<Button variant="primary" icon={Check} onclick={() => reviewApproval(approval, 'approve')} disabled={busy || authoringDirty || !approval.preview.compatible}>{approval.kind === 'story_edit' ? 'Apply story edit' : `Approve ${approval.kind === 'layout_clear' ? 'layout clear' : 'restore'} as new revision`}</Button>
						<Button variant="ghost" onclick={() => reviewApproval(approval, 'decline')} disabled={busy}>{approval.kind === 'story_edit' ? 'Cancel edit' : 'Decline'}</Button>
					</div>
				{/if}
				{#if approval.kind === 'story_edit' && approval.status === 'approved' && !approval.result?.undone}
					<div class="request-actions"><Button icon={RotateCcw} onclick={() => undoStoryEdit(approval)} disabled={busy || authoringDirty}>Undo story edit</Button></div>
					<p class="ui-hint">Undo restores only these fields while this entry stays unchanged. History keeps both revisions.</p>
				{/if}
			</section>
		{/each}
		{#if snapshot?.run?.status === 'failed'}<p class="ui-error" role="alert">{playerProblemLine(snapshot.run.error)}</p>{/if}
		{#if runnerDesk.toolsVisible && (snapshot?.run?.status === 'failed' || snapshot?.run?.status === 'cancelled') && snapshot.run.usage.attemptedCalls}<p class="ui-hint">{snapshot.run.usage.completedCalls ?? 0} of {snapshot.run.usage.attemptedCalls} provider attempts have recorded usage · {snapshot.run.usage.totalTokens ?? 'unknown'} total tokens · {costLabel(snapshot.run.usage)}</p>{/if}
	</div>

	{#if error || authoringDirty}
		<div class="assistant-notices">
			{#if error}<Notice tone="danger">{playerProblemLine(error)}</Notice>{/if}
			{#if authoringDirty}<Notice tone="warning">Save or discard your editor changes before sending an Assistant request or applying or undoing a change.</Notice>{/if}
		</div>
	{/if}
	<form class="assistant-composer" onsubmit={event => { event.preventDefault(); void send(); }}>
		<label for="assistant-draft" class="ui-label">Ask your Assistant</label>
		<textarea id="assistant-draft" class="ui-textarea" bind:value={draft} rows="3" maxlength="8000" placeholder="Explore your story or propose an edit to its characters, places, items or factions."></textarea>
		<div class="composer-footer">
			{#if connectionReady}
				<span class="ui-hint">Messages stay with {gameId ? 'this story' : 'these shelf documents'}.</span>
			{:else}
				<span class="ui-hint">The assistant cannot send yet. <button type="button" class="ui-link" onclick={() => connectionOpen = true}>Check the connection</button>, then try again.</span>
			{/if}
			<Button type="submit" variant="primary" iconEnd={ArrowUp} disabled={busy || !connectionReady || authoringDirty || !draft.trim() || snapshot?.run?.status === 'running' || snapshot?.run?.status === 'awaiting_input' || snapshot?.run?.status === 'committing'}>Send</Button>
		</div>
	</form>
</div>

<style>
	.assistant-backdrop { position: fixed; inset: 0; z-index: calc(var(--z-dialog) - 1); background: var(--bg-scrim); cursor: default; }
	.assistant-panel { position: fixed; z-index: var(--z-dialog); right: 0; top: var(--visual-viewport-offset-top, 0px); height: var(--visual-viewport-height, 100dvh); width: min(480px, 100vw); display: flex; flex-direction: column; min-height: 0; padding-top: env(safe-area-inset-top, 0px); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-primary); outline: none; }
	/* Docked, it is part of the page: sheets and Settings (z-sheet) open over it instead of under its edge. */
	.assistant-panel.is-docked { z-index: calc(var(--z-sheet) - 1); background: var(--bg-secondary); box-shadow: -1px 0 0 var(--border-secondary); }

	.assistant-header { display: grid; gap: var(--space-2); flex-shrink: 0; padding: var(--space-4) var(--space-4) var(--space-3) var(--space-5); }
	.assistant-title-row { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
	.assistant-mark { display: inline-flex; color: var(--text-accent); }
	.assistant-title { margin-right: var(--space-1); color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; }
	.assistant-header :global(.assistant-close) { margin-left: auto; }
	.connection-chip { justify-self: start; max-width: 100%; min-height: 30px; padding: 4px 10px; }
	.chip-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.connection-chip :global(.chip-chevron) { flex-shrink: 0; color: var(--text-muted); transition: transform var(--dur-2) var(--ease-out); }
	.connection-chip[aria-expanded='true'] :global(.chip-chevron) { transform: rotate(180deg); }

	.conversation-picker { display: grid; flex-shrink: 0; gap: 6px; padding: var(--space-3) var(--space-5); box-shadow: 0 -1px 0 var(--border-secondary); }
	.conversation-controls { display: flex; gap: var(--space-2); min-width: 0; }
	.conversation-controls .ui-select { flex: 1 1 auto; min-width: 0; text-overflow: ellipsis; }

	.run-status { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-3); padding: var(--space-3) var(--space-5); background: var(--tint-1); }
	.run-status.needs-input { background: var(--warning-soft); }
	.run-status-copy { display: grid; flex: 1 1 auto; gap: 2px; min-width: 0; }
	.run-status-copy strong { font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.run-status-copy span { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.run-actions { display: flex; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-1); max-width: 50%; }
	.run-actions:empty { display: none; }

	.messages { display: flex; flex: 1 1 auto; flex-direction: column; gap: var(--space-5); min-height: 0; overflow: auto; overscroll-behavior: contain; padding: var(--space-5); scrollbar-gutter: stable; }
	.messages > :global(.empty) { margin: auto 0; }
	.loading-message { padding: var(--space-8) 0; text-align: center; }
	.message { display: grid; gap: var(--space-2); min-width: 0; }
	.message-text { color: var(--text-primary); font-size: var(--fs-14); line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
	/* .messages is a flex column, so the bubble sits flush right with align-self, not justify-self. */
	.message.user { align-self: flex-end; justify-items: end; max-width: 88%; }
	.message.user .message-text { padding: 10px 14px; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.message.user > :global(.message-meta), .message.user > .batch { justify-self: stretch; }
	.invalid { display: inline-flex; }
	.source-list, .target-list { display: grid; gap: 4px; font-size: var(--fs-12); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.source-link { padding: 0; text-align: left; font-size: var(--fs-12); overflow-wrap: anywhere; }

	.batch { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-3); border-radius: var(--r-md); background: var(--tint-1); text-align: left; }
	.batch-head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; font-size: var(--fs-13); }
	.batch-head :global(.batch-stop) { margin-left: auto; }
	.batch-objective, .batch-report { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }

	.messages :global(.activity) { flex-shrink: 0; }
	.activity-body { display: grid; gap: var(--space-3); min-width: 0; }
	.activity-row { display: grid; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
	.activity-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); overflow-wrap: anywhere; }
	.activity-group { margin-top: var(--space-1); color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.generated-image { display: block; max-width: 100%; max-height: 20rem; margin-top: var(--space-2); border-radius: var(--r-lg); object-fit: contain; }

	.source-range { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); border-radius: var(--r-md); background: var(--tint-1); }
	.source-range-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; }
	.source-range .ui-code { max-height: 40vh; }

	.request { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-4); border-radius: var(--r-lg); background: var(--accent-soft); overflow-wrap: anywhere; }
	.request:focus { outline: none; }
	.request:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
	.request-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.request-text { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.request-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.request-actions :global(.ui-btn) { white-space: normal; text-align: left; }
	.diff { display: grid; gap: var(--space-2); min-width: 0; }
	.diff > div { display: grid; gap: 4px; min-width: 0; }
	.diff .ui-code { max-height: 16rem; }

	.assistant-notices { display: grid; flex-shrink: 0; gap: var(--space-2); max-height: 20vh; overflow: auto; padding: var(--space-2) var(--space-5) 0; }
	.assistant-composer { display: grid; flex-shrink: 0; gap: var(--space-2); padding: var(--space-3) var(--space-5) max(var(--space-4), env(safe-area-inset-bottom, 0px)); box-shadow: 0 -1px 0 var(--border-secondary); }
	.assistant-composer .ui-textarea { min-height: 74px; max-height: 22vh; line-height: 1.6; }
	.composer-footer { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
	.composer-footer .ui-link { padding: 0; font-size: inherit; }

	@media (max-width: 639px) {
		.assistant-header { padding-inline: var(--space-4) var(--space-3); }
		.conversation-picker, .run-status, .messages, .assistant-notices { padding-inline: var(--space-4); }
		.assistant-composer { padding-inline: var(--space-4); }
	}
	@media (max-height: 650px) {
		.assistant-header { padding-block: var(--space-2); }
		.conversation-picker { padding-block: var(--space-2); }
		.assistant-composer { padding-top: var(--space-2); }
		.assistant-composer .ui-textarea { min-height: 54px; }
	}
</style>
