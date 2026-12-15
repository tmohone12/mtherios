<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Eye, EyeOff, KeyRound, Loader2, TriangleAlert, X } from 'lucide-svelte';
	import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
	import { connectionProblem, isDefaultEndpoint, keyRefProblem, normalizeBaseUrl, normalizeKeyRefInput, providerConfig, providerName } from '$lib/services/ai/sdk/providers/connections';
	import { connectionKey, connectionOf, deriveConnections, keyRefForProvider, providerServesPicker, type ModelConnection, type ModelConnectionSummary } from '$lib/services/modelRolePlanner';
	import { probeConnection, saveServerKeys, type ModelSettingsView } from '$lib/services/modelSettingsClient';
	import { panelKeys, rememberProbe, type IntentRunner } from './ModelPicker.svelte';

	interface Props {
		view: ModelSettingsView;
		mode: 'add' | 'edit' | 'onboarding';
		/** Edit mode: the connection chip being edited. */
		connection?: ModelConnectionSummary | null;
		/** Add and onboarding: the provider (and key name) to start with. */
		initialProviderType?: string;
		initialKeyRef?: string;
		/** Onboarding: offer only these providers until "More providers…". */
		providers?: string[];
		/** Shown while a typed key blocks leaving settings. */
		notice?: string;
		/** A key was saved (with the server's settings after it), or a keyless connection was added. */
		onSaved: (connection: ModelConnection, view: ModelSettingsView | null) => void;
		onDirtyChange: (dirty: boolean) => void;
		onClose?: () => void;
		/** Edit mode: runs "Save endpoint" through the Models tab's revision-checked save. */
		onIntent?: IntentRunner;
	}

	let { view, mode, connection = null, initialProviderType, initialKeyRef, providers, notice = '', onSaved, onDirtyChange, onClose, onIntent }: Props = $props();

	const POPULAR = ['openrouter', 'nanogpt', 'anthropic', 'openai'];
	const ON_SERVER_PC = ['ollama', 'lmstudio', 'llamacpp', 'openai-compatible'];
	const LOCAL_HOSTS = ['ollama', 'lmstudio', 'llamacpp'];
	/** No usable server default endpoint (kimi's catalog URL is a dev-only proxy; 'google' has none). */
	const ENDPOINT_REQUIRED = ['openai-compatible', 'google', 'kimi'];
	const OTHER = Object.keys(PROVIDERS).filter(id => providerServesPicker(id, 'text') && !POPULAR.includes(id) && !ON_SERVER_PC.includes(id))
		.sort((a, b) => providerName(a).localeCompare(providerName(b)));

	function startProvider(): string {
		return connection?.providerType ?? initialProviderType ?? providers?.[0] ?? 'openrouter';
	}

	function startKeyRef(providerType: string): string {
		if (providerConfig(providerType)?.requiresApiKey === false) return '';
		if (connection?.keyRef) return connection.keyRef;
		// A preset key name (a picker's "Add key for NanoGPT") belongs to the preset provider only.
		if (initialKeyRef && providerType === initialProviderType) return initialKeyRef;
		return keyRefForProvider(view, providerType);
	}

	function startBaseUrl(): string {
		return connection?.baseUrl ?? '';
	}

	/** A custom endpoint starts expanded; the provider default stays behind "Custom endpoint". */
	function startShowEndpoint(): boolean {
		return Boolean(connection && !isDefaultEndpoint(connection.providerType, connection.baseUrl));
	}

	let providerType = $state(startProvider());
	let baseUrl = $state(startBaseUrl());
	let apiKeyRef = $state(startKeyRef(startProvider()));
	let keyValue = $state('');
	let showKey = $state(false);
	let showEndpoint = $state(startShowEndpoint());
	let editKeyName = $state(Boolean(providerConfig(startProvider())?.requiresApiKey !== false && keyRefProblem(startKeyRef(startProvider()))));
	let moreProviders = $state(false);
	let requestId = 0;
	let testing = $state(false);
	let testStatus = $state<'idle' | 'testing' | 'success' | 'unverified' | 'error'>('idle');
	let testMessage = $state('');
	let saving = $state(false);
	let saveMessage = $state('');
	let saveError = $state('');
	let confirmEndpoint = $state(false);

	const provider = $derived(providerConfig(providerType));
	const needsKey = $derived(provider?.requiresApiKey ?? true);
	const endpointAlways = $derived(ENDPOINT_REQUIRED.includes(providerType) || providerType === 'anthropic-proxy');
	const endpointVisible = $derived(endpointAlways || showEndpoint);
	const endpointProblem = $derived(connectionProblem(providerType, baseUrl.trim() || null));
	const keyRefError = $derived(needsKey ? keyRefProblem(apiKeyRef) : null);
	const normalizedRef = $derived(needsKey ? normalizeKeyRefInput(apiKeyRef) : '');
	const keyStatus = $derived(normalizedRef ? view.keys.find(key => key.ref === normalizedRef) ?? null : null);
	const draftConnection = $derived<ModelConnection>({ providerType, baseUrl: baseUrl.trim() || null, apiKeyRef: normalizedRef || null });
	/** Jobs on this connection by name; tasks with their own configuration here as a count. */
	const usedBy = $derived.by(() => {
		const match = connection ?? deriveConnections(view).find(item => item.key === connectionKey(draftConnection));
		const users = match?.users ?? [];
		const roles = [...new Set(users.filter(user => user.kind === 'role').map(user => user.label))];
		const tasks = new Set(users.filter(user => user.kind === 'task').map(user => user.id)).size;
		return tasks ? [...roles, `${tasks} task${tasks === 1 ? '' : 's'}`] : roles;
	});
	const endpointChanged = $derived(mode === 'edit' && connection !== null && normalizeBaseUrl(providerType, baseUrl.trim() || null) !== normalizeBaseUrl(connection.providerType, connection.baseUrl));
	const keyNameChanged = $derived(mode === 'edit' && connection !== null && needsKey && normalizedRef !== connection.keyRef);
	const providerChoices = $derived(providers && !moreProviders ? providers : null);
	const keyLabel = $derived(providerType === 'anthropic' ? 'API key or setup token' : providerType === 'anthropic-proxy' ? 'Bridge token' : 'API key');
	const keyPlaceholder = $derived(keyStatus?.source === 'config_file' ? 'Saved on the server — paste to replace'
		: keyStatus?.source === 'environment' ? 'Set by the server environment' : 'No key saved');

	/** Test on the server. A typed key is used for this probe only; an answer for an edited form is dropped. */
	async function testConnection(verify = false) {
		const request = ++requestId;
		const snapshot = { providerType, baseUrl, apiKeyRef, keyValue };
		const isCurrent = () => request === requestId && providerType === snapshot.providerType && baseUrl === snapshot.baseUrl
			&& apiKeyRef === snapshot.apiKeyRef && keyValue === snapshot.keyValue;
		const typed = snapshot.keyValue.trim();
		const target = { providerType: snapshot.providerType, baseUrl: snapshot.baseUrl.trim() || null, apiKeyRef: needsKey ? snapshot.apiKeyRef.trim() || null : null };
		testing = true;
		testStatus = 'testing';
		testMessage = '';
		try {
			const result = await probeConnection({ ...target, ...(typed ? { secret: typed } : {}), verify });
			// Only a server-key answer says anything about the saved connection.
			if (!typed) rememberProbe(connectionKey(target), result);
			if (!isCurrent()) return;
			const count = `${result.models.length.toLocaleString()} model${result.models.length === 1 ? '' : 's'}`;
			if (result.authVerified === true) {
				testStatus = 'success';
				testMessage = `Key accepted · ${count}`;
			} else if (result.authVerified === false) {
				testStatus = 'error';
				testMessage = `Key rejected · ${result.message}`;
			} else if (result.ok) {
				testStatus = needsKey ? 'unverified' : 'success';
				testMessage = needsKey ? `Reached · ${count} · this provider lists models without checking the key` : `Connected · ${count} · no key needed`;
			} else {
				testStatus = 'error';
				testMessage = `Failed: ${result.message}`;
			}
		} catch (error) {
			if (!isCurrent()) return;
			testStatus = 'error';
			testMessage = `Failed: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			if (request === requestId) {
				testing = false;
				if (!isCurrent()) testStatus = 'idle';
			}
		}
	}

	function resetStatus() {
		requestId += 1;
		testing = false;
		testStatus = 'idle';
		testMessage = '';
		saveMessage = '';
		saveError = '';
		confirmEndpoint = false;
	}

	function selectProvider(next: string) {
		providerType = next;
		baseUrl = '';
		showEndpoint = false;
		editKeyName = false;
		keyValue = '';
		showKey = false;
		apiKeyRef = startKeyRef(next);
		resetStatus();
	}

	/** Store the typed key on the server: secrets only, so no job changes and no revision can conflict. */
	async function saveKey() {
		const value = keyValue.trim();
		if (!value) return;
		if (keyRefError) { saveError = keyRefError; return; }
		const ref = normalizedRef;
		const saved = connectionOf(draftConnection);
		saving = true;
		saveError = '';
		saveMessage = '';
		try {
			const next = await saveServerKeys([{ ref, value }]);
			keyValue = '';
			showKey = false;
			saveMessage = `Saved on the server as ${ref}.`;
			onSaved(saved, next);
			// One probe with the server's key: shows whether it works and warms the model lists.
			void testConnection();
		} catch (error) {
			saveError = error instanceof Error ? error.message : String(error);
		} finally {
			saving = false;
		}
	}

	function addKeyless() {
		if (endpointProblem) { saveError = endpointProblem; return; }
		saveError = '';
		saveMessage = `${providerName(providerType)} is ready to pick in a job's model list.`;
		onSaved(connectionOf(draftConnection), null);
		void testConnection();
	}

	async function saveEndpoint() {
		if (!connection || !onIntent) return;
		const problem = endpointProblem ?? keyRefError;
		if (problem) { saveError = problem; confirmEndpoint = false; return; }
		saving = true;
		saveError = '';
		const result = await onIntent({ kind: 'connectionEdit', connection: connectionOf(connection), baseUrl: baseUrl.trim() || null, apiKeyRef: needsKey ? normalizedRef || null : null },
			`${connection.providerName} now uses ${normalizeBaseUrl(providerType, baseUrl.trim() || null) || 'its default endpoint'}${needsKey ? ` with ${normalizedRef}` : ''}.`);
		saving = false;
		confirmEndpoint = false;
		if (!result.ok && result.error) saveError = result.error;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape' || !onClose) return;
		event.stopPropagation();
		event.preventDefault();
		onClose();
	}

	$effect(() => { onDirtyChange(keyValue.trim() !== ''); });
	onDestroy(() => {
		requestId += 1;
		onDirtyChange(false);
	});
</script>

<div class="inline-panel connection-form" use:panelKeys={handleKeydown}>
	<div class="form-head">
		<span class="form-title">{mode === 'edit' && connection ? `${connection.providerName}${connection.host ? ` · ${connection.host}` : ''}` : 'Add a connection'}</span>
		{#if onClose}<button type="button" class="ui-icon-btn" aria-label="Close connection form" onclick={onClose}><X class="h-4 w-4" /></button>{/if}
	</div>

	<div class="form-field">
		{#if mode === 'edit'}
			<span class="form-label">Provider</span>
			<span class="form-value">{providerName(providerType)}</span>
		{:else}
			<label class="form-label" for="connection-provider">Provider</label>
			<select id="connection-provider" value={providerType} onchange={event => selectProvider(event.currentTarget.value)}
				class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 text-[var(--text-primary)]">
				{#if providerChoices}
					{#each providerChoices as id (id)}<option value={id}>{providerName(id)}</option>{/each}
				{:else}
					<optgroup label="Popular">{#each POPULAR as id (id)}<option value={id}>{providerName(id)}</option>{/each}</optgroup>
					<optgroup label="On the server PC">{#each ON_SERVER_PC as id (id)}<option value={id}>{providerName(id)}</option>{/each}</optgroup>
					<optgroup label="Other">{#each OTHER as id (id)}<option value={id}>{providerName(id)}</option>{/each}</optgroup>
				{/if}
			</select>
			{#if providerChoices}<button type="button" class="ui-link form-small self-start" onclick={() => moreProviders = true}>More providers…</button>{/if}
		{/if}
		{#if provider?.description}<span class="form-help">{provider.description}</span>{/if}
	</div>

	<div class="form-field">
		{#if endpointVisible}
			<label class="form-label" for="connection-endpoint">Endpoint (base URL){ENDPOINT_REQUIRED.includes(providerType) ? '' : ' · optional'}</label>
			<input id="connection-endpoint" type="url" bind:value={baseUrl} spellcheck="false" autocomplete="off" placeholder={normalizeBaseUrl(providerType, null) || 'https://your-endpoint/v1'}
				oninput={resetStatus} class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
		{:else}
			<span class="form-help">Endpoint: {normalizeBaseUrl(providerType, null) || 'provider default'} · <button type="button" class="ui-link" onclick={() => showEndpoint = true}>Custom endpoint</button></span>
		{/if}
		{#if LOCAL_HOSTS.includes(providerType)}<span class="form-help">Resolved on the server PC: localhost means the machine running MythEngine, not this device.</span>{/if}
		{#if endpointProblem && (endpointVisible || ENDPOINT_REQUIRED.includes(providerType))}<span class="form-error" role="alert">{endpointProblem}</span>{/if}
	</div>

	{#if needsKey}
		<div class="form-field">
			{#if editKeyName}
				<label class="form-label" for="connection-key-ref">Key name on server</label>
				<input id="connection-key-ref" type="text" bind:value={apiKeyRef} spellcheck="false" autocomplete="off" placeholder="env:OPENROUTER_API_KEY"
					oninput={resetStatus} class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-3 font-mono text-[var(--text-primary)]" />
				<span class="form-help">Only the name the server stores the key under, never the key itself.</span>
				{#if keyRefError}<span class="form-error" role="alert">{keyRefError}</span>{/if}
			{:else}
				<span class="form-help">Key name: <span class="font-mono">{normalizedRef}</span> · <button type="button" class="ui-link" onclick={() => editKeyName = true}>change</button></span>
			{/if}
		</div>

		<div class="form-field">
			<div class="flex items-baseline justify-between gap-3">
				<label class="form-label" for="connection-key">{keyLabel}</label>
				{#if providerType === 'anthropic'}<span class="form-help">sk-ant-oat-* setup tokens work</span>{/if}
			</div>
			<div class="relative">
				<input id="connection-key" type={showKey ? 'text' : 'password'} bind:value={keyValue} autocomplete="new-password" spellcheck="false"
					placeholder={keyPlaceholder} oninput={() => { saveMessage = ''; saveError = ''; }}
					class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] pl-3 pr-11 text-[var(--text-primary)]" />
				<button type="button" class="key-toggle" aria-label={showKey ? 'Hide key' : 'Show key'} onclick={() => showKey = !showKey}>
					{#if showKey}<EyeOff class="h-4 w-4" />{:else}<Eye class="h-4 w-4" />{/if}
				</button>
			</div>
			{#if keyStatus?.source === 'environment'}
				<span class="form-warn"><TriangleAlert class="inline h-3 w-3" /> The server environment sets {normalizedRef.slice(4)}. A key saved here is stored but ignored while that variable is set.</span>
			{/if}
			<span class="form-help">Test uses a pasted key once without storing it. Save key stores it on the server only; it never changes which model a job uses.</span>
		</div>
	{:else}
		<span class="form-help"><KeyRound class="inline h-3 w-3" /> No key needed.</span>
	{/if}

	{#if usedBy.length}<span class="form-help">Used by: {usedBy.join(', ')}</span>{/if}

	{#if confirmEndpoint && connection}
		<div class="form-confirm">
			<span>Update the endpoint and key name for every saved configuration on this connection?{usedBy.length ? ` Used by: ${usedBy.join(', ')}.` : ''}</span>
			<div class="form-actions">
				<button type="button" class="ui-btn ui-btn--primary" disabled={saving} onclick={saveEndpoint}>{#if saving}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Update connection</button>
				<button type="button" class="ui-btn" onclick={() => confirmEndpoint = false}>Cancel</button>
			</div>
		</div>
	{:else}
		<div class="form-actions">
			<button type="button" class="ui-btn" disabled={testing || Boolean(endpointProblem) || Boolean(keyRefError)} onclick={() => testConnection()}>
				{#if testing}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Test
			</button>
			{#if needsKey}
				<button type="button" class="ui-btn ui-btn--primary" disabled={saving || !keyValue.trim() || Boolean(keyRefError)} onclick={saveKey}>
					{#if saving}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Save key
				</button>
			{:else if mode !== 'edit'}
				<button type="button" class="ui-btn ui-btn--primary" disabled={Boolean(endpointProblem)} onclick={addKeyless}>Add connection</button>
			{/if}
			{#if mode === 'edit' && connection && connection.profileIds.length > 0 && (endpointChanged || keyNameChanged)}
				<button type="button" class="ui-btn" disabled={saving || Boolean(endpointProblem) || Boolean(keyRefError)} onclick={() => confirmEndpoint = true}>Save endpoint</button>
			{/if}
			{#if onClose}<button type="button" class="ui-btn" onclick={onClose}>Close</button>{/if}
		</div>
	{/if}

	{#if testMessage}
		<span class="form-status" class:is-ok={testStatus === 'success'} class:is-warn={testStatus === 'unverified'} class:is-error={testStatus === 'error'}
			role={testStatus === 'error' ? 'alert' : 'status'}>
			{testMessage}{#if testStatus === 'unverified'} · <button type="button" class="ui-link" disabled={testing} onclick={() => testConnection(true)}>Verify with a 1-token request</button>{/if}
		</span>
	{/if}
	{#if saveMessage}<span class="form-status is-ok" role="status">{saveMessage}</span>{/if}
	{#if saveError}<span class="form-error" role="alert">{saveError}</span>{/if}
	{#if notice && keyValue.trim()}<span class="form-warn" role="alert">{notice}</span>{/if}
</div>

<style>
	.connection-form { display: grid; gap: 14px; }
	.form-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.form-title { color: var(--text-primary); font: 500 14px/1.4 var(--font-ui); overflow-wrap: anywhere; }
	.form-field { display: grid; gap: 6px; min-width: 0; }
	.form-label { color: var(--text-secondary); font-size: var(--fs-12); font-weight: var(--weight-strong); }
	.form-value { color: var(--text-primary); font-size: 13px; }
	.form-help { color: var(--text-muted); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.form-small { font-size: var(--fs-12); }
	.form-error { color: var(--danger); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.form-warn { color: var(--warning); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.form-actions { display: flex; flex-wrap: wrap; gap: 8px; }
	.form-confirm { display: grid; gap: 10px; padding: 12px; border: 1px solid color-mix(in srgb, var(--text-accent) 30%, transparent); border-radius: var(--r-md); background: var(--bg-primary); color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.6; }
	.form-status { padding: 8px 10px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); background: var(--bg-primary); color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.6; overflow-wrap: anywhere; }
	.form-status.is-ok { border-color: color-mix(in srgb, var(--success) 35%, transparent); color: var(--success); }
	.form-status.is-warn { border-color: color-mix(in srgb, var(--warning) 30%, transparent); color: var(--warning); }
	.form-status.is-error { border-color: color-mix(in srgb, var(--danger) 35%, transparent); color: var(--danger); }
	.key-toggle { position: absolute; top: 50%; right: 4px; display: flex; align-items: center; justify-content: center; width: 36px; height: 36px; transform: translateY(-50%); border-radius: var(--r-sm); color: var(--text-muted); }
	.key-toggle:hover { color: var(--text-primary); }
</style>
