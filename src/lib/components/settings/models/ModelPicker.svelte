<script lang="ts">
	// Catalog, key-ref and planner identity helpers come from the module script below.
	import { onDestroy, onMount, untrack } from 'svelte';
	import { Check, KeyRound, Loader2, Plus, RefreshCw, Search, TriangleAlert } from 'lucide-svelte';
	import { MODEL_ROLES, modelTaskDefinition, type ModelRoleId } from '$lib/contracts/modelTasks';
	import { decisionModel, decisionModels, isDecisionModel, modelForDecisionProvider, supportsDecisionModel, type DecisionProvider } from '$lib/contracts/decisionModels';
	import { connectionProblem } from '$lib/services/ai/sdk/providers/connections';
	import { keyRefForProvider, profilesOnConnection, providerHasFixedImageModels, providerServesPicker, type FallbackTarget } from '$lib/services/modelRolePlanner';
	import { probeConnection } from '$lib/services/modelSettingsClient';

	interface Props {
		view: ModelSettingsView;
		mode: PickerMode;
		/** The job for role, decisions and image modes. */
		role?: ModelRoleId;
		/** Task mode: "Choose another…" for one Advanced task. */
		taskId?: string;
		/** Fallback mode: where "Add backup…" appends. */
		target?: FallbackTarget;
		/** Every connection the Models tab knows (server-derived plus ones added this session). */
		connections: ModelConnectionSummary[];
		/** Onboarding: list only this connection. */
		fixedConnection?: ModelConnection | null;
		/** Onboarding: the model the slot holds now. */
		selectedModel?: string | null;
		onIntent?: IntentRunner;
		/** Onboarding: hand the choice back instead of saving it. */
		onPick?: (connection: ModelConnection, model: string) => void;
		onAddKey?: (providerType?: string, keyRef?: string) => void;
		onClose: () => void;
		panelId?: string;
	}

	let { view, mode, role, taskId, target, connections, fixedConnection = null, selectedModel = null, onIntent, onPick, onAddKey, onClose, panelId }: Props = $props();

	const LIST_LIMIT = 200;
	const LOCAL_KEV_ENDPOINT = 'http://127.0.0.1:8008/v1';
	const DECISION_PROVIDERS: Array<{ id: DecisionProvider; label: string }> = [
		{ id: 'openrouter', label: 'OpenRouter' },
		{ id: 'nanogpt', label: 'NanoGPT' },
		{ id: 'openai-compatible', label: 'Local Kev' },
	];

	function ownerRoleOf(): ModelRoleId {
		if (role) return role;
		if (target?.kind === 'role') return target.id;
		const id = taskId ?? (target?.kind === 'task' ? target.id : null);
		return (id ? modelTaskDefinition(id)?.role : null) ?? 'gameMaster';
	}

	function profileById(id: string | null | undefined) {
		return id ? view.profiles.find(profile => profile.id === id) : undefined;
	}

	const ownerRole = $derived(ownerRoleOf());
	const flavor = $derived<'decisions' | 'image' | 'text'>(ownerRole === 'decisions' ? 'decisions' : ownerRole === 'image' ? 'image' : 'text');
	const roleProfile = $derived(profileById(view.roles.find(item => item.id === ownerRole)?.setting?.profileId));
	/** The row's own task (narration for GameMaster) when it runs a model of its own, as the row button shows. */
	const primaryTask = $derived(view.tasks.find(task => task.definition.id === MODEL_ROLES[ownerRole].primaryTaskId) ?? null);
	const primaryOwnProfile = $derived(mode === 'role' || mode === 'decisions' || mode === 'image' ? profileById(primaryTask?.override?.profileId) : undefined);
	/**
	 * The configuration this picker replaces, marked Current: what the job runs. For a row that
	 * is its own task's model when it has one (picking any model makes that task follow the row
	 * again), else the row's. A fallback or onboarding picker replaces nothing.
	 */
	const currentProfile = $derived(mode === 'fallback' || mode === 'onboarding' ? undefined
		: mode === 'task' ? profileById(view.tasks.find(task => task.definition.id === taskId)?.override?.profileId) : primaryOwnProfile ?? roleProfile);
	const environmentDefault = $derived(ownerRole === 'gameMaster' || ownerRole === 'classifier' || ownerRole === 'summaries'
		? view.environmentDefaults?.[ownerRole] ?? null : null);
	const environmentProblem = $derived(ownerRole === 'gameMaster' || ownerRole === 'classifier' || ownerRole === 'summaries'
		? view.environmentDefaultProblems?.[ownerRole] ?? null : null);
	const jobLabel = $derived(mode === 'task' && taskId ? modelTaskDefinition(taskId)?.label ?? taskId
		: target?.kind === 'task' ? modelTaskDefinition(target.id)?.label ?? target.id : MODEL_ROLES[ownerRole].label);

	/** Usable connections: a key on the server, no key needed, or a custom endpoint already saved. */
	const chipConnections = $derived.by(() => {
		if (fixedConnection) return [connectionSummary(view, fixedConnection)];
		const keep = new Set([currentProfile, roleProfile].filter(profile => profile).map(profile => connectionKey(profile!)));
		return connections.filter(item => (item.keyState !== 'missing' || (item.host !== null && item.profileIds.length > 0) || keep.has(item.key))
			&& providerServesPicker(item.providerType, flavor));
	});

	function initialConnection(): ModelConnection | null {
		if (fixedConnection) return connectionOf(fixedConnection);
		const base = currentProfile ?? roleProfile;
		if (base && providerServesPicker(base.providerType, flavor)) return connectionOf(base);
		if (environmentDefault) return connectionOf(environmentDefault);
		return chipConnections[0] ? connectionOf(chipConnections[0]) : null;
	}

	function initialDecisionProvider(): DecisionProvider {
		const providerType = (currentProfile ?? roleProfile)?.providerType;
		return providerType === 'nanogpt' || providerType === 'openai-compatible' ? providerType : 'openrouter';
	}

	function initialLocalEndpoint(): string {
		const profile = currentProfile ?? roleProfile;
		return profile?.providerType === 'openai-compatible' && profile.baseUrl ? profile.baseUrl : LOCAL_KEV_ENDPOINT;
	}

	let connection = $state<ModelConnection | null>(initialConnection());
	let modelRequest = 0;
	let loadingModels = $state(false);
	let models = $state<string[]>([]);
	let listOk = $state(false);
	let listMessage = $state('');
	let listFetchedAt = $state<number | null>(null);
	let search = $state('');
	let decisionProvider = $state<DecisionProvider>(initialDecisionProvider());
	let localEndpoint = $state(initialLocalEndpoint());
	let searchInput = $state<HTMLInputElement>();

	const selectedKey = $derived(connection ? connectionKey(connection) : '');
	const typedModel = $derived(search.trim());

	/** The selected connection's model list, listed by the server with its own key. A stale answer is dropped. */
	async function loadConnectionModels(refresh = false) {
		const selected = connection;
		if (!selected) return;
		const key = connectionKey(selected);
		const cached = refresh ? undefined : modelListCache.get(key);
		if (cached) {
			modelRequest += 1;
			loadingModels = false;
			models = cached.models;
			listOk = true;
			listMessage = cached.message;
			listFetchedAt = cached.fetchedAt;
			return;
		}
		const request = ++modelRequest;
		const isCurrent = () => request === modelRequest && connection !== null && connectionKey(connection) === key;
		loadingModels = true;
		try {
			const result = await probeConnection({ providerType: selected.providerType, baseUrl: selected.baseUrl, apiKeyRef: selected.apiKeyRef });
			if (result.ok) modelListCache.set(key, { models: result.models, message: result.message, fetchedAt: Date.now() });
			if (!isCurrent()) return;
			models = result.ok ? result.models : [];
			listOk = result.ok;
			listMessage = result.message;
			listFetchedAt = Date.now();
		} catch (error) {
			if (!isCurrent()) return;
			models = [];
			listOk = false;
			listMessage = error instanceof Error ? error.message : 'The server could not list models.';
		} finally {
			if (request === modelRequest) loadingModels = false;
		}
	}

	/** Save the chosen model for this job, or hand it back in onboarding. */
	async function selectModel(id: string) {
		const model = id.trim();
		const selected = flavor === 'decisions' && !fixedConnection ? decisionConnection(decisionProvider) : connection;
		if (!model || !selected) return;
		if (onPick) {
			onPick(selected, model);
			onClose();
			return;
		}
		if (!onIntent) return;
		const where = `${model} on ${providerName(selected.providerType)}`;
		let intent: ModelSettingsIntent;
		let summary: string;
		if (mode === 'task' && taskId) {
			intent = { kind: 'taskModel', taskId, connection: selected, model };
			summary = `${jobLabel} now runs ${where}.`;
		} else if (mode === 'fallback' && target) {
			intent = { kind: 'addFallback', target, connection: selected, model };
			summary = `Added ${where} as a backup for ${jobLabel}.`;
		} else {
			intent = { kind: 'roleModel', role: ownerRole, connection: selected, model };
			summary = `${MODEL_ROLES[ownerRole].label} now runs ${where}.${followersText()}`;
		}
		onClose();
		await onIntent(intent, summary);
	}

	function followersText(): string {
		const primary = MODEL_ROLES[ownerRole].primaryTaskId;
		const count = view.tasks.filter(task => task.definition.role === ownerRole && task.definition.id !== primary && !task.override?.profileId).length;
		return count ? ` ${count} task${count === 1 ? '' : 's'} follow${count === 1 ? 's' : ''} it.` : '';
	}

	async function useServerDefault() {
		if (!environmentDefault || !onIntent || (ownerRole !== 'gameMaster' && ownerRole !== 'classifier' && ownerRole !== 'summaries')) return;
		const summary = `${MODEL_ROLES[ownerRole].label} now uses the server default (${environmentDefault.model}).`;
		onClose();
		await onIntent({ kind: 'roleServerDefault', role: ownerRole }, summary);
	}

	function chooseConnection(item: ModelConnection) {
		if (connectionKey(item) === selectedKey) return;
		connection = connectionOf(item);
		models = [];
		listOk = false;
		listMessage = '';
		listFetchedAt = null;
	}

	function decisionConnection(provider: DecisionProvider): ModelConnection {
		if (provider === 'openai-compatible') return { providerType: provider, baseUrl: localEndpoint.trim() || null, apiKeyRef: null };
		return { providerType: provider, baseUrl: providerConfig(provider)?.baseUrl || null, apiKeyRef: keyRefForProvider(view, provider) };
	}

	function decisionKeyReady(provider: DecisionProvider): boolean {
		if (provider === 'openai-compatible') return true;
		const ref = normalizeApiKeyRef(keyRefForProvider(view, provider));
		return Boolean(view.keys.find(key => key.ref === ref)?.configured);
	}

	function suggestedModels(providerType: string): string[] {
		const provider = providerConfig(providerType);
		if (!provider) return [];
		// Text models are no use to the image job; its catalog image models come first and alone.
		if (flavor === 'image') return provider.imageDefaults ? [provider.imageDefaults.defaultModel, provider.imageDefaults.referenceModel] : [];
		return [...provider.fallbackModels, ...Object.values(provider.services ?? {}).map(service => service.model)];
	}

	const sections = $derived.by(() => {
		if (!connection) return [];
		const seen = new Set<string>();
		const fresh = (ids: Array<string | null | undefined>) => {
			const result: string[] = [];
			for (const id of ids) if (id && !seen.has(id)) { seen.add(id); result.push(id); }
			return result;
		};
		const current = currentProfile && connectionKey(currentProfile) === selectedKey ? currentProfile.model : mode === 'onboarding' ? selectedModel : null;
		return [
			{ id: 'current', title: 'Current', ids: fresh([current]) },
			{ id: 'saved', title: 'Saved', ids: fresh(profilesOnConnection(view, selectedKey).map(profile => profile.model)) },
			{ id: 'suggested', title: 'Suggested', ids: fresh(suggestedModels(connection.providerType)) },
			{ id: 'all', title: 'All models', ids: fresh(models) },
		];
	});

	const visible = $derived.by(() => {
		const query = typedModel.toLowerCase();
		let remaining = LIST_LIMIT;
		let hidden = 0;
		const shown: Array<{ id: string; title: string; ids: string[] }> = [];
		for (const section of sections) {
			const matches = query ? section.ids.filter(id => id.toLowerCase().includes(query)) : section.ids;
			const kept = matches.slice(0, Math.max(0, remaining));
			remaining -= kept.length;
			hidden += matches.length - kept.length;
			// The full list's header counts what the search matched, not the whole catalog.
			const title = section.id === 'all' ? `${query ? 'Matching models' : 'All models'} (${matches.length.toLocaleString()})` : section.title;
			if (kept.length) shown.push({ ...section, title, ids: kept });
		}
		return { sections: shown, hidden, total: sections.reduce((count, section) => count + section.ids.length, 0) };
	});

	const currentModel = $derived(currentProfile?.model ?? (mode === 'onboarding' ? selectedModel : null));
	const decisionItems = $derived.by(() => {
		const items: Array<{ id: string; name: string; contextWindowTokens: number; saved: boolean }> = decisionModels(decisionProvider)
			.map(item => ({ id: item.id, name: item.name, contextWindowTokens: item.contextWindowTokens, saved: false }));
		const saved = currentProfile?.providerType === decisionProvider ? currentProfile.model : null;
		if (saved && !items.some(item => item.id === saved)) items.unshift({ id: saved, name: `${saved} (saved)`, contextWindowTokens: currentProfile?.contextWindowTokens ?? 32000, saved: true });
		const query = typedModel.toLowerCase();
		return query ? items.filter(item => item.id.toLowerCase().includes(query) || item.name.toLowerCase().includes(query)) : items;
	});
	/** Switching provider keeps the same model where that provider offers it. */
	const mappedDecisionModel = $derived(currentProfile && currentProfile.providerType !== decisionProvider
		? modelForDecisionProvider(decisionProvider, currentProfile.model) : null);
	const localEndpointProblem = $derived(decisionProvider === 'openai-compatible' ? connectionProblem('openai-compatible', localEndpoint) : null);

	const canUseTyped = $derived(Boolean(typedModel) && !/\s/.test(typedModel) && (flavor === 'decisions'
		? supportsDecisionModel(decisionProvider, typedModel) && !decisionModels(decisionProvider).some(item => item.id === typedModel)
		: Boolean(connection) && !sections.some(section => section.ids.includes(typedModel))
			// Sogni's image list is complete: an id it does not document would silently run its default model.
			&& !(flavor === 'image' && providerHasFixedImageModels(connection!.providerType))));
	const searchCount = $derived(flavor === 'decisions' ? decisionModels(decisionProvider).length : visible.total);

	function ago(at: number | null): string {
		if (!at) return 'just now';
		const minutes = Math.floor((Date.now() - at) / 60_000);
		if (minutes < 1) return 'just now';
		if (minutes < 60) return `${minutes} min ago`;
		return `${Math.floor(minutes / 60)} h ago`;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		// Close this panel only; the settings modal stays open.
		event.stopPropagation();
		event.preventDefault();
		if (event.target === searchInput && search) {
			search = '';
			return;
		}
		onClose();
	}

	$effect(() => {
		if (flavor === 'decisions' && !fixedConnection) return;
		void selectedKey;
		untrack(() => void loadConnectionModels());
	});

	onMount(() => {
		// Keyboard users start typing at once; a phone keeps its keyboard closed until asked.
		if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) searchInput?.focus();
	});
	onDestroy(() => { modelRequest += 1; });
