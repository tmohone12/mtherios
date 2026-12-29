import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { agentSettingsDocumentSchema, agentSettingsPatchSchema, resolveAgentSettings, shippedAgentSettings } from './agentTools';

it('accepts old GM-led overrides without offering an opt-out', () => {
	const overrides = { gmLed: false, gmQuestions: true };
	expect(agentSettingsDocumentSchema.parse({ schemaVersion: 1, revision: 1, overrides }).overrides).toEqual(overrides);
	expect(agentSettingsPatchSchema.safeParse({ gmLed: null }).success).toBe(true);
	expect(shippedAgentSettings.gmLed).toBe(true);
	expect(resolveAgentSettings({ schemaVersion: 1, revision: 1, overrides }).effective.gmLed).toBe(true);
	const panel = readFileSync('src/lib/components/settings/AgentSettingsPanel.svelte', 'utf8');
	expect(panel).not.toContain('gmLed');
	expect(panel).toContain('GM-led');
});
