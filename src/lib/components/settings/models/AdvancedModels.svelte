<script lang="ts">
	import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Loader2, Plus, Trash2 } from 'lucide-svelte';
	import { MODEL_ROLES, modelRoleIds, type ModelRoleId, type ModelSettingsTaskView, type ModelTaskTrigger } from '$lib/contracts/modelTasks';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import {
		cleanupPreview,
		effectiveTaskFallbacks,
		inheritedTaskParameters,
		isCustomized,
		nameFor,
		profileLabels,
		renameCandidates,
		taskModelOptions,
		unusedProfiles,
		usersOf,
		type FallbackTarget,
		type ModelConnectionSummary,
		type ModelSettingsIntent,
	} from '$lib/services/modelRolePlanner';
	import type { ModelSettingsView } from '$lib/services/modelSettingsClient';
	import ModelPicker, { type CommitResult, type IntentRunner } from './ModelPicker.svelte';

	interface Props {
		view: ModelSettingsView;
		connections: ModelConnectionSummary[];
		openPanel: string | null;
		onTogglePanel: (key: string) => void;
		onClosePanel: () => void;
		onIntent: IntentRunner;
		onNavigate: (tab: string, focusRole?: ModelRoleId) => void;
		onAddKey: (providerType?: string, keyRef?: string) => void;
	}

	let { view, connections, openPanel, onTogglePanel, onClosePanel, onIntent, onNavigate, onAddKey }: Props = $props();

	type OverrideKey = 'temperature' | 'maxTokens' | 'reasoningEffort';

	const OPEN_KEY = 'mythengine.settings.modelsAdvancedOpen';
	const CHOOSE_ANOTHER = '__choose_another__';
	const TRIGGERS: Record<ModelTaskTrigger, string> = {
		every_turn: 'every turn', turn_when_warranted: 'when needed', background_job: 'background', on_demand: 'on demand', explicit_tool: 'when asked',
	};
	const SOURCES: Record<string, string> = { task_override: 'own model', environment: 'server default', none: 'not configured' };
	const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
	const TASK_NOTES: Record<string, string> = {
		strategicWorldBrain: 'Also runs the World Chronicle off-screen job.',
		actorDecision: 'The scene floor adds one Decisions request per turn.',
	};

	function readOpen(): boolean {
		try {
			return localStorage.getItem(OPEN_KEY) === 'true';
		} catch {
			return false;
		}
	}

	let open = $state(readOpen());
	let openGroups = $state<string[]>([]);
	let moreTasks = $state<string[]>([]);
	/** The latest pending save's scope, for its spinner. Fields stay enabled while it saves: changes queue in the Models tab. */
	let busy = $state<string | null>(null);
	let pendingSaves = 0;
	let errors = $state<Record<string, string>>({});
	let confirmReset = $state<string | null>(null);
	let removeOpen = $state(false);
	let removeSelection = $state<string[]>([]);
	let confirmRemove = $state(false);
	let renameOpen = $state(false);
	let showProfiles = $state(false);
	let nicknameFor = $state<string | null>(null);
	let nicknameDraft = $state('');

	const labels = $derived(profileLabels(view));
	const groups = $derived(modelRoleIds.map(role => ({ role, tasks: view.tasks.filter(task => task.definition.role === role && task.definition.id !== 'sceneImagePrompt' && task.definition.id !== 'imageGeneration') })).filter(group => group.tasks.length));
	const customizedCount = $derived(view.tasks.filter(task => isCustomized(task.override)).length);
	const fallbackCount = $derived(view.roles.reduce((count, role) => count + (role.setting?.fallbackProfileIds.length ?? 0), 0)
		+ view.tasks.reduce((count, task) => count + (task.override?.fallbackProfileIds.length ?? 0), 0));
	const unused = $derived(unusedProfiles(view));
	/** Unused configurations Remove unused can delete now (a retired leftover holds the others). */
	const removable = $derived(unused.filter(item => item.heldBy.length === 0));
	const removePreview = $derived(cleanupPreview(view, removeSelection));
	const renames = $derived(renameCandidates(view));
	const usersByProfile = $derived(new Map(view.profiles.map(profile => [profile.id, usersOf(view, profile.id).filter(user => user.kind !== 'retiredTask')])));
	const inUseProfiles = $derived(view.profiles.filter(profile => (usersByProfile.get(profile.id)?.length ?? 0) > 0));

	function plural(count: number, word: string): string {
		return `${count} ${word}${count === 1 ? '' : 's'}`;
	}

	function toggleOpen() {
		open = !open;
		try {
			localStorage.setItem(OPEN_KEY, String(open));
		} catch {
			// Storage can be unavailable (private mode); the disclosure still works for this visit.
		}
	}

	function toggle(list: string[], id: string): string[] {
		return list.includes(id) ? list.filter(item => item !== id) : [...list, id];
	}

	async function run(scope: string, intent: ModelSettingsIntent, summary: string): Promise<CommitResult> {
		pendingSaves += 1;
		busy = scope;
		errors = { ...errors, [scope]: '' };
		const result = await onIntent(intent, summary);
		pendingSaves -= 1;
		if (pendingSaves === 0) busy = null;
		if (!result.ok && result.error) errors = { ...errors, [scope]: result.error };
		return result;
	}

	function roleProfileLabel(role: ModelRoleId): string {
		const profileId = view.roles.find(item => item.id === role)?.setting?.profileId;
		if (profileId) return labels.get(profileId) ?? profileId;
		const environment = role === 'gameMaster' || role === 'classifier' || role === 'summaries' ? view.environmentDefaults?.[role] : null;
		return environment ? `server default · ${environment.model}` : 'no model';
	}

	function changeTaskModel(task: ModelSettingsTaskView, select: HTMLSelectElement) {
		const current = task.override?.profileId ?? '';
		if (select.value === CHOOSE_ANOTHER) {
			select.value = current;
			onTogglePanel(`task:${task.definition.id}`);
			return;
		}
		const profileId = select.value || null;
		const roleLabel = MODEL_ROLES[task.definition.role].label;
		void run(`task:${task.definition.id}`, { kind: 'taskProfile', taskId: task.definition.id, profileId },
			profileId ? `${task.definition.label} now runs ${labels.get(profileId) ?? profileId}.` : `${task.definition.label} follows ${roleLabel} again.`)
			.then(result => { if (!result.ok) select.value = current; });
	}

	function setEnabled(task: ModelSettingsTaskView, enabled: boolean | null) {
		const word = enabled === null ? `back to its default (${task.definition.defaultEnabled ? 'on' : 'off'})` : enabled ? 'on' : 'off';
		void run(`task:${task.definition.id}`, { kind: 'taskOverride', taskId: task.definition.id, patch: { enabled } }, `${task.definition.label} turned ${word}.`);
	}

	function commitOverride(task: ModelSettingsTaskView, key: OverrideKey, input: HTMLInputElement | HTMLSelectElement) {
		const raw = input.value.trim();
		const current = task.override?.parameters?.[key] ?? null;
		const value = raw === '' ? null : key === 'reasoningEffort' ? raw : Number(raw);
		if (value === current) return;
		const shown = value === null ? 'inherited' : typeof value === 'number' ? value.toLocaleString() : value;
		void run(`task:${task.definition.id}`, { kind: 'taskOverride', taskId: task.definition.id, patch: { parameters: { [key]: value } } },
			`${task.definition.label}: ${key === 'maxTokens' ? 'max tokens' : key === 'reasoningEffort' ? 'reasoning' : 'temperature'} ${shown}.`)
			.then(result => { if (!result.ok) input.value = current === null ? '' : String(current); });
	}

	function commitRequests(task: ModelSettingsTaskView, input: HTMLInputElement) {
		const raw = input.value.trim();
		const current = task.override?.budget?.maxRequests ?? null;
		const value = raw === '' ? null : Number(raw);
		if (value === current) return;
		void run(`task:${task.definition.id}`, { kind: 'taskOverride', taskId: task.definition.id, patch: { maxRequests: value } },
			`${task.definition.label}: up to ${value ?? task.definition.budget.maxRequests} requests per run.`)
			.then(result => { if (!result.ok) input.value = current === null ? '' : String(current); });
	}

	function setDialogueMode(task: ModelSettingsTaskView, mode: 'all' | 'important') {
		void run(`task:${task.definition.id}`, { kind: 'taskOverride', taskId: task.definition.id, patch: { metadata: { dialogueMode: mode } } },
			`NPC dialogue pass covers ${mode === 'all' ? 'all eligible NPC speech' : 'important exchanges'}.`);
	}

	/** What Reset task clears and what it keeps (prompt, metadata and the Memory budget always stay). */
	function resetSummary(task: ModelSettingsTaskView): { reset: string[]; kept: string[] } {
		const override = task.override;
		const parameters = override?.parameters ?? {};
		const metadata = override?.metadata ?? {};
		const reset = [
			override?.profileId ? 'own model' : null,
			override?.enabled !== null && override?.enabled !== undefined ? 'on/off choice' : null,
			Object.keys(parameters).some(key => key !== 'contextBudget') ? 'own values' : null,
			override?.fallbackProfileIds.length ? 'backup models' : null,
			override?.budget?.maxRequests !== undefined ? 'request limit' : null,
		].filter((item): item is string => Boolean(item));
		const kept = [
			override?.systemPromptOverride ? `custom prompt (${override.systemPromptOverride.length.toLocaleString()} characters)` : null,
			metadata.agentBudget ? 'agent run limits' : null,
			parameters.contextBudget ? 'scene budget' : null,
			metadata.dialogueMode ? 'dialogue coverage' : null,
			metadata.decisionMode || metadata.floorMode ? 'decision and scene floor modes' : null,
			metadata.batchBudget ? 'batch spend ceiling' : null,
		].filter((item): item is string => Boolean(item));
		return { reset, kept };
	}

	function resetTask(task: ModelSettingsTaskView) {
		void run(`task:${task.definition.id}`, { kind: 'resetTask', taskId: task.definition.id }, `${task.definition.label} reset to its role and defaults.`)
			.then(() => { confirmReset = null; });
	}

	/** Relative to the list at save time, so a re-plan after a conflict keeps another device's change. */
	function moveFallback(target: FallbackTarget, scope: string, id: string, offset: number) {
		void run(scope, { kind: 'moveFallback', target, profileId: id, offset }, 'Backup order saved.');
	}

	function removeFallback(target: FallbackTarget, scope: string, id: string) {
		void run(scope, { kind: 'removeFallback', target, profileId: id }, `Removed ${labels.get(id) ?? id} from backups.`);
	}

	function removeUnused() {
		const ids = [...removeSelection];
		const preview = cleanupPreview(view, ids);
		if (!preview.removed.length) {
			errors = { ...errors, profiles: `Nothing to remove: ${preview.kept.map(item => `${labels.get(item.profileId) ?? item.profileId} is ${item.reason}`).join('; ')}.` };
			return;
		}
		const kept = preview.kept.length ? ` Kept ${plural(preview.kept.length, 'selected configuration')} still referenced.` : '';
		void run('profiles', { kind: 'cleanup', profileIds: ids }, `Removed ${plural(preview.removed.length, 'saved configuration')}.${kept}`).then(result => {
			if (!result.ok) return;
			removeSelection = [];
			confirmRemove = false;
			removeOpen = false;
		});
	}

	function saveNickname(profileId: string, nickname: string) {
		void run('profiles', { kind: 'nickname', profileId, nickname }, nickname.trim() ? `Nickname "${nickname.trim()}" saved.` : 'Nickname cleared; the name follows the contents again.')
			.then(result => { if (result.ok) nicknameFor = null; });
	}

	function profileUsers(profileId: string): string {
		const users = [...new Set((usersByProfile.get(profileId) ?? []).map(user => user.label))];
		return users.length ? users.join(', ') : 'not used';
	}

	function leftoverLine(override: (typeof view.retiredOverrides)[number]): string {
		const profile = view.profiles.find(item => item.id === override.profileId);
		return [
			override.label,
			override.enabled === true ? 'on' : override.enabled === false ? 'off' : null,
			profile ? `${providerName(profile.providerType)} · ${profile.model}` : null,
		].filter(Boolean).join(' · ');
	}
