<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Check, ChevronDown, ChevronRight, ExternalLink, Loader2, X } from 'lucide-svelte';
	import { MODEL_ROLES, isModelServiceTier, type ModelRoleId, type ModelServiceTier } from '$lib/contracts/modelTasks';
	import { settings } from '$lib/stores/settings.svelte';
	import { anthropicModelRules } from '$lib/services/ai/sdk/claudeModelRules';
	import { getModelContextWindowInfo } from '$lib/services/ai/context/modelWindows';
	import { providerConfig, providerName } from '$lib/services/ai/sdk/providers/connections';
	import {
		AGENT_BUDGET_KEYS,
		agentBudgetProblem,
		batchBudgetProblem,
		effectiveTaskParameters,
		generationProblem,
		labelFor,
		otherUsers,
		rolePrimaryTask,
		serviceTierChoices,
		supportsServiceTier,
		type AgentBudgetDraft,
		type AgentBudgetKey,
		type ApplyTo,
		type BatchBudgetDraft,
		type GenerationKey,
		type ModelSettingsIntent,
		type ServiceTierChoiceId,
	} from '$lib/services/modelRolePlanner';
	import { lookupServiceTiers, type ModelServiceTiersCommandResult, type ModelSettingsView } from '$lib/services/modelSettingsClient';
	import { panelKeys, type IntentRunner } from './ModelPicker.svelte';

	interface Props {
		view: ModelSettingsView;
		role: ModelRoleId;
		panelId: string;
		onIntent: IntentRunner;
		onNavigate: (tab: string, focusRole?: ModelRoleId) => void;
		onClose: () => void;
		/** Unsaved agent-limit or batch-budget input; the tab does not reload under it. */
		onDraftDirty?: (dirty: boolean) => void;
	}

	let { view, role, panelId, onIntent, onNavigate, onClose, onDraftDirty }: Props = $props();

	type NumberField = 'temperature' | 'maxTokens' | 'contextWindowTokens';
	type BatchField = keyof BatchBudgetDraft;

	const BASE_REASONING = ['off', 'low', 'medium', 'high'];
	const FIELD_LABELS: Record<GenerationKey | 'contextWindowTokens', string> = {
		temperature: 'Temperature', maxTokens: 'Max output tokens', topP: 'Top P', frequencyPenalty: 'Frequency penalty',
		presencePenalty: 'Presence penalty', reasoningEffort: 'Reasoning', serviceTier: 'Service tier', contextWindowTokens: 'Context window',
	};
	/** The engine's limits when a run sets none (agentRuntime DEFAULT_AGENT_RUNTIME_LIMITS; that module is server-only). */
	const AGENT_DEFAULT_PLACEHOLDERS: Record<AgentBudgetKey, string> = { maxRequests: '8', maxToolCalls: '16', maxTokens: '120,000', timeoutMs: '120', maxCostUsd: 'none' };
	const AGENT_FIELDS: Array<{ key: AgentBudgetKey; label: string; step: string }> = [
		{ key: 'maxRequests', label: 'Max model requests', step: '1' },
		{ key: 'maxToolCalls', label: 'Max tool calls', step: '1' },
		{ key: 'maxTokens', label: 'Max tokens', step: '1' },
		{ key: 'timeoutMs', label: 'Timeout (seconds)', step: '1' },
		{ key: 'maxCostUsd', label: 'Max cost (USD)', step: 'any' },
	];
	const BATCH_FIELDS: Array<{ key: BatchField; label: string; min: string }> = [
		{ key: 'maxCostUsd', label: 'Max batch spend (USD)', min: '0.000001' },
		{ key: 'inputUsdPerMillion', label: 'Input USD per million tokens', min: '0' },
		{ key: 'outputUsdPerMillion', label: 'Output USD per million tokens', min: '0' },
	];
	const FLOOR_MODES: Array<{ id: 'on' | 'shadow' | 'off'; label: string }> = [
		{ id: 'on', label: 'On' }, { id: 'shadow', label: 'Record only' }, { id: 'off', label: 'Off' },
	];

	function asRecord(value: unknown): Record<string, unknown> {
		return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
	}

	const roleLabel = $derived(MODEL_ROLES[role].label);
	const setting = $derived(view.roles.find(item => item.id === role)?.setting ?? null);
	const profile = $derived(setting?.profileId ? view.profiles.find(item => item.id === setting.profileId) ?? null : null);
	const primary = $derived(rolePrimaryTask(view, role));
	const primaryOverride = $derived(primary?.override ?? null);
	const generation = $derived<Record<string, unknown>>(profile?.generation ?? {});
	const providerType = $derived(profile?.providerType ?? '');
	const model = $derived(profile?.model ?? '');
	const others = $derived(profile ? [...new Set(otherUsers(view, profile.id, { kind: 'role', id: role }).map(user => user.label))] : []);
	const claude = $derived(providerType === 'anthropic' || providerType === 'anthropic-proxy');
	const rules = $derived(anthropicModelRules(model));
	const reasoningSupported = $derived(role !== 'image' && providerConfig(providerType)?.capabilities.reasoning !== false);
	const extraLevels = $derived(['openrouter', 'nanogpt', 'anthropic-proxy', 'z-ai'].includes(providerType) ? ['xhigh', 'max']
		: providerType === 'anthropic' ? (rules.xhigh ? ['xhigh', 'max'] : ['max']) : []);
	const savedReasoning = $derived(typeof generation.reasoningEffort === 'string' ? generation.reasoningEffort : null);
	/** Decisions sends reasoning 'off' when nothing is saved; other rows leave it to the provider. */
	const shownReasoning = $derived(savedReasoning ?? (role === 'decisions' ? 'off' : null));
	const temperatureRejected = $derived(claude && !rules.sampling);
	const contextPlaceholder = $derived(model ? `Auto · ${compactTokens(getModelContextWindowInfo(model, null).tokens)}` : 'Auto');
	const effective = $derived<Record<string, unknown>>(primary ? effectiveTaskParameters(view, primary.definition.id) : {});
	const ownModelId = $derived(primaryOverride?.profileId && primaryOverride.profileId !== profile?.id ? primaryOverride.profileId : null);
	const roleTasks = $derived(view.tasks.filter(task => task.definition.role === role && task.definition.id !== MODEL_ROLES[role].primaryTaskId));
	const followers = $derived(roleTasks.filter(task => !task.override?.profileId));
	const ownValueTasks = $derived(roleTasks.filter(task => task.override?.profileId || Object.keys(task.definition.parameterDefaults).length
		|| Object.keys(task.override?.parameters ?? {}).some(key => key !== 'contextBudget')));
	const sceneBudget = $derived(role === 'gameMaster' ? Number(primaryOverride?.parameters?.contextBudget ?? 0) : 0);
	const agentTaskId = $derived(role === 'gameMaster' ? 'narrative' : role === 'authoring' ? 'assistant' : null);
	const savedAgentBudget = $derived(asRecord(view.tasks.find(task => task.definition.id === agentTaskId)?.override?.metadata?.agentBudget));
	const batchTask = $derived(view.tasks.find(task => task.definition.id === 'batchAuthoring') ?? null);
	const savedBatchBudget = $derived(asRecord(batchTask?.override?.metadata?.batchBudget));
	const decisionMetadata = $derived(asRecord(primaryOverride?.metadata));
	const floorMode = $derived(decisionMetadata.floorMode === 'off' || decisionMetadata.floorMode === 'shadow' ? decisionMetadata.floorMode : 'on');
	const typesafe = $derived(providerType === 'openrouter' && /typesafe\/jev-/.test(model));
	/** Decisions go through OpenRouter's Decisions API and images through its image path; neither takes a tier. */
	const tierSupported = $derived(Boolean(profile) && supportsServiceTier(providerType) && role !== 'image' && role !== 'decisions');
	const savedTier = $derived<ModelServiceTier | null>(isModelServiceTier(generation.serviceTier) ? generation.serviceTier : null);

	let applyTo = $state<ApplyTo>('owner');
	/** The latest pending save's scope, for its spinner. Controls stay enabled: saves queue in the Models tab. */
	let busy = $state<string | null>(null);
	let pendingSaves = 0;
	let savedField = $state<string | null>(null);
	let fieldErrors = $state<Record<string, string>>({});
	let actionError = $state('');
	let temperatureDraft = $state<number | null>(null);
	let showTasks = $state(false);
	let agentOpen = $state(false);
	let agentDraft = $state<Record<AgentBudgetKey, string>>(agentDraftFrom({}));
	let agentDirty = $state(false);
	/** Only the limits edited here are saved, so a limit set on another device is kept. */
	let agentDirtyKeys: AgentBudgetKey[] = [];
	let agentError = $state('');
	let batchDraft = $state<Record<BatchField, string>>(batchDraftFrom({}));
	let batchDirty = $state(false);
	let batchError = $state('');
	let confirmClear = $state(false);
	let savedTimer: ReturnType<typeof setTimeout> | undefined;
	/** The model's tiers and prices; null while loading. With no tiers, its status says whether the model is unlisted or the lookup failed. */
	let tierLookupResult = $state<ModelServiceTiersCommandResult | null>(null);
	let tierLookup = 0;
	const tiers = $derived(serviceTierChoices(tierLookupResult?.tiers ?? null, savedTier));

	function compactTokens(value: number): string {
		if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
		if (value >= 1000) return `${Math.round(value / 1000)}k`;
		return String(value);
	}

	function numeric(value: unknown): number | '' {
		return typeof value === 'number' ? value : '';
	}

	function display(key: string, value: unknown): string {
		if (key === 'serviceTier') return `${String(value).charAt(0).toUpperCase()}${String(value).slice(1)} tier`;
		if (typeof value === 'number') return key === 'temperature' ? String(value) : value.toLocaleString();
		return String(value);
	}

	function agentDraftFrom(saved: Record<string, unknown>): Record<AgentBudgetKey, string> {
		const draft = {} as Record<AgentBudgetKey, string>;
		for (const key of AGENT_BUDGET_KEYS) {
			const value = saved[key];
			draft[key] = typeof value === 'number' ? String(key === 'timeoutMs' ? value / 1000 : value) : '';
		}
		return draft;
	}

	function batchDraftFrom(saved: Record<string, unknown>): Record<BatchField, string> {
		const value = (key: BatchField) => typeof saved[key] === 'number' ? String(saved[key]) : '';
		return { maxCostUsd: value('maxCostUsd'), inputUsdPerMillion: value('inputUsdPerMillion'), outputUsdPerMillion: value('outputUsdPerMillion') };
	}

	// Drafts follow the server until edited, and keep the player's input until it saves.
	$effect(() => {
		const next = agentDraftFrom(savedAgentBudget);
		if (!agentDirty) agentDraft = next;
	});
	$effect(() => {
		const next = batchDraftFrom(savedBatchBudget);
		if (!batchDirty) batchDraft = next;
	});
	$effect(() => { onDraftDirty?.(agentDirty || batchDirty); });
	// Tier prices for this job's model, fetched by the server from OpenRouter's public list (cached an hour).
	$effect(() => {
		const requested = tierSupported ? model : '';
		const lookup = ++tierLookup;
		tierLookupResult = null;
		if (!requested) return;
		lookupServiceTiers(requested)
			.then(result => { if (lookup === tierLookup) tierLookupResult = result; })
			.catch(() => { if (lookup === tierLookup) tierLookupResult = { tiers: [], status: 'unavailable' }; });
	});
	onDestroy(() => {
		clearTimeout(savedTimer);
		onDraftDirty?.(false);
	});

	function begin(scope: string) {
		pendingSaves += 1;
		busy = scope;
	}

	function end() {
		pendingSaves -= 1;
		if (pendingSaves === 0) busy = null;
	}

	function flash(key: string) {
		savedField = key;
		clearTimeout(savedTimer);
		savedTimer = setTimeout(() => { savedField = null; }, 2000);
	}

	async function run(scope: string, intent: ModelSettingsIntent, summary: string): Promise<boolean> {
		begin(scope);
		actionError = '';
		const result = await onIntent(intent, summary);
		end();
		if (result.ok) flash(scope);
		else if (result.error) actionError = result.error;
		return result.ok;
	}

	function revert(input: HTMLInputElement, key: NumberField) {
		const current = key === 'contextWindowTokens' ? profile?.contextWindowTokens : generation[key];
		input.value = current === null || current === undefined ? '' : String(current);
	}

	/** A drawer field: this job's configuration with one value changed (copied first when shared, unless "Everything"). */
	async function commitGeneration(key: GenerationKey | 'contextWindowTokens', value: number | string | null, input?: HTMLInputElement) {
		const problem = generationProblem(key, value);
		if (problem) {
			fieldErrors = { ...fieldErrors, [key]: problem };
			if (input) revert(input, key as NumberField);
			return;
		}
		begin(key);
		fieldErrors = { ...fieldErrors, [key]: '' };
		const shown = key === 'serviceTier' ? String(value ?? 'standard') : value === null ? 'Auto' : display(key, value);
		const result = await onIntent({ kind: 'roleGeneration', role, patch: { [key]: value }, applyTo },
			`${roleLabel}: ${FIELD_LABELS[key].toLowerCase()} set to ${shown}${applyTo === 'all' && others.length ? ` for ${[roleLabel, ...others].join(', ')}` : ''}.`);
		end();
		if (result.ok) flash(key);
		else {
			if (result.error) fieldErrors = { ...fieldErrors, [key]: result.error };
			if (input) revert(input, key as NumberField);
		}
	}

	function commitNumber(key: NumberField, input: HTMLInputElement) {
		const raw = input.value.trim();
		if (raw === '' && key !== 'contextWindowTokens') {
			fieldErrors = { ...fieldErrors, [key]: `${FIELD_LABELS[key]} is required.` };
			revert(input, key);
			return;
		}
		const value = raw === '' ? null : Number(raw);
		const current = key === 'contextWindowTokens' ? profile?.contextWindowTokens ?? null : generation[key] ?? null;
		if (value === current) return;
		void commitGeneration(key, value, input);
	}

	function divergence(key: GenerationKey): { text: string; follow: boolean } | null {
		if (!primary || !profile || ownModelId) return null;
		// No tier is a value too: standard. A job's own null tier runs at standard under a Flex or Priority row.
		const tier = key === 'serviceTier';
		const runs = tier ? effective[key] ?? 'standard' : effective[key];
		if (runs === undefined || runs === null || runs === (tier ? generation[key] ?? 'standard' : generation[key])) return null;
		const own = asRecord(primaryOverride?.parameters);
		const builtIn = primary.definition.parameterDefaults as Record<string, unknown>;
		if (key in own) {
			const fallback = key in builtIn ? `; built-in ${display(key, builtIn[key])}` : '';
			return { text: `${primary.definition.label} runs with ${display(key, runs)} (its own setting${fallback})`, follow: true };
		}
		if (key in builtIn) return { text: `${primary.definition.label} uses its built-in ${display(key, runs)}`, follow: false };
		return null;
	}

	function followRow(key: GenerationKey | 'model') {
		if (!primary) return;
		void run(`follow-${key}`, { kind: 'followRow', taskId: primary.definition.id, key },
			`${primary.definition.label} follows the ${roleLabel} row${key === 'model' ? '' : ` for ${FIELD_LABELS[key].toLowerCase()}`} again.`);
	}

	async function commitAgentBudget() {
		if (!agentTaskId || !agentDirty) return;
		const values: AgentBudgetDraft = {};
		// What was typed when this save started; a key edited again meanwhile stays dirty.
		const sent = new Map(agentDirtyKeys.map(key => [key, agentDraft[key]]));
		for (const key of sent.keys()) {
			const raw = agentDraft[key].trim();
			const number = raw === '' ? null : Number(raw);
			values[key] = number === null ? null : key === 'timeoutMs' ? Math.round(number * 1000) : number;
		}
		const problem = agentBudgetProblem(values);
		if (problem) { agentError = problem; return; }
		agentError = '';
		begin('agent');
		const label = agentTaskId === 'narrative' ? 'Narration' : 'Assistant';
		const result = await onIntent({ kind: 'agentBudget', taskId: agentTaskId, values }, `${label} run limits saved.`);
		end();
		if (result.ok) {
			agentDirtyKeys = agentDirtyKeys.filter(key => sent.get(key) !== agentDraft[key]);
			agentDirty = agentDirtyKeys.length > 0;
			flash('agent');
		} else if (result.error) agentError = result.error;
	}

	async function commitBatchBudget() {
		if (!batchDirty) return;
		const parse = (key: BatchField) => batchDraft[key].trim() === '' ? null : Number(batchDraft[key]);
		const budget: BatchBudgetDraft = { maxCostUsd: parse('maxCostUsd'), inputUsdPerMillion: parse('inputUsdPerMillion'), outputUsdPerMillion: parse('outputUsdPerMillion') };
		const problem = batchBudgetProblem(budget);
		if (problem) { batchError = problem; return; }
		batchError = '';
		const empty = budget.maxCostUsd === null;
		begin('batch');
		const result = await onIntent({ kind: 'batchBudget', budget: empty ? null : budget },
			empty ? 'Batch helpers spend ceiling removed.' : `Batch helpers may spend up to ${budget.maxCostUsd} USD per batch.`);
		end();
		if (result.ok) {
			batchDirty = false;
			flash('batch');
		} else if (result.error) batchError = result.error;
	}

	function clearModel() {
		const jobOff = role === 'decisions' ? 'Decisions is off' : role === 'authoring' ? 'the Assistant is off' : 'Image generation is off';
		void run('clear', { kind: 'clearRoleModel', role }, `${roleLabel} model cleared; ${jobOff}.`).then(() => { confirmClear = false; });
	}

	function clearPrompt(): string {
		if (role === 'decisions') return 'Clear the Decisions model and turn Decisions off?';
		if (role === 'authoring') return 'Clear the Authoring model and turn the Assistant off?';
		return 'Clear the image model and turn Image generation off?';
	}

	function chooseTier(id: ServiceTierChoiceId) {
		if (id === (savedTier ?? 'standard')) return;
		void commitGeneration('serviceTier', id === 'standard' ? null : id);
	}

	function taskValues(task: (typeof roleTasks)[number]): string {
		if (task.override?.profileId) return `own model ${labelFor(view, task.override.profileId)}`;
		const values = effectiveTaskParameters(view, task.definition.id);
		return [
			typeof values.temperature === 'number' ? String(values.temperature) : null,
			typeof values.maxTokens === 'number' ? `${values.maxTokens.toLocaleString()} tokens` : null,
		].filter(Boolean).join(', ') || 'own values';
	}

	function taskLabel(id: string, label: string): string {
		return id === 'strategicWorldBrain' ? `${label} (also runs the World Chronicle)` : label;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		event.stopPropagation();
		event.preventDefault();
		onClose();
	}
