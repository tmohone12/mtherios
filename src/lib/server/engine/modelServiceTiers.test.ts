import { describe, expect, it, vi } from 'vitest';
import { modelServiceTiersArgsSchema } from '$lib/contracts/engine';
import { createServiceTierLookup, openRouterModelPath, summarizeServiceTiers } from './modelServiceTiers';

/** settings.models.serviceTiers against a fixture of OpenRouter's public endpoints list; no request leaves the test. */

// Shape of GET /api/v1/models/google/gemini-4-argon/endpoints on 2026-10-23 (trimmed).
const ARGON = {
	data: {
		id: 'google/gemini-4-argon',
		name: 'Google: Gemini 4 Argon',
		endpoints: [
			{ name: 'Google | google/gemini-4-argon', provider_name: 'Google', tag: 'google-vertex', service_tier: null,
				pricing: { prompt: '0.000002', completion: '0.00001', request: '0' } },
			{ name: 'Google AI Studio | google/gemini-4-argon', provider_name: 'Google AI Studio', tag: 'google-ai-studio', service_tier: null,
				pricing: { prompt: '0.000002', completion: '0.00001' } },
			{ name: 'Google AI Studio Flex | google/gemini-4-argon', provider_name: 'Google AI Studio', tag: 'google-ai-studio/flex', service_tier: 'flex',
				pricing: { prompt: '0.000001', completion: '0.000005' } },
			{ name: 'Google Priority | google/gemini-4-argon', provider_name: 'Google', tag: 'google-vertex/priority', service_tier: 'priority',
				pricing: { prompt: '0.0000036', completion: '0.000018' } },
			{ name: 'Google AI Studio Priority | google/gemini-4-argon', provider_name: 'Google AI Studio', tag: 'google-ai-studio/priority', service_tier: 'priority',
				pricing: { prompt: '0.000004', completion: '0.00002' } },
		],
	},
};

// anthropic/claude-opus-5.5 lists priority only through its "fast" tag.
const OPUS = { data: { endpoints: [
	{ tag: 'anthropic', pricing: { prompt: '0.000005', completion: '0.000025' } },
	{ tag: 'anthropic/fast', pricing: { prompt: '0.000008', completion: '0.00004' } },
] } };

function fixtureFetch(payloads: Record<string, unknown>) {
	return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
		const path = new URL(String(url)).pathname.replace('/api/v1/models/', '').replace(/\/endpoints$/, '');
		return path in payloads ? Response.json(payloads[path]) : new Response('{"error":{"message":"Model not found"}}', { status: 404 });
	});
}

