import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { NativeToolCall, ServerGenerationOptions, ServerGenerationResult } from '$lib/server/turn/provider';
import { shippedAgentSettings } from '$lib/contracts/agentTools';

const mocks = vi.hoisted(() => ({
  db: { execute: vi.fn(), transaction: vi.fn() }, provider: vi.fn(), tool: vi.fn(),
  settings: { effective: { assistantPiRuntime: true } as Record<string, unknown> },
}));
vi.mock('$lib/server/db/client', () => ({ getDb: () => mocks.db }));
vi.mock('$lib/server/turn/provider', async original => ({ ...await original<typeof import('$lib/server/turn/provider')>(), generateServerTextWithMetrics: mocks.provider }));
vi.mock('./agentSettings', () => ({ getAgentSettings: async () => ({ effective: mocks.settings.effective }) }));
vi.mock('./llmSettings', () => ({
  resolveServiceGeneration: async () => ({ setting: { metadata: {} }, generation: { model: 'scripted-assistant', maxTokens: 1024 }, systemPromptOverride: null,
    profile: { providerType: 'openai', apiKey: 'fixture', contextWindowTokens: 128000 } }),
  requireResolvedServiceProfile: (_service: string, resolved: { profile: unknown }) => resolved.profile,
}));
vi.mock('./assistantContextDigest', () => ({ prepareAssistantConversationContext: async () => ({ recent: [], historical: '', sources: [] }) }));
vi.mock('./assistantTools', async original => ({ ...await original<typeof import('./assistantTools')>(), executeAssistantTool: mocks.tool }));

import { sendAssistantMessage } from './assistantConversations';
import { createAgentRuntimeBudget } from './agentRuntime';

const scope = { projectId: 'project', conversationId: 'conversation' };
let run: Record<string, any> | null;
let messages: Array<Record<string, any>>;
let tools: Array<Record<string, any>>;
const dialect = new PgDialect();
const call = (id: string, name: string, args: Record<string, unknown>): NativeToolCall => ({ id, name, arguments: args });
const decision = (text: string, toolCalls?: NativeToolCall[]): ServerGenerationResult => ({
  text, toolCalls, model: 'scripted-assistant', endpoint: 'fixture', durationMs: 1, finishReason: toolCalls?.length ? 'tool_calls' : 'stop', promptChars: 1, responseChars: text.length,
  usage: { requestTokens: 100, responseTokens: 20, totalTokens: 120, inputTokens: 100, outputTokens: 20,
    cachedInputTokens: null, cacheWriteTokens: null, reasoningTokens: null, providerCostUsd: null, estimatedCostUsd: null },
});
const requests: ServerGenerationOptions[] = [];
const scripted = (...responses: ServerGenerationResult[]) => mocks.provider.mockImplementation(async (options: ServerGenerationOptions) => {
  requests.push(options);
  await options.onBeforeRequest?.({ body: { messages: options.messages }, serializedBody: JSON.stringify({ messages: options.messages }),
    inputTokens: 100, reservedOutputTokens: 1024, contextWindowTokens: 128000 });
  const response = responses.shift();
  if (!response) throw new Error('Unexpected extra provider request.');
  return response;
});

