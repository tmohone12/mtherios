import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { activeModelTasks, modelProfileSchema, modelRoleSettingSchema, modelSettingsSaveSchema, modelTaskDefinition, modelTaskOverrideSchema, type ModelRoleId } from '$lib/contracts/modelTasks';
import { agentSettingsDocumentSchema, agentSettingsPatchSchema, shippedAgentSettings } from '$lib/contracts/agentTools';
import { gmTurnReceiptSchema } from '$lib/contracts/memory';
import { llmServiceSettingSchema } from '$lib/contracts/engine';
import { describeModelSettings, planLegacyServicePatches, resolveModelTaskFromSnapshot, validateModelSettingsSave, type ModelSettingsSnapshot } from '$lib/server/engine/modelSettings';
import * as orchestrator from './orchestrator';

vi.mock('$lib/server/db/client', () => ({ getDb: () => { throw new Error('Database access is not expected in resolver unit tests.'); } }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));

const root = process.cwd();

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.svelte-kit') continue;
			found.push(...sourceFiles(full));
		} else if (/\.(?:ts|js|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !full.includes(`${path.sep}__tests__${path.sep}`)) {
			found.push(full);
		}
	}
	return found;
}

const profile = (id: string, model: string) => modelProfileSchema.parse({
	id, name: id, providerType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyRef: null, model,
	generation: { temperature: 0.8, maxTokens: 8192 },
});

function snapshot(withOldOverride = true): ModelSettingsSnapshot {
	const profiles = [profile('gm', 'gm-model'), profile('cls', 'cls-model'), profile('flash', 'flash-model')];
	return {
		profiles: new Map(profiles.map(row => [row.id, row])),
		roles: new Map(Object.entries({ gameMaster: 'gm', classifier: 'cls', summaries: 'cls' })
			.map(([role, profileId]) => [role as ModelRoleId, modelRoleSettingSchema.parse({ role, profileId })])),
		overrides: new Map(withOldOverride ? [['activeRecall', modelTaskOverrideSchema.parse({
			taskId: 'activeRecall', profileId: 'flash', enabled: true, parameters: { temperature: 0.1, maxTokens: 900 },
			systemPromptOverride: 'OLD_ACTIVE_RECALL_PROMPT', metadata: { source: 'frontend_settings' },
		})]] : []),
		revision: 'test',
	};
}