describe('OpenRouter service tier lookup', () => {
	it('reports each tier at its cheapest endpoint, per million tokens', async () => {
		const fetchImpl = fixtureFetch({ 'google/gemini-4-argon': ARGON });
		const lookup = createServiceTierLookup({ fetchImpl: fetchImpl as unknown as typeof fetch });
		expect(await lookup('google/gemini-4-argon')).toEqual({ status: 'listed', tiers: [
			{ tier: 'default', inputPerMillion: 2, outputPerMillion: 10, endpoints: ['google-ai-studio', 'google-vertex'] },
			{ tier: 'flex', inputPerMillion: 1, outputPerMillion: 5, endpoints: ['google-ai-studio/flex'] },
			{ tier: 'priority', inputPerMillion: 3.6, outputPerMillion: 18, endpoints: ['google-ai-studio/priority', 'google-vertex/priority'] },
		] });
		expect(String(fetchImpl.mock.calls[0][0])).toBe('https://openrouter.ai/api/v1/models/google/gemini-4-argon/endpoints');
		// Public list: no key, no credentials.
		expect(JSON.stringify(fetchImpl.mock.calls[0][1] ?? {})).not.toMatch(/authorization/i);
	});

	it('reads a tier from the endpoint tag when service_tier is absent', () => {
		expect(summarizeServiceTiers(OPUS)).toEqual([
			{ tier: 'default', inputPerMillion: 5, outputPerMillion: 25, endpoints: ['anthropic'] },
			{ tier: 'priority', inputPerMillion: 8, outputPerMillion: 40, endpoints: ['anthropic/fast'] },
		]);
	});

	it('keeps a model with no flex endpoint to the tiers it lists', () => {
		const tiers = summarizeServiceTiers({ data: { endpoints: [{ tag: 'z-ai', pricing: { prompt: '0.0000006', completion: '0.0000022' } }] } });
		expect(tiers.map(tier => tier.tier)).toEqual(['default']);
		expect(tiers[0]).toMatchObject({ inputPerMillion: 0.6, outputPerMillion: 2.2 });
	});

	it('leaves a missing or variable price null', () => {
		expect(summarizeServiceTiers({ data: { endpoints: [{ tag: 'x/flex', service_tier: 'flex', pricing: { prompt: '-1', completion: '-1' } }] } }))
			.toEqual([{ tier: 'flex', inputPerMillion: null, outputPerMillion: null, endpoints: ['x/flex'] }]);
		expect(summarizeServiceTiers({ unexpected: true })).toEqual([]);
	});

	it('caches a lookup for an hour', async () => {
		let now = 1_000_000;
		const fetchImpl = fixtureFetch({ 'google/gemini-4-argon': ARGON });
		const lookup = createServiceTierLookup({ fetchImpl: fetchImpl as unknown as typeof fetch, now: () => now });
		await lookup('google/gemini-4-argon');
		now += 59 * 60 * 1000;
		expect((await lookup(' google/gemini-4-argon ')).status).toBe('listed');
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		now += 2 * 60 * 1000;
		await lookup('google/gemini-4-argon');
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it('reports a :variant or ~alias id as unlisted without showing the base model\'s prices', async () => {
		const fetchImpl = fixtureFetch({ 'google/gemini-4-argon': ARGON, 'deepseek/deepseek-r1': ARGON });
		const lookup = createServiceTierLookup({ fetchImpl: fetchImpl as unknown as typeof fetch });
		// A ":free" variant runs other endpoints than its paid base model; an alias names no listed model.
		expect(await lookup('deepseek/deepseek-r1:free')).toEqual({ tiers: [], status: 'unlisted' });
		expect(await lookup('~anthropic/claude-opus-latest')).toEqual({ tiers: [], status: 'unlisted' });
		expect(await lookup('~google/gemini-4-argon')).toEqual({ tiers: [], status: 'unlisted' });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('tells a model OpenRouter does not list apart from a failed lookup, and caches only the answer', async () => {
		const failing = vi.fn(async () => { throw new Error('network down'); });
		const lookup = createServiceTierLookup({ fetchImpl: failing as unknown as typeof fetch });
		expect(await lookup('google/gemini-4-argon')).toEqual({ tiers: [], status: 'unavailable' });
		expect(await lookup('google/gemini-4-argon')).toEqual({ tiers: [], status: 'unavailable' });
		expect(failing).toHaveBeenCalledTimes(2);
		const serverError = vi.fn(async () => new Response('upstream error', { status: 502 }));
		const busy = createServiceTierLookup({ fetchImpl: serverError as unknown as typeof fetch });
		expect(await busy('google/gemini-4-argon')).toEqual({ tiers: [], status: 'unavailable' });
		await busy('google/gemini-4-argon');
		expect(serverError).toHaveBeenCalledTimes(2);
		const missingFetch = fixtureFetch({});
		const missing = createServiceTierLookup({ fetchImpl: missingFetch as unknown as typeof fetch });
		expect(await missing('acme/unknown-model')).toEqual({ tiers: [], status: 'unlisted' });
		await missing('acme/unknown-model');
		expect(missingFetch).toHaveBeenCalledTimes(1);
		const invalid = createServiceTierLookup({ fetchImpl: vi.fn(async () => new Response('not json', { status: 200 })) as unknown as typeof fetch });
		expect(await invalid('google/gemini-4-argon')).toEqual({ tiers: [], status: 'unavailable' });
		const shapeless = createServiceTierLookup({ fetchImpl: vi.fn(async () => Response.json({ unexpected: true })) as unknown as typeof fetch });
		expect(await shapeless('google/gemini-4-argon')).toEqual({ tiers: [], status: 'unavailable' });
	});

	it('accepts only OpenRouter model ids', () => {
		expect(openRouterModelPath('google/gemini-4-argon')).toEqual(['google', 'gemini-4-argon']);
		expect(openRouterModelPath('~google/gemini-latest')).toBeNull();
		expect(openRouterModelPath('google/gemini-latest:free')).toBeNull();
		expect(openRouterModelPath('../secrets')).toBeNull();
		expect(modelServiceTiersArgsSchema.safeParse({ model: 'google/gemini-4-argon' }).success).toBe(true);
		expect(modelServiceTiersArgsSchema.safeParse({ model: 'google/../../etc' }).success).toBe(false);
		expect(modelServiceTiersArgsSchema.safeParse({ model: '../secrets' }).success).toBe(false);
		expect(modelServiceTiersArgsSchema.safeParse({ model: 'gemini' }).success).toBe(false);
		expect(modelServiceTiersArgsSchema.safeParse({ model: 'google/gemini', apiKey: 'sk' }).success).toBe(false);
	});
});
