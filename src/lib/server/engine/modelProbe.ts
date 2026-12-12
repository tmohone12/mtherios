import type { TurnRequest } from '$lib/contracts/memory';
import { modelConnectionProbeArgsSchema, type ModelConnectionProbeResult } from '$lib/contracts/modelTasks';
import { normalizeApiKeyRef } from '$lib/contracts/providerKeyRefs';
import { SOGNI_IMAGE_MODELS } from '$lib/contracts/sogniImage';
import { fetchAnthropicModels, fetchOpenAICompatibleModels } from '$lib/services/ai/sdk/modelLists';
import { PROVIDERS, type ProviderConfig } from '$lib/services/ai/sdk/providers/config';
import { generateServerTextWithMetrics, type ServerGenerationOptions, type ServerGenerationResult } from '$lib/server/turn/provider';
import type { ProviderType } from '$lib/types';
import { usesGeminiNative } from '$lib/server/ai/geminiNative';
import { listGoogleAgentModels } from './googleAgentProxy';
import { apiKeyRefSource, resolveApiKeyRef } from './llmEnvironment';
import { environmentDefaultConnections, loadModelSettings, type ModelSettingsSnapshot } from './modelSettings';

/**
 * settings.models.probe: a read-only connection test and model list, run on the server so
 * keys never reach the browser and local providers are tested from the machine that uses
 * them. A server-held key is only sent to the provider's own endpoint or to one already
 * saved with that key; a typed key is used for this probe only and scrubbed from every
 * message. At most three HTTP requests, of which at most one is a 1-token generation.
 * Never writes settings, never logs an API call, never throws for a provider failure.
 */

type ProviderProfile = NonNullable<TurnRequest['providerProfile']>;
type ProbeOutcome = Omit<ModelConnectionProbeResult, 'latencyMs' | 'keySource'>;

export interface ModelProbeDeps {
	fetchImpl: typeof fetch;
	loadSnapshot: () => Promise<ModelSettingsSnapshot>;
	/** The core roles' server defaults: turns send their key to their endpoint, so the probe may too. */
	environmentConnections: () => Array<{ providerType: string; baseUrl: string | null; apiKeyRef: string | null }>;
	listGoogleAgentModels: () => Promise<{ data: Array<{ id: string }> }>;
	generate: (options: ServerGenerationOptions) => Promise<ServerGenerationResult>;
}

const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_REQUESTS = 3;
const MAX_MODELS = 5000;
const MESSAGE_LIMIT = 300;
/**
 * At their catalog endpoint, these providers refuse to list models without a valid key, so a
 * listed catalog proves a key that was sent. Another URL (a gateway, vLLM) may list without
 * auth. NVIDIA NIM's catalog is public, so it is not here.
 */
const KEY_CHECKED_MODEL_LISTS = new Set(['anthropic', 'openai', 'groq', 'xai', 'deepseek', 'mistral', 'google-ai-studio']);
/** No usable catalog check: one 1-token request is the only way to prove the key. */
const GENERATION_CHECKED = new Set(['anthropic-proxy', 'z-ai', 'google-vertex']);
// OpenRouter's /models is public. Its key-check endpoint (/key or /auth/key) is not confirmed
// in this code base, so an OpenRouter key is reported as not checked unless `verify` succeeds.

const defaultDeps: ModelProbeDeps = {
	fetchImpl: (input, init) => fetch(input, init),
	loadSnapshot: () => loadModelSettings(),
	environmentConnections: environmentDefaultConnections,
	listGoogleAgentModels,
	generate: generateServerTextWithMetrics,
};

/** The saved URL, else the catalog URL, else the SDK default for Anthropic and OpenAI (as turn/provider.ts sends). */
function effectiveBaseUrl(providerType: string, baseUrl: string | null): string {
	const provider = PROVIDERS[providerType as ProviderType] as ProviderConfig | undefined;
	return baseUrl?.trim() || provider?.baseUrl || (providerType === 'anthropic' ? 'https://api.anthropic.com' : providerType === 'openai' ? 'https://api.openai.com/v1' : '');
}

function normalizeBaseUrl(providerType: string, baseUrl: string | null): string {
	return effectiveBaseUrl(providerType, baseUrl).replace(/\/+$/, '');
}

/** Why the server cannot call this provider and URL at all, or null. */
function connectionProblem(providerType: string, baseUrl: string | null): string | null {
	const provider = PROVIDERS[providerType as ProviderType] as ProviderConfig | undefined;
	if (!provider) return `Unknown provider "${providerType}".`;
	const given = baseUrl?.trim() ?? '';
	if (providerType === 'google' && !given) return 'Google AI needs a base URL here. Use Google AI Studio for Google\'s default endpoint.';
	if (providerType === 'openai-compatible' && !given) return `${provider.name} needs a base URL.`;
	if (providerType === 'google-agent-platform') return null;
	const url = effectiveBaseUrl(providerType, baseUrl);
	if (url.startsWith('/')) return `${provider.name} uses a browser-only relative URL (${url}). Enter the provider's full https:// URL.`;
	try {
		const { protocol } = new URL(url);
		if (protocol === 'http:' || protocol === 'https:') return null;
	} catch { /* reported below */ }
	return 'The base URL must start with http:// or https://.';
}

