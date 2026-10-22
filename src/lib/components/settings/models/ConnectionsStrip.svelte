<script lang="ts">
	import { Loader2, Plus, TriangleAlert } from 'lucide-svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { normalizeApiKeyRef } from '$lib/contracts/providerKeyRefs';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import { terminalApiKeyRefForProfile } from '$lib/services/terminalSettings';
	import type { ModelConnection, ModelConnectionSummary } from '$lib/services/modelRolePlanner';
	import { saveServerKeys, type ModelSettingsView } from '$lib/services/modelSettingsClient';
	import ConnectionForm from './ConnectionForm.svelte';
	import { failedConnections, providerIcon, type ConnectionFormRequest, type IntentRunner } from './ModelPicker.svelte';

	interface Props {
		view: ModelSettingsView;
		connections: ModelConnectionSummary[];
		form: ConnectionFormRequest | null;
		highlightKey?: string | null;
		notice?: string;
		/** False when the form was kept (a typed key is unsaved). */
		onOpenForm: (request: Omit<ConnectionFormRequest, 'nonce'> | null) => boolean;
		onIntent: IntentRunner;
		onViewChange: (view: ModelSettingsView) => void;
		onConnectionAdded: (connection: ModelConnection) => void;
		onDirtyChange: (dirty: boolean) => void;
	}

	let { view, connections, form, highlightKey = null, notice = '', onOpenForm, onIntent, onViewChange, onConnectionAdded, onDirtyChange }: Props = $props();

	let legacyBusy = $state(false);
	let legacyConfirmForget = $state(false);
	let legacyMessage = $state('');
	let legacyError = $state('');

	const editing = $derived(form?.key ? connections.find(item => item.key === form.key) ?? null : null);
	/** Raw provider keys an older version stored in this browser (the server mirror's rows hold none). */
	const legacyProfiles = $derived(settings.profiles.filter(profile => !profile.id.startsWith('terminal:') && profile.apiKey?.trim()));
	const legacyProviders = $derived([...new Set(legacyProfiles.map(profile => providerName(profile.providerType)))]);

	function chipDot(item: ModelConnectionSummary): string {
		if (failedConnections.has(item.key)) return 'is-error';
		if (item.keyState !== 'missing') return 'is-ready';
		return item.inUse ? 'is-warn' : 'is-off';
	}

	function chipSubLabel(item: ModelConnectionSummary): string {
		const base = item.keyState === 'not_needed' ? 'no key needed'
			: item.keyStatus?.configured && item.keyStatus.source === 'environment' ? 'server environment'
			: item.keyStatus?.configured ? 'saved on server' : 'no key';
		const failed = failedConnections.has(item.key) ? ' · last test failed' : '';
		return `${base}${item.keyStatus?.shadowedConfigValue ? ' · saved key ignored' : ''}${failed}`;
	}

	function chipTitle(item: ModelConnectionSummary): string {
		const users = [...new Set(item.users.filter(user => user.kind !== 'retiredTask').map(user => user.label))];
		return `${item.providerName}${item.host ? ` · ${item.host}` : ''}${item.keyRef ? ` · ${item.keyRef}` : ''} — ${users.length ? `used by ${users.join(', ')}` : 'not used by any job'}`;
	}

	async function forgetBrowserKeys() {
		settings.profiles = settings.profiles.map(profile => profile.id.startsWith('terminal:') ? profile : { ...profile, apiKey: '' });
		await settings.saveProfiles();
	}

	/** One secrets-only save for keys the server lacks, then this browser forgets every raw key. */
	async function moveLegacyKeys() {
		legacyBusy = true;
		legacyError = '';
		legacyMessage = '';
		try {
			const secrets = new Map<string, string>();
			const kept = new Set<string>();
			for (const profile of legacyProfiles) {
				const ref = normalizeApiKeyRef(terminalApiKeyRefForProfile(profile));
				if (!ref) continue;
				if (view.keys.some(key => key.ref === ref && key.configured)) kept.add(ref);
				else if (!secrets.has(ref)) secrets.set(ref, profile.apiKey.trim());
			}
			if (secrets.size) onViewChange(await saveServerKeys([...secrets].map(([ref, value]) => ({ ref, value }))));
			await forgetBrowserKeys();
			legacyMessage = [
				secrets.size ? `Moved ${secrets.size} key${secrets.size === 1 ? '' : 's'} to the server (${[...secrets.keys()].join(', ')}).` : '',
				kept.size ? `Server key kept for ${[...kept].join(', ')}.` : '',
				'This browser no longer holds provider keys.',
			].filter(Boolean).join(' ');
		} catch (error) {
			legacyError = error instanceof Error ? error.message : String(error);
		} finally {
			legacyBusy = false;
		}
	}

	async function forgetLegacyKeys() {
		legacyBusy = true;
		legacyError = '';
		try {
			await forgetBrowserKeys();
			legacyConfirmForget = false;
			legacyMessage = 'This browser no longer holds provider keys.';
		} catch (error) {
			legacyError = error instanceof Error ? error.message : String(error);
		} finally {
			legacyBusy = false;
		}
	}

	/** Close the form and return focus to the chip that opened it; a typed key keeps it open. */
	function closeForm() {
		const opener = form?.key ?? 'add';
		if (!onOpenForm(null)) return;
		[...document.querySelectorAll<HTMLButtonElement>('[data-connection-chip]')].find(chip => chip.dataset.connectionChip === opener)?.focus();
	}

	function saved(connection: ModelConnection, next: ModelSettingsView | null) {
		if (next) onViewChange(next);
		onConnectionAdded(connection);
	}
