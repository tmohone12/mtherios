import { catalogApiKeyRef } from '$lib/contracts/providerKeyRefs';
import type { ProviderType } from '$lib/types';
import { PROVIDERS, type ProviderConfig } from './config';

/**
 * Where a connection (provider + endpoint + key name) actually points, and whether the
 * server can call it. Shared by the Models tab planner and forms and by the server's
 * connection probe, so the browser and the server agree on which endpoint a saved profile
 * reaches. Pure: catalog data only, no fetch.
 */

const ANTHROPIC_DEFAULT_URL = 'https://api.anthropic.com';
const OPENAI_DEFAULT_URL = 'https://api.openai.com/v1';
const KEY_REF_PATTERN = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

export function providerConfig(providerType: string): ProviderConfig | undefined {
	return Object.hasOwn(PROVIDERS, providerType) ? PROVIDERS[providerType as ProviderType] : undefined;
}

/** The provider's display name, or its raw id for a provider the catalog does not know. */
export function providerName(providerType: string): string {
	return providerConfig(providerType)?.name ?? providerType;
}

/** The saved URL, else the catalog URL, else the SDK default for Anthropic and OpenAI (as turn/provider.ts sends); '' when none. */
export function effectiveBaseUrl(providerType: string, baseUrl: string | null | undefined): string {
	return baseUrl?.trim() || providerConfig(providerType)?.baseUrl
		|| (providerType === 'anthropic' ? ANTHROPIC_DEFAULT_URL : providerType === 'openai' ? OPENAI_DEFAULT_URL : '');
}

/** One spelling per endpoint: the effective URL without trailing slashes. Blank and the catalog URL compare equal. */
export function normalizeBaseUrl(providerType: string, baseUrl: string | null | undefined): string {
	return effectiveBaseUrl(providerType, baseUrl).replace(/\/+$/, '');
}

export function isDefaultEndpoint(providerType: string, baseUrl: string | null | undefined): boolean {
	return normalizeBaseUrl(providerType, baseUrl) === normalizeBaseUrl(providerType, null);
}

/** The host to show beside the provider name, or null for the provider's default endpoint. */
export function customEndpointLabel(providerType: string, baseUrl: string | null | undefined): string | null {
	if (isDefaultEndpoint(providerType, baseUrl)) return null;
	const url = normalizeBaseUrl(providerType, baseUrl);
	try {
		return new URL(url).host || url;
	} catch {
		return url;
	}
}

/** Why the server cannot call this provider and URL at all, or null. */
export function connectionProblem(providerType: string, baseUrl: string | null | undefined): string | null {
	const provider = providerConfig(providerType);
	if (!provider) return `Unknown provider "${providerType}".`;
	const given = baseUrl?.trim() ?? '';
	if (providerType === 'google' && !given) return 'Google AI needs a base URL here. Use Google AI Studio for Google\'s default endpoint.';
	if ((providerType === 'google-vertex' || providerType === 'openai-compatible') && !given) return `${provider.name} needs a base URL.`;
	// Its catalog URL is a server route, resolved by the server itself.
	if (providerType === 'google-agent-platform') return null;
	const url = effectiveBaseUrl(providerType, baseUrl);
	if (url.startsWith('/')) return `${provider.name} uses a browser-only relative URL (${url}). Enter the provider's full https:// URL.`;
	try {
		const { protocol } = new URL(url);
		if (protocol === 'http:' || protocol === 'https:') return null;
	} catch { /* reported below */ }
	return 'The base URL must start with http:// or https://.';
}

/** The key name a new connection for this provider uses on the server; '' when the provider needs no key. */
export function catalogKeyRefFor(providerType: string): string {
	return catalogApiKeyRef(providerType, providerConfig(providerType)?.requiresApiKey ?? true);
}

/** A typed key name in its saved spelling: trimmed, with 'env:' added when missing; '' for blank input. */
export function normalizeKeyRefInput(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) return '';
	return trimmed.startsWith('env:') ? trimmed : `env:${trimmed}`;
}

/** Why a typed key name cannot be saved, or null. Catches a pasted key in the name field. */
export function keyRefProblem(input: string): string | null {
	const ref = normalizeKeyRefInput(input);
	if (!ref) return 'Enter the name the key is saved under, like env:OPENROUTER_API_KEY.';
	const name = ref.slice(4);
	if (name.startsWith('sk-') || (name.length > 40 && !name.includes('_'))) {
		return 'That looks like a key. Put it in the key field; this is only the name it is saved under.';
	}
	if (!KEY_REF_PATTERN.test(ref)) return 'A key name uses letters, digits and underscores, like env:OPENROUTER_API_KEY.';
	return null;
}