function statusOf(error: unknown): number | null {
	const result = error && typeof error === 'object' ? (error as { result?: { statusCode?: unknown } }).result : undefined;
	if (typeof result?.statusCode === 'number') return result.statusCode;
	const match = error instanceof Error ? /^HTTP (\d{3})\b/.exec(error.message) : null;
	return match ? Number(match[1]) : null;
}

function isTimeout(error: unknown): boolean {
	const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
	return name === 'TimeoutError' || name === 'AbortError' || (error instanceof Error && /timed out/i.test(error.message));
}

function failureText(providerName: string, error: unknown): string {
	if (isTimeout(error)) return `${providerName} did not answer within ${PROBE_TIMEOUT_MS / 1000} s.`;
	const status = statusOf(error);
	const detail = error instanceof Error ? error.message : String(error);
	if (status === 401 || status === 403) return `${providerName} rejected the key. ${detail}`;
	return `${providerName}: ${detail}`;
}

/** Counts requests against the probe limit and applies the per-request timeout. */
function boundedFetch(fetchImpl: typeof fetch, state: { requests: number; responded: boolean }): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		if (++state.requests > MAX_PROBE_REQUESTS) throw new Error('The connection test reached its request limit.');
		const response = await fetchImpl(input, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		state.responded = true;
		return response;
	}) as typeof fetch;
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error(`Timed out after ${PROBE_TIMEOUT_MS} ms`), { name: 'TimeoutError' })), PROBE_TIMEOUT_MS);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * May a key held by the server be sent to this URL? Only the catalog default, a URL already
 * saved with the same key, or the endpoint a core role's server default pairs with that key.
 */
async function serverKeyMayReach(providerType: string, baseUrl: string | null, apiKeyRef: string | null, deps: ModelProbeDeps): Promise<boolean> {
	const target = normalizeBaseUrl(providerType, baseUrl);
	if (target === normalizeBaseUrl(providerType, null)) return true;
	const ref = normalizeApiKeyRef(apiKeyRef);
	const pairs = (connection: { providerType: string; baseUrl: string | null; apiKeyRef: string | null }) => connection.providerType === providerType
		&& normalizeApiKeyRef(connection.apiKeyRef) === ref && normalizeBaseUrl(connection.providerType, connection.baseUrl) === target;
	if (deps.environmentConnections().some(pairs)) return true;
	const snapshot = await deps.loadSnapshot();
	return [...snapshot.profiles.values()].some(pairs);
}

/** A model the provider is likely to serve cheaply for a 1-token verify. */
function verifyModel(provider: ProviderConfig, listed: string[]): string | undefined {
	const preferred = provider.fallbackModels[0];
	if (preferred && (listed.length === 0 || listed.includes(preferred))) return preferred;
	return listed[0] ?? preferred;
}

