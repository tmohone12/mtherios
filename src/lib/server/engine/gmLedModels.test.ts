import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), resolveServiceGeneration: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock('./llmSettings', () => ({ resolveServiceGeneration: mocks.resolveServiceGeneration }));

import { gmLedTaskGeneration, storyIsGmLed } from './gmLedModels';

const overrides = (gmLed: boolean) => ({ agentTools: { schemaVersion: 1, revision: 1, overrides: { gmLed } } });
const gameMaster = { profile: { id: 'gm', providerType: 'anthropic' }, generation: { model: 'claude-opus-5-5', temperature: 0.8, maxTokens: 8192, reasoningEffort: 'low' }, systemPromptOverride: null, missingReason: null };
const summaries = { profile: { id: 'sum', providerType: 'openrouter' }, generation: { model: 'z-ai/glm-5.3', temperature: 0.8, maxTokens: 4096, reasoningEffort: 'low', serviceTier: 'flex' },
	systemPromptOverride: 'Task prompt.', missingReason: null, provenance: { enabled: true, limits: { maxRequests: 8 } }, fallbacks: [{ profileId: 'backup' }] };

beforeEach(() => {
	vi.clearAllMocks();
	mocks.execute.mockResolvedValue([{ game: {}, project: {} }]);
	mocks.resolveServiceGeneration.mockImplementation(async (taskId: string) => taskId === 'narrative' ? gameMaster : summaries);
});

describe('storyIsGmLed', () => {
	it('follows the game setting over the project setting over the shipped default', async () => {
		expect(await storyIsGmLed('story')).toBe(true);
		mocks.execute.mockResolvedValue([{ game: {}, project: overrides(false) }]);
		expect(await storyIsGmLed('story')).toBe(false);
		mocks.execute.mockResolvedValue([{ game: overrides(true), project: overrides(false) }]);
		expect(await storyIsGmLed('story')).toBe(true);
		mocks.execute.mockResolvedValue([]);
		expect(await storyIsGmLed('missing')).toBe(false);
	});
});

describe('gmLedTaskGeneration', () => {
	it('resolves a history task onto the GameMaster model in a GM-led story', async () => {
		const resolved = await gmLedTaskGeneration('story', 'arcCondensation');
		// The GameMaster's profile, model and effort; the task's own temperature; the larger output allowance.
		expect(resolved).toMatchObject({ profile: { id: 'gm' }, generation: { model: 'claude-opus-5-5', reasoningEffort: 'low', temperature: 0.3, maxTokens: 8192 },
			systemPromptOverride: 'Task prompt.', missingReason: null, fallbacks: [] });
		// The Summaries model's own request tier does not follow the task onto another model.
		expect(resolved?.generation).not.toHaveProperty('serviceTier');
		expect((await gmLedTaskGeneration('story', 'characterUpdate'))?.generation).toMatchObject({ temperature: 0.2, maxTokens: 8192 });
	});

	it('leaves the task to its own model when the story is not GM-led, the task is off or the GameMaster is not set up', async () => {
		mocks.execute.mockResolvedValue([{ game: overrides(false), project: {} }]);
		expect(await gmLedTaskGeneration('story', 'memory')).toBeNull();
		expect(mocks.resolveServiceGeneration).not.toHaveBeenCalled();

		mocks.execute.mockResolvedValue([{ game: {}, project: {} }]);
		mocks.resolveServiceGeneration.mockImplementation(async (taskId: string) => taskId === 'narrative' ? gameMaster
			: { ...summaries, profile: null, provenance: { enabled: false, limits: { maxRequests: 8 } } });
		expect(await gmLedTaskGeneration('story', 'memory')).toBeNull();

		mocks.resolveServiceGeneration.mockImplementation(async (taskId: string) => taskId === 'narrative' ? { ...gameMaster, profile: null } : summaries);
		expect(await gmLedTaskGeneration('story', 'memory')).toBeNull();
	});

	it('still takes the GameMaster when the task has no model of its own', async () => {
		mocks.resolveServiceGeneration.mockImplementation(async (taskId: string) => taskId === 'narrative' ? gameMaster
			: { profile: null, generation: {}, systemPromptOverride: null, missingReason: 'Model configuration needed: Summaries has no model profile.', provenance: { enabled: true, limits: { maxRequests: 8 } } });
		expect(await gmLedTaskGeneration('story', 'memory')).toMatchObject({ profile: { id: 'gm' }, missingReason: null });
	});

	it('returns nothing, without failing the job, when the settings cannot be read', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		mocks.execute.mockRejectedValue(new Error('connection refused'));
		expect(await gmLedTaskGeneration('story', 'memory')).toBeNull();
		expect(warn).toHaveBeenCalledOnce();
		warn.mockRestore();
	});
});