describe('retired adaptive GM research planner (activeRecall)', () => {
	it('keeps only the inert retired task ID, while direct research, narration and Decisions stay active', () => {
		expect(modelTaskDefinition('activeRecall')).toMatchObject({
			id: 'activeRecall',
			label: 'Adaptive GM research (retired)',
			owner: 'retired',
			trigger: 'explicit_tool',
			defaultEnabled: false,
			budget: { maxRequests: 0 },
			status: 'retired',
		});
		expect(activeModelTasks().map(task => task.id)).not.toContain('activeRecall');
		for (const control of ['narrative', 'classifier', 'actorDecision', 'strategicWorldBrain', 'characterUpdate']) {
			expect(activeModelTasks().map(task => task.id)).toContain(control);
		}
	});

	it('reads an old enabled Active Recall override and receipt without resolving a model or stranding its profile', async () => {
		const settings = snapshot(true);
		const resolved = resolveModelTaskFromSnapshot('activeRecall', settings);
		expect(resolved.profile).toBeNull();
		expect(resolved.generation).toEqual({});
		expect(resolved.fallbacks).toEqual([]);
		expect(resolved.provenance).toMatchObject({ taskId: 'activeRecall', role: 'gameMaster', status: 'retired', enabled: false });
		expect(resolved.missingReason).toMatch(/retired/i);
		expect(resolved.setting?.metadata).toMatchObject({ source: 'frontend_settings' });
		expect(resolved.systemPromptOverride).toBe('OLD_ACTIVE_RECALL_PROMPT');
		// Surviving controls still resolve normally.
		expect(resolveModelTaskFromSnapshot('narrative', settings).profile?.id).toBe('gm');
		expect(resolveModelTaskFromSnapshot('classifier', settings).profile?.id).toBe('cls');
		const view = await describeModelSettings(settings);
		expect(view.tasks.some(task => task.definition.id === 'activeRecall')).toBe(false);
		expect(view.retiredOverrides).toEqual(expect.arrayContaining([
			expect.objectContaining({ taskId: 'activeRecall', profileId: 'flash', enabled: true, label: 'Adaptive GM research (retired)' }),
		]));
		// A stale per-service save cannot rewrite or re-enable the retired planner.
		expect(() => planLegacyServicePatches([{ serviceId: 'activeRecall', enabled: true, model: 'gm-model', metadata: {} }], settings)).toThrow(/retired/);
		// The shared settings save can still clear the old override and drop a profile it alone referenced.
		expect(() => validateModelSettingsSave(
			modelSettingsSaveSchema.parse({ clearTaskIds: ['activeRecall'], deleteProfileIds: ['flash'] }),
			new Map([['flash', profile('flash', 'flash-model')]]),
		)).not.toThrow();
	});

	it('still accepts old activeRecall receipts and legacy service settings for reading', () => {
		const baseReceipt = {
			steps: [], tools: [],
			context: { recentEntries: 1, memoryNodes: 0, wikiChunks: 0, timelineEvents: 0, totalTokens: 10, truncated: false },
			changes: { statePatches: 0, events: 0, memoryNodes: 0 },
			stateExtractionMode: 'none', warningCount: 0,
		};
		for (const status of ['not_requested', 'disabled', 'succeeded', 'insufficient_evidence', 'unavailable', 'timed_out', 'invalid'] as const) {
			const receipt = gmTurnReceiptSchema.parse({
				...baseReceipt,
				activeRecall: { status, reason: 'Old receipt.', model: status === 'succeeded' ? 'old-recall-model' : null,
					searchedSourceIds: ['entry_1'], omissions: ['Old omission.'] },
			});
			expect(receipt.activeRecall.status).toBe(status);
			expect(receipt.activeRecall.searchedSourceIds).toEqual(['entry_1']);
		}
		expect(gmTurnReceiptSchema.parse(baseReceipt).activeRecall.status).toBe('not_requested');
		const oldSetting = llmServiceSettingSchema.parse({
			serviceId: 'activeRecall', providerType: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'old-recall',
			enabled: true, systemPromptOverride: 'Old recall prompt.', metadata: { source: 'frontend_settings' },
		});
		expect(oldSetting.model).toBe('old-recall');
		expect(oldSetting.systemPromptOverride).toBe('Old recall prompt.');
	});

	it('removes the recall planner prompt, schema and parser while keeping shared recall helpers', () => {
		expect(Object.hasOwn(orchestrator, 'parseActiveRecallPlan')).toBe(false);
		expect(Object.hasOwn(orchestrator, 'GM_RECALL_COMMANDS')).toBe(true);
		expect(Object.hasOwn(orchestrator, 'boundedRecallArgs')).toBe(true);
		expect(Object.hasOwn(orchestrator, 'chooseDeterministicEvidenceFollowUp')).toBe(true);
		expect(Object.hasOwn(orchestrator, 'shouldRunActiveRecallInvestigation')).toBe(true);
		const forbidden = /\b(?:activeRecallPlannerPrompt|activeRecallPlanSchema|parseActiveRecallPlan|recallService|adaptiveRequested|bounded, read-only recall planner|gm_research\.plan|turn\.gm_research)\b/i;
		const offenders = sourceFiles(path.join(root, 'src'))
			.filter(file => file !== path.join(root, 'src', 'lib', 'server', 'turn', 'activeRecallRetirement.test.ts'))
			.filter(file => forbidden.test(fs.readFileSync(file, 'utf8')))
			.map(file => path.relative(root, file));
		expect(offenders).toEqual([]);
		// The retired preference key is readable but no live code consumes it.
		const adaptiveKeyReaders = sourceFiles(path.join(root, 'src'))
			.filter(file => file !== path.join(root, 'src', 'lib', 'contracts', 'agentTools.ts'))
			.filter(file => file !== path.join(root, 'src', 'lib', 'server', 'turn', 'activeRecallRetirement.test.ts'))
			.filter(file => /gmAdaptiveResearch/.test(fs.readFileSync(file, 'utf8')))
			.map(file => path.relative(root, file));
		expect(adaptiveKeyReaders).toEqual([]);
		for (const file of ['src/lib/server/engine/agentSettings.ts', 'src/lib/server/engine/llmEnvironment.ts', 'src/lib/services/terminalSettings.ts']) {
			expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toContain('activeRecall');
		}
		// Pi's own GM tool reads keep their own shared recall wiring.
		const agentRuns = fs.readFileSync(path.join(root, 'src', 'lib', 'server', 'engine', 'agentRuns.ts'), 'utf8');
		expect(agentRuns).toContain('GM_RECALL_COMMANDS');
		expect(agentRuns).toContain('boundedRecallArgs');
	});

	it('keeps strict old gmAdaptiveResearch settings readable but inert and still rejects unknown keys', () => {
		expect(shippedAgentSettings.gmAdaptiveResearch).toBe(false);
		expect(agentSettingsDocumentSchema.parse({ schemaVersion: 1, revision: 4, overrides: { gmAdaptiveResearch: true, gmResearch: false } }))
			.toMatchObject({ overrides: { gmAdaptiveResearch: true, gmResearch: false } });
		expect(() => agentSettingsDocumentSchema.parse({ schemaVersion: 1, revision: 1, overrides: { adaptiveResearch: true } })).toThrow();
		expect(agentSettingsPatchSchema.parse({ gmAdaptiveResearch: null })).toEqual({ gmAdaptiveResearch: null });
		expect(() => agentSettingsPatchSchema.parse({ adaptiveResearch: true })).toThrow();
	});
});
