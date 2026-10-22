import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '$lib/services/ai/sdk/providers/config';
import { catalogApiKeyRef, normalizeApiKeyRef, PROVIDER_KEY_REFS } from './providerKeyRefs';

/** The table terminalSettings.ts held before the move; saved profiles reference these names. */
const PREVIOUS_DEFAULT_KEY_REFS: Record<string, string> = {
	openrouter: 'env:OPENROUTER_API_KEY',
	nanogpt: 'env:NANOGPT_API_KEY',
	chutes: 'env:CHUTES_API_KEY',
	openai: 'env:OPENAI_API_KEY',
	anthropic: 'env:ANTHROPIC_API_KEY',
	'google-ai-studio': 'env:GEMINI_API_KEY',
	google: 'env:GOOGLE_GENERATIVE_AI_API_KEY',
	xai: 'env:XAI_API_KEY',
	groq: 'env:GROQ_API_KEY',
	'z-ai': 'env:Z_AI_API_KEY',
	zhipu: 'env:ZHIPU_API_KEY',
	deepseek: 'env:DEEPSEEK_API_KEY',
	mistral: 'env:MISTRAL_API_KEY',
	kimi: 'env:KIMI_API_KEY',
	'anthropic-proxy': 'env:BRIDGE_TOKEN',
};

describe('provider key references', () => {
	it('keeps every previous default key reference', () => {
		expect(PROVIDER_KEY_REFS).toEqual(PREVIOUS_DEFAULT_KEY_REFS);
		for (const [providerType, ref] of Object.entries(PREVIOUS_DEFAULT_KEY_REFS)) {
			expect(catalogApiKeyRef(providerType, true)).toBe(ref);
		}
	});

	it('returns no reference for keyless providers and an UPPER_SNAKE name for unlisted ones', () => {
		expect(catalogApiKeyRef('ollama', false)).toBe('');
		expect(catalogApiKeyRef('openrouter', false)).toBe('');
		expect(catalogApiKeyRef('nvidia-nim', true)).toBe('env:NVIDIA_NIM_API_KEY');
		expect(catalogApiKeyRef('google-vertex', true)).toBe('env:GOOGLE_VERTEX_API_KEY');
		expect(catalogApiKeyRef('constructor', true)).toBe('env:CONSTRUCTOR_API_KEY');
	});

	it('gives every catalog provider that needs a key a reference', () => {
		for (const [providerType, provider] of Object.entries(PROVIDERS)) {
			const ref = catalogApiKeyRef(providerType, provider.requiresApiKey);
			expect(ref === '' ? !provider.requiresApiKey : /^env:[A-Z0-9_]+$/.test(ref)).toBe(true);
		}
	});

	it('spells every reference as env:NAME', () => {
		expect(normalizeApiKeyRef('OPENROUTER_API_KEY')).toBe('env:OPENROUTER_API_KEY');
		expect(normalizeApiKeyRef(' env:OPENROUTER_API_KEY ')).toBe('env:OPENROUTER_API_KEY');
		expect(normalizeApiKeyRef('env:')).toBe('');
		expect(normalizeApiKeyRef(null)).toBe('');
	});
});
