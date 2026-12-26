import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getAgentSettings, readAgentDocument, saveAgentSettings } from './agentSettings';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), modelSettings: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('./modelSettings', async original => ({ ...await original<typeof import('./modelSettings')>(), loadModelSettings: mocks.modelSettings }));
const emptyModelSettings = () => ({ profiles: new Map(), roles: new Map(), overrides: new Map(), revision: 'empty' });
beforeEach(() => vi.clearAllMocks());

describe('persisted agent settings', () => {
	it('rejects a game outside the named project before writes', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'p', settings: {} }]).mockResolvedValueOnce([]);
		const tx = { execute };
		mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof tx) => Promise<unknown>) => fn(tx) });
		await expect(saveAgentSettings({ projectId: 'p', gameId: 'foreign', expectedRevision: 0, changes: { gmResearch: true } })).rejects.toMatchObject({ code: 'SCOPE_DENIED' });
		expect(execute).toHaveBeenCalledTimes(2);
		expect(new PgDialect().sqlToQuery(execute.mock.calls[1][0]).params).toEqual(['foreign', 'p']);
	});
	it('locks settings and rejects a stale revision without a write', async () => {
		const execute = vi.fn().mockResolvedValue([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 3, overrides: { gmResearch: false } } } }]);
		const tx = { execute }; mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof tx) => Promise<unknown>) => fn(tx) });
		await expect(saveAgentSettings({ projectId: 'p', expectedRevision: 2, changes: { gmResearch: true } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
		expect(execute).toHaveBeenCalledTimes(1);
		expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).sql).toContain('for update');
	});
	it('returns shipped defaults without creating provider credentials or claiming tools are enabled', async () => {
		const execute = vi.fn().mockResolvedValueOnce([{ id: 'p', settings: {} }]);
		mocks.getDb.mockReturnValue({ execute });
		mocks.modelSettings.mockResolvedValue(emptyModelSettings());
		const result = await getAgentSettings({ projectId: 'p' });
		expect(result).toMatchObject({ effective: { gmResearch: true, gmQuestions: false, gmImages: false, assistantSubagents: true }, toolsAvailable: false, profiles: [] });
	});
	it('keeps an old enabled Active Recall profile readable only, without inheriting or exposing it', async () => {
		const { modelProfileSchema, modelTaskOverrideSchema } = await import('$lib/contracts/modelTasks');
		const recall = modelProfileSchema.parse({ id: 'recall', name: 'recall', providerType: 'openai-compatible', model: 'old-recall-model' });
		const assistant = modelProfileSchema.parse({ id: 'assistant-model', name: 'assistant', providerType: 'openai-compatible', model: 'assistant-model' });
		mocks.modelSettings.mockResolvedValue({ ...emptyModelSettings(),
			profiles: new Map([['recall', recall], ['assistant-model', assistant]]),
			overrides: new Map([
				['activeRecall', modelTaskOverrideSchema.parse({ taskId: 'activeRecall', profileId: 'recall', enabled: true })],
				['assistant', modelTaskOverrideSchema.parse({ taskId: 'assistant', profileId: 'assistant-model', enabled: true })],
			]) });
		const execute = vi.fn()
			.mockResolvedValueOnce([{ id: 'p', settings: {} }])
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmAdaptiveResearch: true } } } }])
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 1, overrides: { gmAdaptiveResearch: false } } } }]);
		mocks.getDb.mockReturnValue({ execute });
		const retired = await getAgentSettings({ projectId: 'p' });
		expect(retired.profiles.map(profile => profile.service_id)).toEqual(['assistant']);
		expect(retired).toMatchObject({ effective: { gmAdaptiveResearch: false }, sources: { gmAdaptiveResearch: 'default' } });
		// The retired key stays readable in a saved shelf or story document, but has no legacy live configuration.
		const storedOn = await getAgentSettings({ projectId: 'p' });
		expect(storedOn).toMatchObject({ effective: { gmAdaptiveResearch: true }, sources: { gmAdaptiveResearch: 'project' } });
		const storedOff = await getAgentSettings({ projectId: 'p' });
		expect(storedOff).toMatchObject({ effective: { gmAdaptiveResearch: false }, sources: { gmAdaptiveResearch: 'project' } });
		expect(() => readAgentDocument({ agentTools: { schemaVersion: 1, revision: 1, overrides: { adaptiveResearch: true } } })).toThrow();
	});

	it('keeps the retired assistantSubagents setting readable and clearable without arming any tool', async () => {
		const { agentSettingLabels } = await import('$lib/contracts/agentTools');
		expect(agentSettingLabels.assistantSubagents).toMatch(/retired/i);
		const read = readAgentDocument({ agentTools: { schemaVersion: 1, revision: 2, overrides: { assistantSubagents: true, gmLed: false } } });
		expect(read.overrides).toEqual({ assistantSubagents: true, gmLed: false });
		const execute = vi.fn()
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 2, overrides: { assistantSubagents: true, gmLed: false } } } }])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 3, overrides: { gmLed: false } } } }]);
		const insert = vi.fn(() => ({ values: () => ({ onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) }));
		const writeTx = { execute, insert };
		mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof writeTx) => Promise<unknown>) => fn(writeTx), execute });
		mocks.modelSettings.mockResolvedValue(emptyModelSettings());
		const cleared = await saveAgentSettings({ projectId: 'p', expectedRevision: 2, changes: { assistantSubagents: null } });
		expect(cleared.project.overrides).toEqual({ gmLed: false });
		expect(cleared.effective).toMatchObject({ gmLed: false, assistantSubagents: true });
	});

	it('round-trips a saved gmAdaptiveResearch key through saveAgentSettings while rejecting unknown keys', async () => {
		const execute = vi.fn()
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 2, overrides: { gmAdaptiveResearch: true, gmResearch: true } } } }]);
		const tx = { execute };
		mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof tx) => Promise<unknown>) => fn(tx), execute });
		await expect(saveAgentSettings({ projectId: 'p', expectedRevision: 2, changes: { adaptiveResearch: true } as never })).rejects.toThrow();
		expect(execute).not.toHaveBeenCalled();
		const writeExecute = vi.fn()
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 2, overrides: { gmAdaptiveResearch: true, gmResearch: true } } } }])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ id: 'p', settings: { agentTools: { schemaVersion: 1, revision: 3, overrides: { gmAdaptiveResearch: true, gmResearch: false } } } }]);
		const insert = vi.fn(() => ({ values: () => ({ onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) }) }));
		const writeTx = { execute: writeExecute, insert };
		mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof writeTx) => Promise<unknown>) => fn(writeTx), execute: writeExecute });
		mocks.modelSettings.mockResolvedValue(emptyModelSettings());
		const saved = await saveAgentSettings({ projectId: 'p', expectedRevision: 2, changes: { gmResearch: false } });
		expect(saved).toMatchObject({ effective: { gmAdaptiveResearch: true, gmResearch: false }, sources: { gmAdaptiveResearch: 'project', gmResearch: 'project' } });
		expect(saved.project.overrides).toEqual({ gmAdaptiveResearch: true, gmResearch: false });
	});
});
