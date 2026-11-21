<script lang="ts">
	import { ChevronDown, Loader2, SlidersHorizontal } from 'lucide-svelte';
	import { MODEL_ROLES, type ModelRoleId } from '$lib/contracts/modelTasks';
	import { supportsDecisionModel } from '$lib/contracts/decisionModels';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import { effectiveTaskParameters, rolePrimaryTask, supportsServiceTier, type ModelConnectionSummary, type ModelSettingsIntent } from '$lib/services/modelRolePlanner';
	import { recentCallsLine, type ModelSettingsView, type RecentCalls } from '$lib/services/modelSettingsClient';
	import ModelPicker, { type CommitResult, type IntentRunner } from './ModelPicker.svelte';
	import RoleDrawer from './RoleDrawer.svelte';

	interface Props {
		view: ModelSettingsView;
		role: ModelRoleId;
		connections: ModelConnectionSummary[];
		/** Recent api_call_logs health; undefined for jobs that do not log calls. */
		calls?: RecentCalls | null;
		openPanel: string | null;
		highlighted?: boolean;
		onTogglePanel: (key: string) => void;
		onClosePanel: () => void;
		onIntent: IntentRunner;
		onNavigate: (tab: string, focusRole?: ModelRoleId) => void;
		onAddKey: (providerType?: string, keyRef?: string) => void;
		onDraftDirty?: (dirty: boolean) => void;
	}

	let { view, role, connections, calls, openPanel, highlighted = false, onTogglePanel, onClosePanel, onIntent, onNavigate, onAddKey, onDraftDirty }: Props = $props();

	const DESCRIPTIONS: Record<ModelRoleId, string> = {
		gameMaster: 'Narrates turns, plays NPCs, plans the world',
		classifier: 'Records what each turn established',
		summaries: 'Writes chapter and arc histories (backup in GM-led stories)',
		decisions: 'NPC and faction choices; who speaks before the GM writes',
		authoring: 'Assistant and batch helpers',
		image: 'Scene, portrait and cover images',
	};
	const STATUS = {
		ready: { dot: 'is-ready', word: 'Ready' },
		disabled: { dot: 'is-off', word: 'Off' },
		needs_configuration: { dot: 'is-warn', word: 'Needs setup' },
		retired: { dot: 'is-off', word: 'Retired' },
	} as const;

	let saving = $state(false);
	/** Changes queue in the Models tab, so more than one can be pending. */
	let pending = 0;
	let rowError = $state('');
	let pickerButton = $state<HTMLButtonElement>();
	let drawerButton = $state<HTMLButtonElement>();

	const label = $derived(MODEL_ROLES[role].label);
	const pickerKey = $derived(`picker:${role}`);
	const drawerKey = $derived(`drawer:${role}`);
	const primary = $derived(rolePrimaryTask(view, role));
	const provenance = $derived(primary?.provenance ?? null);
	const status = $derived(STATUS[provenance?.status ?? 'needs_configuration']);
	const profileId = $derived(view.roles.find(item => item.id === role)?.setting?.profileId ?? null);
	const profile = $derived(profileId ? view.profiles.find(item => item.id === profileId) ?? null : null);
	const switchable = $derived(role === 'decisions' || role === 'authoring' || role === 'image');
	const enabled = $derived(provenance?.enabled ?? false);
	const canEnable = $derived(role === 'decisions' ? Boolean(profile && supportsDecisionModel(profile.providerType, profile.model)) : Boolean(profile));
	const switchHint = $derived(role === 'decisions' ? 'Choose a decision model first' : 'Pick a model first');
	const recentLine = $derived(calls === undefined ? null : recentCallsLine(calls, provenance?.model ?? null));
	const pickerMode = $derived(role === 'decisions' ? 'decisions' : role === 'image' ? 'image' : 'role');
	/** The non-standard OpenRouter tier this job's own task runs at, if any. */
	const tier = $derived.by(() => {
		if (!primary || role === 'decisions' || role === 'image' || !supportsServiceTier(provenance?.providerType ?? '')) return null;
		const value = effectiveTaskParameters(view, primary.definition.id).serviceTier;
		return value === 'flex' ? 'Flex' : value === 'priority' ? 'Priority' : null;
	});
	/** The button's visible text, which its accessible name must contain. */
	const pickerText = $derived(provenance?.model
		? `${providerName(provenance.providerType ?? '')} · ${provenance.model}${provenance.source === 'environment' ? ' (server default)' : ''}`
		: 'Choose a model');

	async function run(intent: ModelSettingsIntent, summary: string): Promise<CommitResult> {
		saving = ++pending > 0;
		rowError = '';
		const result = await onIntent(intent, summary);
		saving = --pending > 0;
		if (!result.ok) rowError = result.error;
		return result;
	}

	function toggleEnabled() {
		const next = !enabled;
		void run({ kind: 'roleEnabled', role, enabled: next }, `${label} turned ${next ? 'on' : 'off'}.`);
	}

	function closePicker() {
		onClosePanel();
		pickerButton?.focus();
	}

	function closeDrawer() {
		onClosePanel();
		drawerButton?.focus();
	}
