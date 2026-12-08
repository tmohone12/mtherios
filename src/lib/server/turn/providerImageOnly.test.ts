import { afterEach, expect, it, vi } from 'vitest';
import { generateServerText, generateServerTextWithMetrics } from './provider';

afterEach(() => { vi.unstubAllGlobals(); });

it('refuses to send any text request to an image-only provider', async () => {
	const fetchStub = vi.fn(async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'hi' } }] }), { headers: { 'Content-Type': 'application/json' } }));
	vi.stubGlobal('fetch', fetchStub);
	const options = { profile: { id: 's', name: 'Sogni', providerType: 'sogni', apiKey: 'sk-test-sogni', baseUrl: 'https://api.sogni.ai/v1' } as any,
		model: 'qwen4-35b-a3b-gguf-iq4xs', system: 'Narrate.', prompt: 'Hello', maxRetries: 0 };
	await expect(generateServerTextWithMetrics(options)).rejects.toThrow('Sogni makes images only; no text request was sent.');
	await expect(generateServerText({ ...options, responseSchema: { type: 'object' } as any })).rejects.toThrow('Sogni makes images only');
	expect(fetchStub).not.toHaveBeenCalled();
});
