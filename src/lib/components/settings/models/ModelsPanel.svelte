<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { CircleCheck, Loader2, RefreshCw, TriangleAlert } from 'lucide-svelte';
	import { MODEL_ROLES, modelRoleIds, type ModelRoleId, type ModelSettingsTaskView } from '$lib/contracts/modelTasks';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import { connectionKey, connectionOf, modelReadiness, rolePrimaryTask, type ModelConnection, type ModelSettingsIntent } from '$lib/services/modelRolePlanner';
	import {
		getModelSettings,
		loadRecentCalls,
		saveIntent,
		type ModelSettingsView,
		type RecentCallTaskId,
		type RecentCalls,
	} from '$lib/services/modelSettingsClient';
	import { refreshTerminalLlmSettings } from '$lib/services/terminalSettings';
	import AdvancedModels from './AdvancedModels.svelte';
	import ConnectionsStrip from './ConnectionsStrip.svelte';
	import RoleRow from './RoleRow.svelte';
	import { mergeConnections, type CommitResult, type ConnectionFormRequest } from './ModelPicker.svelte';

	interface Props {
		onNavigate: (tab: string, focusRole?: ModelRoleId) => void;
		/** True while a typed provider key is unsaved; settings then guards navigation. */
		onDirtyChange: (dirty: boolean) => void;
		/** Scroll to and highlight this job's row after loading (e.g. from Images → Change in Models). */
		focusRole?: ModelRoleId;
		/** The navigation guard's message, shown on the connection form holding the key. */
		navigationNotice?: string;
	}

	let { onNavigate, onDirtyChange, focusRole, navigationNotice = '' }: Props = $props();

	/** The task whose api_call_logs rows give a row its recent-calls line. */
	const RECENT_TASK: Partial<Record<ModelRoleId, RecentCallTaskId>> = { gameMaster: 'narrative', classifier: 'classifier', summaries: 'memory', decisions: 'actorDecision' };
	const CORE_ROLES = ['gameMaster', 'classifier', 'summaries'] as const;

	let view = $state<ModelSettingsView | null>(null);
	let recentCalls = $state<Record<RecentCallTaskId, RecentCalls | null> | null>(null);
	let loading = $state(false);
	let loadError = $state('');
	let loadedAt = $state<Date | null>(null);
	let status = $state('');
	let conflict = $state<{ summary: string; intent: ModelSettingsIntent } | null>(null);
	let conflictBusy = $state(false);
	let openPanel = $state<string | null>(null);
	let connectionForm = $state<ConnectionFormRequest | null>(null);
	let extraConnections = $state<ModelConnection[]>([]);
	let keyDirty = $state(false);
	let draftDirty = $state(false);
	let highlight = $state<{ kind: 'role' | 'connection'; id: string } | null>(null);
	/** Shown on the connection form when a typed key kept it open. */
	let formNotice = $state('');
	let loadRequest = 0;
	let savesInFlight = 0;
	/** Saves run one after another, each planned from the view the previous one left. */
	let saveQueue: Promise<unknown> = Promise.resolve();
	let formNonce = 0;
	let highlightTimer: ReturnType<typeof setTimeout> | undefined;

	const connections = $derived(view ? mergeConnections(view, extraConnections) : []);
	const readiness = $derived(view ? modelReadiness(view) : null);
	const readySummary = $derived.by(() => {
		if (!view) return '';
		const parts: Array<{ labels: string[]; model: string; provider: string }> = [];
		for (const role of CORE_ROLES) {
			const provenance = rolePrimaryTask(view, role)?.provenance;
			if (!provenance?.model) continue;
			const provider = providerName(provenance.providerType ?? '');
			const same = parts.find(part => part.model === provenance.model && part.provider === provider);
			if (same) same.labels.push(MODEL_ROLES[role].label);
			else parts.push({ labels: [MODEL_ROLES[role].label], model: provenance.model, provider });
		}
		let previous = '';
		return parts.map(part => {
			const names = part.labels.length > 1 ? `${part.labels.slice(0, -1).join(', ')} and ${part.labels.at(-1)}` : part.labels[0];
			const text = `${names} ${part.model}${part.provider !== previous ? ` on ${part.provider}` : ''}`;
			previous = part.provider;
			return text;
		}).join(' · ');
	});

	function errorText(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	/** A save makes any load still in flight stale: its answer may predate the save and would put the old view back. */
	function supersedeLoads() {
		loadRequest += 1;
		loading = false;
	}

	async function load(): Promise<void> {
		const request = ++loadRequest;
		loading = true;
		try {
			const [next, calls] = await Promise.all([getModelSettings(), loadRecentCalls().catch(() => null)]);
			if (request !== loadRequest) return;
			view = next;
			recentCalls = calls;
			loadedAt = new Date();
			loadError = '';
		} catch (error) {
			if (request === loadRequest) loadError = errorText(error);
		} finally {
			if (request === loadRequest) loading = false;
		}
	}

	async function refresh() {
		status = '';
		await load();
		// Keep the browser mirror (Memory budget, suggestions gate, Prompts) in step with the server.
		await refreshTerminalLlmSettings().catch(() => undefined);
	}

	/**
	 * Every model change: plan from the current view, one revision-checked save, conflict
	 * handling in saveIntent. Changes queue, so controls stay usable while one saves and two
	 * quick edits never conflict with each other.
	 */
	function commit(intent: ModelSettingsIntent, summary: string): Promise<CommitResult> {
		const run = saveQueue.then(() => commitNow(intent, summary));
		saveQueue = run;
		return run;
	}

	async function commitNow(intent: ModelSettingsIntent, summary: string): Promise<CommitResult> {
		if (!view) return { ok: false, error: 'Model settings are still loading.' };
		status = '';
		savesInFlight += 1;
		supersedeLoads();
		try {
			const outcome = await saveIntent(() => view!, next => { view = next; }, intent, summary);
			if (outcome.status === 'conflict') {
				conflict = { summary: outcome.summary, intent: outcome.intent };
				return { ok: false, error: '' };
			}
			if (outcome.status === 'saved') {
				loadedAt = new Date();
				status = summary;
				conflict = null;
			}
			return { ok: true };
		} catch (error) {
			return { ok: false, error: errorText(error) };
		} finally {
			savesInFlight -= 1;
			supersedeLoads();
		}
	}

	async function applyAgain() {
		if (!conflict) return;
		const pending = conflict;
		conflict = null;
		conflictBusy = true;
		const result = await commit(pending.intent, pending.summary);
		conflictBusy = false;
		if (!result.ok && result.error) status = `Not applied: ${result.error}`;
	}

	function togglePanel(key: string) {
		openPanel = openPanel === key ? null : key;
		// One inline panel at a time; a typed key keeps its form open.
		if (openPanel && !keyDirty) connectionForm = null;
	}

	/** A typed, unsaved key keeps its form: no other form, chip, Close or Escape replaces it. False when kept. */
	function keepTypedKey(): boolean {
		if (!keyDirty) return false;
		formNotice = 'Save or clear the key you typed first.';
		document.getElementById('model-connections')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
		return true;
	}

	function openForm(request: Omit<ConnectionFormRequest, 'nonce'> | null): boolean {
		if (keepTypedKey()) return false;
		connectionForm = request ? { ...request, nonce: ++formNonce } : null;
		if (request) openPanel = null;
		return true;
	}

	/** "Add key…" from a picker: open the add form in Connections and leave the picker open. */
	async function addKey(providerType?: string, keyRef?: string) {
		if (keepTypedKey()) return;
		connectionForm = { key: null, providerType, keyRef, nonce: ++formNonce };
		await tick();
		document.getElementById('model-connections')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	function connectionAdded(connection: ModelConnection) {
		const key = connectionKey(connection);
		if (!extraConnections.some(item => connectionKey(item) === key)) extraConnections = [...extraConnections, connectionOf(connection)];
	}

	function flash(next: { kind: 'role' | 'connection'; id: string }) {
		highlight = next;
		clearTimeout(highlightTimer);
		highlightTimer = setTimeout(() => { highlight = null; }, 2000);
	}

	async function focusRow(role: ModelRoleId) {
		await tick();
		document.getElementById(`model-role-${role}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		flash({ kind: 'role', id: role });
	}

	/** Status-strip Fix: a missing key points at its connection, anything else at the job's row. */
	function fix(task: ModelSettingsTaskView) {
		const profile = view?.profiles.find(item => item.id === task.provenance.profileId);
		if (profile && /needs an API key/i.test(task.provenance.reason ?? '')) {
			document.getElementById('model-connections')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
			flash({ kind: 'connection', id: connectionKey(profile) });
			return;
		}
		void focusRow(task.definition.role);
	}

	function clock(date: Date | null): string {
		return date ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
	}

	$effect(() => { onDirtyChange(keyDirty); });
	$effect(() => { if (!keyDirty) formNotice = ''; });
	// The typed key goes with this panel, so settings must stop guarding for it.
	onDestroy(() => onDirtyChange(false));

	onMount(() => {
		void load().then(() => { if (focusRole && view) void focusRow(focusRole); });
		const onVisibility = () => {
			// Pick up changes from another device or tab, unless an editor holds unsaved input.
			if (document.visibilityState === 'visible' && !keyDirty && !draftDirty && savesInFlight === 0) void load();
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => {
			document.removeEventListener('visibilitychange', onVisibility);
			clearTimeout(highlightTimer);
			loadRequest += 1;
		};
	});
</script>

<div class="models-panel">
	<div class="models-status">
		<div class="models-status-main">
			{#if !view}
				<span class="models-status-title">{#if loading}<Loader2 class="h-4 w-4 animate-spin text-[var(--text-muted)]" /> Loading model settings…{:else}Model settings are not loaded{/if}</span>
			{:else if readiness?.ready}
				<span class="models-status-title"><CircleCheck class="h-5 w-5 shrink-0 text-success" /> Ready to play</span>
				{#if readySummary}<span class="models-status-line">{readySummary}</span>{/if}
			{:else}
				<span class="models-status-title"><TriangleAlert class="h-5 w-5 shrink-0 text-warning" /> Turns can't run yet</span>
				{#each readiness?.failing ?? [] as task (task.definition.id)}
					<span class="models-status-line models-failing">
						<span class="min-w-0 flex-1"><strong>{task.definition.label}:</strong> {task.provenance.reason ?? 'Needs setup.'}</span>
						<button type="button" class="ui-btn" onclick={() => fix(task)}>Fix</button>
					</span>
				{/each}
			{/if}
			{#each readiness?.warnings ?? [] as warning (warning.taskId)}
				<span class="models-status-line is-warn"><TriangleAlert class="inline h-3.5 w-3.5" /> {warning.message}</span>
			{/each}
			{#if loadError}<span class="models-status-line is-error" role="alert">Could not load model settings: {loadError}</span>{/if}
		</div>
		<div class="models-status-side">
			<button type="button" class="ui-icon-btn" aria-label="Reload model settings" title="Reload model settings" disabled={loading} onclick={refresh}>
				<RefreshCw class="h-4 w-4 {loading ? 'animate-spin' : ''}" />
			</button>
			{#if loadedAt}<span class="models-status-time">Loaded {clock(loadedAt)}</span>{/if}
		</div>
	</div>

	{#if conflict}
		<div class="models-conflict" role="alert">
			<span>Settings changed on another device or tab. The values shown are current. Your change ({conflict.summary}) was not applied.</span>
			<div class="flex flex-wrap gap-2">
				<button type="button" class="ui-btn ui-btn--primary" disabled={conflictBusy} onclick={applyAgain}>Apply my change again</button>
				<button type="button" class="ui-btn" onclick={() => conflict = null}>Discard</button>
			</div>
		</div>
	{/if}
	{#if status}<span class="models-saved" role="status">{status}</span>{/if}

	{#if view}
		<ConnectionsStrip {view} {connections} form={connectionForm} highlightKey={highlight?.kind === 'connection' ? highlight.id : null} notice={navigationNotice || formNotice}
			onOpenForm={openForm} onIntent={commit} onViewChange={next => { supersedeLoads(); view = next; loadedAt = new Date(); }} onConnectionAdded={connectionAdded}
			onDirtyChange={dirty => keyDirty = dirty} />

		<section class="models-section" aria-labelledby="models-jobs-title">
			<div class="models-section-head">
				<h4 id="models-jobs-title">Jobs</h4>
				<p>Each job's model, as the server runs it. Changing one job never changes another unless you choose "Everything using it".</p>
			</div>
			<div class="models-rows">
				{#each modelRoleIds.filter(id => id !== 'image') as role (role)}
					{@const recentTask = RECENT_TASK[role]}
					<RoleRow {view} {role} {connections} calls={recentTask ? recentCalls?.[recentTask] ?? null : undefined} {openPanel}
						highlighted={highlight?.kind === 'role' && highlight.id === role} onTogglePanel={togglePanel} onClosePanel={() => openPanel = null}
						onIntent={commit} {onNavigate} onAddKey={addKey} onDraftDirty={dirty => draftDirty = dirty} />
				{/each}
			</div>
		</section>

		<AdvancedModels {view} {connections} {openPanel} onTogglePanel={togglePanel} onClosePanel={() => openPanel = null} onIntent={commit} {onNavigate} onAddKey={addKey} />
	{/if}
</div>

<style>
	.models-panel { display: grid; gap: 18px; min-width: 0; }
	.models-status { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 18px 20px; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.models-status-main { display: grid; flex: 1 1 18rem; gap: 6px; min-width: 0; }
	.models-status-title { display: flex; align-items: center; gap: 9px; color: var(--text-primary); font: var(--weight-medium) 15px/1.4 var(--font-ui); }
	.models-status-line { color: var(--text-secondary); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
	.models-status-line.is-warn { color: var(--warning); }
	.models-status-line.is-error { color: var(--danger); }
	.models-failing { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 8px 0; border-top: 1px solid var(--border-secondary); }
	.models-failing strong { color: var(--text-primary); font-weight: 500; }
	.models-status-side { display: flex; align-items: center; gap: 10px; }
	.models-status-time { color: var(--text-muted); font-size: var(--fs-12); white-space: nowrap; }
	.models-conflict { display: grid; gap: 10px; padding: 14px 16px; border: 1px solid color-mix(in srgb, var(--warning) 35%, transparent); border-radius: var(--r-md); background: color-mix(in srgb, var(--warning) 6%, var(--bg-primary)); color: var(--text-primary); font-size: var(--fs-12); line-height: 1.6; }
	.models-saved { padding: 9px 12px; border: 1px solid color-mix(in srgb, var(--success) 30%, transparent); border-radius: var(--r-md); background: var(--bg-primary); color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.models-rows { display: grid; min-width: 0; }
	@media (max-width: 639px) {
		.models-status { padding: 16px; }
	}
	/* Models fields keep their reference look (42px, 12px text). These used to be Settings-wide overrides;
	   they now live with the panel they style. The onboarding wizard styles its own reused fields. */
	.models-panel :global(input:not([type='checkbox']):not([type='range'])),
	.models-panel :global(select),
	.models-panel :global(textarea) { min-width: 0; min-height: 42px; border-radius: var(--r-md); font-size: var(--fs-12); line-height: 1.65; transition: border-color var(--dur-1) var(--ease-out), box-shadow var(--dur-1) var(--ease-out); }
	.models-panel :global(textarea) { resize: vertical; }
	.models-panel :global(input:focus-visible),
	.models-panel :global(select:focus-visible),
	.models-panel :global(textarea:focus-visible) { outline: 2px solid color-mix(in srgb, var(--text-accent) 45%, transparent); outline-offset: 2px; }
	.models-panel :global(label) { line-height: 1.65; }
	@media (max-width: 700px) {
		.models-panel :global(input:not([type='checkbox']):not([type='range'])),
		.models-panel :global(select),
		.models-panel :global(textarea) { font-size: 16px; }
	}
</style>
