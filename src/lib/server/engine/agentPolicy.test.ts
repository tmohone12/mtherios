import { describe, expect, it } from 'vitest';
import { agentToolSchema, shippedAgentSettings, resolveAgentSettings, agentSettingsPatchSchema } from '$lib/contracts/agentTools';
import { allowedAgentTools, assertAgentToolAllowed } from './agentPolicy';
import { readAgentDocument } from './agentSettings';

describe('agent policy and inheritance', () => {
	const tools = agentToolSchema.options;
	it('keeps helpers read-only, with no nested spawning', () => {
		expect(allowedAgentTools('research', shippedAgentSettings, tools)).toEqual(['read', 'search', 'list']);
		expect(() => assertAgentToolAllowed({ role: 'research', projectId: 'p', gameId: 'g' }, 'read', { projectId: 'p', gameId: 'g', id: 'reference' }, shippedAgentSettings, tools)).not.toThrow();
		expect(() => assertAgentToolAllowed({ role: 'research', projectId: 'p', gameId: 'g' }, 'read', { projectId: 'other', gameId: 'g', id: 'one' }, shippedAgentSettings, tools)).toThrow('outside');
		expect(() => assertAgentToolAllowed({ role: 'research', projectId: 'p', gameId: 'g' }, 'read', { projectId: 'p', gameId: 'other', id: 'one' }, shippedAgentSettings, tools)).toThrow('outside');
		expect(() => assertAgentToolAllowed({ role: 'research', projectId: 'p', gameId: 'g' }, 'update', { projectId: 'p', gameId: 'g', id: 'one' }, shippedAgentSettings, tools)).toThrow('not available');
	});
	it('applies the same tool matrix at discovery and execution, with independent GM dice', () => {
		const settings = { ...shippedAgentSettings, gmPlayerRolls: false, gmQuestions: false };
		expect(allowedAgentTools('gm', { ...settings, gmResearch: false }, tools)).toEqual(expect.arrayContaining(['read', 'search', 'list']));
		expect(allowedAgentTools('gm', { ...settings, gmResearch: false }, tools)).not.toContain('research');
		expect(allowedAgentTools('gm', { ...settings, gmResearch: false }, tools)).not.toContain('recall');
		expect(allowedAgentTools('gm', settings, tools)).toContain('recall');
		expect(allowedAgentTools('research', settings, tools)).not.toContain('recall');
		expect(allowedAgentTools('gm', settings, tools)).toContain('gmRollDice');
		expect(allowedAgentTools('gm', settings, tools)).toContain('askJev');
		expect(allowedAgentTools('assistant', settings, tools)).not.toContain('askJev');
		expect(allowedAgentTools('gm', settings, tools)).not.toContain('askPlayerToRoll');
		// The model-driven name helper is retired: no role, setting or registration may offer or run it.
		expect(agentToolSchema.options).not.toContain('generateNames');
		expect(allowedAgentTools('gm', settings, tools)).not.toContain('generateNames');
		expect(allowedAgentTools('gm', { ...settings, gmNames: false }, tools)).not.toContain('generateNames');
		expect(() => assertAgentToolAllowed({ role: 'gm', projectId: 'p', gameId: 'g' }, 'generateNames' as never, { projectId: 'p', gameId: 'g' }, settings, tools)).toThrow('not available');
		expect(allowedAgentTools('assistant', settings, tools)).toContain('askUserQuestion');
		expect(allowedAgentTools('assistant', settings, tools)).toContain('saveType');
		// Batch authoring is retired: no saved override or setting may offer or execute subagent again.
		expect(agentToolSchema.options).not.toContain('subagent');
		expect(allowedAgentTools('assistant', settings, tools)).not.toContain('subagent');
		expect(allowedAgentTools('assistant', { ...settings, assistantSubagents: true }, tools)).not.toContain('subagent');
		expect(() => assertAgentToolAllowed({ role: 'assistant', projectId: 'p', gameId: null }, 'subagent' as never,
			{ projectId: 'p', gameId: null }, settings, tools)).toThrow('not available');
		expect(allowedAgentTools('research', settings, tools)).not.toContain('write');
		expect(allowedAgentTools('gm', settings, [])).toEqual([]);
		expect(() => assertAgentToolAllowed({ role: 'gm', projectId: 'p', gameId: 'g' }, 'askPlayerToRoll', { projectId: 'p', gameId: 'g' }, settings, tools)).toThrow('not available');
	});
	it('preserves explicit false and resolves engine > game > project > shipped', () => {
		const project = readAgentDocument({ agentTools: { schemaVersion: 1, revision: 1, overrides: { gmResearch: false, gmNames: false, automaticCovers: true } } });
		const game = readAgentDocument({ agentTools: { schemaVersion: 1, revision: 2, overrides: { gmNames: true, gmImages: true, automaticCovers: false } } });
		const resolved = resolveAgentSettings(project, game, ['gmImages']);
		expect(resolved.effective).toMatchObject({ gmResearch: false, gmNames: true, gmImages: false, automaticCovers: true, gmPlayerRolls: true });
		expect(resolved.sources).toMatchObject({ gmResearch: 'project', gmNames: 'game', gmImages: 'engine', automaticCovers: 'project', gmPlayerRolls: 'default' });
		expect(resolveAgentSettings(readAgentDocument({})).effective).toEqual(shippedAgentSettings);
		expect(agentSettingsPatchSchema.parse({ gmResearch: null })).toEqual({ gmResearch: null });
		expect(() => agentSettingsPatchSchema.parse({ grantShell: true })).toThrow();
		// Old GM Names overrides (now controlling deterministic local NPC naming) stay readable and clearable.
		expect(agentSettingsPatchSchema.parse({ gmNames: null })).toEqual({ gmNames: null });
	});
});