</script>

<div class="inline-panel model-picker" id={panelId} use:panelKeys={handleKeydown}>
	{#if flavor === 'decisions' && !fixedConnection}
		<div class="picker-block">
			<span class="picker-caption">Decision provider</span>
			<div class="ui-segmented">
				{#each DECISION_PROVIDERS as option (option.id)}
					{@const ready = decisionKeyReady(option.id)}
					<button type="button" aria-pressed={decisionProvider === option.id} disabled={!ready}
						title={ready ? option.label : `No ${option.label} key on the server`}
						onclick={() => decisionProvider = option.id}>
						{option.label}{#if !ready}<span class="picker-muted"> · no key</span>{/if}
					</button>
				{/each}
			</div>
			{#each DECISION_PROVIDERS.filter(option => !decisionKeyReady(option.id)) as option (option.id)}
				<button type="button" class="ui-link picker-small" onclick={() => onAddKey?.(option.id, keyRefForProvider(view, option.id))}>
					<KeyRound class="inline h-3 w-3" /> Add key for {option.label}
				</button>
			{/each}
			{#if decisionProvider === 'openai-compatible'}
				<label class="picker-field">
					<span class="picker-caption">Endpoint (on the server PC)</span>
					<input type="url" bind:value={localEndpoint} spellcheck="false" autocomplete="off" placeholder={LOCAL_KEV_ENDPOINT}
						class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
				</label>
				{#if localEndpointProblem}<span class="model-row-note is-warn" role="alert">{localEndpointProblem}</span>{/if}
			{/if}
		</div>
	{:else}
		<div class="picker-block">
			<span class="picker-caption">Connection</span>
			{#if chipConnections.length}
				<div class="picker-chips">
					{#each chipConnections as item (item.key)}
						{@const Icon = providerIcon(item.providerType)}
						<button type="button" class="chip" aria-pressed={item.key === selectedKey} title={item.host ? `${item.providerName} · ${item.host}` : item.providerName}
							onclick={() => chooseConnection(item)}>
							<Icon class="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
							<span class="truncate">{item.providerName}{item.host ? ` · ${item.host}` : ''}</span>
						</button>
					{/each}
					{#if onAddKey && !fixedConnection}
						<button type="button" class="chip picker-add" onclick={() => onAddKey?.()}><Plus class="h-3.5 w-3.5" /> Add key…</button>
					{/if}
				</div>
			{:else}
				<span class="model-row-note is-warn">
					{flavor === 'image' ? 'No connection can make images yet: image generation runs on OpenAI, NanoGPT, OpenRouter, Google or Sogni.' : 'No connection has a key on the server yet.'}
				</span>
				{#if onAddKey}<button type="button" class="ui-btn self-start" onclick={() => onAddKey?.()}><KeyRound class="h-3.5 w-3.5" /> Add key…</button>{/if}
			{/if}
		</div>

		{#if mode === 'role' && (ownerRole === 'gameMaster' || ownerRole === 'classifier' || ownerRole === 'summaries')}
			<button type="button" class="model-option server-default" aria-pressed={!roleProfile && !primaryOwnProfile} disabled={!environmentDefault} onclick={useServerDefault}>
				{#if environmentDefault}
					<span class="truncate">Server default: {providerName(environmentDefault.providerType)} · <span class="font-mono">{environmentDefault.model}</span> <span class="picker-muted">(environment)</span></span>
				{:else}
					<span>{environmentProblem ? 'Server default unavailable' : 'No server default configured'}</span>
				{/if}
				{#if !roleProfile && !primaryOwnProfile && environmentDefault}<Check class="ml-auto h-3.5 w-3.5 shrink-0" />{/if}
			</button>
			{#if environmentProblem}<span class="model-row-note is-warn">{environmentProblem}</span>{/if}
		{/if}
	{/if}

	{#if primaryOwnProfile && primaryTask && primaryOwnProfile.id !== roleProfile?.id}
		<span class="model-row-note">{primaryTask.definition.label} runs its own model ({primaryOwnProfile.model}); the row's is {roleProfile?.model ?? 'not set'}. Picking a model here makes {primaryTask.definition.label} follow the row again.</span>
	{/if}

	{#if connection || flavor === 'decisions'}
		<div class="picker-search">
			<Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
			<input bind:this={searchInput} type="search" bind:value={search} spellcheck="false" autocomplete="off" aria-label="Search models"
				placeholder={`Search ${searchCount.toLocaleString()} model${searchCount === 1 ? '' : 's'} or type an id`}
				class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] pl-9 pr-3 text-[var(--text-primary)]" />
		</div>

		<div class="picker-list">
			{#if flavor === 'decisions' && !fixedConnection}
				{#each decisionItems as item (item.id)}
					<button type="button" class="model-option" aria-pressed={currentProfile?.providerType === decisionProvider && currentModel === item.id}
						disabled={decisionProvider === 'openai-compatible' && Boolean(localEndpointProblem)} title={item.id} onclick={() => selectModel(item.id)}>
						<span class="min-w-0 flex-1">
							<span class="option-name block truncate">{item.name}</span>
							<span class="block truncate">{item.id}</span>
						</span>
						{#if item.saved && !supportsDecisionModel(decisionProvider, item.id)}<span class="ui-pill ui-pill--warn">not a decision model</span>{/if}
						{#if item.contextWindowTokens < 32000}<span class="ui-pill ui-pill--warn">{item.contextWindowTokens.toLocaleString()} tokens</span>{/if}
						{#if mappedDecisionModel === item.id}<span class="ui-pill ui-pill--info">same model</span>{/if}
					</button>
				{:else}
					<span class="picker-empty">No decision model matches that search.</span>
				{/each}
			{:else}
				{#each visible.sections as section (section.id)}
					<div class="picker-section">
						<span class="picker-section-title">{section.title}</span>
						{#each section.ids as id (id)}
							<button type="button" class="model-option" aria-pressed={id === currentModel && section.id === 'current'} title={id} onclick={() => selectModel(id)}>
								<span class="min-w-0 flex-1 truncate">{id}</span>
								{#if flavor === 'text' && isDecisionModel(id)}<span class="ui-pill ui-pill--warn">decision model</span>{/if}
							</button>
						{/each}
					</div>
				{:else}
					<span class="picker-empty">{loadingModels ? 'Loading models…' : typedModel ? 'No listed model matches that search.' : 'No models listed yet.'}</span>
				{/each}
				{#if visible.hidden > 0}<span class="picker-empty">Refine the search to see {visible.hidden.toLocaleString()} more.</span>{/if}
			{/if}
		</div>

		{#if canUseTyped}
			<button type="button" class="ui-btn picker-use" onclick={() => selectModel(typedModel)}>Use '<span class="font-mono">{typedModel}</span>'</button>
		{/if}
		{#if flavor === 'text' && typedModel && isDecisionModel(typedModel)}
			<span class="model-row-note is-warn"><TriangleAlert class="inline h-3 w-3" /> Decision models cannot narrate or summarize.</span>
		{/if}
		{#if flavor === 'decisions' && !fixedConnection}
			{@const limited = decisionModel(decisionProvider, currentProfile?.providerType === decisionProvider ? currentModel : mappedDecisionModel)}
			{#if limited && limited.contextWindowTokens < 32000}
				<span class="model-row-note is-warn">This provider limits the model to {limited.contextWindowTokens.toLocaleString()} tokens; decisions with more evidence use the existing fallback.</span>
			{/if}
			<span class="picker-footer">Curated decision models for {providerName(decisionProvider)}. Picking one saves it immediately.</span>
		{:else if connection}
			<span class="picker-footer" role={!loadingModels && !listOk && listMessage ? 'alert' : undefined}>
				{#if loadingModels}
					<Loader2 class="inline h-3 w-3 animate-spin" /> The server is listing {providerName(connection.providerType)} models…
				{:else if listOk}
					List from {providerName(connection.providerType)}, fetched by the server · {ago(listFetchedAt)} ·
					<button type="button" class="ui-link" onclick={() => loadConnectionModels(true)}><RefreshCw class="inline h-3 w-3" /> Refresh list</button>
				{:else if listMessage}
					{listMessage} · <button type="button" class="ui-link" onclick={() => loadConnectionModels(true)}>Try again</button>
				{/if}
			</span>
		{/if}
	{/if}

	<div class="flex justify-end">
		<button type="button" class="ui-link picker-small" onclick={onClose}>Close</button>
	</div>
</div>

<script lang="ts" module>
	import { Cpu, Globe, Plug, Server, Sparkles, Zap } from 'lucide-svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { normalizeApiKeyRef } from '$lib/contracts/providerKeyRefs';
	import { customEndpointLabel, providerConfig, providerName } from '$lib/services/ai/sdk/providers/connections';
	import { connectionKey, connectionOf, deriveConnections, type ModelConnection, type ModelConnectionSummary, type ModelSettingsIntent } from '$lib/services/modelRolePlanner';
	import type { ModelSettingsView } from '$lib/services/modelSettingsClient';

	export type PickerMode = 'role' | 'decisions' | 'image' | 'task' | 'fallback' | 'onboarding';
	/** ok:false with an empty error means the conflict banner already says what happened. */
	export type CommitResult = { ok: true } | { ok: false; error: string };
	export type IntentRunner = (intent: ModelSettingsIntent, summary: string) => Promise<CommitResult>;
	/** Which connection form is open: a chip's key, or null for "Add" (optionally preset). */
	export interface ConnectionFormRequest {
		key: string | null;
		providerType?: string;
		keyRef?: string;
		/** Changes on every open, so a reopened form starts clean. */
		nonce: number;
	}

	export interface CachedModelList {
		models: string[];
		message: string;
		fetchedAt: number;
	}

	/** Model lists the server returned this session, by connection key. Memory only. */
	export const modelListCache = new Map<string, CachedModelList>();
	/** Connections whose last server-key test this session failed. */
	export const failedConnections = new SvelteSet<string>();

	/**
	 * Escape inside an inline panel closes only that panel. The listener is native (Svelte
	 * delegates onkeydown to the root), so it runs before the settings modal's own Escape
	 * handler on an ancestor, which would otherwise close the whole modal first.
	 */
	export function panelKeys(node: HTMLElement, handler: (event: KeyboardEvent) => void) {
		let current = handler;
		const listener = (event: KeyboardEvent) => current(event);
		node.addEventListener('keydown', listener);
		return {
			update(next: (event: KeyboardEvent) => void) { current = next; },
			destroy() { node.removeEventListener('keydown', listener); },
		};
	}

	/** Record a server-key probe: a list warms the picker cache, a failure marks the connection. */
	export function rememberProbe(key: string, result: { ok: boolean; models: string[]; message: string }): void {
		if (result.ok) {
			modelListCache.set(key, { models: [...result.models], message: result.message, fetchedAt: Date.now() });
			failedConnections.delete(key);
		} else {
			failedConnections.add(key);
		}
	}

	export function providerIcon(providerType: string): typeof Globe {
		if (providerType === 'openrouter') return Globe;
		if (providerType === 'nanogpt') return Zap;
		if (providerType === 'anthropic' || providerType === 'anthropic-proxy') return Sparkles;
		if (providerType === 'openai') return Cpu;
		if (['ollama', 'lmstudio', 'llamacpp', 'openai-compatible'].includes(providerType)) return Server;
		return Plug;
	}

	/** A connection the server has not derived yet (added this session), shaped like deriveConnections' rows. */
	export function connectionSummary(view: ModelSettingsView, connection: ModelConnection): ModelConnectionSummary {
		const key = connectionKey(connection);
		const derived = deriveConnections(view).find(item => item.key === key);
		if (derived) return derived;
		const requiresApiKey = providerConfig(connection.providerType)?.requiresApiKey ?? true;
		const keyRef = normalizeApiKeyRef(connection.apiKeyRef);
		const keyStatus = keyRef ? view.keys.find(item => item.ref === keyRef) ?? null : null;
		return {
			...connectionOf(connection),
			key,
			providerName: providerName(connection.providerType),
			host: customEndpointLabel(connection.providerType, connection.baseUrl),
			requiresApiKey,
			keyRef,
			keyStatus,
			keyState: !requiresApiKey ? 'not_needed' : keyStatus?.configured ? 'configured' : 'missing',
			inUse: false,
			profileIds: [],
			users: [],
		};
	}

	/** Server-derived connections, then ones added this session that the server does not list yet. */
	export function mergeConnections(view: ModelSettingsView, extras: ModelConnection[]): ModelConnectionSummary[] {
		const derived = deriveConnections(view);
		const known = new Set(derived.map(item => item.key));
		const added: ModelConnectionSummary[] = [];
		for (const extra of extras) {
			const summary = connectionSummary(view, extra);
			if (known.has(summary.key)) continue;
			known.add(summary.key);
			added.push(summary);
		}
		return [...derived, ...added];
	}
</script>

<style>
	.model-picker { display: grid; gap: 12px; }
	.picker-block { display: grid; gap: 7px; min-width: 0; }
	.picker-caption, .picker-section-title { color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-medium); }
	.picker-chips { display: flex; flex-wrap: wrap; gap: 6px; }
	.picker-add { border-style: dashed; color: var(--text-muted); }
	.picker-field { display: grid; gap: 6px; }
	.picker-search { position: relative; }
	.picker-list { display: grid; gap: 10px; max-height: min(50dvh, 22rem); overflow-y: auto; overscroll-behavior: contain; padding: 4px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); background: var(--bg-primary); }
	.picker-section { display: grid; gap: 2px; }
	.picker-section-title { padding: 4px 8px 2px; }
	.model-option { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 40px; padding: 7px 10px; border: 1px solid transparent; border-radius: var(--r-sm); color: var(--text-secondary); font: var(--fs-12)/1.4 var(--font-mono); text-align: left; }
	.model-option:hover:not(:disabled) { background: var(--bg-tertiary); color: var(--text-primary); }
	.model-option[aria-pressed='true'] { border-color: color-mix(in srgb, var(--text-accent) 20%, transparent); background: color-mix(in srgb, var(--text-accent) 8%, transparent); color: var(--text-accent); }
	.model-option:disabled { opacity: .5; }
	.option-name { color: var(--text-primary); font-family: var(--font-ui); }
	.server-default { border-color: var(--border-secondary); background: var(--bg-primary); font-family: var(--font-ui); }
	.picker-empty { padding: 10px 8px; color: var(--text-muted); font-size: var(--fs-12); }
	.picker-muted { color: var(--text-muted); }
	.picker-use { justify-self: start; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.picker-footer { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.picker-small { font-size: var(--fs-12); justify-self: start; }
	@media (max-width: 639px) { .model-option { min-height: 44px; } }
</style>
