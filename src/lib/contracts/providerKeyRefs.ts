/**
 * Default server key references per provider, shared by the browser forms, the server
 * describe/probe code and the legacy terminal settings mirror. Pure (no imports), so test
 * mocks of the provider catalog never change these values.
 */
export const PROVIDER_KEY_REFS: Readonly<Record<string, string>> = {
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

/** The key reference a new connection for this provider uses; '' when the provider needs no key. */
export function catalogApiKeyRef(providerType: string, requiresApiKey: boolean): string {
	if (!requiresApiKey) return '';
	return Object.hasOwn(PROVIDER_KEY_REFS, providerType)
		? PROVIDER_KEY_REFS[providerType]
		: `env:${String(providerType).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

/** One spelling for a key reference ('env:NAME'); '' for a blank reference. The server accepts both 'NAME' and 'env:NAME'. */
export function normalizeApiKeyRef(ref: string | null | undefined): string {
	const trimmed = ref?.trim() ?? '';
	const name = (trimmed.startsWith('env:') ? trimmed.slice(4) : trimmed).trim();
	return name ? `env:${name}` : '';
}