export async function probeModelConnection(raw: unknown, deps: ModelProbeDeps = defaultDeps): Promise<ModelConnectionProbeResult> {
	const args = modelConnectionProbeArgsSchema.parse(raw);
	const started = Date.now();
	const typed = args.secret?.trim() ?? '';
	const stored = typed ? '' : resolveApiKeyRef(args.apiKeyRef);
	const key = typed || stored;
	const keySource: ModelConnectionProbeResult['keySource'] = typed ? 'typed' : stored.trim() ? apiKeyRefSource(args.apiKeyRef).source ?? 'none' : 'none';
	const finish = (outcome: ProbeOutcome): ModelConnectionProbeResult => {
		// Scrub before truncating, so no partial key survives the cut.
		const scrubbed = key.trim() ? outcome.message.split(key).join('***').split(key.trim()).join('***') : outcome.message;
		return {
			...outcome,
			models: [...new Set(outcome.models)].slice(0, MAX_MODELS),
			message: scrubbed.length > MESSAGE_LIMIT ? `${scrubbed.slice(0, MESSAGE_LIMIT - 1)}…` : scrubbed,
			latencyMs: Math.max(0, Date.now() - started),
			keySource,
		};
	};
	const refused = (message: string) => finish({ ok: false, reachable: false, authVerified: null, models: [], message });

	const problem = connectionProblem(args.providerType, args.baseUrl);
	if (problem) return refused(problem);
	const providerType = args.providerType;
	const provider = PROVIDERS[providerType as ProviderType];
	if (provider.requiresApiKey && !key.trim()) {
		return refused(`No key for ${normalizeApiKeyRef(args.apiKeyRef) || 'this connection'} on the server.`);
	}
	if (!typed && key.trim() && !await serverKeyMayReach(providerType, args.baseUrl, args.apiKeyRef, deps)) {
		return refused(`This key can only be sent to ${provider.name}'s default endpoint or an endpoint already saved with it. Paste the key to test a new endpoint.`);
	}

	const base = normalizeBaseUrl(providerType, args.baseUrl);
	if (providerType === 'sogni') {
		// Image only: no text request is ever sent. Sogni's model list is text models, so the
		// models offered are the documented image ones, and one free read of the caller's own
		// workflow list proves the key.
		if (base !== normalizeBaseUrl(providerType, null)) return refused('Sogni is only called at its own address.');
		try {
			const response = await deps.fetchImpl(`${base}/creative-agent/workflows?limit=1`, {
				headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
			void response.body?.cancel().catch(() => {});
			if (response.status === 401 || response.status === 403) return finish({ ok: false, reachable: true, authVerified: false, models: [], message: 'Sogni rejected the key.' });
			if (!response.ok) return finish({ ok: false, reachable: true, authVerified: null, models: [], message: `Sogni returned HTTP ${response.status}.` });
			const models = SOGNI_IMAGE_MODELS.map(model => model.id);
			return finish({ ok: true, reachable: true, authVerified: true, models, message: `Connected to Sogni; key accepted. ${models.length} image models.` });
		} catch (error) {
			return finish({ ok: false, reachable: false, authVerified: null, models: [], message: isTimeout(error) ? failureText(provider.name, error) : 'Sogni could not be reached.' });
		}
	}
	const keyProvenByListing = KEY_CHECKED_MODEL_LISTS.has(providerType) && Boolean(key.trim()) && base === normalizeBaseUrl(providerType, null);
	const state = { requests: 0, responded: false };
	const fetcher = boundedFetch(deps.fetchImpl, state);
	const outcome: ProbeOutcome = { ok: false, reachable: false, authVerified: null, models: [], message: '' };
	const generationCheck = GENERATION_CHECKED.has(providerType);
	const listModels = async (): Promise<string[]> => {
		if (providerType === 'anthropic') return fetchAnthropicModels(base, key, fetcher);
		if (providerType === 'google-agent-platform') {
			// Application Default Credentials, not a key: the listing proves the server can reach the platform.
			state.requests++;
			const listed = await withTimeout(deps.listGoogleAgentModels());
			state.responded = true;
			return listed.data.map(model => model.id);
		}
		// An API key cannot list Google Cloud's models; the one-word request below is what checks it.
		if (usesGeminiNative(providerType, args.baseUrl)) return [...provider.fallbackModels];
		return fetchOpenAICompatibleModels(base, key, fetcher);
	};

	// 1. The model list (the subscription proxy has no catalog endpoint).
	if (providerType !== 'anthropic-proxy') {
		try {
			outcome.models = await listModels();
			outcome.reachable = true;
			outcome.ok = true;
			if (keyProvenByListing) outcome.authVerified = true;
			outcome.message = outcome.authVerified ? `Connected to ${provider.name}; key accepted. ${outcome.models.length} models.`
				: key.trim() ? `Reached ${provider.name} (${outcome.models.length} models); the key was not checked.`
				: `Reached ${provider.name} (${outcome.models.length} models).`;
		} catch (error) {
			const status = statusOf(error);
			outcome.reachable = state.responded || status !== null;
			if (status === 401 || status === 403) outcome.authVerified = false;
			outcome.message = failureText(provider.name, error);
			// Z.AI's catalog is optional; its 1-token check below still decides.
			if (!generationCheck) return finish(outcome);
		}
	}
	if (generationCheck && outcome.models.length === 0) outcome.models = [...provider.fallbackModels];

	// 2. One 1-token request where a listing proves nothing about the key, or when asked to verify.
	if ((generationCheck || args.verify) && outcome.authVerified === null) {
		const model = args.model ?? (generationCheck ? provider.fallbackModels[0] : verifyModel(provider, outcome.models));
		if (!model) return finish({ ...outcome, ok: false, message: 'Choose a model to verify the key with.' });
		if (state.requests >= MAX_PROBE_REQUESTS) return finish({ ...outcome, ok: false, message: 'The connection test reached its request limit.' });
		state.requests++;
		const profile: ProviderProfile = {
			id: 'connection-probe', name: `${provider.name} connection test`, providerType,
			baseUrl: args.baseUrl?.trim() ? base : undefined, apiKey: key, customModels: [model],
			fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [],
		};
		try {
			// No onAttempt: a connection test is not an API call to account for.
			await deps.generate({ profile, model, maxTokens: 16, maxRetries: 0, reasoningEffort: null, timeoutMs: PROBE_TIMEOUT_MS,
				system: 'Connection test.', prompt: 'Reply with OK.' });
			// Without a key there was nothing to accept: the answer proves only that the model runs.
			return key.trim()
				? finish({ ...outcome, ok: true, reachable: true, authVerified: true, message: `Connected to ${provider.name}; key accepted (${model}).` })
				: finish({ ...outcome, ok: true, reachable: true, authVerified: null, message: `Connected to ${provider.name}; ${model} answered.` });
		} catch (error) {
			const status = statusOf(error);
			return finish({
				...outcome,
				ok: false,
				reachable: outcome.reachable || status !== null,
				authVerified: status === 401 || status === 403 ? false : outcome.authVerified,
				message: failureText(provider.name, error),
			});
		}
	}
	return finish(outcome);
}
