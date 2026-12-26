import { settings } from '$lib/stores/settings.svelte';
import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
import type { APIProfile, ProviderType, ReasoningEffort } from '$lib/types';
import { llmServiceSettingSchema } from '$lib/contracts/engine';
import type { EngineCommandResponse, LlmServiceSettingPatch } from '$lib/contracts/engine';
import { catalogApiKeyRef } from '$lib/contracts/providerKeyRefs';

export function defaultTerminalApiKeyRef(providerType: ProviderType): string {
	return catalogApiKeyRef(providerType, PROVIDERS[providerType]?.requiresApiKey ?? true);
}

export function terminalApiKeyRefForProfile(profile: APIProfile | null): string | null {
	if (!profile) return null;
	const explicit = profile.terminalApiKeyRef?.trim();
	if (explicit) return explicit;
	const fallback = defaultTerminalApiKeyRef(profile.providerType as ProviderType);
	return fallback || null;
}

type TerminalSecretRef = { ref: string; value: string };

export async function patchTerminalLlmSettings(payload: LlmServiceSettingPatch[], secrets: TerminalSecretRef[] = []): Promise<void> {
	if (payload.length === 0) return;
	const response = await fetch('/api/engine/command', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			storyId: '__app__',
			command: 'settings.llm.save',
			args: { settings: payload, secrets },
		}),
	});
	const body = await response.json().catch(() => ({})) as Partial<EngineCommandResponse> & { error?: string };
	if (!response.ok) {
		throw new Error(body.error ?? `Terminal LLM settings failed: HTTP ${response.status}`);
	}
	if (body.status !== 'succeeded') {
		throw new Error(body.error ?? 'Terminal LLM settings failed');
	}
}

/** Server settings are authoritative. Secret values are never fetched into the browser. */
export async function refreshTerminalLlmSettings(): Promise<void> {
	const response = await fetch('/api/engine/command', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ storyId: '__app__', command: 'settings.llm.list', args: {} }),
	});
	const body = await response.json();
	if (!response.ok || body.status !== 'succeeded') throw new Error(body.error || 'Could not load terminal settings.');
	const rows = llmServiceSettingSchema.array().parse(body.result?.settings);
	const profiles = new Map<string, APIProfile>();
	for (const row of rows) {
		if (!PROVIDERS[row.providerType as ProviderType]) continue;
		const id = `terminal:${row.providerType}:${row.baseUrl ?? ''}:${row.apiKeyRef ?? ''}`;
		const previous = settings.profiles.find(profile => profile.id === id);
		profiles.set(id, { ...previous, id, name: `Server ${PROVIDERS[row.providerType as ProviderType].name ?? row.providerType}`, providerType: row.providerType as ProviderType,
			apiKey: '', terminalApiKeyRef: row.apiKeyRef, baseUrl: row.baseUrl ?? undefined,
			customModels: previous?.customModels ?? [], fetchedModels: previous?.fetchedModels ?? [], reasoningModels: previous?.reasoningModels ?? [], hiddenModels: previous?.hiddenModels ?? [], favoriteModels: previous?.favoriteModels ?? [], createdAt: previous?.createdAt ?? Date.now() });
		// Inherited rows stay inherited in the browser; only explicit task overrides become browser overrides.
		const inherited = row.metadata?.inherited === true && row.serviceId !== 'narrative';
		settings.serviceConfigs[row.serviceId] = { model: inherited ? '' : row.model ?? '', effectiveModel: row.model ?? '', inherited,
			temperature: row.temperature, maxTokens: row.maxTokens, enabled: row.enabled, systemPromptOverride: row.systemPromptOverride ?? '', profileId: inherited ? '' : id };
		if (row.serviceId === 'narrative') {
			settings.activeProfileId = id;
			Object.assign(settings.narrativeSettings, { model: row.model ?? '', temperature: row.temperature, maxTokens: row.maxTokens, reasoningEffort: (row.reasoningEffort ?? 'off') as ReasoningEffort });
			settings.contextBudget = row.contextBudget ?? 0;
		}
	}
	settings.profiles = [...profiles.values(), ...settings.profiles.filter(profile => !profile.id.startsWith('terminal:'))];
}