beforeEach(() => {
  vi.clearAllMocks(); run = null; messages = []; tools = []; requests.length = 0;
  mocks.settings.effective = { ...shippedAgentSettings, assistantPiRuntime: true };
  mocks.db.transaction.mockImplementation((fn: (tx: typeof mocks.db) => Promise<unknown>) => fn(mocks.db));
  mocks.db.execute.mockImplementation(async (statement: SQL) => {
    const { sql, params } = dialect.sqlToQuery(statement);
    const query = sql.replace(/\s+/g, ' ');
    if (query.startsWith('select * from assistant_conversations')) return [{ id: 'conversation', project_id: 'project', game_id: null }];
    if (query.startsWith('select r.status,r.result,c.project_id,c.game_id')) return run ? [{ status: run.status, result: run.result, project_id: 'project', game_id: null }] : [];
    if (query.startsWith('select conversation_id from assistant_messages')) return [];
    if (query.startsWith('select r.id,r.request_fingerprint')) return run?.user_message_id === params[0] ? [run] : [];
    if (query.startsWith('select id from assistant_runs')) return run && ['running', 'awaiting_input', 'committing'].includes(run.status) ? [run] : [];
    if (query.startsWith('insert into assistant_messages')) {
      const assistant = query.includes("'assistant'");
      messages.push({ id: params[0], conversation_id: params[1], role: assistant ? 'assistant' : 'user', content: params[2], status: 'committed', source_refs: assistant ? JSON.parse(String(params[3])) : [], usage: assistant ? JSON.parse(String(params[4])) : null });
      return [];
    }
    if (query.startsWith('insert into assistant_runs')) {
      run = { id: params[0], conversation_id: params[1], user_message_id: params[2], request_fingerprint: params[3],
        result: JSON.parse(String(params.find(value => typeof value === 'string' && value.startsWith('{')))), status: 'running', lease_until: new Date(Date.now() + 30000).toISOString() };
      return [];
    }
    if (query.startsWith('update assistant_runs')) {
      if (!run) return [];
      if (/result->>'leaseOwner'=\$\d/.test(query) && params.at(-1) !== null && run.result.leaseOwner !== params.at(-1)) return [];
      if (query.includes("status='failed'")) {
        if (!query.includes("error='Assistant reply was interrupted") && run.status === 'running') { run.status = 'failed'; run.error = params[0]; }
        return [];
      }
      if (query.includes("status='cancelled'")) { run.status = 'cancelled'; return [{ id: run.id }]; }
      if (query.includes("set status='running'")) run.status = 'running';
      if (query.includes("status='completed'")) run.status = 'completed';
      if (query.includes("'{leaseOwner}'")) run.result.leaseOwner = params[0];
      if (query.includes('result=')) {
        if (run.status === 'cancelled') return [];
        const result = params.find(value => typeof value === 'string' && value.startsWith('{'));
        if (result) run.result = JSON.parse(String(result));
      }
      if (query.includes('returning user_message_id')) { run.lease_until = new Date(Date.now() + 120000).toISOString(); return [{ user_message_id: run.user_message_id }]; }
      return query.includes('returning id') ? [{ id: run.id }] : [];
    }
    if (query.startsWith('select result from assistant_runs')) return run ? [{ result: run.result }] : [];
    if (query.startsWith('select status,result from assistant_runs')) return run ? [{ status: run.status, result: run.result }] : [];
    if (query.startsWith('select id,status,error,result') || query.startsWith('select id,user_message_id,result') || query.startsWith('select id,status,user_message_id,result')) return run ? [structuredClone(run)] : [];
    if (query.startsWith('select tool,status,args_hash,result,error from assistant_tool_calls')) {
      const row = tools.find(tool => tool.run_id === params[0] && tool.call_id === params[1]);
      return row ? [{ tool: row.tool, status: row.status, args_hash: row.args_hash, result: row.result, error: row.error }] : [];
    }
    if (query.startsWith('insert into assistant_tool_calls')) {
      if (query.includes("'failed'")) {
        tools.push({ run_id: params[0], call_id: params[1], tool: params[2], args_hash: params[3], args: JSON.parse(String(params[4])),
          status: 'failed', result: null, error: params[5] });
      } else {
        tools.push({ run_id: params[0], call_id: params[1], tool: params[2], args_hash: params[3], args: JSON.parse(String(params[4])), status: 'reserved', result: null });
      }
      return [];
    }
    if (query.startsWith('update assistant_tool_calls set status')) {
      const callId = params.at(-1);
      const ledger = tools.find(tool => tool.call_id === callId);
      if (!ledger || ledger.status !== 'reserved') return [];
      if (query.includes("status='failed'")) { ledger.status = 'failed'; ledger.error = params[0]; return [{ call_id: ledger.call_id }]; }
      ledger.status = 'completed'; ledger.result = JSON.parse(String(params[0])); return [{ call_id: ledger.call_id }];
    }
    if (query.startsWith('select content from assistant_messages')) return messages.filter(message => message.id === params[0]);
    if (query.startsWith('select * from (select id,role,content')) return messages;
    if (query.startsWith('select tool,call_id,args,result')) return tools.filter(tool => tool.status === 'completed');
    if (query.startsWith('select * from (select t.run_id')) return tools;
    if (query.startsWith('select revision from content_items')) return [{ revision: 3 }];
    return [];
  });
  mocks.tool.mockImplementation(async (authority: { runId: string }, value: { tool: string; callId: string; args: Record<string, unknown> }) => {
    const prior = tools.find(tool => tool.call_id === value.callId);
    if (prior) return prior.result;
    const result = value.tool === 'subagent'
      ? (value.args.action === 'dispatch' ? { batchId: value.args.batchId, status: 'running' } : { batchId: 'batch-old', status: 'planned', targetCount: 1, childCount: 1, sample: [], budget: {} })
      : { id: 'bridge', type_id: 'rules', revision: 3, data: { notes: 'The elected keeper guards the bridge.' } };
    tools.push({ run_id: authority.runId, call_id: value.callId, tool: value.tool, args: value.args, result, status: 'completed' });
    return result;
  });
});

