import { describe, expect, it } from 'vitest';
import {
	catalogKeyRefFor,
	connectionProblem,
	customEndpointLabel,
	effectiveBaseUrl,
	isDefaultEndpoint,
	keyRefProblem,
	normalizeBaseUrl,
	normalizeKeyRefInput,
	providerName,
} from './connections';

describe('provider connections', () => {
	it('resolves the endpoint the server sends to', () => {
		expect(effectiveBaseUrl('openrouter', null)).toBe('https://openrouter.ai/api/v1');
		expect(effectiveBaseUrl('openrouter', '  ')).toBe('https://openrouter.ai/api/v1');
		expect(effectiveBaseUrl('anthropic', null)).toBe('https://api.anthropic.com');
		expect(effectiveBaseUrl('openai', '')).toBe('https://api.openai.com/v1');
		expect(effectiveBaseUrl('openai-compatible', null)).toBe('');
		expect(effectiveBaseUrl('ollama', 'http://192.168.1.20:11434/v1')).toBe('http://192.168.1.20:11434/v1');
	});

	it('compares endpoints by their normalized spelling', () => {
		expect(normalizeBaseUrl('openrouter', 'https://openrouter.ai/api/v1///')).toBe('https://openrouter.ai/api/v1');
		expect(isDefaultEndpoint('openrouter', 'https://openrouter.ai/api/v1/')).toBe(true);
		expect(isDefaultEndpoint('anthropic', null)).toBe(true);
		expect(customEndpointLabel('openrouter', null)).toBeNull();
		expect(customEndpointLabel('anthropic-proxy', 'https://bridge.example.com/')).toBe('bridge.example.com');
		expect(customEndpointLabel('openai-compatible', 'http://127.0.0.1:8008/v1')).toBe('127.0.0.1:8008');
	});

	it('names connection problems the server would hit', () => {
		expect(connectionProblem('nope', null)).toBe('Unknown provider "nope".');
		expect(connectionProblem('constructor', null)).toBe('Unknown provider "constructor".');
		expect(connectionProblem('google', null)).toMatch(/needs a base URL/);
		// A Vertex connection with an API key uses Google's global endpoint when no URL is given.
		expect(connectionProblem('google-vertex', '')).toBeNull();
		expect(connectionProblem('openai-compatible', null)).toMatch(/needs a base URL/);
		expect(connectionProblem('kimi', null)).toMatch(/relative URL \(\/api\/kimi-code\)/);
		expect(connectionProblem('openrouter', 'ftp://example.com')).toMatch(/http:\/\/ or https:\/\//);
		expect(connectionProblem('google-agent-platform', null)).toBeNull();
		expect(connectionProblem('openrouter', null)).toBeNull();
		expect(connectionProblem('openai-compatible', 'http://127.0.0.1:8008/v1')).toBeNull();
		expect(connectionProblem('kimi', 'https://api.kimi.com/coding/v1')).toBeNull();
	});

	it('uses the catalog key names', () => {
		expect(catalogKeyRefFor('openrouter')).toBe('env:OPENROUTER_API_KEY');
		expect(catalogKeyRefFor('anthropic-proxy')).toBe('env:BRIDGE_TOKEN');
		expect(catalogKeyRefFor('nvidia-nim')).toBe('env:NVIDIA_NIM_API_KEY');
		expect(catalogKeyRefFor('ollama')).toBe('');
		expect(providerName('openrouter')).toBe('OpenRouter');
		expect(providerName('mystery')).toBe('mystery');
	});

	it('checks a typed key name and catches a pasted key', () => {
		expect(normalizeKeyRefInput(' OPENROUTER_API_KEY ')).toBe('env:OPENROUTER_API_KEY');
		expect(keyRefProblem('OPENROUTER_API_KEY')).toBeNull();
		expect(keyRefProblem('env:MY_KEY_2')).toBeNull();
		expect(keyRefProblem('env:sk-or-v1-abcdef')).toMatch(/looks like a key/);
		expect(keyRefProblem('a'.repeat(48))).toMatch(/looks like a key/);
		expect(keyRefProblem('env:2FAST')).toMatch(/letters, digits and underscores/);
		expect(keyRefProblem('   ')).toMatch(/Enter the name/);
	});
});
