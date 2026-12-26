import { beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshTerminalLlmSettings, patchTerminalLlmSettings } from './terminalSettings';

const fetchMock = vi.fn();

const settingsMock = vi.hoisted(() => ({
	profiles: [] as import('$lib/types').APIProfile[],
	serviceConfigs: {} as Record<string, unknown>,
	profileModels: {} as Record<string, string>,
	activeProfileId: null as string | null,
	contextBudget: 12000,
	narrativeSettings: { reasoningEffort: 'off' },
	activeProfile: {
		id: 'profile_openai',
		name: 'OpenAI Profile',
		providerType: 'openai',
		baseUrl: null,
		apiKey: 'sk-browser-key',
	},
	getServiceConfig: vi.fn((serviceId: string) => ({
		model: serviceId === 'classifier' || serviceId === 'characterUpdate' || serviceId === 'continuityReview' ? '' : 'gpt-4.1',
		temperature: serviceId === 'continuityReview' ? 0.1 : serviceId === 'classifier' || serviceId === 'characterUpdate' ? 0.2 : 0.8,
		maxTokens: serviceId === 'classifier' ? 1024 : 4096,
		enabled: true,
		systemPromptOverride: serviceId === 'narrative' ? 'Narrate with teeth.' : '',
	})),
	getServiceProfile: vi.fn(() => null),
}));

vi.mock('$lib/stores/settings.svelte', () => ({
	settings: settingsMock,
}));

vi.mock('$lib/services/ai/sdk/providers/config', () => ({
	PROVIDERS: {
		openai: {
			requiresApiKey: true,
			baseUrl: 'https://api.openai.com/v1',
			fallbackModels: ['gpt-4.1-mini'],
			services: {
				narrative: { model: 'gpt-4.1' },
				classification: { model: 'gpt-4.1-mini' },
			},
		},
	},
}));

function engineResponse(command: string, result: unknown, status: 'succeeded' | 'failed' = 'succeeded'): Response {
	return new Response(JSON.stringify({
		commandId: `cmd_${command}`,
		clientCommandId: null,
		storyId: '__app__',
		command,
		status,
		result,
		projectionChanges: {},
		error: status === 'failed' ? 'settings failed' : null,
		createdAt: '2026-06-07T00:00:00.000Z',
		updatedAt: '2026-06-07T00:00:00.000Z',
	}), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}

async function postedCommand(): Promise<Record<string, unknown>> {
	expect(fetchMock).toHaveBeenCalledWith('/api/engine/command', expect.objectContaining({
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
	}));
	const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit;
	return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe('terminal settings engine gateway client', () => {
	beforeEach(() => {
		fetchMock.mockReset();
		settingsMock.getServiceConfig.mockClear();
		settingsMock.getServiceProfile.mockClear();
		settingsMock.serviceConfigs = {};
		settingsMock.profileModels = {};
		vi.stubGlobal('fetch', fetchMock);
	});

	it('keeps retired disabled choices readable after a server refresh', async () => {
		fetchMock.mockResolvedValueOnce(engineResponse('settings.llm.list', { settings: ['activeRecall', 'worldSimulation'].map(serviceId => ({
			serviceId, providerType: 'openai', model: `saved-${serviceId}`, temperature: 0.2,
			maxTokens: 900, enabled: false,
		})) }));
		await refreshTerminalLlmSettings();
		expect(settingsMock.serviceConfigs.activeRecall).toMatchObject({ enabled: false, model: 'saved-activeRecall' });
		expect(settingsMock.serviceConfigs.worldSimulation).toMatchObject({ enabled: false, model: 'saved-worldSimulation' });
	});
	it('reads an old dialogue row without turning its legacy coverage metadata into a control', async () => {
		fetchMock.mockResolvedValueOnce(engineResponse('settings.llm.list', { settings: [{
			serviceId: 'dialogue', providerType: 'openai', model: 'gpt-4.1', temperature: 0.7,
			maxTokens: 2048, enabled: true, metadata: { dialogueMode: 'important' },
		}] }));
		await refreshTerminalLlmSettings();
		expect(settingsMock.serviceConfigs.dialogue).toMatchObject({ model: 'gpt-4.1', enabled: true });
		expect(settingsMock.serviceConfigs.dialogue).not.toHaveProperty('dialogueMode');
	});

	it('surfaces failed engine settings saves as terminal settings errors', async () => {
		fetchMock.mockResolvedValue(engineResponse('settings.llm.save', null, 'failed'));

		await expect(patchTerminalLlmSettings([{ serviceId: 'narrative' }]))
			.rejects.toThrow('settings failed');
	});

	it('keeps a server-inherited task inherited in the browser after a refresh', async () => {
		fetchMock.mockResolvedValueOnce(engineResponse('settings.llm.list', { settings: [
			{ serviceId: 'continuityReview', providerType: 'openai', model: 'gm-model', temperature: 0.1, maxTokens: 900, enabled: false, metadata: { inherited: true } },
			{ serviceId: 'characterUpdate', providerType: 'openai', model: 'specialist-model', temperature: 0.2, maxTokens: 4096, enabled: true, metadata: { inherited: false } },
		] }));
		await refreshTerminalLlmSettings();
		expect(settingsMock.serviceConfigs.continuityReview).toMatchObject({ model: '', profileId: '', inherited: true, effectiveModel: 'gm-model' });
		expect(settingsMock.serviceConfigs.characterUpdate).toMatchObject({ model: 'specialist-model', inherited: false });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
	it('changes context budget without sending cached reasoning, provider or credentials', async () => {
		fetchMock.mockResolvedValue(engineResponse('settings.llm.save', { settings: [] }));
		await patchTerminalLlmSettings([{ serviceId: 'narrative', contextBudget: 32000 }]);
		expect((await postedCommand()).args).toEqual({ settings: [{ serviceId: 'narrative', contextBudget: 32000 }], secrets: [] });
	});
	it('mirrors terminal model and reasoning without writing settings or exposing credentials', async () => {
		fetchMock.mockResolvedValue(engineResponse('settings.llm.list', { settings: [{ serviceId: 'narrative', providerType: 'openai', model: 'server-model', reasoningEffort: 'high', apiKeyRef: 'env:OPENAI_API_KEY', contextBudget: 45000 }] }));
		await refreshTerminalLlmSettings();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect((await postedCommand()).command).toBe('settings.llm.list');
		expect(settingsMock.narrativeSettings).toMatchObject({ model: 'server-model', reasoningEffort: 'high' });
		expect(settingsMock.contextBudget).toBe(45000);
		expect(settingsMock.serviceConfigs.narrative).toMatchObject({ model: 'server-model' });
		expect(settingsMock.profiles.find(profile => profile.id === settingsMock.activeProfileId)).toMatchObject({ apiKey: '', terminalApiKeyRef: 'env:OPENAI_API_KEY' });
	});
});