</script>

<!-- inheritedFrom: a task without its own list runs its role's backups; they show here, read-only. -->
{#snippet backups(target: FallbackTarget, ids: string[], inheritedFrom: ModelRoleId | null)}
	{@const scope = `fallback:${target.kind}:${target.id}`}
	<div class="fallback-list">
		{#each ids as id, index (id)}
			<div class="fallback-item">
				<span class="fallback-rank">{index + 1}</span>
				<span class="fallback-label" title={labels.get(id) ?? id}>{labels.get(id) ?? id}</span>
				{#if inheritedFrom}
					<span class="ui-pill ui-pill--off">from {MODEL_ROLES[inheritedFrom].label}</span>
				{:else}
					<button type="button" class="ui-icon-btn" aria-label="Move {labels.get(id) ?? id} up" disabled={index === 0} onclick={() => moveFallback(target, scope, id, -1)}><ArrowUp class="h-4 w-4" /></button>
					<button type="button" class="ui-icon-btn" aria-label="Move {labels.get(id) ?? id} down" disabled={index === ids.length - 1} onclick={() => moveFallback(target, scope, id, 1)}><ArrowDown class="h-4 w-4" /></button>
					<button type="button" class="ui-icon-btn" aria-label="Remove {labels.get(id) ?? id}" onclick={() => removeFallback(target, scope, id)}><Trash2 class="h-4 w-4" /></button>
				{/if}
			</div>
		{:else}
			<span class="adv-muted">No backups.</span>
		{/each}
		{#if inheritedFrom}
			<span class="adv-muted">{MODEL_ROLES[inheritedFrom].label}'s backups (change them under Backup models). A backup added here gives this task its own list, starting from these.</span>
		{/if}
		<button type="button" class="ui-link adv-small justify-self-start" aria-expanded={openPanel === scope} onclick={() => onTogglePanel(scope)}>
			<Plus class="inline h-3 w-3" /> Add backup…
		</button>
		{#if openPanel === scope}
			<ModelPicker {view} mode="fallback" {target} {connections} panelId="model-{scope.replaceAll(':', '-')}" onIntent={(intent, summary) => run(scope, intent, summary)} {onAddKey} onClose={onClosePanel} />
		{/if}
		{#if errors[scope]}<span class="adv-error" role="alert">{errors[scope]}</span>{/if}
	</div>
{/snippet}

{#snippet taskCard(task: ModelSettingsTaskView)}
	{@const id = task.definition.id}
	{@const scope = `task:${id}`}
	{@const override = task.override}
	{@const provenance = task.provenance}
	{@const roleLabel = MODEL_ROLES[task.definition.role].label}
	{@const more = moreTasks.includes(id)}
	{@const inherited = inheritedTaskParameters(view, id)}
	{@const taskBackups = effectiveTaskFallbacks(view, id)}
	<article class="task-card" id="model-task-{id}">
		<div class="task-line">
			<span class="task-label">{task.definition.label}</span>
			<span class="ui-pill ui-pill--off">{TRIGGERS[task.definition.trigger]}</span>
			<span class="task-spacer"></span>
			{#if !task.definition.optional}
				<span class="ui-pill ui-pill--info">Required</span>
			{:else}
				{#if override?.enabled === null || override?.enabled === undefined}
					<span class="adv-muted">(default)</span>
				{:else}
					<button type="button" class="ui-link adv-small" onclick={() => setEnabled(task, null)}>Use default</button>
				{/if}
				<button type="button" role="switch" class="ui-switch" aria-checked={provenance.enabled} aria-label={task.definition.label}
					onclick={() => setEnabled(task, !provenance.enabled)}>
					<span class="ui-switch-track" aria-hidden="true"></span>{provenance.enabled ? 'On' : 'Off'}
				</button>
			{/if}
		</div>

		<div class="task-model">
			<label class="adv-label" for="model-task-{id}-select">Model</label>
			<select id="model-task-{id}-select" value={override?.profileId ?? ''} onchange={event => changeTaskModel(task, event.currentTarget)}
				class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 text-[var(--text-primary)]">
				<option value="">Same as {roleLabel} ({roleProfileLabel(task.definition.role)})</option>
				{#each taskModelOptions(view, id) as option (option.id)}<option value={option.id} disabled={option.disabled}>{option.label}</option>{/each}
				<option value={CHOOSE_ANOTHER}>Choose another…</option>
			</select>
		</div>
		{#if openPanel === scope}
			<ModelPicker {view} mode="task" taskId={id} {connections} panelId="model-task-{id}-picker" onIntent={(intent, summary) => run(scope, intent, summary)} {onAddKey} onClose={onClosePanel} />
		{/if}

		<span class="task-meta">
			{provenance.model ? `${providerName(provenance.providerType ?? '')} · ${provenance.model}` : 'No model'} ·
			{provenance.source === 'role' ? `follows ${roleLabel}` : SOURCES[provenance.source] ?? provenance.source} ·
			up to {plural(provenance.limits.maxRequests, 'request')}
		</span>
		{#if provenance.status === 'needs_configuration' && provenance.reason}<span class="task-meta is-warn">{provenance.reason}</span>{/if}
		{#if TASK_NOTES[id]}<span class="task-meta">{TASK_NOTES[id]}</span>{/if}
		{#if id === 'narrative' || id === 'classifier'}<span class="task-meta">Scene budget: <button type="button" class="ui-link" onclick={() => onNavigate('memory')}>set in Memory</button>.</span>{/if}

		<button type="button" class="task-more" aria-expanded={more} onclick={() => moreTasks = toggle(moreTasks, id)}>
			{#if more}<ChevronDown class="h-3.5 w-3.5" />{:else}<ChevronRight class="h-3.5 w-3.5" />{/if} More
		</button>
		{#if more}
			<div class="task-details">
				{#if id !== 'imageGeneration'}
					<div class="task-grid">
						<div class="task-field">
							<label class="adv-label" for="model-task-{id}-temperature">Temperature</label>
							<input id="model-task-{id}-temperature" type="number" min="0" max="2" step="0.05" inputmode="decimal"
								value={override?.parameters?.temperature ?? ''} placeholder={typeof inherited.temperature === 'number' ? `Inherit · ${inherited.temperature}` : 'Inherit'}
								onchange={event => commitOverride(task, 'temperature', event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
						</div>
						<div class="task-field">
							<label class="adv-label" for="model-task-{id}-max-tokens">Max tokens</label>
							<input id="model-task-{id}-max-tokens" type="number" min="128" max="65536" step="1" inputmode="numeric"
								value={override?.parameters?.maxTokens ?? ''} placeholder={typeof inherited.maxTokens === 'number' ? `Inherit · ${inherited.maxTokens.toLocaleString()}` : 'Inherit'}
								onchange={event => commitOverride(task, 'maxTokens', event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
						</div>
						<div class="task-field">
							<label class="adv-label" for="model-task-{id}-reasoning">Reasoning</label>
							<select id="model-task-{id}-reasoning" value={override?.parameters?.reasoningEffort ?? ''}
								onchange={event => commitOverride(task, 'reasoningEffort', event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 text-[var(--text-primary)]">
								<option value="">Inherit{inherited.reasoningEffort ? ` · ${inherited.reasoningEffort}` : ''}</option>
								{#each REASONING_LEVELS as level (level)}<option value={level}>{level}</option>{/each}
								{#if override?.parameters?.reasoningEffort && !REASONING_LEVELS.includes(override.parameters.reasoningEffort)}
									<option value={override.parameters.reasoningEffort}>{override.parameters.reasoningEffort} (saved)</option>
								{/if}
							</select>
						</div>
						<div class="task-field">
							<label class="adv-label" for="model-task-{id}-requests">Requests per run</label>
							<input id="model-task-{id}-requests" type="number" min="0" max="100" step="1" inputmode="numeric"
								value={override?.budget?.maxRequests ?? ''} placeholder={`Built-in · ${task.definition.budget.maxRequests}`}
								onchange={event => commitRequests(task, event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
						</div>
					</div>
					{#if id === 'narrative' && provenance.providerType !== 'anthropic' && provenance.providerType !== 'anthropic-proxy'}
						<span class="task-meta">Narration on {providerName(provenance.providerType ?? '')} uses the provider's own output limit, so a max tokens value here is not sent with narration.</span>
					{/if}
				{:else}
					<div class="task-grid">
						<div class="task-field">
							<label class="adv-label" for="model-task-{id}-requests">Requests per run</label>
							<input id="model-task-{id}-requests" type="number" min="0" max="100" step="1" inputmode="numeric"
								value={override?.budget?.maxRequests ?? ''} placeholder={`Built-in · ${task.definition.budget.maxRequests}`}
								onchange={event => commitRequests(task, event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
						</div>
					</div>
				{/if}
				<span class="adv-muted">Blank inherits; a value equal to the inherited one is stored as inheritance.</span>

				<div class="task-field">
					<span class="adv-label">Backup models</span>
					{@render backups({ kind: 'task', id }, taskBackups.profileIds, taskBackups.inheritedFrom)}
				</div>

				{#if id === 'dialogue'}
					<div class="task-field">
						<span class="adv-label">Dialogue coverage</span>
						<div class="ui-segmented">
							<button type="button" aria-pressed={override?.metadata?.dialogueMode !== 'important'} onclick={() => setDialogueMode(task, 'all')}>All eligible NPC speech</button>
							<button type="button" aria-pressed={override?.metadata?.dialogueMode === 'important'} onclick={() => setDialogueMode(task, 'important')}>Important exchanges</button>
						</div>
					</div>
				{/if}

				<span class="task-meta">
					{override?.systemPromptOverride ? `Custom prompt (${override.systemPromptOverride.length.toLocaleString()} characters)` : 'Prompt: built-in'} ·
					<button type="button" class="ui-link" onclick={() => onNavigate('prompts')}>Edit in Prompts</button>
				</span>

				{#if override && isCustomized(override)}
					{#if confirmReset === id}
						{@const summary = resetSummary(task)}
						<div class="adv-confirm">
							<span>Reset {task.definition.label}? {summary.reset.length ? `Resets: ${summary.reset.join(', ')}.` : 'Nothing to reset.'}{summary.kept.length ? ` Kept: ${summary.kept.join(', ')}.` : ''}</span>
							<div class="flex flex-wrap gap-2">
								<button type="button" class="ui-btn" disabled={busy !== null || !summary.reset.length} onclick={() => resetTask(task)}>{#if busy === scope}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Reset task</button>
								<button type="button" class="ui-btn" onclick={() => confirmReset = null}>Cancel</button>
							</div>
						</div>
					{:else}
						<button type="button" class="ui-link adv-small justify-self-start" onclick={() => confirmReset = id}>Reset task</button>
					{/if}
				{/if}
			</div>
		{/if}
		{#if errors[scope]}<span class="adv-error" role="alert">{errors[scope]}</span>{/if}
	</article>
{/snippet}

<section class="models-section" aria-labelledby="models-advanced-title">
	<h4 id="models-advanced-title" class="advanced-heading">
		<button type="button" class="advanced-toggle" aria-expanded={open} aria-controls="models-advanced-body" onclick={toggleOpen}>
			{#if open}<ChevronDown class="h-4 w-4 shrink-0" />{:else}<ChevronRight class="h-4 w-4 shrink-0" />{/if}
			<span>Advanced</span>
			<span class="advanced-counts">· {plural(customizedCount, 'customized task')} · {plural(fallbackCount, 'fallback')} · {plural(unused.length, 'unused configuration')}</span>
		</button>
	</h4>

	{#if open}
		<div id="models-advanced-body" class="advanced-body">
			<div class="adv-block">
				<h5 class="adv-title">Tasks</h5>
				<span class="adv-muted">Each job runs several tasks. A task follows its job's row unless it has its own model or values here.</span>
				{#each groups as group (group.role)}
					{@const expanded = openGroups.includes(group.role)}
					{@const customized = group.tasks.filter(task => isCustomized(task.override)).length}
					<div class="task-group">
						<button type="button" class="task-group-toggle" aria-expanded={expanded} onclick={() => openGroups = toggle(openGroups, group.role)}>
							{#if expanded}<ChevronDown class="h-4 w-4 shrink-0" />{:else}<ChevronRight class="h-4 w-4 shrink-0" />{/if}
							<span>{MODEL_ROLES[group.role].label}</span>
							<span class="adv-muted">· {plural(group.tasks.length, 'task')} · {customized} customized</span>
						</button>
						{#if expanded}
							<div class="task-list">
								{#each group.tasks as task (task.definition.id)}{@render taskCard(task)}{/each}
							</div>
						{/if}
					</div>
				{/each}
			</div>

			<div class="adv-block">
				<h5 class="adv-title">Backup models</h5>
				<span class="adv-muted">Used only when the main model fails; never another role's model automatically. Summaries and the World Chronicle use these.</span>
				{#each modelRoleIds.filter(id => id !== 'image') as role (role)}
					<div class="task-field">
						<span class="adv-label">{MODEL_ROLES[role].label}</span>
						{@render backups({ kind: 'role', id: role }, view.roles.find(item => item.id === role)?.setting?.fallbackProfileIds ?? [], null)}
					</div>
				{/each}
			</div>

			{#if view.retiredOverrides?.length}
				<div class="adv-block">
					<h5 class="adv-title">Leftovers from retired tasks</h5>
					<span class="adv-muted">Settings saved for tasks that no longer run. They keep their configurations in use until cleared.</span>
					{#each view.retiredOverrides as leftover (leftover.taskId)}
						{@const scope = `leftover:${leftover.taskId}`}
						<div class="adv-row">
							<span class="min-w-0 flex-1">{leftoverLine(leftover)}</span>
							<button type="button" class="ui-btn" disabled={busy !== null}
								onclick={() => run(scope, { kind: 'clearLeftover', taskId: leftover.taskId }, `Cleared the leftover settings of ${leftover.label}.`)}>
								{#if busy === scope}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Clear
							</button>
						</div>
						{#if errors[scope]}<span class="adv-error" role="alert">{errors[scope]}</span>{/if}
					{/each}
				</div>
			{/if}

			<div class="adv-block">
				<h5 class="adv-title">Saved configurations</h5>
				<span class="adv-muted">{view.profiles.length} saved · {inUseProfiles.length} in use. Configurations are named from what they run; a nickname is optional.</span>
				<div class="flex flex-wrap gap-2">
					<button type="button" class="ui-btn" aria-expanded={removeOpen} disabled={!unused.length} onclick={() => { removeOpen = !removeOpen; confirmRemove = false; }}>Remove unused… ({unused.length})</button>
					<button type="button" class="ui-btn" aria-expanded={renameOpen} disabled={!renames.length} onclick={() => renameOpen = !renameOpen}>Rename from contents ({renames.length})</button>
					<button type="button" class="ui-btn" aria-expanded={showProfiles} onclick={() => showProfiles = !showProfiles}>{showProfiles ? 'Hide' : 'Show'} all ({view.profiles.length})</button>
				</div>

				{#if removeOpen && unused.length}
					<div class="adv-panel">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<span class="adv-label">Not used by any job or task</span>
							<button type="button" class="ui-link adv-small" disabled={!removable.length}
								onclick={() => removeSelection = removeSelection.length === removable.length ? [] : removable.map(item => item.profile.id)}>
								{removable.length && removeSelection.length === removable.length ? 'Select none' : 'Select all'}
							</button>
						</div>
						{#each unused as item (item.profile.id)}
							<div class="check-row">
								<input type="checkbox" id="model-unused-{item.profile.id}" checked={removeSelection.includes(item.profile.id)} disabled={item.heldBy.length > 0}
									onchange={() => removeSelection = toggle(removeSelection, item.profile.id)} />
								<label for="model-unused-{item.profile.id}" class="min-w-0">
									<span class="block">{item.label}</span>
									<span class="adv-muted block">
										{[item.storedName ? `saved as '${item.storedName}'` : null, item.source, item.retiredUsers.length ? `(only used by retired ${item.retiredUsers.join(', ')})` : null].filter(Boolean).join(' · ')}
									</span>
									{#if item.heldBy.length}
										<span class="adv-muted block">Kept: the retired {item.heldBy.join(', ')} leftover also uses a configuration in use. Clear it under Leftovers first.</span>
									{/if}
								</label>
							</div>
						{/each}
						{#if confirmRemove}
							<div class="adv-confirm">
								<span>
									Remove {plural(removePreview.removed.length, 'saved configuration')}? Jobs and tasks are not affected.
									{#each removePreview.kept as item (item.profileId)} Keeps {labels.get(item.profileId) ?? item.profileId}: {item.reason}.{/each}
								</span>
								<div class="flex flex-wrap gap-2">
									<button type="button" class="ui-btn" disabled={busy !== null || !removePreview.removed.length} onclick={removeUnused}>{#if busy === 'profiles'}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Remove</button>
									<button type="button" class="ui-btn" onclick={() => confirmRemove = false}>Cancel</button>
								</div>
							</div>
						{:else}
							<button type="button" class="ui-btn justify-self-start" disabled={!removeSelection.length} onclick={() => confirmRemove = true}>Remove selected ({removeSelection.length})</button>
						{/if}
					</div>
				{/if}

				{#if renameOpen && renames.length}
					<div class="adv-panel">
						{#each renames as profile (profile.id)}
							<span class="adv-rename"><span class="adv-muted">'{profile.name}'</span> → {nameFor(profile)}</span>
						{/each}
						<button type="button" class="ui-btn justify-self-start" disabled={busy !== null}
							onclick={() => run('profiles', { kind: 'rename' }, `Renamed ${plural(renames.length, 'configuration')} from their contents.`).then(result => { if (result.ok) renameOpen = false; })}>
							Rename {renames.length}
						</button>
					</div>
				{/if}

				{#if showProfiles}
					<div class="adv-panel">
						{#each view.profiles as profile (profile.id)}
							<div class="profile-row">
								<span class="min-w-0 flex-1">
									<span class="block break-words">{labels.get(profile.id) ?? profile.id}</span>
									<span class="adv-muted block">{profileUsers(profile.id)}</span>
								</span>
								{#if nicknameFor === profile.id}
									<div class="nickname-edit">
										<input type="text" aria-label="Nickname" maxlength="160" bind:value={nicknameDraft} placeholder="Nickname (blank to clear)"
											class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 text-[var(--text-primary)]" />
										<button type="button" class="ui-btn" disabled={busy !== null} onclick={() => saveNickname(profile.id, nicknameDraft)}>Save</button>
										<button type="button" class="ui-btn" onclick={() => nicknameFor = null}>Cancel</button>
									</div>
								{:else}
									<button type="button" class="ui-link adv-small" onclick={() => { nicknameFor = profile.id; nicknameDraft = profile.metadata?.customName === true ? profile.name : ''; }}>Nickname…</button>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
				{#if errors.profiles}<span class="adv-error" role="alert">{errors.profiles}</span>{/if}
			</div>

			<span class="adv-muted">Raw per-task JSON: Lore → Advanced → LLM service (legacy), or MCP mtherios_update_llm_settings.</span>
		</div>
	{/if}
</section>

<style>
	.advanced-heading { margin: 0; }
	.advanced-toggle { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; width: 100%; min-height: 44px; text-align: left; }
	.advanced-counts { color: var(--text-muted); font: var(--fs-12)/1.5 var(--font-ui); }
	.advanced-body { display: grid; gap: 22px; }
	.adv-block { display: grid; gap: 10px; min-width: 0; padding-top: 18px; border-top: 1px solid var(--border-secondary); }
	.adv-title { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-14)/1.4 var(--font-ui); }
	.adv-label { color: var(--text-secondary); font-size: var(--fs-12); font-weight: var(--weight-strong); }
	.adv-muted { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.adv-small { font-size: var(--fs-12); }
	.adv-error { color: var(--danger); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.adv-row, .profile-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 8px 0; border-top: 1px solid var(--border-secondary); color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
	.adv-row:first-of-type, .profile-row:first-child { border-top: 0; }
	.adv-panel { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); background: var(--bg-secondary); }
	.adv-confirm { display: grid; gap: 10px; padding: 12px; border: 1px solid color-mix(in srgb, var(--text-accent) 30%, transparent); border-radius: var(--r-md); background: var(--bg-primary); color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
	.adv-rename { color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
	.check-row { display: flex; align-items: flex-start; gap: 10px; padding: 6px 0; color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
	.check-row input { flex-shrink: 0; width: 18px; height: 18px; margin-top: 2px; }
	.nickname-edit { display: flex; flex-wrap: wrap; gap: 8px; width: 100%; }
	.nickname-edit input { flex: 1 1 12rem; }
	.task-group { display: grid; gap: 8px; }
	.task-group-toggle { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 40px; color: var(--text-primary); font-size: 13px; font-weight: 500; text-align: left; }
	.task-list { display: grid; gap: 10px; }
	.task-card { display: grid; gap: 8px; min-width: 0; padding: 12px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); background: var(--bg-secondary); }
	.task-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.task-label { color: var(--text-primary); font-size: 13px; font-weight: 500; }
	.task-spacer { flex: 1 1 auto; }
	.task-model { display: grid; gap: 5px; }
	.task-meta { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.task-meta.is-warn { color: var(--warning); }
	.task-more { display: inline-flex; align-items: center; gap: 5px; justify-self: start; min-height: 32px; color: var(--text-secondary); font-size: 12px; }
	.task-details { display: grid; gap: 12px; padding-top: 10px; border-top: 1px solid var(--border-secondary); }
	.task-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr)); gap: 10px 12px; }
	.task-field { display: grid; align-content: start; gap: 6px; min-width: 0; }
	.fallback-list { display: grid; gap: 6px; min-width: 0; }
	.fallback-item { display: flex; align-items: center; gap: 6px; min-width: 0; }
	.fallback-item .ui-icon-btn { width: 44px; height: 44px; }
	.fallback-rank { flex-shrink: 0; width: 1.4rem; color: var(--text-muted); font: var(--fs-12) var(--font-mono); text-align: center; }
	.fallback-label { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--text-secondary); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
</style>
