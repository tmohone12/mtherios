import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearApiLog, generateNarrative, getApiLog } from './generate';
import { SuggestionsService } from '../generation/SuggestionsService';
import { StorySetupAssistService } from '../generation/StorySetupAssistService';

const helperGenerate = vi.hoisted(() => vi.fn());

vi.mock('$lib/services/modelSettingsClient', () => ({ helperGenerate }));
vi.mock('$lib/stores/settings.svelte', () => ({
	settings: { getServiceConfig: () => ({ enabled: true, model: 'browser/model', temperature: 1.7, maxTokens: 99, profileId: 'profile_browser', systemPromptOverride: 'Browser override' }) },
}));

function serverReply(text: string, overrides: Record<string, unknown> = {}) {
	return { text, model: 'z-ai/glm-5.3-flash', providerType: 'openrouter', system: 'Default system\n\nAnswer in json.', temperature: 0.3, maxTokens: 4096, durationMs: 812, ...overrides };
}

describe('browser helpers run on the server', () => {
	beforeEach(() => {
		helperGenerate.mockReset();
		clearApiLog();
	});

	it('sends only text and the task id, and logs the model the server reports', async () => {
		helperGenerate.mockResolvedValue(serverReply('Three paths open.'));
		const messages = [{ role: 'user' as const, content: 'Earlier' }];

		await expect(generateNarrative({ system: 'Default system', instructions: 'Answer in json.', prompt: 'Scene', messages, responseFormat: 'json_object', _service: 'suggestions' }))
			.resolves.toBe('Three paths open.');

		expect(helperGenerate).toHaveBeenCalledExactlyOnceWith({
			taskId: 'suggestions', system: 'Default system', instructions: 'Answer in json.', prompt: 'Scene', messages, responseFormat: 'json_object',
		});
		const [entry] = getApiLog();
		expect(entry).toMatchObject({ service: 'suggestions', model: 'z-ai/glm-5.3-flash', temperature: 0.3, maxTokens: 4096, durationMs: 812, response: 'Three paths open.' });
		expect(entry.system).toBe('Default system\n\nAnswer in json.');
		expect(entry.error).toBeUndefined();
	});

	it('refuses any task other than the two helpers before calling the server', async () => {
		await expect(generateNarrative({ system: 's', prompt: 'p', _service: 'narrative' as never })).rejects.toThrow('cannot run from the browser');
		expect(helperGenerate).not.toHaveBeenCalled();
		expect(getApiLog()).toHaveLength(0);
	});

	it('logs a server refusal verbatim with no invented model or parameters', async () => {
		helperGenerate.mockRejectedValue(new Error('Player suggestions is off in Settings → Models.'));

		await expect(generateNarrative({ system: 's', prompt: 'p', _service: 'suggestions' })).rejects.toThrow('Player suggestions is off in Settings → Models.');

		const [entry] = getApiLog();
		expect(entry.error).toBe('Player suggestions is off in Settings → Models.');
		expect(entry.model).toBe('(no reply)');
		expect(entry.temperature).toBeNull();
		expect(entry.maxTokens).toBeNull();
		expect(entry.system).toBe('s');
	});

	it('logs the system prompt and parameters the server sent', async () => {
		helperGenerate.mockResolvedValue(serverReply('ok', { system: 'Saved setup prompt.', temperature: null, maxTokens: 2048 }));
		await generateNarrative({ system: 'Built-in setup prompt.', prompt: 'p', _service: 'storySetupAssist' });
		const [entry] = getApiLog();
		expect(entry.system).toBe('Saved setup prompt.');
		expect(entry.temperature).toBeNull();
		expect(entry.maxTokens).toBe(2048);
	});

	it('structured helpers send the default system with the JSON instruction separate, and no browser model settings', async () => {
		helperGenerate.mockResolvedValue(serverReply('{"suggestions":[{"text":"Ask the ferryman about the toll","type":"dialogue","brief":"Ask ferryman"}]}'));

		const result = await new SuggestionsService().suggest([{ type: 'narration', content: 'The ferry waits.' } as never], undefined);

		expect(result.suggestions[0].text).toBe('Ask the ferryman about the toll');
		const args = helperGenerate.mock.calls[0][0];
		expect(Object.keys(args).sort()).toEqual(['instructions', 'messages', 'prompt', 'responseFormat', 'system', 'taskId']);
		expect(args.taskId).toBe('suggestions');
		expect(args.system).toContain('contextual action suggestions');
		expect(args.system).not.toContain('Browser override');
		expect(args.instructions).toMatch(/^Respond ONLY with valid json/);
		expect(args.responseFormat).toBe('json_object');
		expect(JSON.stringify(args)).not.toMatch(/browser\/model|profile_browser|1\.7/);
	});

	it('story setup assist runs as its own server task', async () => {
		helperGenerate.mockResolvedValue(serverReply('{"title":"Ash Court","worldDescription":"A court of rival heirs."}'));
		const result = await new StorySetupAssistService().assist({ mode: 'adventure', genre: 'Fantasy', title: '', worldDescription: '', protagonistName: '', protagonistDescription: '', notes: '' });
		expect(result.title).toBe('Ash Court');
		expect(helperGenerate.mock.calls[0][0].taskId).toBe('storySetupAssist');
	});
});
