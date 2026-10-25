import type { ModelServiceTierOffer, ModelServiceTiersCommandResult, OpenRouterServiceTier } from '$lib/contracts/engine';

/**
 * settings.models.serviceTiers: which OpenRouter service tiers one model offers, and at what price,
 * read from OpenRouter's public endpoints list (GET /api/v1/models/{author}/{slug}/endpoints, no
 * key). Each tier reports its cheapest endpoint's input and output price per million tokens.
 * Only an exact author/slug id is looked up: a :variant (":free") or ~alias id runs endpoints the
 * base model's list does not describe, so it is reported unlisted without a request. A read list
 * or a model OpenRouter does not list (404) is cached in memory for an hour; a failed lookup is
 * an empty list with status unavailable, never an error, and is not cached. Read-only: never
 * writes settings, never logs an API call.
 */

export interface ServiceTierLookupDeps {
	fetchImpl: typeof fetch;
	now: () => number;
	ttlMs: number;
	timeoutMs: number;
}

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const CACHE_LIMIT = 200;
const TIER_ORDER: readonly OpenRouterServiceTier[] = ['default', 'flex', 'priority', 'ultrafast'];

const defaultDeps: ServiceTierLookupDeps = {
	fetchImpl: (input, init) => fetch(input, init),
	now: () => Date.now(),
	ttlMs: 60 * 60 * 1000,
	timeoutMs: 10_000,
};

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * "google/gemini-4-argon" → ["google", "gemini-4-argon"]. Null for anything but an exact
 * author/slug id, including a ~alias or an id with a :variant, whose endpoints differ.
 */
export function openRouterModelPath(model: string): [string, string] | null {
	const match = /^([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)$/.exec(model.trim());
	return match ? [match[1], match[2]] : null;
}

/** USD per token (a decimal string) to USD per million tokens; null for a missing, negative or variable price. */
function perMillion(value: unknown): number | null {
	const perToken = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
	if (!Number.isFinite(perToken) || perToken < 0) return null;
	return Math.round(perToken * 1e6 * 1e6) / 1e6;
}

/** The endpoint's tier: its service_tier field, else its tag suffix ("google-ai-studio/flex", "anthropic/fast"). */
function endpointTier(endpoint: Record<string, unknown>): OpenRouterServiceTier {
	const field = typeof endpoint.service_tier === 'string' ? endpoint.service_tier.trim().toLowerCase() : '';
	if (field === 'flex' || field === 'priority' || field === 'ultrafast') return field;
	if (field === 'fast') return 'priority';
	if (field) return 'default';
	const suffix = typeof endpoint.tag === 'string' ? endpoint.tag.split('/').at(-1)?.toLowerCase() ?? '' : '';
	if (suffix === 'flex' || suffix === 'priority' || suffix === 'ultrafast') return suffix;
	return suffix === 'fast' ? 'priority' : 'default';
}

type Price = { input: number | null; output: number | null };

/** Lower input plus output, then lower input; an endpoint without both prices never beats a priced one. */
function cheaper(candidate: Price, current: Price): boolean {
	const rank = (price: Price) => price.input !== null && price.output !== null ? [price.input + price.output, price.input] : [Infinity, Infinity];
	const [a, b] = [rank(candidate), rank(current)];
	return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/** Group endpoints by tier; each tier is priced at its cheapest endpoint (input plus output, then input). */
export function summarizeServiceTiers(payload: unknown): ModelServiceTierOffer[] {
	const endpoints = asRecord(asRecord(payload).data).endpoints;
	if (!Array.isArray(endpoints)) return [];
	const byTier = new Map<OpenRouterServiceTier, { tags: Set<string>; best: { input: number | null; output: number | null } | null }>();
	for (const raw of endpoints) {
		const endpoint = asRecord(raw);
		const tier = endpointTier(endpoint);
		const entry = byTier.get(tier) ?? { tags: new Set<string>(), best: null };
		const tag = typeof endpoint.tag === 'string' && endpoint.tag.trim() ? endpoint.tag.trim()
			: typeof endpoint.provider_name === 'string' ? endpoint.provider_name.trim() : '';
		if (tag) entry.tags.add(tag);
		const pricing = asRecord(endpoint.pricing);
		const price = { input: perMillion(pricing.prompt), output: perMillion(pricing.completion) };
		if (!entry.best || cheaper(price, entry.best)) entry.best = price;
		byTier.set(tier, entry);
	}
	return TIER_ORDER.flatMap(tier => {
		const entry = byTier.get(tier);
		if (!entry) return [];
		return [{ tier, inputPerMillion: entry.best?.input ?? null, outputPerMillion: entry.best?.output ?? null, endpoints: [...entry.tags].sort() }];
	});
}

/** A lookup with its own hour-long cache; the engine command uses the default instance. */
export function createServiceTierLookup(overrides: Partial<ServiceTierLookupDeps> = {}) {
	const deps = { ...defaultDeps, ...overrides };
	const cache = new Map<string, { at: number; result: ModelServiceTiersCommandResult }>();
	const remember = (key: string, result: ModelServiceTiersCommandResult) => {
		cache.delete(key);
		cache.set(key, { at: deps.now(), result });
		while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
		return structuredClone(result);
	};
	return async function lookupServiceTiers(model: string): Promise<ModelServiceTiersCommandResult> {
		const path = openRouterModelPath(model);
		if (!path) return { tiers: [], status: 'unlisted' };
		const key = path.join('/');
		const cached = cache.get(key);
		if (cached && deps.now() - cached.at < deps.ttlMs) return structuredClone(cached.result);
		try {
			const response = await deps.fetchImpl(`${OPENROUTER_MODELS_URL}/${path.map(encodeURIComponent).join('/')}/endpoints`, {
				headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(deps.timeoutMs),
			});
			if (response.status === 404) return remember(key, { tiers: [], status: 'unlisted' });
			if (!response.ok) return { tiers: [], status: 'unavailable' };
			const payload: unknown = await response.json();
			if (!Array.isArray(asRecord(asRecord(payload).data).endpoints)) return { tiers: [], status: 'unavailable' };
			const tiers = summarizeServiceTiers(payload);
			return remember(key, { tiers, status: tiers.length ? 'listed' : 'unlisted' });
		} catch {
			return { tiers: [], status: 'unavailable' };
		}
	};
}

export const lookupModelServiceTiers = createServiceTierLookup();