const assertRetiredToolRun = (piLoop: boolean) => {
  expect(run?.status).toBe('completed');
  expect(mocks.provider).toHaveBeenCalledTimes(2);
  const stale = tools.find(tool => tool.tool === 'subagent' && tool.call_id === 'stale-subagent');
  expect(stale).toMatchObject({ status: 'failed', error: expect.stringMatching(/Batch authoring is retired/i) });
  expect(mocks.tool.mock.calls.some(([, value]) => (value as { tool?: string })?.tool === 'subagent')).toBe(false);
  const toolNames = (requests[0].tools ?? []).map(tool => tool.name);
  expect(toolNames).not.toContain('subagent');
  expect(toolNames).toEqual(expect.arrayContaining(['storyContent', 'revert', 'clearLayout']));
  if (piLoop) {
    const returned = requests[1].messages?.find(message => message.role === 'tool' && message.toolCallId === 'stale-subagent');
    expect(returned).toMatchObject({ isError: true });
    expect(String(returned?.content)).toMatch(/Batch authoring is retired/i);
  } else {
    expect(String(requests[1].prompt)).toMatch(/Batch authoring is retired/i);
  }
};

describe('retired external source mount tool calls in both Assistant loops', () => {
  const staleList = call('stale-mount', 'list', { kind: 'source', sourceKind: 'mounted', mountId: 'old-mount', path: 'lore' });
  const staleRead = call('stale-mount-read', 'read', { kind: 'source', sourceRef: 'mount:old-mount:lore%2Fpromise.md' });

  it('Pi loop refuses stale mount arguments before tool execution and keeps the run alive', async () => {
    scripted(decision('', [staleList]), decision('The retired source call was refused.'));
    await sendAssistantMessage({ ...scope, clientMessageId: 'user', content: 'List the old folder.' });
    expect(run?.status).toBe('completed');
    expect(mocks.tool).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    const toolNames = (requests[0].tools ?? []).map(tool => tool.name);
    expect(toolNames).toContain('list');
    expect(JSON.stringify(requests[0].tools)).not.toMatch(/mountId|"mounted"/);
    const returned = requests[1].messages?.find(message => message.role === 'tool' && message.toolCallId === 'stale-mount');
    expect(returned).toBeTruthy();
    expect(String(returned?.content)).toMatch(/invalid|mount|Validation/i);
    expect(mocks.db.execute.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).sql).some(sql => /source_mounts/.test(sql))).toBe(false);
  });

  it('older loop records stale mount list and read calls as failed without executing them and keeps the run alive', async () => {
    mocks.settings.effective = { ...shippedAgentSettings, assistantPiRuntime: false };
    scripted(decision('', [staleList]), decision('', [staleRead]), decision('The retired source calls were refused.'));
    await sendAssistantMessage({ ...scope, clientMessageId: 'user', content: 'Browse the old folder.' });
    expect(run?.status).toBe('completed');
    expect(mocks.tool).not.toHaveBeenCalled();
    for (const callId of ['stale-mount', 'stale-mount-read']) {
      expect(tools.find(tool => tool.call_id === callId), callId).toMatchObject({ status: 'failed', error: expect.stringMatching(/source folders are retired/i) });
    }
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[1])).toMatch(/source folders are retired/i);
    expect(JSON.stringify(requests[2])).toMatch(/source folders are retired/i);
    expect(mocks.db.execute.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).sql).some(sql => /source_mounts/.test(sql))).toBe(false);
  });
});

describe('retired subagent tool in both Assistant loops (U2)', () => {
  it('Pi loop returns a failed tool result, records the failed ledger row and keeps the run alive', async () => {
    scripted(decision('', [call('stale-subagent', 'subagent', { action: 'dispatch', batchId: 'batch-old' })]),
      decision('Batch authoring is retired; nothing was queued.'));
    await sendAssistantMessage({ ...scope, clientMessageId: 'user', content: 'Dispatch the old batch.' });
    assertRetiredToolRun(true);
  });

  it('older loop returns a failed tool result, records the failed ledger row and keeps the run alive', async () => {
    mocks.settings.effective = { ...shippedAgentSettings, assistantPiRuntime: false };
    scripted(decision('', [call('stale-subagent', 'subagent', { action: 'dispatch', batchId: 'batch-old' })]),
      decision('Batch authoring is retired; nothing was queued.'));
    await sendAssistantMessage({ ...scope, clientMessageId: 'user', content: 'Dispatch the old batch.' });
    assertRetiredToolRun(false);
  });
});