</script>

<article class="model-row" class:is-highlighted={highlighted} id="model-role-{role}" aria-labelledby="model-role-{role}-label">
	<div class="model-row-head">
		<span class="status-dot {status.dot}" aria-hidden="true"></span>
		<span class="model-row-title">
			<span class="model-row-label" id="model-role-{role}-label">{label}</span>
			<span class="model-row-state">{status.word}</span>
			{#if tier}<span class="ui-pill ui-pill--info tier-pill" title="{tier} service tier on OpenRouter">{tier}</span>{/if}
		</span>
	</div>
	<span class="model-row-desc">{DESCRIPTIONS[role]}</span>

	<div class="model-row-main">
		<!-- Not disabled while saving: the picker returns focus here, and a disabled button would drop it. -->
		<button type="button" bind:this={pickerButton} class="model-picker-button" aria-expanded={openPanel === pickerKey} aria-controls="model-picker-{role}"
			aria-label="{label} model: {pickerText}" aria-busy={saving} title={provenance?.model ?? undefined} onclick={() => onTogglePanel(pickerKey)}>
			{#if provenance?.model}
				<span class="min-w-0 flex-1 truncate">
					<span class="text-[var(--text-secondary)]">{providerName(provenance.providerType ?? '')} ·</span>
					<span class="font-mono">{provenance.model}</span>{#if provenance.source === 'environment'}<span class="text-[var(--text-muted)]"> (server default)</span>{/if}
				</span>
			{:else}
				<span class="min-w-0 flex-1 truncate text-[var(--text-muted)]">Choose a model</span>
			{/if}
			{#if saving}<Loader2 class="h-4 w-4 shrink-0 animate-spin text-[var(--text-muted)]" />{:else}<ChevronDown class="h-4 w-4 shrink-0 text-[var(--text-muted)]" />{/if}
		</button>
		{#if provenance?.status === 'needs_configuration' && provenance.reason}
			<span class="model-row-note is-warn">{provenance.reason}</span>
		{/if}
		{#if recentLine}<span class="model-row-note">{recentLine}</span>{/if}
		{#if switchable && !enabled && !canEnable}<span class="model-row-note">{switchHint} to turn {label} on.</span>{/if}
		{#if rowError}<span class="model-row-note is-error" role="alert">{rowError}</span>{/if}
	</div>

	<div class="model-row-actions">
		{#if switchable}
			<button type="button" role="switch" class="ui-switch" aria-checked={enabled} aria-label={label} aria-busy={saving} disabled={!enabled && !canEnable}
				title={!enabled && !canEnable ? switchHint : undefined} onclick={toggleEnabled}>
				<span class="ui-switch-track" aria-hidden="true"></span>
				<span class="switch-word">{enabled ? 'On' : 'Off'}</span>
			</button>
		{/if}
		<button type="button" bind:this={drawerButton} class="ui-icon-btn" aria-expanded={openPanel === drawerKey} aria-controls="model-drawer-{role}"
			aria-label="{label} settings" onclick={() => onTogglePanel(drawerKey)}>
			<SlidersHorizontal class="h-4 w-4" />
		</button>
	</div>

	{#if openPanel === pickerKey}
		<div class="model-row-panel">
			<ModelPicker {view} mode={pickerMode} {role} {connections} panelId="model-picker-{role}" onIntent={run} {onAddKey} onClose={closePicker} />
		</div>
	{:else if openPanel === drawerKey}
		<div class="model-row-panel">
			<RoleDrawer {view} {role} panelId="model-drawer-{role}" {onIntent} {onNavigate} {onDraftDirty} onClose={closeDrawer} />
		</div>
	{/if}
</article>

<style>
	.switch-word { min-width: 1.6rem; }
	.tier-pill { align-self: flex-start; margin-top: 2px; }
	.model-row-note.is-error { color: var(--danger); }
</style>
