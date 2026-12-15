import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelProfileSchema, modelRoleSettingSchema, modelSettingsSaveSchema, type ModelRoleId } from '$lib/contracts/modelTasks';

vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('Database access is not expected in resolver unit tests.'); } }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
const keys = vi.hoisted(() => ({ environment: {} as Record<string, string> }));
vi.mock('./llmEnvironment', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./llmEnvironment')>();
	const name = (ref?: string | null) => (ref ?? '').trim().replace(/^env:/, '');
	return { ...actual, resolveApiKeyRef: (ref?: string | null) => keys.environment[name(ref)] ?? '' };
});

import { resolveModelTaskFromSnapshot, validateModelSettingsSave, type ModelSettingsSnapshot } from './modelSettings';

const sogni = modelProfileSchema.parse({ id: 'sogni-img', name: 'Sogni', providerType: 'sogni', baseUrl: null, apiKeyRef: 'env:SOGNI_API_KEY', model: 'krea-2-turbo' });
const text = modelProfileSchema.parse({ id: 'text', name: 'Text', providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyRef: null, model: 'gm-model' });

function snapshot(roles: Partial<Record<ModelRoleId, string>>): ModelSettingsSnapshot {
	return {
		profiles: new Map([[sogni.id, sogni], [text.id, text]]),
		roles: new Map(Object.entries(roles).map(([role, profileId]) => [role as ModelRoleId, modelRoleSettingSchema.parse({ role, profileId })])),
		overrides: new Map(), revision: 'test',
	};
}
const profiles = new Map([[sogni.id, sogni], [text.id, text]]);
const save = (input: Record<string, unknown>) => modelSettingsSaveSchema.parse({ profiles: [], roles: [], tasks: [], ...input });

afterEach(() => { keys.environment = {}; });

describe('Legacy Sogni profiles have no runnable tasks', () => {
	it('cannot re-enable retired tasks through a saved profile or key', () => {
		keys.environment = { SOGNI_API_KEY: 'k' };
		const resolved = resolveModelTaskFromSnapshot('imageGeneration', snapshot({ gameMaster: 'text', classifier: 'text', summaries: 'text', image: 'sogni-img' }));
		expect(resolved.provenance).toMatchObject({ status: 'retired', enabled: false });
		expect(resolved.profile).toBeNull();
		expect(resolveModelTaskFromSnapshot('sceneImagePrompt', snapshot({ classifier: 'text' })).provenance.status).toBe('retired');
	});

	it('never resolves for narration, even when a saved row points a text role at it', () => {
		keys.environment = { SOGNI_API_KEY: 'k' };
		const resolved = resolveModelTaskFromSnapshot('narrative', snapshot({ gameMaster: 'sogni-img', classifier: 'text', summaries: 'text' }));
		expect(resolved.missingReason).toBe('Model configuration needed: Sogni makes images only and cannot run GameMaster. Choose a text model in Settings → Models.');
	});

	it('refuses to save it as a text role, a text task or a text backup', () => {
		const refusal = /Sogni makes images only/;
		expect(() => validateModelSettingsSave(save({ roles: [{ role: 'gameMaster', profileId: 'sogni-img' }] }), profiles)).toThrow(refusal);
		expect(() => validateModelSettingsSave(save({ roles: [{ role: 'summaries', profileId: 'text', fallbackProfileIds: ['sogni-img'] }] }), profiles)).toThrow(refusal);
		expect(() => validateModelSettingsSave(save({ tasks: [{ taskId: 'narrative', profileId: 'sogni-img' }] }), profiles)).toThrow(refusal);
		expect(() => validateModelSettingsSave(save({ tasks: [{ taskId: 'narrative', fallbackProfileIds: ['sogni-img'] }] }), profiles)).toThrow(refusal);
	});

	it('can read back old profile references during migration', () => {
		expect(() => validateModelSettingsSave(save({ roles: [{ role: 'image', profileId: 'sogni-img' }] }), profiles)).not.toThrow();
		expect(() => validateModelSettingsSave(save({ tasks: [{ taskId: 'imageGeneration', profileId: 'sogni-img' }] }), profiles)).not.toThrow();
	});
});