</script>

<section id="model-connections" class="models-section" aria-labelledby="models-connections-title">
	<div class="models-section-head">
		<h4 id="models-connections-title">Connections</h4>
		<p>Keys stay on the server. Saving a key never changes which model a job uses.</p>
	</div>

	{#if legacyProfiles.length}
		<div class="legacy-notice">
			<TriangleAlert class="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
			<div class="grid min-w-0 gap-2.5">
				<span>This browser still holds keys for {legacyProviders.join(', ')} from an older version. They are no longer used: suggestions and story setup now run on the server.</span>
				{#if legacyConfirmForget}
					<span class="text-[var(--text-muted)]">Forget them here? A key the server does not have is lost.</span>
					<div class="flex flex-wrap gap-2">
						<button type="button" class="ui-btn" disabled={legacyBusy} onclick={forgetLegacyKeys}>Forget here</button>
						<button type="button" class="ui-btn" disabled={legacyBusy} onclick={() => legacyConfirmForget = false}>Cancel</button>
					</div>
				{:else}
					<div class="flex flex-wrap gap-2">
						<button type="button" class="ui-btn ui-btn--primary" disabled={legacyBusy} onclick={moveLegacyKeys}>
							{#if legacyBusy}<Loader2 class="h-3.5 w-3.5 animate-spin" />{/if} Move to server
						</button>
						<button type="button" class="ui-btn" disabled={legacyBusy} onclick={() => legacyConfirmForget = true}>Forget here</button>
					</div>
				{/if}
			</div>
		</div>
	{/if}
	{#if legacyMessage}<span class="strip-note" role="status">{legacyMessage}</span>{/if}
	{#if legacyError}<span class="strip-note is-error" role="alert">{legacyError}</span>{/if}

	<div class="chip-row">
		{#each connections as item (item.key)}
			{@const Icon = providerIcon(item.providerType)}
			<button type="button" class="chip connection-chip" class:is-highlighted={highlightKey === item.key} aria-expanded={form?.key === item.key} data-connection-chip={item.key}
				title={chipTitle(item)} onclick={() => onOpenForm(form?.key === item.key ? null : { key: item.key })}>
				<Icon class="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
				<span class="chip-text">
					<span class="chip-name">{item.providerName}{#if item.host}<span class="chip-host"> · {item.host}</span>{/if}</span>
					<span class="chip-sub">{chipSubLabel(item)}</span>
				</span>
				<span class="status-dot {chipDot(item)}" aria-hidden="true"></span>
			</button>
		{/each}
		<button type="button" class="chip chip-add" aria-expanded={form !== null && form.key === null} data-connection-chip="add"
			onclick={() => onOpenForm(form && form.key === null ? null : { key: null })}>
			<Plus class="h-4 w-4" /> Add
		</button>
	</div>
	{#if !connections.length}<span class="strip-note">No connection yet. Add a provider key to choose models for each job.</span>{/if}

	{#if form && (form.key === null || editing)}
		{#key form.nonce}
			<ConnectionForm {view} mode={editing ? 'edit' : 'add'} connection={editing} initialProviderType={form.providerType} initialKeyRef={form.keyRef}
				{notice} {onIntent} {onDirtyChange} onSaved={saved} onClose={closeForm} />
		{/key}
	{/if}
</section>

<style>
	.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
	.connection-chip { padding-block: 5px; }
	.connection-chip.is-highlighted { border-color: var(--text-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--text-accent) 22%, transparent); }
	.chip-text { display: grid; min-width: 0; line-height: 1.3; }
	.chip-name { overflow: hidden; color: var(--text-primary); text-overflow: ellipsis; white-space: nowrap; }
	.chip-host { color: var(--text-muted); }
	.chip-sub { overflow: hidden; color: var(--text-muted); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
	.chip-add { border-style: dashed; color: var(--text-muted); }
	.legacy-notice { display: flex; gap: 10px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--color-amber-400, #fbbf24) 30%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--color-amber-400, #fbbf24) 6%, var(--bg-primary)); color: var(--text-secondary); font-size: 12px; line-height: 1.6; }
	.strip-note { color: var(--text-muted); font-size: 11px; line-height: 1.6; }
	.strip-note.is-error { color: var(--color-rose-300, #fda4af); }
</style>
