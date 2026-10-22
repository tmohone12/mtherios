import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ configPath: '', env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: runtime.env }));
vi.mock('../../../../scripts/runtime-config.mjs', () => ({ resolveRuntimeOptions: () => ({ configPath: runtime.configPath }) }));

import { apiKeyRefSource, listConfiguredKeyRefNames, resolveApiKeyRef, saveLocalApiKeyRefs } from './llmEnvironment';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mythengine-llm-env-'));
const writeConfig = (config: unknown) => fs.writeFileSync(runtime.configPath, JSON.stringify(config), 'utf8');

beforeEach(() => {
	runtime.configPath = path.join(directory, `config-${Math.random().toString(36).slice(2)}.json`);
	for (const name of Object.keys(runtime.env)) delete runtime.env[name];
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { fs.rmSync(directory, { recursive: true, force: true }); });

describe('server key sources', () => {
	it('reports the environment first, then the config file, then nothing, in resolveApiKeyRef order', () => {
		writeConfig({ llmApiKeys: { PROBE_FILE_KEY: 'file-value', PROBE_BOTH_KEY: 'file-both' } });
		vi.stubEnv('PROBE_ENV_KEY', 'env-value');
		vi.stubEnv('PROBE_BOTH_KEY', 'env-both');
		runtime.env.PROBE_DYNAMIC_KEY = 'dynamic-value';

		expect(apiKeyRefSource('env:PROBE_ENV_KEY')).toEqual({ source: 'environment', shadowedConfigValue: false });
		expect(apiKeyRefSource('env:PROBE_DYNAMIC_KEY')).toEqual({ source: 'environment', shadowedConfigValue: false });
		expect(apiKeyRefSource('PROBE_FILE_KEY')).toEqual({ source: 'config_file', shadowedConfigValue: false });
		expect(apiKeyRefSource('env:PROBE_MISSING_KEY')).toEqual({ source: null, shadowedConfigValue: false });
		expect(apiKeyRefSource(null)).toEqual({ source: null, shadowedConfigValue: false });
		expect(resolveApiKeyRef('env:PROBE_BOTH_KEY')).toBe('env-both');
	});

	it('flags a saved key that an environment variable of the same name shadows', () => {
		writeConfig({ llmApiKeys: { PROBE_BOTH_KEY: 'file-both' } });
		vi.stubEnv('PROBE_BOTH_KEY', 'env-both');
		expect(apiKeyRefSource('env:PROBE_BOTH_KEY')).toEqual({ source: 'environment', shadowedConfigValue: true });
	});

	it('never returns a key value', () => {
		writeConfig({ llmApiKeys: { PROBE_FILE_KEY: 'sk-file-secret' } });
		vi.stubEnv('PROBE_ENV_KEY', 'sk-env-secret');
		const reported = JSON.stringify([apiKeyRefSource('env:PROBE_FILE_KEY'), apiKeyRefSource('env:PROBE_ENV_KEY'), listConfiguredKeyRefNames()]);
		expect(reported).not.toContain('sk-file-secret');
		expect(reported).not.toContain('sk-env-secret');
	});

	it('lists only the names of non-empty keys saved under llmApiKeys', () => {
		writeConfig({ llmApiKeys: { OPENROUTER_API_KEY: 'a', ANTHROPIC_API_KEY: 'b', EMPTY_KEY: '  ', NOT_A_STRING: 4 }, apiKeys: { OTHER_KEY: 'c' } });
		expect(listConfiguredKeyRefNames()).toEqual(['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY']);
	});

	it('lists nothing without a config file', () => {
		expect(listConfiguredKeyRefNames()).toEqual([]);
		expect(apiKeyRefSource('env:PROBE_FILE_KEY')).toEqual({ source: null, shadowedConfigValue: false });
	});

	it('saved keys become config-file sources', () => {
		// Precondition: reads (and so writes) go to the temporary file, never the real config.
		writeConfig({ llmApiKeys: { PROBE_MARKER_KEY: 'marker' } });
		expect(listConfiguredKeyRefNames()).toEqual(['PROBE_MARKER_KEY']);
		saveLocalApiKeyRefs([{ ref: 'env:PROBE_SAVED_KEY', value: ' saved-value ' }]);
		expect(listConfiguredKeyRefNames()).toEqual(['PROBE_MARKER_KEY', 'PROBE_SAVED_KEY']);
		expect(apiKeyRefSource('env:PROBE_SAVED_KEY')).toEqual({ source: 'config_file', shadowedConfigValue: false });
	});
});
