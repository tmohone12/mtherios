import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { agentToolSchema, agentSettingLabels, agentSettingsPatchSchema, shippedAgentSettings } from '$lib/contracts/agentTools';
import { activeModelTasks, modelTaskDefinition } from '$lib/contracts/modelTasks';
import { generateServerTextWithMetrics, type ServerGenerationMessage } from '$lib/server/turn/provider';
import { enqueueBackendJob, projectJobTypes } from '$lib/server/jobs/outbox';
import { allowedAgentTools, assertAgentToolAllowed } from './agentPolicy';
import { readAgentDocument } from './agentSettings';
import { assistantToolDefinitions, assistantToolSchema, implementedAssistantTools } from './assistantTools';
import * as assistantBatchPlan from './assistantBatchPlan';
import * as assistantBatchReport from './assistantBatchReport';

afterEach(() => vi.unstubAllGlobals());

describe('retired batch authoring contract (U1/U3/U4/U5)', () => {
  it('U1: never offers subagent to the Assistant even when an old override enables it', () => {
    const settings = { ...shippedAgentSettings, assistantSubagents: true };
    const allowed = allowedAgentTools('assistant', settings, implementedAssistantTools);
    expect(allowed).not.toContain('subagent');
    expect(allowed).toEqual(expect.arrayContaining(['storyContent', 'revert', 'clearLayout']));
    expect(implementedAssistantTools).not.toContain('subagent');
    expect(Object.keys(assistantToolDefinitions)).not.toContain('subagent');
    expect(agentToolSchema.options).not.toContain('subagent');
    expect(assistantToolSchema.safeParse({ tool: 'subagent', callId: 'stale-plan', args: { action: 'dispatch', batchId: 'batch' } }).success).toBe(false);
    expect(() => assertAgentToolAllowed({ role: 'assistant', projectId: 'p', gameId: null }, 'subagent' as never,
      { projectId: 'p', gameId: null }, settings, implementedAssistantTools)).toThrow('not available');
  });

  it('U3: keeps the inert assistantSubagents setting readable and clearable, labelled retired', () => {
    const document = readAgentDocument({ agentTools: { schemaVersion: 1, revision: 4, overrides: { assistantSubagents: true, gmLed: false } } });
    expect(document.overrides).toEqual({ assistantSubagents: true, gmLed: false });
    expect(agentSettingLabels.assistantSubagents).toMatch(/retired/i);
    expect(agentSettingsPatchSchema.parse({ assistantSubagents: null })).toEqual({ assistantSubagents: null });
    expect(() => agentSettingsPatchSchema.parse({ batchAuthoring: true })).toThrow();
    expect(() => readAgentDocument({ agentTools: { schemaVersion: 1, revision: 4, overrides: { batchAuthoring: true } } })).toThrow();
  });

  it('U4: marks batchAuthoring retired without deleting its historical task id', () => {
    expect(modelTaskDefinition('batchAuthoring')).toMatchObject({
      id: 'batchAuthoring', label: 'Batch authoring (retired)', status: 'retired', owner: 'retired',
      defaultEnabled: false, optional: true,
    });
    expect(activeModelTasks().map(task => task.id)).not.toContain('batchAuthoring');
    expect(activeModelTasks().map(task => task.id)).toEqual(expect.arrayContaining(['narrative', 'classifier', 'assistant']));
  });

  it('U5: keeps assistant_batch_child claimable for phase 1 while blocking new enqueue and removing planning/apply', async () => {
    expect(projectJobTypes).toContain('assistant_batch_child');
    const terminal = readFileSync('src/lib/services/terminalSettings.ts', 'utf8');
    expect(terminal).not.toMatch(/batchBudget|batchAuthoring|batchMaxCostUsd|batchInputUsdPerMillion|batchOutputUsdPerMillion/);
    expect(typeof assistantBatchPlan.readAssistantBatchPlan).toBe('function');
    expect(typeof assistantBatchPlan.cancelAssistantBatch).toBe('function');
    expect(typeof assistantBatchPlan.cancelAssistantBatchInTransaction).toBe('function');
    expect(typeof assistantBatchReport.publishAssistantBatchReports).toBe('function');
    expect(Object.hasOwn(assistantBatchPlan, 'createAssistantBatchPlan')).toBe(false);
    expect(Object.hasOwn(assistantBatchPlan, 'createAssistantBatchPlanInTransaction')).toBe(false);
    expect(Object.hasOwn(assistantBatchPlan, 'queueAssistantBatch')).toBe(false);
    expect(Object.hasOwn(assistantBatchPlan, 'queueAssistantBatchInTransaction')).toBe(false);
    expect(Object.hasOwn(assistantBatchPlan, 'reconcileAssistantBatchFailures')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchApply.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchBudget.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchBudget.test.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchLiveWorker.test.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchLiveRecovery.integration.test.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchRestartWorker.test.ts')).toBe(false);
    expect(existsSync('src/lib/server/engine/assistantBatchProviderBenchmark.test.ts')).toBe(false);
    const insert = vi.fn();
    await expect(enqueueBackendJob({ projectId: 'p', type: 'assistant_batch_child' } as never, { insert } as never))
      .rejects.toThrow(/Batch authoring is retired/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('serializes Assistant requests for OpenAI and Anthropic without offering subagent, while preserving historical subagent tool history', async () => {
    const tools = allowedAgentTools('assistant', shippedAgentSettings, implementedAssistantTools)
      .map(tool => (assistantToolDefinitions as Record<string, unknown>)[tool])
      .filter(Boolean) as Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    expect(tools.map(tool => tool.name)).not.toContain('subagent');
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['storyContent', 'revert', 'clearLayout']));
    const history: ServerGenerationMessage[] = [
      { role: 'user', content: 'Dispatch the old batch.' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'old-subagent', name: 'subagent', arguments: { action: 'dispatch', batchId: 'batch-old' } }] },
      { role: 'tool', toolCallId: 'old-subagent', toolName: 'subagent', content: '{"batchId":"batch-old","status":"running"}', isError: false },
      { role: 'user', content: 'Continue the conversation.' },
    ];
    const bodies: Array<Record<string, any>> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return new Response(JSON.stringify(body.model.startsWith('claude')
        ? { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 } }
        : { choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }),
      { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    for (const profile of [
      { providerType: 'openai', apiKey: 'test' },
      { providerType: 'anthropic', apiKey: 'test', baseUrl: 'https://api.anthropic.com' },
    ]) {
      await generateServerTextWithMetrics({ profile: profile as never, model: profile.providerType === 'openai' ? 'gpt-4o-mini' : 'claude-sonnet-4-6',
        system: 'Assistant', prompt: '', appendPrompt: false, messages: history, tools: tools as never, maxRetries: 0 });
    }
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const names = body.tools.map((tool: { name?: string; function?: { name?: string } }) => tool.name ?? tool.function?.name);
      expect(names).not.toContain('subagent');
      expect(names).toEqual(expect.arrayContaining(['storyContent', 'revert', 'clearLayout']));
      expect(JSON.stringify(body.messages)).toContain('subagent');
    }
  });
});