</script>

{#snippet savedMark(key: string)}
	{#if busy === key}<Loader2 class="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />{:else if savedField === key}<Check class="h-3.5 w-3.5 text-[var(--success)]" aria-label="Saved" />{/if}
{/snippet}

{#snippet note(key: GenerationKey)}
	{@const diverges = divergence(key)}
	{#if diverges}
		<span class="drawer-note">{diverges.text} ·
			{#if diverges.follow}<button type="button" class="ui-link" onclick={() => followRow(key)}>Follow row</button>{:else}change in Advanced{/if}
		</span>
	{/if}
	{#if fieldErrors[key]}<span class="drawer-error" role="alert">{fieldErrors[key]}</span>{/if}
{/snippet}

<div class="inline-panel role-drawer" id={panelId} use:panelKeys={handleKeydown}>
	<div class="drawer-head">
		<span class="drawer-description">{MODEL_ROLES[role].description}</span>
		<button type="button" class="ui-icon-btn" aria-label="Close {roleLabel} settings" onclick={onClose}><X class="h-4 w-4" /></button>
	</div>

	{#if role === 'decisions'}
		{#if typesafe}
			<span class="drawer-help">TypeSafe must be allowed in your <a class="ui-link" href="https://openrouter.ai/settings/privacy" target="_blank" rel="noreferrer">OpenRouter provider settings <ExternalLink class="inline h-3 w-3" /></a>. Background moves run through the server job worker.</span>
		{/if}
		<div class="drawer-field">
			<button type="button" role="switch" class="ui-switch drawer-switch" aria-checked={decisionMetadata.decisionMode === 'psychology_then_action'}
				onclick={() => run('decisionMode', { kind: 'decisionsMetadata', decisionMode: decisionMetadata.decisionMode === 'psychology_then_action' ? 'action' : 'psychology_then_action' },
					decisionMetadata.decisionMode === 'psychology_then_action' ? 'Decisions now chooses directly.' : 'Decisions now evaluates psychology first.')}>
				<span class="ui-switch-track" aria-hidden="true"></span>
				<span>Evaluate psychology first <span class="drawer-muted">(two requests per actor; stops after one if unusable)</span></span>
			</button>
			{@render savedMark('decisionMode')}
		</div>
		<div class="drawer-field">
			<span class="drawer-label">Scene floor: decide who speaks before the GM writes (one request per turn) {@render savedMark('floorMode')}</span>
			<div class="ui-segmented">
				{#each FLOOR_MODES as option (option.id)}
					<button type="button" aria-pressed={floorMode === option.id}
						onclick={() => floorMode !== option.id && run('floorMode', { kind: 'decisionsMetadata', floorMode: option.id }, `Scene floor set to ${option.label.toLowerCase()}.`)}>{option.label}</button>
				{/each}
			</div>
		</div>
	{/if}

	{#if role === 'image'}
		<span class="drawer-help">Image models ignore temperature, reasoning and output limits.</span>
		<span class="drawer-line">Illustrate after each turn: {settings.uiSettings.imageGenerationMode === 'none' ? 'Off' : 'After each turn'} (this device) · <button type="button" class="ui-link" onclick={() => onNavigate('images')}>change in Images</button></span>
		<span class="drawer-line">Art direction: <button type="button" class="ui-link" onclick={() => onNavigate('agents')}>Agent Tools → Project image style</button></span>
	{:else if !profile}
		<span class="drawer-empty">{primary?.provenance.source === 'environment' ? 'Using the server default. Pick a model to customize.' : 'Pick a model to customize.'}</span>
	{:else}
		{#if others.length}
			<div class="drawer-field">
				<span class="drawer-impact">This configuration is also used by {others.join(', ')}.</span>
				<span class="drawer-label">Apply changes to</span>
				<div class="ui-segmented">
					<button type="button" aria-pressed={applyTo === 'owner'} onclick={() => applyTo = 'owner'}>Only {roleLabel}</button>
					<button type="button" aria-pressed={applyTo === 'all'} onclick={() => applyTo = 'all'}>Everything using it ({[roleLabel, ...others].join(', ')})</button>
				</div>
			</div>
		{/if}

		{#if ownModelId && primary}
			<span class="drawer-note">{primary.definition.label} uses its own model {labelFor(view, ownModelId)} · <button type="button" class="ui-link" onclick={() => followRow('model')}>Follow row</button></span>
		{/if}

		<div class="drawer-grid">
			{#if reasoningSupported}
				<div class="drawer-field drawer-wide">
					<span class="drawer-label">Reasoning {@render savedMark('reasoningEffort')}</span>
					<div class="reasoning-row">
						<div class="ui-segmented">
							{#each BASE_REASONING as level (level)}
								<button type="button" aria-pressed={shownReasoning === level}
									onclick={() => savedReasoning !== level && commitGeneration('reasoningEffort', level)}>{level[0].toUpperCase()}{level.slice(1)}</button>
							{/each}
							{#if savedReasoning && !BASE_REASONING.includes(savedReasoning) && !extraLevels.includes(savedReasoning)}
								<button type="button" aria-pressed="true" disabled>{savedReasoning} (saved)</button>
							{/if}
						</div>
						{#if extraLevels.length}
							<select aria-label="More reasoning levels" value={savedReasoning && extraLevels.includes(savedReasoning) ? savedReasoning : ''}
								onchange={event => event.currentTarget.value && commitGeneration('reasoningEffort', event.currentTarget.value)}
								class="reasoning-more rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 text-[var(--text-primary)]">
								<option value="" disabled>More…</option>
								{#each extraLevels as level (level)}<option value={level}>{level}</option>{/each}
							</select>
						{/if}
					</div>
					{#if !shownReasoning}<span class="drawer-help">Not set: the provider's default applies.</span>{/if}
					{@render note('reasoningEffort')}
				</div>
			{/if}

			{#if tierSupported}
				<div class="drawer-field drawer-wide">
					<span class="drawer-label">Service tier {@render savedMark('serviceTier')}</span>
					<div class="ui-segmented">
						{#each tiers.choices as choice (choice.id)}
							<button type="button" class="tier-option" aria-pressed={choice.selected} disabled={choice.disabled} onclick={() => chooseTier(choice.id)}>
								<span>{choice.label}</span>
								{#if choice.price}<span class="tier-price">{choice.price}</span>{/if}
							</button>
						{/each}
					</div>
					{#if tiers.savedNotOffered}
						<span class="drawer-warning">This model does not offer {savedTier}, so its requests run at standard.</span>
					{/if}
					<span class="drawer-help">Prices are per million input / output tokens. Flex is about half price on models that offer it, but requests can queue; if flex is busy, the request retries at standard. Priority costs more for faster processing.{#if role === 'authoring'} Batch helpers always run at standard.{/if}</span>
					{#if tierLookupResult?.status === 'unavailable'}<span class="drawer-help">OpenRouter's price list is unavailable right now.</span>
					{:else if tierLookupResult?.status === 'unlisted'}<span class="drawer-help">OpenRouter lists no tier prices for this exact model id, so the tiers are unpriced; a tier the model does not offer runs at standard.</span>{/if}
					{@render note('serviceTier')}
				</div>
			{/if}

			{#if role !== 'decisions'}
				<div class="drawer-field">
					<label class="drawer-label" for="{panelId}-temperature">Temperature {@render savedMark('temperature')}</label>
					{#if temperatureRejected}
						<span class="drawer-help">This model does not accept temperature. The saved value is kept but unused.</span>
					{:else}
						<div class="temperature-row">
							<input type="range" class="drawer-range" min="0" max="2" step="0.05" aria-label="Temperature slider"
								value={temperatureDraft ?? (typeof generation.temperature === 'number' ? generation.temperature : 0.8)}
								oninput={event => temperatureDraft = Number(event.currentTarget.value)}
								onchange={event => { const value = Number(event.currentTarget.value); temperatureDraft = null; if (value !== generation.temperature) void commitGeneration('temperature', value); }} />
							<input id="{panelId}-temperature" type="number" min="0" max="2" step="0.05" inputmode="decimal" required
								value={temperatureDraft ?? numeric(generation.temperature)} onchange={event => commitNumber('temperature', event.currentTarget)}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 text-right font-mono text-[var(--text-primary)]" />
						</div>
					{/if}
					{@render note('temperature')}
				</div>
			{/if}

			<div class="drawer-field">
				<label class="drawer-label" for="{panelId}-max-tokens">Max output tokens {@render savedMark('maxTokens')}</label>
				<input id="{panelId}-max-tokens" type="number" min="128" max="65536" step="1" inputmode="numeric" required value={numeric(generation.maxTokens)}
					onchange={event => commitNumber('maxTokens', event.currentTarget)}
					class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
				{#if role === 'gameMaster' && !claude}
					<span class="drawer-help">Narration on {providerName(providerType)} uses the provider's own output limit; this cap applies to research, planning and other tasks that follow this row.</span>
				{/if}
				{@render note('maxTokens')}
			</div>

			<div class="drawer-field">
				<label class="drawer-label" for="{panelId}-context">Context window {@render savedMark('contextWindowTokens')}</label>
				<input id="{panelId}-context" type="number" min="1024" max="10000000" step="1" inputmode="numeric" placeholder={contextPlaceholder}
					value={profile.contextWindowTokens ?? ''} onchange={event => commitNumber('contextWindowTokens', event.currentTarget)}
					class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
				<span class="drawer-help">Only set this if the model's real window differs.</span>
				{#if fieldErrors.contextWindowTokens}<span class="drawer-error" role="alert">{fieldErrors.contextWindowTokens}</span>{/if}
			</div>
		</div>
	{/if}

	{#if role === 'authoring'}
		<div class="drawer-block">
			<div class="drawer-block-head">
				<span class="drawer-block-title"><span id="{panelId}-batch-title">Batch helpers</span> {@render savedMark('batch')}</span>
				<button type="button" role="switch" class="ui-switch" aria-labelledby="{panelId}-batch-title" aria-checked={batchTask?.provenance.enabled ?? false} disabled={!batchTask}
					onclick={() => run('batchEnabled', { kind: 'taskOverride', taskId: 'batchAuthoring', patch: { enabled: !batchTask?.provenance.enabled } },
						batchTask?.provenance.enabled ? 'Batch helpers turned off.' : 'Batch helpers turned on.')}>
					<span class="ui-switch-track" aria-hidden="true"></span>{batchTask?.provenance.enabled ? 'On' : 'Off'}
				</button>
			</div>
			<div class="drawer-grid">
				{#each BATCH_FIELDS as field (field.key)}
					<div class="drawer-field">
						<label class="drawer-label" for="{panelId}-{field.key}">{field.label}</label>
						<input id="{panelId}-{field.key}" type="number" min={field.min} max="1000" step="any" inputmode="decimal" value={batchDraft[field.key]}
							oninput={event => { batchDraft = { ...batchDraft, [field.key]: event.currentTarget.value }; batchDirty = true; batchError = ''; }}
							onchange={commitBatchBudget}
							class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
					</div>
				{/each}
			</div>
			<span class="drawer-help">Batch planning stays blocked until all three are saved.</span>
			{#if batchError}<span class="drawer-error" role="alert">{batchError}</span>{/if}
		</div>
	{/if}

	{#if agentTaskId}
		<div class="drawer-block">
			<button type="button" class="drawer-disclosure" aria-expanded={agentOpen} onclick={() => agentOpen = !agentOpen}>
				{#if agentOpen}<ChevronDown class="h-3.5 w-3.5" />{:else}<ChevronRight class="h-3.5 w-3.5" />{/if}
				Agent run limits <span class="drawer-muted">({agentTaskId === 'narrative' ? 'narration' : 'Assistant'})</span> {@render savedMark('agent')}
			</button>
			{#if agentOpen}
				<div class="drawer-grid">
					{#each AGENT_FIELDS as field (field.key)}
						<div class="drawer-field">
							<label class="drawer-label" for="{panelId}-agent-{field.key}">{field.label}</label>
							<input id="{panelId}-agent-{field.key}" type="number" min="0" step={field.step} inputmode="decimal" placeholder={AGENT_DEFAULT_PLACEHOLDERS[field.key]}
								value={agentDraft[field.key]} oninput={event => { agentDraft = { ...agentDraft, [field.key]: event.currentTarget.value }; if (!agentDirtyKeys.includes(field.key)) agentDirtyKeys = [...agentDirtyKeys, field.key]; agentDirty = true; agentError = ''; }}
								onblur={commitAgentBudget}
								class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
						</div>
					{/each}
				</div>
				<span class="drawer-help">Blank uses the engine default. Values must be more than 0; all but cost are whole numbers.</span>
				{#if agentError}<span class="drawer-error" role="alert">{agentError}</span>{/if}
			{/if}
		</div>
	{/if}

	<div class="drawer-footer">
		{#if role !== 'image' && roleTasks.length}
			<span>{followers.length} task{followers.length === 1 ? '' : 's'} follow{followers.length === 1 ? 's' : ''} this row's model{#if ownValueTasks.length} · <button type="button" class="ui-link" aria-expanded={showTasks} onclick={() => showTasks = !showTasks}>{showTasks ? 'Hide' : 'Show'} {ownValueTasks.length} with their own model or values</button>{/if}</span>
			{#if showTasks}
				<ul class="drawer-task-list">
					{#each ownValueTasks as task (task.definition.id)}<li>{taskLabel(task.definition.id, task.definition.label)}: {taskValues(task)}</li>{/each}
				</ul>
			{/if}
		{/if}
		{#if role === 'gameMaster'}
			<span>Scene budget: {sceneBudget > 0 ? `${sceneBudget.toLocaleString()} tokens` : 'Auto'} · <button type="button" class="ui-link" onclick={() => onNavigate('memory')}>set in Memory</button></span>
		{/if}
		{#if role !== 'image'}
			<span>System prompts: <button type="button" class="ui-link" onclick={() => onNavigate('prompts')}>Prompts tab</button></span>
		{/if}
		{#if (role === 'decisions' || role === 'authoring' || role === 'image') && profile}
			{#if confirmClear}
				<div class="drawer-confirm">
					<span>{clearPrompt()}</span>
					<div class="flex flex-wrap gap-2">
						<button type="button" class="ui-btn" disabled={busy !== null} onclick={clearModel}>{#if busy === 'clear'}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Clear model</button>
						<button type="button" class="ui-btn" onclick={() => confirmClear = false}>Cancel</button>
					</div>
				</div>
			{:else}
				<button type="button" class="ui-link drawer-clear" onclick={() => confirmClear = true}>Clear model</button>
			{/if}
		{/if}
		{#if actionError}<span class="drawer-error" role="alert">{actionError}</span>{/if}
	</div>
</div>

<style>
	.role-drawer { display: grid; gap: 16px; }
	.drawer-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
	.drawer-description { padding-top: 6px; color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.6; }
	.drawer-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 14px 16px; }
	.drawer-wide { grid-column: 1 / -1; }
	.drawer-field { display: grid; align-content: start; gap: 6px; min-width: 0; }
	.drawer-label { display: inline-flex; align-items: center; gap: 6px; color: var(--text-secondary); font-size: var(--fs-12); font-weight: var(--weight-strong); }
	.drawer-help, .drawer-line, .drawer-empty { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.drawer-line { color: var(--text-secondary); font-size: var(--fs-12); }
	.drawer-empty { padding: 10px 12px; border: 1px dashed var(--border-primary); border-radius: var(--r-md); font-size: var(--fs-12); }
	.drawer-impact, .drawer-warning { color: var(--warning); font-size: var(--fs-12); line-height: 1.6; }
	.drawer-note { color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.drawer-error { color: var(--danger); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.drawer-muted { color: var(--text-muted); }
	.reasoning-row { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
	.reasoning-row > .ui-segmented { flex: 1 1 18rem; }
	.reasoning-more { width: auto; min-width: 7rem; }
	.tier-option { flex-direction: column; gap: 0; padding-block: 5px; }
	.tier-price { color: inherit; font-size: var(--fs-12); font-weight: var(--weight-regular); font-variant-numeric: tabular-nums; white-space: nowrap; }
	.temperature-row { display: grid; grid-template-columns: minmax(0, 1fr) 5.5rem; align-items: center; gap: 10px; }
	.drawer-range { width: 100%; accent-color: var(--text-accent); }
	.drawer-switch { align-items: flex-start; text-align: left; line-height: 1.5; }
	.drawer-block { display: grid; gap: 12px; padding-top: 14px; border-top: 1px solid var(--border-secondary); }
	.drawer-block-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.drawer-block-title { display: inline-flex; align-items: center; gap: 6px; color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); }
	.drawer-disclosure { display: inline-flex; align-items: center; gap: 6px; justify-self: start; min-height: 32px; color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); }
	.drawer-footer { display: grid; gap: 6px; padding-top: 12px; border-top: 1px solid var(--border-secondary); color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; }
	.drawer-task-list { display: grid; gap: 2px; margin: 0; padding-left: 16px; list-style: disc; overflow-wrap: anywhere; }
	.drawer-clear { justify-self: start; font-size: var(--fs-12); }
	.drawer-confirm { display: grid; gap: 10px; padding: 12px; border: 1px solid color-mix(in srgb, var(--text-accent) 30%, transparent); border-radius: var(--r-md); background: var(--bg-primary); color: var(--text-secondary); font-size: var(--fs-12); }
	@media (max-width: 700px) {
		.temperature-row { grid-template-columns: 1fr; }
		.drawer-range { display: none; }
	}
</style>
