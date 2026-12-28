import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sceneAccessKey } from '../scene/selection';
import type { SQL } from 'drizzle-orm';
import type { NativeToolCall, ServerGenerationOptions, ServerGenerationResult } from '$lib/server/turn/provider';
import { shippedAgentSettings } from '$lib/contracts/agentTools';

const mocks = vi.hoisted(() => ({ db: { execute: vi.fn(), transaction: vi.fn() }, provider: vi.fn(), prepare: vi.fn(), process: vi.fn(), settings: vi.fn(), sources: vi.fn(), command: vi.fn(), resolveService: vi.fn(), logs: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: () => mocks.db }));
vi.mock('$lib/server/turn/jev', async original => {
  const module = await original<typeof import('$lib/server/turn/jev')>();
  return { ...module, requestSceneFloorDecision: vi.fn(module.requestSceneFloorDecision), chooseJevOption: vi.fn(module.chooseJevOption) };
});
vi.mock('$lib/server/turn/provider', async original => ({ ...await original<typeof import('$lib/server/turn/provider')>(), generateServerTextWithMetrics: mocks.provider }));
vi.mock('$lib/server/turn/orchestrator', async original => {
  const module = await original<typeof import('$lib/server/turn/orchestrator')>();
  return { ...module, prepareTurnContext: mocks.prepare, processTurn: mocks.process, decideNarrationSpecialists: vi.fn(module.decideNarrationSpecialists) };
});
vi.mock('./agentSettings', () => ({ getAgentSettings: mocks.settings }));
vi.mock('./localNpcNames', async original => {
  const module = await original<typeof import('./localNpcNames')>();
  return { ...module, generateLocalNpcName: vi.fn(module.generateLocalNpcName) };
});
vi.mock('./sourceFiles', () => ({ listSourceFiles: mocks.sources, searchSourceFiles: mocks.sources, readSourceFile: mocks.sources }));
vi.mock('./command', () => ({ executeEngineCommand: mocks.command }));
vi.mock('./apiCallLogs', () => ({ recordApiCallLog: mocks.logs }));
vi.mock('./llmSettings', () => ({ resolveServiceGeneration: mocks.resolveService, requireResolvedServiceProfile: () => { throw new Error('Legacy planner should use its recorded decision.'); } }));

import { boundedGmToolResult, cancelAgentRun, getAgentRun, gmCampaignStatus, gmToolDefinitions, gmToolResultForModel, refusesTools, repairGmToolArguments, respondAgentRun, retryFailedAgentRun, startAgentRun } from './agentRuns';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { createAgentRuntimeBudget, DEFAULT_AGENT_RUNTIME_LIMITS } from './agentRuntime';
import { decideNarrationSpecialists, OOC_CONTROL_SYSTEM, narrationGenerationOptions, narratorChangesInstruction, renderNarrationSpecialistContext } from '$lib/server/turn/orchestrator';
// The turn's final message as processTurn builds it: the action, specialist blocks, then the change-list request.
const narrationPrompt = (...parts: string[]) => [...parts, narratorChangesInstruction({ oocMode: false })].filter(Boolean).join('\n\n');
import { chooseJevOption, requestSceneFloorDecision } from '$lib/server/turn/jev';
import { buildTurnPrompt } from '$lib/server/turn/promptPacket';
import { coast, recall } from '$lib/server/evals/gmContinuity';
import { agentRunHash } from './agentRunHash';
import { subscribeEngineEvents } from './events';
import { generateLocalNpcName } from './localNpcNames';
import { recordGenerationApiCalls } from './generationAccounting';
import { embedMemoryText } from '$lib/server/memory/embeddings';
import { countTokens } from '$lib/utils/tokens';
import { MutationError } from './mutationSafety';

type Row = Record<string, any>;
const GM_INSTRUCTION_START = 'You are the GameMaster handling this player action.';
const dialect = new PgDialect();
const turn = { storyId: 'game', clientTurnId: 'turn', playerText: 'Find the bridge promise and the current city rule.', localVersion: 0 };
const profile = { providerType: 'openai' as const, apiKey: 'fixture', contextWindowTokens: 128000, customModels: [], fetchedModels: [], reasoningModels: [], hiddenModels: [], favoriteModels: [] };
const narration = { profile, system: 'Write the public scene.', prompt: 'The bridge keeper checks the permitted city rule.', model: 'scripted-gm', maxTokens: 1024 };
let run: Row | null, tools: Row[], interactions: Row[], events: Row[], canonicalCommits: number, piEnabled: boolean;
let npcNameLookups: number, npcNamesInCanon: Row[];
let storyRevision: number;
const call = (id: string, name: string, args: Record<string, unknown>): NativeToolCall => ({ id, name, arguments: args });
const response = (text: string, toolCalls?: NativeToolCall[]): ServerGenerationResult => ({ text, toolCalls, model: 'scripted-gm', endpoint: 'fixture', durationMs: 1, finishReason: toolCalls?.length ? 'tool_calls' : 'stop', promptChars: 100, responseChars: text.length,
  usage: { requestTokens: 100, responseTokens: 20, totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedInputTokens: null, cacheWriteTokens: null, reasoningTokens: null, providerCostUsd: null, estimatedCostUsd: null } });
const scripted = (...responses: ServerGenerationResult[]) => mocks.provider.mockImplementation(async (options: ServerGenerationOptions) => {
  await options.onBeforeRequest?.({ body: { messages: options.messages }, serializedBody: JSON.stringify({ messages: options.messages }), inputTokens: 100, reservedOutputTokens: 1024, contextWindowTokens: 128000 });
  const result = responses.shift();
  if (!result) throw new Error('Unexpected extra provider request.');
  return result;
});
function savedRun(messages: unknown[] = []) {
  run = { id: 'saved', project_id: 'project', game_id: 'game', client_turn_id: 'turn', request: { ...turn }, status: 'running', observations: [], usage: [], revision: 1, expires_at: new Date(Date.now() + 86400000).toISOString(), lease_until: new Date(0).toISOString(),
    continuation: { runtime: 'pi-v1', receipts: [], state: { messages, budget: createAgentRuntimeBudget() } }, result: null };
  return run;
}
async function recovered() {
  await getAgentRun({ runId: run!.id, storyId: 'game' });
  await vi.waitFor(() => expect(run?.status).not.toBe('running'), { timeout: 2000, interval: 10 });
  if (run?.status === 'committing') await vi.waitFor(() => expect(run?.status).not.toBe('committing'), { timeout: 2000, interval: 10 });
  return getAgentRun({ runId: run!.id, storyId: 'game' });
}

beforeEach(() => {
  vi.clearAllMocks(); run = null; tools = []; interactions = []; events = []; canonicalCommits = 0; piEnabled = true;
  npcNameLookups = 0; npcNamesInCanon = [];
  storyRevision = 33;
  mocks.logs.mockResolvedValue({ id: 'saved' });
  mocks.resolveService.mockResolvedValue({ profile: null, setting: {}, generation: {} });
  // The suites below cover the helper-model pipeline; 'GM-led turns' turns the default back on.
  mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings, gmLed: false, gmPiRuntime: piEnabled, gmQuestions: true, gmInvestigation: true }, sources: {} }));
  mocks.prepare.mockResolvedValue({ ctxWithTimeline: { story: { id: 'game', currentTurn: 0, currentLocationId: 'bridge', shelfId: 'project', settings: {}, genre: 'Feudal Dark Gritty — ASOIAF alternate history' }, recentEntries: [], scenePov: null, entities: [], factions: [], beliefs: [] }, authoredContext: { fingerprint: 'authored-fixture' },
    oocMode: false, retrieved: { nodes: [{ id: 'memory-fixture', metadata: {} }] }, gmBrief: { currentTurn: 0 }, wikiContext: { pageCount: 1, sourcePaths: [] }, contextReceipt: { skipped: [] },
    prompt: { messages: [], contextRecords: [], stableContextRecords: [], dialogueSourceIds: [], sceneCast: [] }, narrativeContextRecords: [], narrativeContextSource: '', stableContextSent: '', narrativeService: { setting: { metadata: {} } }, narrativeGeneration: { model: 'scripted-gm', maxTokens: 1024 }, narrativeProfile: profile, narrativePrompt: turn.playerText, narrativeSystem: 'GM fixture', narrativeSystemDynamic: '', narrativePromptCacheKey: 'fixture' });
  mocks.sources.mockImplementation(async (_authority: unknown, args: Row) => ({ sourceRef: args.sourceRef ?? 'content:promise', text: args.sourceRef === 'content:rule' ? 'Current city rule permits the promise.' : 'The promise refers to content:rule.', visibility: 'public', revision: '1:1', sha256: 'a'.repeat(64), startLine: 1, endLine: 1, truncated: false }));
  mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
    const generated = options.generateNarration ? await options.generateNarration(narration) : response('Legacy completed scene.');
    options.signal?.throwIfAborted();
    if (run?.status !== 'committing' || options.agentRunId !== run.id) throw new Error('Canonical admission rejected stopped run.');
    canonicalCommits++;
    return { narration: generated.text, serverVersion: 1 };
  });
  mocks.db.transaction.mockImplementation((callback: (db: typeof mocks.db) => Promise<unknown>) => callback(mocks.db));
  mocks.db.execute.mockImplementation(async (statement: SQL) => {
    const { sql, params } = dialect.sqlToQuery(statement), query = sql.replace(/\s+/g, ' ');
    if (query.includes('as embedding_revision')) return [{ embedding_revision: 'fixture-revision' }];
    if (query.startsWith('select server_version from stories')) return params[0] === 'game' ? [{server_version: storyRevision}] : [];
    if (query.startsWith('select id,shelf_id from stories')) return [{ id: 'game', shelf_id: 'project' }];
    if (query.startsWith('select id,request from agent_runs')) return run?.client_turn_id === params[1] ? [structuredClone(run)] : [];
    if (query.startsWith('select * from agent_runs')) return run ? [structuredClone(run)] : [];
    if (query.startsWith('select id from agent_runs')) return run && ['running', 'awaiting_input', 'committing'].includes(run.status) ? [{ id: run.id }] : [];
    if (query.startsWith('select id from story_entries')) return canonicalCommits ? [{ id: 'narration_turn' }] : [];
    if (query.trimStart().startsWith("select type, name, state->'aliases' as aliases from entities") && query.includes('entity_aliases')) {
      npcNameLookups++;
      return structuredClone(npcNamesInCanon);
    }
    if (query.startsWith('insert into agent_runs')) {
      run = { ...savedRun(), id: params[0], project_id: params[1], game_id: params[2], client_turn_id: params[3], request: JSON.parse(String(params[4])), continuation: JSON.parse(String(params[5])), lease_until: new Date(Date.now() + 30000).toISOString() };
      return [];
    }
    if (query.startsWith('update agent_runs')) {
      if (!run) return [];
      if (query.includes('lease_until < now()') && new Date(run.lease_until).getTime() >= Date.now()) return [];
      const set = query.split(' where ')[0];
      for (const [_, column, index] of set.matchAll(/([a-z_]+)=\$(\d+)(?:::jsonb)?/g)) {
        const value = params[Number(index) - 1];
        run[column] = ['continuation', 'pending_decision', 'result', 'observations', 'usage'].includes(column) && value !== null ? JSON.parse(String(value)) : value;
      }
      const status = set.match(/status='([^']+)'/); if (status) run.status = status[1];
      if (set.includes('revision=revision+1')) run.revision++;
      if (set.includes('lease_until=now()')) run.lease_until = new Date(Date.now() + 30000).toISOString();
      return query.includes('returning id') ? [{ id: run.id }] : [];
    }
    if (query.startsWith('insert into agent_run_events')) { events.push({ seq: events.length + 1, event_type: params[1], data: JSON.parse(String(params[2])) }); return []; }
    if (query.startsWith('select seq,event_type,data')) return structuredClone(events).reverse();
    if (query.startsWith('select count(*)::int as count from agent_tool_calls')) return [{ count: tools.length }];
    if (query.startsWith('insert into agent_tool_calls')) {
      const tool = { run_id: params[0], call_id: params[1], tool: params[2], args_hash: params[3], args: JSON.parse(String(params[4])), status: 'reserved' }; tools.push(tool); return [structuredClone(tool)];
    }
    if (query.startsWith('update agent_tool_calls')) {
      const tool = tools.find(value => value.call_id === params.at(-1));
      if (query.includes('result is null returning call_id')) {
        if (!tool || tool.status !== 'reserved' || tool.result) return [];
        tool.result = JSON.parse(String(params[0]));
        return [{call_id: tool.call_id}];
      }
      if (tool) {
        tool.status = query.includes("status='failed'") ? 'failed' : 'completed';
        tool.result = JSON.parse(String(params[0]));
        if (query.includes('error=')) tool.error = params[1];
      }
      return [];
    }
    if (query.includes('select exists(select 1 from content_items')) return [{ available: true }];
    if (query.startsWith('select * from agent_tool_calls') && query.includes("status='reserved'") && query.includes('limit 1')) return structuredClone(tools.filter(value => value.status === 'reserved').slice(0, 1));
    if (query.startsWith('select * from agent_tool_calls') || query.startsWith('select status,result,error from agent_tool_calls')) return structuredClone(tools.filter(value => value.call_id === params[1]));
    if (query.startsWith('select status from agent_tool_calls')) return structuredClone(tools.filter(value => value.call_id === params[1]));
    if (query.startsWith('select tool,call_id')) return structuredClone(tools);
    if (query.startsWith('select call_id, result from agent_tool_calls') && query.includes("tool='askJev'")) {
      return structuredClone(tools.filter(t => t.tool === 'askJev' && t.status === 'completed' && t.call_id !== params[1]
        && t.result?.decisionKey === params[2] && ['proposed','held','insufficient_evidence'].includes(t.result.status)));
    }
    if (query.startsWith('select call_id,result')) return query.includes("tool='read'") ? structuredClone(tools.filter(value => value.tool === 'read' && value.status === 'completed' && value.result?.visibility === 'public')) : [];
    if (query.startsWith('insert into agent_interactions')) { const roll = query.includes("'roll'"); interactions.push({ id: params[0], run_id: params[1], call_id: params[2], kind: roll ? 'roll' : 'question', prompt: params[3], options: roll ? [] : JSON.parse(String(params[4])), options_meta: JSON.parse(String(params[roll ? 4 : 5])), status: 'pending', revision: 1, expires_at: new Date(Date.now() + 86400000).toISOString() }); return []; }
    if (query.startsWith('select * from agent_interactions')) return structuredClone(interactions.filter(value => value.id === params[0]));
    if (query.startsWith('select id from agent_interactions')) return structuredClone(interactions.filter(value => value.call_id === params[1]));
    if (query.startsWith('select prompt,options')) return structuredClone(interactions.filter(value => value.status === 'answered'));
    if (query.startsWith('select id,kind,prompt')) return structuredClone(interactions);
    if (query.startsWith('update agent_interactions')) {
      if (query.includes("status='answered'")) { const interaction = interactions.find(value => value.id === params[1]); if (interaction) { interaction.status = 'answered'; interaction.response = JSON.parse(String(params[0])); interaction.revision++; } }
      else for (const interaction of interactions) if (interaction.status === 'pending') interaction.status = 'cancelled';
      return [];
    }
    if (query.startsWith('select t.call_id')) return [];
    throw new Error(`Unimplemented fixture SQL: ${query}`);
  });
});

describe('durable production GM Pi owner with scripted transport', () => {
  it('passes the shared cache ordering and its own prepared boundaries to browser GM requests', async () => {
    const prepared = await mocks.prepare();
    prepared.narrativeProfile = { ...profile, providerType: 'openrouter' };
    prepared.narrativeGeneration.model = 'google/gemini-4-argon';
    prepared.narrativeSystem = 'Stable project reference. Accepted history. Wiki.';
    prepared.narrativeSystemDynamic = 'Current scene snapshot.';
    prepared.narrativeSystemCacheBoundaries = [24, 42];
    prepared.prompt.messages = [{ role: 'user', content: 'Earlier action.' }, { role: 'assistant', content: 'Earlier narration.' }];
    let preparations = 0;
    mocks.prepare.mockImplementation(async () => ({ ...prepared, narrativeSystemCacheBoundaries: preparations++ ? [25, 43] : [24, 42] }));
    scripted(response('The scene continues.'), response('Final scene.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const request = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    expect(request).toMatchObject({ contextAfterDialogue: true, appendPrompt: false, cacheTtl: '1h',
      systemDynamic: 'Current scene snapshot.', systemCacheBoundaries: [24, 42] });
    // Gemini keeps the original shape: the GM instruction ends the system prompt (its implicit cache matched that).
    expect(request.system.startsWith(`${prepared.narrativeSystem}\n${GM_INSTRUCTION_START}`)).toBe(true);
    expect(request.messages!.slice(0, 2)).toEqual(prepared.prompt.messages);
    expect(request.messages!.at(-1)).toMatchObject({ role: 'user', content: narrationPrompt(turn.playerText) });
    // One cached preparation serves the first request and the narration pass; nothing re-prepares in between.
    expect(mocks.prepare.mock.calls.slice(1).map(([, options]) => options)).toEqual([{ cachePrepared: true, extraReserveTokens: expect.any(Number), extraOutputTokens: expect.any(Number) }]);
    expect(mocks.prepare.mock.calls.at(-1)?.[1]?.extraReserveTokens).toBeGreaterThan(0);
  });

  it('completes a large-context dice turn by preserving narration capacity instead of requesting an extra draft', async () => {
    const prepared = await mocks.prepare();
    prepared.narrativePrompt = 'Saved campaign evidence. '.repeat(6500);
    prepared.narrativeGeneration.maxTokens = 8192;
    mocks.prepare.mockResolvedValue(prepared);
    const admitted: string[] = [];
    mocks.provider.mockImplementation(async (options: ServerGenerationOptions) => {
      const investigating = options.toolChoice !== 'none';
      await options.onBeforeRequest?.({body: {}, serializedBody: '{}', inputTokens: investigating ? 43267 : 38000,
        reservedOutputTokens: 8192, contextWindowTokens: 1048576});
      admitted.push(investigating ? 'investigation' : 'narration');
      const result = response(investigating ? '' : 'The saved dice result resolves the crossing.',
        investigating ? [call('roll-once', 'gmRollDice', {reason: 'Resolve the crossing.', diceExpression: '1d1+2'})] : undefined);
      result.usage.totalTokens = investigating ? 41515 : 39000;
      return result;
    });
    const completed = await startAgentRun({turn}, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(admitted).toEqual(['investigation', 'narration']);
    expect(run!.continuation.state.budget).toMatchObject({modelRequests: 2, consumedTokens: 80515, reservedTokens: 0});
    expect(run!.continuation.state.budget.stopReason).toBeUndefined();
    expect(run!.continuation.limits.maxTokens).toBe(120000);
    expect(run!.continuation.receipts.map((r: Row) => r.stage)).toEqual(['investigation', 'narration']);
    expect(events.some(event => event.event_type === 'runtime.handoff')).toBe(true);
    expect(tools.filter(t => t.tool === 'gmRollDice')).toHaveLength(1);
    expect(canonicalCommits).toBe(1);
  });
  it('narrates at standard when the flex pool refuses the handed-off narration on the last allowed request', async () => {
    mocks.resolveService.mockImplementation(async (serviceId: string) => serviceId === 'narrative'
      ? { profile: null, setting: { metadata: { agentBudget: { maxRequests: 2 } } }, generation: {} } : { profile: null, setting: {}, generation: {} });
    const admitted: string[] = [];
    mocks.provider.mockImplementation(async (options: ServerGenerationOptions) => {
      const request = { body: {}, serializedBody: '{}', inputTokens: 100, reservedOutputTokens: 1024, contextWindowTokens: 128000 };
      if (options.toolChoice !== 'none') {
        await options.onBeforeRequest?.(request);
        admitted.push('investigation');
        return response('', [call('roll-once', 'gmRollDice', { reason: 'Resolve the crossing.', diceExpression: '1d1+2' })]);
      }
      // The transport's flex dispatch is refused (429) and resent once at standard, inside this one call.
      await options.onBeforeRequest?.({ ...request, body: { service_tier: 'flex' }, serializedBody: '{"service_tier":"flex"}' });
      admitted.push('narration:flex');
      await options.onBeforeRequest?.({ ...request, flexResend: true });
      admitted.push('narration:standard');
      return response('The dice settle and the crossing holds.');
    });
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(admitted).toEqual(['investigation', 'narration:flex', 'narration:standard']);
    expect(events.some(event => event.event_type === 'runtime.handoff')).toBe(true);
    expect(run!.continuation.limits.maxRequests).toBe(2);
    expect(run!.continuation.state.budget).toMatchObject({ modelRequests: 2, reservedTokens: 0 });
    expect(run!.continuation.state.budget.stopReason).toBeUndefined();
    // The refused dispatch's receipt is marked refused, not left in flight; only the resend completes.
    expect(run!.continuation.receipts.map((r: Row) => [r.stage, r.index, r.status])).toEqual([
      ['investigation', 1, 'completed'], ['narration', 2, 'refused'], ['narration', 2, 'completed']]);
    expect(canonicalCommits).toBe(1);
  });
  it('survives the failed recall shape, refreshes preparation, and rereads exact evidence within the original request budget', async () => {
    const prepared = await mocks.prepare(); mocks.prepare.mockClear();
    const fetched = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 7, total_tokens: 7 } })));
    vi.stubGlobal('fetch', fetched);
    const config = { provider: 'openai-compatible', model: 'fixture-embedding', baseUrl: 'https://fixture.test', apiKey: 'fixture', customUrl: '', batchSize: 8, dimensions: 2 };
    mocks.prepare.mockImplementation(async () => {
      await embedMemoryText('letter action', config); await embedMemoryText('letter scene', config);
      return structuredClone(prepared);
    });
    const raw = { storyId: 'game', query: 'letter', packet: '[memory-letter] "Escort leaves at dawn." Unverified report.', renderedItems: [{ id: 'memory-letter', text: 'Escort leaves at dawn.' }],
      nodes: Array.from({ length: 5 }, (_, i) => ({ id: i ? 'other-'+i : 'memory-letter', summary: 'Raw summary '.repeat(2500),
        visibility: 'secret', sourceEntryIds: ['entry-letter'], metadata: { sourcePosition: 142 } })),
      retrievalTrace: Array.from({ length: 32 }, (_, i) => ({ included: false, sourceEntryIds: Array.from({ length: 200 }, (_, j) => `excluded_private_source_${i}_${j}`) })) };
    mocks.command.mockImplementation(async (input: Row) => ({ status: 'succeeded', result: input.command === 'memory.retrieve' ? raw : {
      record: { id: 'entry-letter', content: 'Exact quote: "Escort leaves at dawn."', serverVersion: 1 } } }));
    scripted(response('', [call('memory-call', 'recall', { command: 'memory.retrieve', args: { query: 'letter' } })]),
      response('', [call('source-call', 'recall', { command: 'world.record.get', args: { type: 'transcript', recordId: 'entry-letter' } })]),
      response('Evidence ready.'), response('The letter contains the escort report.'));
    try {
      const completed = await startAgentRun({ turn }, 'game');
      expect(completed.status, String(completed.error)).toBe('completed');
      // The run's preparation serves the first round; each round after tool results refreshes it.
      expect(mocks.prepare.mock.calls.length).toBe(3);
      expect(fetched).toHaveBeenCalledTimes(2);
      expect(run!.continuation.state.budget).toMatchObject({ modelRequests: 6, toolCalls: 2, reservedTokens: 0 });
      expect(run!.continuation.limits.maxRequests).toBe(8);
      expect(tools.find(t => t.call_id === 'memory-call')!.result).toEqual(raw);
      expect(run!.continuation.state.messages.find((m: any) => m.toolCallId === 'memory-call').content).toContain('retrievalTrace');
      const research = mocks.provider.mock.calls[1][0] as ServerGenerationOptions;
      const projected = research.messages!.find(m => m.role === 'tool' && m.toolCallId === 'memory-call')!;
      expect(projected.content).toContain(raw.packet.replaceAll('"', '\\"'));
      expect(projected.content).toContain('entry-letter');
      expect(projected.content).not.toContain('excluded_private_source');
      expect(projected.content.length).toBeLessThan(12000);
      expect(mocks.command.mock.calls[1][0]).toMatchObject({ command: 'world.record.get', args: { type: 'transcript', recordId: 'entry-letter' } });
      expect(mocks.provider.mock.calls[2][0].messages.find((m: any) => m.toolCallId === 'source-call').content).toContain('Exact quote');
      expect(canonicalCommits).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });
  it.each(['configured', 'missing_profile', 'other_model'])('sends bounded consequential-choice guidance with Jev %s', async configuration => {
    mocks.resolveService.mockResolvedValue({
      profile: configuration === 'missing_profile' ? null : profile,
      setting: {}, generation: { model: configuration === 'other_model' ? 'scripted-gm' : 'typesafe/jev-1.13' },
    });
    scripted(response('Ready.'), response('The captain considers the offer.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const request = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    expect(request.tools?.some(tool => tool.name === 'askJev')).toBe(configuration === 'configured');
    // The scripted fixture is not a Claude model, so the GM instruction keeps its place at the end of the system prompt.
    expect(request.system.startsWith(`GM fixture\n${GM_INSTRUCTION_START}`)).toBe(true);
    const action = request.system;
    expect(action).toContain("When a named NPC's consequential choice is uncertain, use askJev with that actor's ID and two to five concrete plausible actions.");
    expect(action).toContain("Set purpose to immediate_response when the options answer this player's immediate action");
    expect(action).toContain('A previous offer accepted by the player is settled evidence');
    expect(action).toContain("Jev's actor-scoped answer is advice, not canon or a reason to override established behavior.");
    expect(action).toContain('Do not ask JEV for routine or already-settled reactions.');
    expect(action).toContain('Do not reveal private evidence as player/NPC knowledge.');
  });
  it('starts a Pi run even when saved settings still select the retired legacy runtime', async () => {
    piEnabled = false;
    const pending = await startAgentRun({ turn, wait: false }, 'game');
    expect(pending.continuation).toMatchObject({ runtime: 'pi-v1' });
    expect(Array.isArray(run!.continuation)).toBe(false);
  });
  it('cannot reset a stopped Pi budget through the legacy planner retry command', async () => {
    savedRun();
    run!.status = 'failed';
    run!.error = 'Server LLM request timed out after 120000ms.';
    run!.continuation.state.budget.stopReason = 'deadline_exceeded';
    await expect(retryFailedAgentRun({ runId: 'saved', storyId: 'game' })).rejects.toThrow('Stopped Pi budgets cannot be reset');
    expect(run!.status).toBe('failed');
    expect(mocks.provider).not.toHaveBeenCalled();
  });
  it.each([true, false])('reuses a tool-free draft only when the final context matches: %s', async matches => {
    const draft = response('Buffered player-visible scene.'), fresh = response('Regenerated changed scene.');
    draft.usage.providerCostUsd = 0.02; fresh.usage.providerCostUsd = 0.05;
    scripted(draft, fresh);
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '', prompt: matches ? narrationPrompt(turn.playerText) : 'The action context changed.' });
      expect(generated.accounting).toMatchObject({ kind: 'reuse', sourceOperation: matches ? 'turn.pi.investigation' : 'turn.pi.narration' });
      expect(generated.usage.providerCostUsd).toBe(matches ? 0.02 : 0.05);
      await recordGenerationApiCalls({ storyId: 'game', serviceId: 'narrative', operation: 'turn.narration', profile, result: generated, status: 'success' });
      options.signal?.throwIfAborted();
      if (run?.status !== 'committing' || options.agentRunId !== run.id) throw new Error('Canonical admission rejected stopped run.');
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(matches ? 1 : 2);
    expect(run?.continuation.state.budget.modelRequests).toBe(matches ? 1 : 2);
    expect(mocks.logs).toHaveBeenCalledTimes(matches ? 1 : 2);
    expect(mocks.logs.mock.calls.map(([row]) => row.operation)).toEqual(matches ? ['turn.pi.investigation'] : ['turn.pi.investigation', 'turn.pi.narration']);
    expect(completed.result).toMatchObject({ turn: { narration: matches ? 'Buffered player-visible scene.' : 'Regenerated changed scene.' } });
    expect(canonicalCommits).toBe(1);
  });
  it('decides the narrator specialist context before investigation, so a tool-free draft is not narrated again', async () => {
    // Live, Oct 2026: 637 of 958 tool-free turns were narrated twice, because the deterministic reads, scene floor,
    // secrets and actor decisions joined the prompt only after the investigation had written its draft.
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, retrieved: { nodes: [] }, wikiContext: null });
    mocks.command.mockImplementation(async () => ({ status: 'succeeded', result: { nodes: [{ id: 'memory:promise', content: 'The keeper swore the bridge promise.' }] } }));
    scripted(response('The keeper remembers the promise.'));
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      // processTurn's narration prompt: the prepared prompt, then the specialist blocks.
      const prompt = narrationPrompt(turn.playerText, renderNarrationSpecialistContext(options.narrationSpecialists, options.agentRunObservations));
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '', prompt });
      expect(generated.accounting).toMatchObject({ kind: 'reuse', sourceOperation: 'turn.pi.investigation' });
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.command).toHaveBeenCalledWith(expect.objectContaining({ command: 'memory.retrieve' }));
    expect(run?.continuation.narrationSpecialists.gmToolObservations).toHaveLength(1);
    expect(String((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).messages?.at(-1)?.content)).toContain('The keeper swore the bridge promise.');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(completed.result).toMatchObject({ turn: { narration: 'The keeper remembers the promise.' } });
  });
  it.each([
    { gmInvestigation: false, finishReason: 'STOP' }, { gmInvestigation: true, finishReason: 'STOP' },
    { gmInvestigation: false, finishReason: 'MALFORMED_FUNCTION_CALL' },
    { gmInvestigation: true, finishReason: 'MALFORMED_FUNCTION_CALL' },
  ])('keeps native Vertex OOC text-only with investigation=$gmInvestigation ($finishReason)', async ({ gmInvestigation, finishReason }) => {
    mocks.settings.mockResolvedValue({ effective: { ...shippedAgentSettings, gmInvestigation }, sources: {} });
    const actual = await vi.importActual<typeof import('$lib/server/turn/provider')>('$lib/server/turn/provider');
    mocks.provider.mockImplementation(actual.generateServerTextWithMetrics);
    const bodies: Row[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toContain(':generateContent');
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ candidates: [{ finishReason, content: { role: 'model',
        parts: finishReason === 'STOP' ? [{ text: 'The route is unknown.' }] : [] } }] });
    }));
    const prepared = await mocks.prepare();
    const request = { ...turn, actionType: 'ooc', playerText: 'How did the courier reach the tower?' };
    Object.assign(prepared, { oocMode: true, narrativeProfile: { ...profile, providerType: 'google-vertex' },
      narrativeGeneration: { model: 'gemini-2.5-flash', maxTokens: 1024 },
      narrativeSystem: OOC_CONTROL_SYSTEM, narrativePrompt: `OOC request:\n${request.playerText}` });
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const result = await options.generateNarration(narrationGenerationOptions(prepared, { systemDynamic: '', prompt: prepared.narrativePrompt }));
      return { narration: result.text, serverVersion: 1 };
    });
    try {
      const completed = await startAgentRun({ turn: request }, 'game');
      if (finishReason === 'STOP') {
        expect(completed.status, String(completed.error)).toBe('completed');
        expect(completed.result).toMatchObject({ turn: { narration: 'The route is unknown.' } });
        expect(mocks.process.mock.calls[0][1].gmWorldUpdate).toBeUndefined();
        expect(mocks.process.mock.calls[0][1].gmLed).not.toBe(true);
      } else {
        expect(completed.status).toBe('failed');
        expect(mocks.process).not.toHaveBeenCalled();
      }
    } finally { vi.unstubAllGlobals(); }
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tools).toBeUndefined();
    expect(bodies[0].toolConfig).toBeUndefined();
    expect(bodies[0].systemInstruction.parts).toEqual([{ text: OOC_CONTROL_SYSTEM }]);
    expect(OOC_CONTROL_SYSTEM).toMatch(/plain text only/i);
    expect(OOC_CONTROL_SYSTEM).toMatch(/do not narrate/i);
    expect(bodies[0].contents).toEqual([{ role: 'user', parts: [{ text: prepared.narrativePrompt }] }]);
    expect(JSON.stringify(bodies)).not.toMatch(/askJev|update_world|Use scoped tools/);
    expect(tools).toEqual([]);
  });

  it('sends the GM pass no tools when investigation is off, so the turn is one narration request', async () => {
    mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings, gmLed: false, gmQuestions: true }, sources: {} }));
    expect(shippedAgentSettings.gmInvestigation).toBe(false);
    scripted(response('The bridge keeper honors the promise.'));
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const prompt = narrationPrompt(turn.playerText, renderNarrationSpecialistContext(options.narrationSpecialists, options.agentRunObservations));
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '', prompt });
      expect(generated.accounting).toMatchObject({ kind: 'reuse', sourceOperation: 'turn.pi.investigation' });
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).tools ?? []).toHaveLength(0);
    expect(mocks.logs.mock.calls.map(([row]) => row.operation)).toEqual(['turn.pi.investigation']);
    expect(completed.result).toMatchObject({ turn: { narration: 'The bridge keeper honors the promise.' } });
    expect(canonicalCommits).toBe(1);
  });
  it('tells every device with the story open when the turn is saved', async () => {
    mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings, gmLed: false, gmQuestions: true }, sources: {} }));
    scripted(response('The bridge keeper honors the promise.'));
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const prompt = narrationPrompt(turn.playerText, renderNarrationSpecialistContext(options.narrationSpecialists, options.agentRunObservations));
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '', prompt });
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 7 };
    });
    const published: Row[] = [];
    const unsubscribe = subscribeEngineEvents('game', event => published.push(event));
    const other: Row[] = [];
    const unsubscribeOther = subscribeEngineEvents('another_game', event => other.push(event));
    try {
      const completed = await startAgentRun({ turn }, 'game');
      expect(completed.status, String(completed.error)).toBe('completed');
      const saved = published.filter(event => event.type === 'state.changed' && event.data.agentRun);
      expect(saved).toHaveLength(1);
      expect(saved[0].data).toEqual({ agentRun: { runId: completed.id, clientTurnId: turn.clientTurnId, status: 'completed' }, serverVersion: 7 });
      expect(other.filter(event => event.type === 'state.changed')).toHaveLength(0);
    } finally { unsubscribe(); unsubscribeOther(); }
  });
  it('follows four dependent source calls and retains native results through final narration', async () => {
    scripted(response('', [call('search', 'search', { kind: 'source', query: 'promise' })]),
      response('', [call('promise', 'read', { kind: 'source', sourceRef: 'content:promise' })]),
      response('', [call('rule', 'read', { kind: 'source', sourceRef: 'content:rule' })]),
      response('', [call('verify', 'read', { kind: 'source', sourceRef: 'content:rule', expectedRevision: '1:1' })]), response('Ready.'), response('The bridge keeper honors the promise.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(canonicalCommits).toBe(1);
    expect(mocks.sources).toHaveBeenCalledTimes(4);
    const lastResearch = mocks.provider.mock.calls[4][0] as ServerGenerationOptions;
    expect(lastResearch.messages?.filter(message => message.role === 'tool')).toHaveLength(4);
    expect(lastResearch.messages?.find(message => message.role === 'tool' && message.toolCallId === 'promise')?.content).toContain('content:rule');
    // Narration sends the investigation's tool list, uncallable, so both passes share one prefix.
    expect(mocks.provider.mock.calls[5][0]).toMatchObject({ toolChoice: 'none', tools: mocks.provider.mock.calls[4][0].tools });
    expect(mocks.provider.mock.calls[5][0].tools.length).toBeGreaterThan(0);
    expect(run?.continuation.receipts).toHaveLength(6);
    expect(run?.continuation.state.budget.modelRequests).toBe(6);
    expect(completed.result).toMatchObject({ turn: { narration: 'The bridge keeper honors the promise.' } });
    expect((await startAgentRun({ turn }, 'game')).id).toBe(completed.id);
    expect(canonicalCommits).toBe(1);
  });
  it('rejects a stale mounted source list call in a Pi run without executing a source read', async () => {
    scripted(response('', [call('stale-list', 'list', { kind: 'source', sourceKind: 'mounted', mountId: 'old-mount', path: 'lore' })]),
      response('Ready.'), response('The scene continues.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(tools.find(tool => tool.call_id === 'stale-list')).toBeUndefined();
    const second = mocks.provider.mock.calls[1][0] as ServerGenerationOptions;
    expect(second.messages?.some(message => message.role === 'tool' && message.toolCallId === 'stale-list' && String(message.content).length > 0)).toBe(true);
  });
  it('fails closed a stale mounted source read in a Pi run and finishes with a failed receipt', async () => {
    mocks.sources.mockRejectedValueOnce(new MutationError('SOURCE_UNAVAILABLE', 'External source folders are retired. This source is unavailable.'));
    scripted(response('', [call('stale-read', 'read', { kind: 'source', sourceRef: 'mount:old-mount:lore%2Fpromise.md' })]),
      response('Ready.'), response('The scene continues.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.sources).toHaveBeenCalledTimes(1);
    expect(tools.find(tool => tool.call_id === 'stale-read')).toMatchObject({ status: 'failed', result: { status: 'failed', error: 'SOURCE_UNAVAILABLE' } });
    const second = mocks.provider.mock.calls[1][0] as ServerGenerationOptions;
    expect(JSON.stringify(second.messages?.find(message => message.role === 'tool' && message.toolCallId === 'stale-read'))).toMatch(/SOURCE_UNAVAILABLE|source folders are retired/i);
  });
  it.each([
    ['anthropic', 'claude-opus-5-5', true],
    ['openai', 'scripted-gm', false],
    ['nanogpt', 'z-ai/glm-5.3', false],
  ])('budgets the final narration for the tool definitions %s %s actually receives', async (providerType, model, sent) => {
    const prepared = await mocks.prepare();
    prepared.narrativeProfile = { ...profile, providerType };
    prepared.narrativeGeneration.model = model;
    mocks.prepare.mockResolvedValue(prepared);
    scripted(response('', [call('promise', 'read', { kind: 'source', sourceRef: 'content:promise' })]), response('Ready.'), response('The bridge keeper honors the promise.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const investigationTools = mocks.provider.mock.calls[0][0].tools;
    expect(investigationTools.length).toBeGreaterThan(0);
    // processTurn trims the final scene by these tokens; a provider that drops the tools reserves none.
    expect(mocks.process.mock.calls[0][1].narrationToolTokens).toBe(sent ? countTokens(JSON.stringify(investigationTools)) : 0);
    expect(mocks.provider.mock.calls.at(-1)![0]).toMatchObject({ toolChoice: 'none', tools: investigationTools });
  });
  it('narrates again without tools when a provider ignores tool_choice none', async () => {
    // The shared-prefix narration finishes on a tool call it never delivered; the retry is the pre-cache tool-free pass.
    const ignored = { ...response('The bridge keeper reaches for'), finishReason: 'tool_calls' } as ServerGenerationResult;
    scripted(response('', [call('promise', 'read', { kind: 'source', sourceRef: 'content:promise' })]), response('Ready.'), ignored, response('The bridge keeper honors the promise.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(completed.result).toMatchObject({ turn: { narration: 'The bridge keeper honors the promise.' } });
    const narrationCalls = mocks.provider.mock.calls.slice(-2).map(([options]) => options as ServerGenerationOptions);
    expect(narrationCalls[0]).toMatchObject({ toolChoice: 'none' });
    expect(narrationCalls[0].tools?.length).toBeGreaterThan(0);
    expect(narrationCalls[1].toolChoice).toBeUndefined();
    expect(narrationCalls[1].tools ?? []).toEqual([]);
  });
  it('pauses a mixed batch before later calls and resumes with the accepted native answer', async () => {
    scripted(response('', [call('ask', 'askUserQuestion', { prompt: 'Cross the bridge?', options: [{ id: 'yes', label: 'Cross' }] }), call('later', 'read', { kind: 'source', sourceRef: 'content:rule' })]));
    const pending = await startAgentRun({ turn }, 'game');
    expect(pending.status, String(pending.error)).toBe('awaiting_input');
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(run?.continuation.state.messages.find((value: Row) => value.toolCallId === 'later')).toMatchObject({ isError: true });
    scripted(response('Ready after the player answer.'), response('You cross the bridge.'));
    const completed = await respondAgentRun({ runId: pending.id, storyId: 'game', interactionId: interactions[0].id, expectedRevision: 1, response: { optionId: 'yes' } });
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider.mock.calls[1][0].messages.find((value: Row) => value.toolCallId === 'ask').content).toBe('{"optionId":"yes"}');
    expect(canonicalCommits).toBe(1);
  });
  it('waits for a persisted player roll before later batch tools and accepts the server roll exactly once', async () => {
    scripted(response('', [call('roll', 'askPlayerToRoll', { reason: 'Test the crossing.', diceExpression: '1d1+2' }),
      call('later', 'read', { kind: 'source', sourceRef: 'content:rule' })]));
    const pending = await startAgentRun({ turn }, 'game');
    expect(pending.status, String(pending.error)).toBe('awaiting_input');
    expect(interactions[0]).toMatchObject({ kind: 'roll', status: 'pending', options_meta: { diceExpression: '1d1+2' } });
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
    expect(run!.continuation.state.messages.find((value: Row) => value.toolCallId === 'later')).toMatchObject({ isError: true });
    const answer = { runId: pending.id, storyId: 'game', interactionId: interactions[0].id, expectedRevision: 1, response: { roll: true } };
    await expect(respondAgentRun({ ...answer, response: { text: 'I rolled 99.' } })).rejects.toThrow('server roll action');
    expect(interactions[0].status).toBe('pending');
    scripted(response('Ready after the accepted server roll.'), response('The crossing check resolves.'));
    const completed = await respondAgentRun(answer);
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(interactions[0]).toMatchObject({ status: 'answered', response: { diceExpression: '1d1+2', total: 3 } });
    const resumed = mocks.provider.mock.calls[1][0] as ServerGenerationOptions;
    expect(JSON.parse(resumed.messages!.find(message => message.role === 'tool' && message.toolCallId === 'roll')!.content)).toMatchObject({ total: 3 });
    expect(resumed.messages!.find(message => message.role === 'tool' && message.toolCallId === 'later')).toMatchObject({ isError: true });
    expect(resumed.tools?.map(tool => tool.name)).toContain('gmRollDice');
    expect(resumed.tools?.map(tool => tool.name)).not.toContain('askPlayerToRoll');
    expect(mocks.process.mock.calls[0][1].settledPlayerCheck).toEqual({ source: 'player_roll' });
    expect(mocks.sources).not.toHaveBeenCalled();
    const requests = mocks.provider.mock.calls.length;
    expect((await respondAgentRun(answer)).status).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(requests);
    expect(canonicalCommits).toBe(1);
  });
  it.each([0, 45000])('recovers an early pause answer after wall deadline expiry with %ims active usage and closes the native batch', async elapsedMs => {
    const ask = call('ask', 'askUserQuestion', { prompt: 'Cross the bridge?', options: [{ id: 'yes', label: 'Cross' }] });
    const later = call('later', 'read', { kind: 'source', sourceRef: 'content:rule' });
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: '', toolCalls: [ask, later] }]);
    run!.status = 'awaiting_input';
    run!.continuation.state.budget.modelRequests = 1;
    run!.continuation.state.budget.toolCalls = 2;
    run!.continuation.state.budget.deadlineAt = Date.now() - 3600000;
    run!.continuation.state.budget.elapsedMs = elapsedMs;
    expect(run!.continuation.state.budget.pausedAt).toBeUndefined();
    run!.continuation.state.budget.toolReservations = Object.fromEntries([ask, later].map(call => [call.id, agentRunHash({ name: call.name, arguments: call.arguments })]));
    tools.push({ run_id: 'saved', call_id: 'ask', tool: 'askUserQuestion', args: ask.arguments, status: 'reserved' });
    interactions.push({ id: 'early-question', run_id: 'saved', call_id: 'ask', kind: 'question', prompt: 'Cross the bridge?', options: [{ id: 'yes', label: 'Cross' }], options_meta: {}, status: 'pending', revision: 1, expires_at: new Date(Date.now() + 86400000).toISOString() });
    scripted(response('Ready after the accepted answer.'), response('You cross the bridge.'));
    const completed = await respondAgentRun({ runId: 'saved', storyId: 'game', interactionId: 'early-question', expectedRevision: 1, response: { optionId: 'yes' } });
    expect(completed.status, String(completed.error)).toBe('completed');
    const messages = mocks.provider.mock.calls[0][0].messages;
    expect(messages.find((value: Row) => value.toolCallId === 'ask')).toMatchObject({ content: '{"optionId":"yes"}', isError: false });
    expect(messages.find((value: Row) => value.toolCallId === 'later')).toMatchObject({ isError: true });
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(1);
    expect(run!.continuation.state.budget.deadlineAt).toBeGreaterThan(Date.now());
    expect(run!.continuation.state.budget.deadlineAt).toBeLessThanOrEqual(Date.now() + DEFAULT_AGENT_RUNTIME_LIMITS.timeoutMs - elapsedMs);
    expect(run!.continuation.state.budget.elapsedMs).toBeGreaterThanOrEqual(elapsedMs);
    expect(run!.continuation.state.budget.elapsedMs).toBeLessThan(elapsedMs + 5000);
  });
  it.each(['missing', 'reserved', 'completed'])('recovers a recorded decision from a %s tool receipt without duplicate execution', async status => {
    const read = call('read', 'read', { kind: 'source', sourceRef: 'content:rule' });
    const storedArgs = { ...read.arguments, startLine: 1, lineCount: 100 };
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: '', toolCalls: [read] }]);
    run!.continuation.state.budget.modelRequests = 1;
    if (status !== 'missing') {
      run!.continuation.state.budget.toolCalls = 1;
      run!.continuation.state.budget.toolReservations = { read: agentRunHash({ name: read.name, arguments: read.arguments }) };
      tools.push({ run_id: 'saved', call_id: 'read', tool: 'read', args: storedArgs, args_hash: agentRunHash({ tool: 'read', args: storedArgs }), status,
      ...(status === 'completed' ? { result: { sourceRef: 'content:rule', text: 'Current city rule.', visibility: 'public' } } : {}) });
    }
    scripted(response('Ready.'), response('The keeper applies the current rule.'));
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.sources).toHaveBeenCalledTimes(status === 'completed' ? 0 : 1);
    expect(tools).toHaveLength(1);
    expect(mocks.provider.mock.calls[0][0].messages.find((value: Row) => value.toolCallId === 'read')).toBeTruthy();
    // A run checkpointed before the instruction moved to the action message keeps it in its system prompt.
    expect(mocks.provider.mock.calls[0][0].system.startsWith(`GM fixture\n${GM_INSTRUCTION_START}`)).toBe(true);
    expect(canonicalCommits).toBe(1);
    expect(run!.continuation.state.budget).toMatchObject({ modelRequests: 3, toolCalls: 1 });
  });
  it('recovers a committing run from a cached narration without another provider call', async () => {
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: 'Ready.' }]);
    run!.status = 'committing';
    const key = agentRunHash({ system: narration.system, systemDynamic: undefined, messages: undefined, prompt: narration.prompt, model: narration.model, maxTokens: narration.maxTokens, reasoningEffort: undefined });
    run!.continuation.narrations = { [key]: { result: response('Cached completed scene.') } };
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.logs).not.toHaveBeenCalled();
    expect(events.some(event => event.event_type === 'provider.reused')).toBe(true);
    expect(canonicalCommits).toBe(1);
    expect(completed.result).toMatchObject({ turn: { narration: 'Cached completed scene.' } });
  });
  it('cancels an active request before canonical admission and rejects a late provider completion', async () => {
    let started!: () => void, finish!: (value: ServerGenerationResult) => void;
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    mocks.provider.mockImplementation(async () => { started(); return new Promise<ServerGenerationResult>(resolve => { finish = resolve; }); });
    const sending = startAgentRun({ turn }, 'game');
    await dispatched;
    await cancelAgentRun({ runId: run!.id, storyId: 'game' });
    finish(response('Late readiness.'));
    expect((await sending).status).toBe('cancelled');
    expect(mocks.process).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('honors an existing legacy marker even after Pi is enabled for new runs', async () => {
    savedRun(); run!.continuation = []; run!.pending_decision = { kind: 'final', text: 'Legacy ready.' };
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(completed.continuation).toEqual({ runtime: 'legacy', budget: null, receipts: [] });
    expect(Array.isArray(run!.continuation)).toBe(true);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.process.mock.calls[0][1].generateNarration).toBeUndefined();
    // A new run never re-enters the retired legacy runtime, whatever the saved setting says.
    run = null; piEnabled = false;
    const pending = await startAgentRun({ turn: { ...turn, clientTurnId: 'rollback' }, wait: false }, 'game');
    expect(pending.continuation).toMatchObject({ runtime: 'pi-v1' });
  });
  it('does not offer or execute the retired name helper on the helper-model path', async () => {
    mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings, gmLed: false, gmInvestigation: true, gmNames: true }, sources: {} }));
    scripted(response('', [call('search-1', 'search', { kind: 'source', query: 'promise' })]), response('Ready.'), response('The bridge keeper honors the promise.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const first = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    const offered = (first.tools ?? []).map(tool => tool.name);
    // The surviving search tool is still offered and executed, but no name tool is offered or mentioned.
    expect(offered).toContain('search');
    expect(offered).not.toContain('generateNames');
    expect(String(first.system)).not.toContain('Generated names are candidates only.');
    expect(String(first.system)).not.toMatch(/name generator/i);
    expect(mocks.sources).toHaveBeenCalledTimes(1);
    expect(mocks.provider.mock.calls.length).toBe(3);
    expect(mocks.resolveService.mock.calls.flat()).not.toContain('nameGeneration');
    expect(mocks.logs.mock.calls.map(([row]) => row.serviceId)).not.toContain('nameGeneration');
  });
  it('rejects a stale saved name-helper planner decision without a provider call or mutation and keeps the legacy run moving', async () => {
    savedRun(); run!.continuation = [];
    const ask = { tool: 'askUserQuestion', callId: 'ask-after-names', args: { prompt: 'Cross the bridge?', options: [{ id: 'yes', label: 'Cross' }] } };
    run!.pending_decision = { kind: 'tools', calls: [{ tool: 'generateNames', callId: 'names-stale', args: { count: 3, intent: 'character' } }, ask] };
    const result = await recovered();
    expect(result.status, String(result.error)).toBe('awaiting_input');
    expect(tools.find(tool => tool.call_id === 'names-stale')).toMatchObject({ tool: 'generateNames', status: 'completed', result: { status: 'unavailable', reason: expect.stringMatching(/retired/i) } });
    // The next surviving tool in the saved batch still runs and pauses for the player.
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ kind: 'question', call_id: 'ask-after-names', status: 'pending' });
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.resolveService.mock.calls.flat()).not.toContain('nameGeneration');
    expect(mocks.logs).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('rejects stale saved mounted-source planner decisions without file access and keeps the legacy run moving', async () => {
    savedRun(); run!.continuation = [];
    const ask = { tool: 'askUserQuestion', callId: 'ask-after-mount', args: { prompt: 'Continue?', options: [{ id: 'yes', label: 'Yes' }] } };
    run!.pending_decision = { kind: 'tools', calls: [
      { tool: 'list', callId: 'mount-list', args: { kind: 'source', sourceKind: 'mounted', mountId: 'old-mount', path: 'lore' } },
      { tool: 'search', callId: 'mount-search', args: { kind: 'source', sourceKind: 'mounts', query: 'promise' } },
      { tool: 'read', callId: 'mount-read', args: { kind: 'source', sourceRef: 'mount:old-mount:lore%2Fpromise.md' } },
      ask,
    ] };
    const result = await recovered();
    expect(result.status, String(result.error)).toBe('awaiting_input');
    for (const callId of ['mount-list', 'mount-search', 'mount-read']) {
      expect(tools.find(tool => tool.call_id === callId), callId).toMatchObject({ status: 'completed', result: { status: 'unavailable', reason: expect.stringMatching(/source folders are retired/i) } });
    }
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ kind: 'question', call_id: 'ask-after-mount', status: 'pending' });
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('rejects a malformed saved non-mount tool call at decision parse before earlier calls run', async () => {
    savedRun(); run!.continuation = [];
    const valid = { tool: 'read', callId: 'read-before-malformed', args: { kind: 'source', sourceRef: 'content:promise' } };
    const malformed = { tool: 'read', callId: 'malformed-read', args: { kind: 'source', sourceKind: 'content' } };
    run!.pending_decision = { kind: 'tools', calls: [valid, malformed] };
    const result = await recovered();
    expect(result.status).toBe('failed');
    expect(tools).toHaveLength(0);
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(interactions).toHaveLength(0);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('rejects a stale reserved mounted-source ledger row without file access or blocking the saved batch', async () => {
    savedRun(); run!.continuation = [];
    const stale = { tool: 'search', callId: 'mount-reserved', args: { kind: 'source', sourceKind: 'mounted', mountId: 'old-mount', query: 'promise' } };
    tools.push({ run_id: 'saved', call_id: stale.callId, tool: stale.tool, args: stale.args, args_hash: 'stale-hash', status: 'reserved' });
    run!.pending_decision = { kind: 'tools', calls: [{ tool: 'askUserQuestion', callId: 'ask-after-reserved-mount', args: { prompt: 'Enter?', options: [{ id: 'yes', label: 'Enter' }] } }] };
    const result = await recovered();
    expect(result.status, String(result.error)).toBe('awaiting_input');
    expect(tools.find(tool => tool.call_id === 'mount-reserved')).toMatchObject({ status: 'completed', result: { status: 'unavailable', reason: expect.stringMatching(/source folders are retired/i) } });
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ kind: 'question', call_id: 'ask-after-reserved-mount', status: 'pending' });
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('rejects a stale reserved name-helper ledger row without executing it or blocking the saved batch', async () => {
    savedRun(); run!.continuation = [];
    const stale = { tool: 'generateNames', callId: 'names-reserved', args: { count: 2, intent: 'place' } };
    tools.push({ run_id: 'saved', call_id: stale.callId, tool: stale.tool, args: stale.args, args_hash: 'stale-hash', status: 'reserved' });
    run!.pending_decision = { kind: 'tools', calls: [{ tool: 'askUserQuestion', callId: 'ask-after-reserved', args: { prompt: 'Enter?', options: [{ id: 'yes', label: 'Enter' }] } }] };
    const result = await recovered();
    expect(result.status, String(result.error)).toBe('awaiting_input');
    expect(tools.find(tool => tool.call_id === 'names-reserved')).toMatchObject({ status: 'completed', result: { status: 'unavailable', reason: expect.stringMatching(/retired/i) } });
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ kind: 'question', call_id: 'ask-after-reserved', status: 'pending' });
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.resolveService.mock.calls.flat()).not.toContain('nameGeneration');
    expect(mocks.logs).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });
  it('keeps saved name-helper receipts and observations readable in run history', async () => {
    savedRun(); run!.status = 'completed'; run!.result = { turn: { narration: 'Done.' } };
    tools.push({ run_id: 'saved', call_id: 'names-old', tool: 'generateNames', args: { count: 2, intent: 'place' }, args_hash: 'old-hash', status: 'completed',
      result: { status: 'ok', intent: 'place', names: ['Veyrholm', 'Qamar Vale'], note: 'Old candidates.' } });
    events.push({ seq: 1, event_type: 'tool.completed', data: { callId: 'names-old', tool: 'generateNames', result: { status: 'ok', names: ['Veyrholm', 'Qamar Vale'] } } });
    const history = await getAgentRun({ runId: 'saved', storyId: 'game' });
    expect(history.status).toBe('completed');
    expect(history.result).toMatchObject({ turn: { narration: 'Done.' } });
    expect(history.activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ event_type: 'tool.completed', data: expect.objectContaining({ tool: 'generateNames', callId: 'names-old' }) }),
    ]));
  });
});

describe('narrator prompt cache across the investigation and narration passes', () => {
  it.each([
    ['anthropic', 'claude-opus-5-5', '1h', true],
    ['openrouter', 'anthropic/claude-opus-5.5', '1h', true],
    // Gemini keeps the tool-free narration: its implicit cache does not share across tool settings.
    ['openrouter', 'google/gemini-4-argon', undefined, false],
  ])('renders %s %s requests identically through the last transcript message', async (providerType, model, ttl, sharedTools) => {
    const actual = await vi.importActual<typeof import('$lib/server/turn/provider')>('$lib/server/turn/provider');
    mocks.provider.mockImplementation(actual.generateServerTextWithMetrics);
    const anthropic = providerType === 'anthropic';
    const replies: Array<{ text?: string; tool?: NativeToolCall }> = [
      { tool: call('read-promise', 'read', { kind: 'source', sourceRef: 'content:promise' }) },
      { text: 'Evidence ready.' }, { text: 'The bridge keeper honors the promise.' }];
    const bodies: Row[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const reply = replies[bodies.length - 1];
      if (!reply) throw new Error('Unexpected extra provider request.');
      return Response.json(anthropic
        ? { content: reply.tool ? [{ type: 'tool_use', id: reply.tool.id, name: reply.tool.name, input: reply.tool.arguments }] : [{ type: 'text', text: reply.text }],
          stop_reason: reply.tool ? 'tool_use' : 'end_turn', usage: { input_tokens: 100, output_tokens: 20 } }
        : { choices: [{ finish_reason: reply.tool ? 'tool_calls' : 'stop', message: { content: reply.text ?? '',
          ...(reply.tool ? { tool_calls: [{ id: reply.tool.id, type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.arguments) } }] } : {}) } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    }));
    const prepared = await mocks.prepare();
    Object.assign(prepared, {
      narrativeProfile: { ...profile, providerType }, narrativeGeneration: { model, maxTokens: 4096, reasoningEffort: 'medium' },
      narrativeSystem: 'Narrator rules. Project reference. Accepted history. Chapter.', narrativeSystemCacheBoundaries: [15, 34],
      narrativeSystemDynamic: 'Current scene snapshot.', narrativePromptCacheKey: 'mtherios:v3:story',
    });
    prepared.prompt.messages = [{ role: 'user', content: 'Earlier action.' }, { role: 'assistant', content: 'Earlier narration.' }];
    mocks.prepare.mockResolvedValue(prepared);
    // The orchestrator's narration request, as processTurn builds it, through the run's narration pass.
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const generated = await options.generateNarration(narrationGenerationOptions(prepared, { systemDynamic: prepared.narrativeSystemDynamic,
        prompt: `${prepared.narrativePrompt}\n\n<agent_tool_observations>\n${options.agentRunObservations}\n</agent_tool_observations>` }));
      if (run?.status !== 'committing' || options.agentRunId !== run.id) throw new Error('Canonical admission rejected stopped run.');
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
    try {
      const completed = await startAgentRun({ turn }, 'game');
      expect(completed.status, String(completed.error)).toBe('completed');
    } finally { vi.unstubAllGlobals(); }
    expect(run!.continuation.receipts.map((receipt: Row) => receipt.stage)).toEqual(['investigation', 'investigation', 'narration']);
    const [investigation, followUp, narration] = bodies;
    // Provider cache order: tools, then system, then messages through the transcript's cache marker.
    const prefix = (body: Row) => {
      const conversation: Row[] = anthropic ? body.messages : body.messages.slice(1);
      const marker = conversation.findIndex(message => JSON.stringify(message.content).includes('cache_control'));
      expect(marker).toBe(prepared.prompt.messages.length - 1);
      return JSON.stringify({ tools: sharedTools ? body.tools : undefined, system: anthropic ? body.system : body.messages[0], transcript: conversation.slice(0, marker + 1) });
    };
    if (sharedTools) {
      expect(prefix(narration)).toBe(prefix(investigation));
      expect(prefix(narration)).toBe(prefix(followUp));
      expect(narration.tools.length).toBeGreaterThan(0);
      // Only the tail differs: the investigation carries the GM instruction, the narration its observations.
      expect(narration.tool_choice).toEqual(anthropic ? { type: 'none' } : 'none');
      expect(JSON.stringify(investigation.messages.at(-1))).toContain(GM_INSTRUCTION_START);
    } else {
      // The original shape: a tool-free narration, and the GM instruction ending the investigation's system prompt.
      expect(narration).not.toHaveProperty('tools');
      expect(narration).not.toHaveProperty('tool_choice');
      expect(JSON.stringify(investigation.messages[0])).toContain(GM_INSTRUCTION_START);
      expect(JSON.stringify(investigation.messages.at(-1))).not.toContain(GM_INSTRUCTION_START);
    }
    expect(investigation).not.toHaveProperty('tool_choice');
    expect(JSON.stringify(narration)).not.toContain(GM_INSTRUCTION_START);
    expect(JSON.stringify(narration.messages.at(-1))).toContain('agent_tool_observations');
    for (const key of ['thinking', 'output_config', 'reasoning', 'session_id']) expect(narration[key]).toEqual(investigation[key]);
    const markers = JSON.stringify(narration).match(/"cache_control":\{[^}]*\}/g) ?? [];
    expect(markers).toEqual(Array(4).fill(`"cache_control":${JSON.stringify({ type: 'ephemeral', ...(ttl ? { ttl } : {}) })}`));
    expect(canonicalCommits).toBe(1);
  });
});

describe('GM tool argument repair', () => {
  // Shapes recorded from failed live runs (agent_runs continuation, 2026-10-24).
  const valid = (name: keyof typeof gmToolDefinitions, args: Record<string, unknown>) =>
    validateToolArguments({ ...gmToolDefinitions[name], label: name } as any, { type: 'toolCall', id: 'c', name, arguments: repairGmToolArguments(name, args) as any });
  it('unwraps a provider input wrapper', () => {
    expect(valid('search', { input: { query: 'Tyrion' } })).toEqual({ query: 'Tyrion' });
    expect(valid('read', { input: { args: { name: 'Tyrion Lannister' }, command: 'world.actor.brief' } })).toEqual({ command: 'world.actor.brief', args: { name: 'Tyrion Lannister' } });
  });
  it('maps source search shapes to kind:source', () => {
    expect(valid('search', { query: 'dragons', sourceKind: 'canonical' })).toMatchObject({ kind: 'source', sourceKind: 'canonical', query: 'dragons' });
    expect(valid('search', { kind: 'source', pattern: 'Three-Eyed Crow' })).toMatchObject({ kind: 'source', query: 'Three-Eyed Crow' });
    expect(valid('search', { query: 'Yhali', limit: 5 })).toEqual({ query: 'Yhali' });
  });
  it('moves flat read arguments under args', () => {
    expect(valid('read', { command: 'world.actor.brief', name: 'Mace Tyrell' })).toEqual({ command: 'world.actor.brief', args: { name: 'Mace Tyrell' } });
  });
  it('fits long askJev text into the schema at a word boundary', () => {
    const repaired = valid('askJev', { actorId: 'a297_char_gerold_dayne', purpose: 'immediate_response', question: `How does Ser Gerold answer? ${'He bleeds in the yard. '.repeat(20)}`,
      options: [{ id: 'Yield and Swear', description: `Accept the king's terms ${'in his own proud fashion '.repeat(10)}` }, { id: 'refuse', description: 'Spit defiance and demand death.' }] });
    expect(repaired.question.length).toBeLessThanOrEqual(300); expect(repaired.question.endsWith('…')).toBe(true);
    expect(repaired.options[0]).toMatchObject({ id: 'yield_and_swear' }); expect(repaired.options[0].description.length).toBeLessThanOrEqual(200);
  });
  it('leaves an unrepairable call invalid', () => {
    expect(() => valid('search', {})).toThrow();
  });
  it('keeps stale mounted source requests invalid instead of falling through to record search', () => {
    expect(repairGmToolArguments('search', { query: 'promise', mountId: 'old-mount' }))
      .toMatchObject({ kind: 'source', mountId: 'old-mount', query: 'promise' });
    expect(() => valid('search', { query: 'promise', mountId: 'old-mount' })).toThrow();
    expect(() => valid('search', { query: 'promise', sourceKind: 'mounted', mountId: 'old-mount' })).toThrow();
    expect(() => valid('search', { kind: 'mounts', query: 'promise' })).toThrow();
    expect(() => valid('list', { kind: 'source', sourceKind: 'mounts' })).toThrow();
    expect(() => valid('list', { kind: 'source', sourceKind: 'mounted', mountId: 'old-mount' })).toThrow();
    expect(() => valid('read', { kind: 'source', sourceRef: 'content:rule', mountId: 'old-mount' })).toThrow();
    expect(valid('search', { kind: 'source', sourceKind: 'content', query: 'promise' })).toMatchObject({ kind: 'source', sourceKind: 'content', query: 'promise' });
    expect(valid('list', { kind: 'source', sourceKind: 'canonical' })).toMatchObject({ kind: 'source', sourceKind: 'canonical' });
    for (const description of [gmToolDefinitions.read.description, gmToolDefinitions.list.description, gmToolDefinitions.search.description]) {
      expect(description).not.toMatch(/mount/i);
    }
  });
});

describe('GM reads of large results', () => {
  it('briefs campaign.status instead of returning the control surface', () => {
    const projection = { mode: 'control_surface',
      story: { title: 'Rise of The Tiger', currentTurn: 223, currentWorldTime: 'Day 9, Second Moon 297 AC', currentLocationId: 'loc', metadata: { campaignState: { facts: ['x'] }, plotBrain: 'P'.repeat(50_000) }, description: 'D'.repeat(60_000) },
      entries: Array.from({ length: 50 }, (_, i) => ({ id: `e${i}`, content: 'E'.repeat(20_000) })),
      arcs: [{ id: 'arc', number: 3, title: 'The Black Walls', summary: 'A'.repeat(800_000) }],
      chapters: [{ number: 31, title: 'One', sceneOutcome: 'O'.repeat(5_000) }, { number: 32, title: 'Two', sceneOutcome: 'Done.' }],
      threads: Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, status: 'open', description: 'T'.repeat(2_000) })),
      recentEvents: Array.from({ length: 20 }, (_, i) => ({ id: `ev${i}`, title: 'Turn resolved', body: 'B'.repeat(10_000) })),
      counts: { entries: 1318, arcs: 3 } };
    const brief = gmCampaignStatus(projection);
    expect(JSON.stringify(brief).length).toBeLessThan(20_000);
    expect(brief).toMatchObject({ title: 'Rise of The Tiger', currentTurn: 223, counts: { entries: 1318 }, latestArc: { number: 3, title: 'The Black Walls' } });
    expect(brief.openThreads).toHaveLength(10); expect(brief.latestChapters.map(chapter => chapter.number)).toEqual([31, 32]);
  });

  it('keeps results under the durable limit whole and cuts only past it', () => {
    const small = { items: ['a'.repeat(200_000)] };
    expect(boundedGmToolResult(small)).toBe(small);
    const huge = boundedGmToolResult({ items: ['a'.repeat(2_000_000)] });
    expect(huge).toMatchObject({ status: 'truncated' });
    expect(JSON.stringify(huge).length).toBeLessThan(70_000);
  });

  it('shows the model compact search hits and record reads without turn diagnostics', () => {
    const transcriptRow = (i: number) => ({ id: `narration_${i}`, type: 'narration', content: `Belaerys rides north ${i}. ${'N'.repeat(3_000)}`,
      content_search_vector: "'belaerys':1 ".repeat(800), metadata: { contextReceipt: { items: 'C'.repeat(29_000) }, gmTurnReceipt: 'G'.repeat(2_400), actionType: 'say' } });
    const search = { storyId: 'game', query: 'Belaerys', warnings: [], results: [
      { score: 1, title: 'Turn 12', source: 'keyword', recordId: 'narration_1', recordType: 'transcript', record: transcriptRow(1) },
      { score: 0.8, title: 'The Black Walls', source: 'keyword', recordId: 'arc_1', recordType: 'arcs',
        record: { id: 'arc_1', title: 'The Black Walls', summary: 'Belaerys took the walls.', metadata: { characterArcs: 'A'.repeat(750_000) } } }] };
    const hits = gmToolResultForModel({ tool: 'search', callId: 's', args: { query: 'Belaerys' } } as never, search);
    expect(hits.length).toBeLessThan(8_000);
    expect(JSON.parse(hits).results.map((hit: { recordId: string }) => hit.recordId)).toEqual(['narration_1', 'arc_1']);
    expect(hits).toContain('Belaerys took the walls.');

    const record = gmToolResultForModel({ tool: 'recall', callId: 'r', args: { command: 'world.record.get', args: { type: 'transcript', recordId: 'narration_1' } } } as never, { type: 'transcript', record: transcriptRow(1) });
    expect(record).toContain('Belaerys rides north 1.');
    expect(record).toContain('"actionType":"say"');
    expect(record).not.toMatch(/content_search_vector|contextReceipt|gmTurnReceipt/);

    const around = gmToolResultForModel({ tool: 'recall', callId: 'a', args: { command: 'campaign.entriesAround', args: { position: 10, radius: 20 } } } as never,
      { storyId: 'game', position: 10, entries: Array.from({ length: 41 }, (_, i) => transcriptRow(i)) });
    expect(JSON.parse(around)).toMatchObject({ status: 'truncated' });
    expect(around.length).toBeLessThan(40_000);

    const memory = { storyId: 'game', packet: 'P', nodes: [], renderedItems: [], trace: 'T'.repeat(100_000) };
    expect(gmToolResultForModel({ tool: 'recall', callId: 'm', args: { command: 'memory.retrieve', args: {} } } as never, memory)).toBe(JSON.stringify(memory));
  });

  it('completes a turn whose GM reads campaign.status on a very large story', async () => {
    const projection = { story: { title: 'Big', currentTurn: 1, metadata: {} }, arcs: [{ id: 'arc', number: 1, title: 'Arc', summary: 'A'.repeat(3_000_000) }], counts: {} };
    mocks.command.mockImplementation(async () => ({ status: 'succeeded', result: projection }));
    scripted(response('', [call('status-call', 'read', { command: 'campaign.status', args: {} })]), response('Ready.'), response('The court waits.'));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.command.mock.calls[0][0]).toMatchObject({ command: 'campaign.status', args: { entryLimit: 1, entityLimit: 0 } });
    expect(JSON.stringify(tools.find(t => t.call_id === 'status-call')!.result).length).toBeLessThan(20_000);
  });
});

describe('GM-led turns', () => {
  const passage = '[ 09:50 | Day 3 | The Long Bridge ]\nKeeper Odo lifts the bar and waves them through. "A promise is a promise," he says, though his eyes stay on the river and the grey sails gathering there. Behind them the toll-bell rings twice, and a boy runs for the garrison with word that the bridge has opened to strangers.';
  const actionCheck = { skill: 'Stealth', difficulty: 'hard', attempt: 'cross the bridge unseen', tier: 'success',
    odds: { success: 0.85, success_cost: 0.05, failure: 0.05, failure_complication: 0.05 }, confidence: 0.95, model: 'typesafe/jev-1.13' } as const;
  const withUpdate = (update: Row) => `${passage}\n\n<update_world>\n${JSON.stringify(update)}\n</update_world>`;
  const seen: Row = {};
  const chunks: string[] = [];
  const npc = '[[npc:1]]';
  const introduction = `[ 09:50 | Day 3 | The Long Bridge ]\n"${npc}," says the Ghiscari envoy as she lowers her hood. "The river guild sent me."`;
  const npcUpdate = { name: npc, description: 'A Ghiscari envoy from the river guild.', present: true, npc_name: { culture: 'ghiscari', surname: 'zo Khar-Ghet' } };
  const npcReply = (narration: string, update: Row) => `${narration}\n<update_world>\n${JSON.stringify(update)}\n</update_world>`;
  beforeEach(async () => {
    expect(shippedAgentSettings.gmLed).toBe(true);
    mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings }, sources: {} }));
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, gmBrief: { currentTurn: 0, dueEvents: [{ id: 'event_sails', title: 'Grey sails reach the bridge', body: 'The fleet arrives.' }] } });
    for (const key of Object.keys(seen)) delete seen[key];
    chunks.length = 0;
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      // Whatever prompt the turn builds, a GM-led run hands back the passage it already wrote.
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '',
        prompt: 'the turn\'s own narration prompt', onTextDelta: (chunk: string) => { chunks.push(chunk); } });
      Object.assign(seen, { options, generated });
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
  });

  describe('frozen scene evidence on a live Pi tool loop', () => {
    const decisionModel = 'typesafe/jev-1.13';
    const asked = { ...turn, playerText: 'Odo, will you open the bridge?' };
    const advice = { actorId: 'keeper', question: 'How does Odo respond?', purpose: 'immediate_response',
      options: [{ id: 'accept', description: 'Accept the offer.' }, { id: 'refuse', description: 'Refuse the offer.' }] };
    const paused = async () => {
      scripted(response('', [call('roll', 'askPlayerToRoll', {reason:'Test the crossing.', diceExpression:'1d1+2'})]));
      const pending = await startAgentRun({turn:asked}, 'game');
      expect(pending.status, String(pending.error)).toBe('awaiting_input');
      expect(run?.continuation.sceneRevision).toBe(33);
      return { runId:pending.id, storyId:'game', interactionId: interactions[0].id, expectedRevision:1, response:{roll:true} };
    };
    beforeEach(async () => {
      vi.stubEnv('MYTHENGINE_SCENE_EVIDENCE', '1');
      mocks.settings.mockResolvedValue({ effective: { ...shippedAgentSettings, gmInvestigation: true }, sources: {} });
      mocks.resolveService.mockResolvedValue({ profile, generation: {model:decisionModel},
        setting:{metadata:{floorMode:'off'}}, provenance:{enabled:true, limits:{maxRequests:4}} });
      const prepared = await mocks.prepare();
      const keeper = { id:'keeper', name:'Odo', storyId:'game', serverVersion:20, type:'character', visibility:'player_known',
        status:'active', description:'BIO_CANARY', state:{rank:'Keeper', knownFacts:['FACT_CANARY'], goals:['GOAL_CANARY']}, metadata:{} };
      const queen = { ...keeper, id:'queen', name:'Asha', state:{ rank:'Queen', currentPlan:'PLAN_CANARY' } };
      const remote = { ...keeper, id:'remote', name:'Nerin', state:{ rank:'Mason', currentGoal:'REMOTE_CANARY' } };
      const sealed = { ...remote, id:'secret', name:'SEALED_CANARY', metadata:{sealed:true} };
      const sceneEvidence = { focus:{ storyId:'game', position:15, revision:33, playerId:'player', addressed:['keeper'],
        locationId:'bridge', povId:null, tentative:[], topics:['bridge'], open:[], ambiguous:0 },
        cards:[{id:'keeper',reason:'addressed',text:'Only Odo · addressed\nKeeper of the bridge. Wants a fair offer.',paths:[],excluded:{}},
          {id:'queen',reason:'current exchange',text:'Only Asha · current exchange\nASHAS_PRIVATE_NOTE',paths:[],excluded:{}}] };
      Object.assign(prepared.ctxWithTimeline, {sceneEvidence, entities:[keeper,queen], beliefs:[{believerEntityId:'keeper',belief:'BELIEF_CANARY'}]});
      prepared.ctxWithTimeline.story.serverVersion = storyRevision;
      prepared.sceneRegistry = {entities:[keeper,queen,remote,sealed]};
      prepared.sceneRecallClaims = {access:sceneAccessKey(sceneEvidence.focus),storyId:'game',revision:33,position:15,actorId:'keeper',claims:[
        {id:'message',entryId:'turn_8',text:'The guild promised a lantern at dusk.'},
        {id:'other',entryId:'turn_9',text:'Unrelated evidence.'},
      ]};
      prepared.narrativePrompt = asked.playerText;
      mocks.prepare.mockResolvedValue(prepared);
      mocks.prepare.mockClear();
    });
    afterEach(() => vi.unstubAllEnvs());

    it('finishes an ordinary turn in one request, with no mandatory decision and no unscoped schemas', async () => {
      scripted(response(withUpdate({})));
      const completed = await startAgentRun({turn:asked}, 'game');
      expect(completed.status, String(completed.error)).toBe('completed');
      expect(mocks.provider).toHaveBeenCalledTimes(1);
      expect(chooseJevOption).not.toHaveBeenCalled();
      const request = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
      expect(request.tools?.map(t => t.name).sort()).toEqual(['askJev','askPlayerToRoll','gmRollDice','read','recall','search']);
      expect(JSON.stringify(request.tools)).not.toMatch(/sourceRef|campaign\.entriesAround|bash|fileName|includeSecret/);
      expect(request.system).toMatch(/materially uncertain named NPC choice/);
      expect(seen.options.expectedSceneRevision).toBe(33);
      const receipt = run!.continuation.receipts[0];
      expect(receipt).toMatchObject({redacted:true, inputTokens:100, requestBytes:expect.any(Number), requestHash:expect.any(String)});
      expect(receipt).not.toHaveProperty('serializedBody');
    });

    it('finds an omitted public record, verifies it, and never sends state, private records or hidden rankings to the provider', async () => {
      scripted(response('', [call('find', 'search', {query:'Mason'})]),
        response('', [call('verify','recall',{command:'world.record.get',args:{recordType:'entity',recordId:'remote'}}),
          call('actor','read',{command:'world.actor.brief',args:{actorId:'keeper'}})]), response(withUpdate({})));
      const result = await startAgentRun({turn:asked}, 'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(mocks.provider).toHaveBeenCalledTimes(3);
      expect(mocks.prepare).toHaveBeenCalledTimes(1);
      expect(mocks.command).not.toHaveBeenCalled();
      expect(mocks.sources).not.toHaveBeenCalled();
      expect(tools[0].result).toMatchObject({resultCount:1, results:[{recordId:'remote',title:'Nerin'}]});
      expect(tools[1].result).toMatchObject({scope:'GM only',record:{id:'remote',revision:20,role:'Mason'}});
      expect(tools[2].result).toMatchObject({record:{id:'keeper',role:'Keeper'}});
      const sent = JSON.stringify(mocks.provider.mock.calls[2][0].messages);
      expect(sent).toContain('Nerin');
      expect(sent).not.toMatch(/CANARY|PRIVATE_NOTE|secret/);
    });

    it('uses verified source spans for historical gaps without reaching a raw recall packet', async () => {
      scripted(response('',[call('history','recall',{command:'memory.retrieve',args:{query:'lantern'}})]),
        response('',[call('verify','recall',{command:'world.record.get',args:{recordType:'claim',recordId:'message'}})]),
        response(withUpdate({})));
      const result = await startAgentRun({turn:asked},'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(mocks.command).not.toHaveBeenCalled();
      expect(tools[0].result).toMatchObject({actorId:'keeper',results:[{recordId:'message',recordType:'claim'}]});
      expect(tools[1].result).toMatchObject({actorId:'keeper',record:{entryId:'turn_8',text:'The guild promised a lantern at dusk.'}});
      expect(JSON.stringify(mocks.provider.mock.calls[2][0].messages)).not.toMatch(/turn_9|Unrelated|CANARY|PRIVATE_NOTE/);
    });

    it('maintains personal POV scope through the final narration pass, with no unrestricted command or raw source IDs', async () => {
      const request = {...turn,playerText:'/pov Odo: remember the lantern'};
      const prepared = await mocks.prepare();
      prepared.prompt.continuity = {};
      prepared.narrativePrompt = request.playerText;
      Object.assign(prepared.ctxWithTimeline, {scenePov:{character:'Odo',direction:'remember the lantern'},sceneActorId:'keeper',sceneLocationId:'bridge'});
      prepared.ctxWithTimeline.sceneEvidence.focus.povId = 'keeper';
      prepared.ctxWithTimeline.sceneEvidence.focus.cutaway = true;
      prepared.sceneRecallClaims.access = sceneAccessKey(prepared.ctxWithTimeline.sceneEvidence.focus);
      const passage = 'The memory comes back to him at dusk.';
      scripted(response('',[call('mem','recall',{command:'memory.retrieve',args:{query:'lantern'}})]),
        response(passage),response(passage));
      const result = await startAgentRun({turn:request},'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(mocks.command).not.toHaveBeenCalled();
      expect(tools[0].result).toEqual({packet:'The guild promised a lantern at dusk.'});
      expect(seen.options.agentRunObservations).toBe('The guild promised a lantern at dusk.');
      expect(JSON.stringify(mocks.provider.mock.calls)).not.toMatch(/turn_8|turn_9|Unrelated|CANARY|PRIVATE_NOTE|askJev/);
    });

    it('routes one actor-specific immediate response, reuses equivalent calls, and reuses the same result in the specialist stage', async () => {
      vi.mocked(chooseJevOption).mockResolvedValueOnce({optionId:'action_1',model:decisionModel,memoryId:null,sourceIds:['keeper'],confidence:0.9,usage:{}});
      scripted(response('',[call('first','askJev',advice)]),response('',[call('repeat','askJev',advice)]),response(withUpdate({})));
      const result = await startAgentRun({turn:asked}, 'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(chooseJevOption).toHaveBeenCalledTimes(1);
      const wire = vi.mocked(chooseJevOption).mock.calls[0][0];
      expect(JSON.stringify(wire.evidence)).toContain('Keeper of the bridge');
      expect(JSON.stringify(wire)).not.toMatch(/CANARY|PRIVATE_NOTE|Asha/);
      expect(wire.options.map(o => o.id)).toEqual(['action_1','action_2','hold']);
      expect(tools[0].result).toMatchObject({status:'proposed',optionId:'accept',networkAttempted:true,advisory:true});
      expect(tools[1].result).toMatchObject({status:'proposed',reusedFromCallId:'first',networkAttempted:false});
      const final = await decideNarrationSpecialists({request:run!.request,prepared:await mocks.prepare(),
        options:seen.options as Parameters<typeof decideNarrationSpecialists>[0]['options'],prior:seen.options.narrationSpecialists});
      expect(final.actorDecisions).toMatchObject([{actorId:'keeper', immediateAction:'Accept the offer.',
        decision:{requestCount:0,transport:'reused',applied:false}}]);
      expect(chooseJevOption).toHaveBeenCalledTimes(1);
    });

    it('declines a non-focal actor and a foreign fact in an option without sending either decision', async () => {
      scripted(response('', [call('foreign','askJev',{...advice,actorId:'remote'}),
        call('gossip','askJev',{...advice,options:[{id:'tell',description:'Reveal the queens hidden message.'},advice.options[1]]})]),
        response(withUpdate({})));
      const result = await startAgentRun({turn:asked}, 'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(chooseJevOption).not.toHaveBeenCalled();
      expect(tools.map(row => row.result.status)).toEqual(['insufficient_evidence','insufficient_evidence']);
      expect(seen.options.agentJevDecisions.every((d: Row) => !d.networkAttempted)).toBe(true);
    });

    it('uses only shared cues for both scene-floor requests, never private cards, belief options or cross-actor goals', async () => {
      mocks.resolveService.mockResolvedValue({ profile, generation:{model:decisionModel}, setting:{metadata:{actionCheck:'off'}},
        provenance:{enabled:true,limits:{maxRequests:4}} });
      const undecided = {json:{model:decisionModel,answers:{}},durationMs:10};
      vi.mocked(requestSceneFloorDecision).mockResolvedValueOnce(undecided).mockResolvedValueOnce(undecided);
      scripted(response(withUpdate({})));
      const result = await startAgentRun({turn:asked}, 'game');
      expect(result.status, String(result.error)).toBe('completed');
      expect(requestSceneFloorDecision).toHaveBeenCalledTimes(2);
      for (const [request] of vi.mocked(requestSceneFloorDecision).mock.calls) {
        expect(JSON.stringify(request.state)).toMatch(/Odo.*Keeper.*Asha.*Queen/);
        expect(JSON.stringify(request)).not.toMatch(/CANARY|PRIVATE_NOTE|they comply|Nerin/);
      }
      expect(mocks.provider).toHaveBeenCalledTimes(1);
    });

    it('rejects a revision change before rolling, preparing, dispatching or committing', async () => {
      const answer = await paused();
      storyRevision++;
      await expect(respondAgentRun(answer)).rejects.toThrow('Story revision changed');
      expect(interactions[0].status).toBe('pending');
      expect(mocks.prepare).toHaveBeenCalledTimes(1);
      expect(mocks.provider).toHaveBeenCalledTimes(1);
      expect(mocks.process).not.toHaveBeenCalled();
    });

    it('keeps a valid roll and the frozen revision across resume and a repeated completion', async () => {
      const answer = await paused();
      scripted(response(withUpdate({})));
      const completed = await respondAgentRun(answer);
      expect(completed.status, String(completed.error)).toBe('completed');
      expect(seen.options).toMatchObject({expectedSceneRevision:33,settledPlayerCheck:{source:'player_roll'}});
      expect((await respondAgentRun(answer)).status).toBe('completed');
      expect(mocks.provider).toHaveBeenCalledTimes(2);
      expect(canonicalCommits).toBe(1);
    });

    it('rejects a change during the final generation before processTurn can mutate anything', async () => {
      mocks.provider.mockImplementationOnce(async (options:ServerGenerationOptions) => {
        await options.onBeforeRequest?.({body:{},serializedBody:'{}',inputTokens:10,reservedOutputTokens:1024,contextWindowTokens:128000});
        storyRevision++;
        return response(withUpdate({}));
      });
      const result = await startAgentRun({turn:asked}, 'game');
      expect(result.status).toBe('failed');
      expect(result.error).toContain('Story revision changed');
      expect(mocks.process).not.toHaveBeenCalled();
      expect(canonicalCommits).toBe(0);
    });
  });

  it.each([false, true].flatMap(gmLed => [false, true].flatMap(compact =>
    [false, true].map(known => ({ gmLed, compact, known })))))('isolates cutaway calls and messages ($gmLed, $compact, $known)', async ({ gmLed, compact, known }) => {
    mocks.settings.mockResolvedValue({ effective: { ...shippedAgentSettings, gmLed, gmInvestigation: true }, sources: {} });
    const request = { ...turn, playerText: `/pov ${known ? 'Mara' : 'Unknown'}: travel before dawn`,
      clientContext: { locationId: 'bridge', sceneEntityIds: ['pc_primary'], presentNpcIds: ['pc_primary'] } };
    const ctx = coast();
    ctx.scenePov = { character: known ? 'Mara' : 'Unknown', direction: 'travel before dawn' };
    ctx.sceneActorId = known ? 'mara' : undefined;
    ctx.sceneLocationId = known ? 'quay' : null;
    const packet = buildTurnPrompt(ctx, recall(request.playerText), 'turn', {
      playerAction: request.playerText, continuityTarget: compact ? 8000 : undefined,
    });
    const prepared = await mocks.prepare();
    Object.assign(prepared, { ctxWithTimeline: ctx, prompt: packet, narrativePrompt: request.playerText,
      narrativeSystem: `${packet.system}\n${packet.stableContext}`, narrativeSystemDynamic: packet.dynamicPrompt });
    mocks.command.mockResolvedValue({ status: 'succeeded', result: { packet: 'PERSONAL_QUAY_MEMORY', private: 'RAW_PRIVATE_ROW' } });
    const personal = known && compact;
    const passage = 'A lantern flickers in the predawn dark.';
    scripted(...(personal ? [response('', [call('personal', 'recall', { command: 'memory.retrieve',
      args: { query: 'the road' } })])] : []),
    response(passage), ...(personal ? [response(passage)] : []));
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const result = await options.generateNarration(narrationGenerationOptions(prepared, {
        systemDynamic: prepared.narrativeSystemDynamic,
        prompt: narrationPrompt(prepared.narrativePrompt, renderNarrationSpecialistContext(options.narrationSpecialists, options.agentRunObservations)),
      }));
      return { narration: result.text, serverVersion: 1 };
    });
    const completed = await startAgentRun({ turn: request }, 'game');
    expect(mocks.command.mock.calls.map(([input]) => input.command)).toEqual(personal ? ['memory.retrieve'] : []);
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    if (personal) expect(mocks.command.mock.calls[0][0].args).toEqual({ query: 'the road', tokenBudget: 700,
      anchor: 'actor', actorEntityId: 'mara', locationId: 'quay', sceneEntityIds: ['mara'], presentNpcIds: ['mara'],
      includeSecret: false, includeSemantic: false });
    const requests = mocks.provider.mock.calls.map(([options]) => options as ServerGenerationOptions);
    expect(requests[0].tools?.map(tool => tool.name) ?? []).toEqual(personal ? ['recall'] : []);
    const sent = JSON.stringify(requests.map(options => [options.system, options.systemDynamic, options.messages]));
    expect(sent).toContain(`Requested POV character: ${ctx.scenePov.character}.`);
    expect(sent).not.toMatch(/world\.scene\.check|pc_primary|RAW_PRIVATE_ROW|askPlayerToRoll|gmRollDice|askJev|\{\{check:/i);
    if (personal) {
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('PERSONAL_QUAY_MEMORY');
      expect(requests.at(-1)?.toolChoice).toBe('none');
    }
    expect(interactions).toEqual([]);
  });

  it.each(['parallel', 'decided', 'ordinary'] as const)('serializes the Classic GM-led request in %s mode', async mode => {
    const parallel = mode === 'parallel';
    const prepared = await mocks.prepare();
    const request = parallel ? { ...turn, playerText: '/pov Keeper Odo: Watch the river.' } : turn;
    const ctx = { ...coast(), chapters: [], arcs: [], sagas: [], recentEntries: [] };
    ctx.story.headerPrompt = 'Authored fixture: Keep Odo terse.';
    const packet = buildTurnPrompt(ctx, recall('river evidence'), 'turn', { playerAction: request.playerText });
    Object.assign(prepared, { prompt: packet, narrativePrompt: request.playerText,
      narrativeSystem: `${packet.system}\n\n<context_data>\n${packet.stableContext}\n</context_data>`,
      narrativeSystemDynamic: packet.dynamicPrompt, narrativeSystemCacheBoundaries: [packet.system.length] });
    mocks.resolveService.mockResolvedValue({ profile, setting: { metadata: { gmLedReactions: 'off' } },
      generation: { model: 'typesafe/jev-1.13' }, provenance: { enabled: true } });
    if (mode === 'decided') {
      const actual = await vi.importActual<typeof import('$lib/server/turn/orchestrator')>('$lib/server/turn/orchestrator');
      vi.mocked(decideNarrationSpecialists).mockImplementationOnce(async args => ({ ...await actual.decideNarrationSpecialists(args), actionCheck }));
    }
    const actual = await vi.importActual<typeof import('$lib/server/turn/provider')>('$lib/server/turn/provider');
    mocks.provider.mockImplementation(actual.generateServerTextWithMetrics);
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ choices: [{
      message: { content: parallel ? passage : withUpdate({}) }, finish_reason: 'stop',
    }] }));
    vi.stubEnv('MTHERIOS_NARRATOR_CHANGES', '1');
    vi.stubGlobal('fetch', fetcher);
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      const prompt = parallel ? narrationPrompt(prepared.narrativePrompt, renderNarrationSpecialistContext(options.narrationSpecialists)) : prepared.narrativePrompt;
      const result = await options.generateNarration(narrationGenerationOptions(prepared, { systemDynamic: prepared.narrativeSystemDynamic, prompt }));
      return { narration: result.text, serverVersion: 1 };
    });
    try {
      const completed = await startAgentRun({ turn: request }, 'game');
      expect(completed.status, String(completed.error)).toBe('completed');
      expect(completed.result).toMatchObject({ turn: { narration: passage } });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(fetcher.mock.calls[0][1].body));
      const messages = JSON.stringify(body.messages);
      expect(messages).toContain('Authored fixture: Keep Odo terse.');
      if (parallel) {
        expect(messages).toContain('Write the scene as prose');
        expect(messages).toContain('<state_changes>');
        expect(messages).toContain('Requested POV character: Keeper Odo.');
        expect(messages).not.toMatch(/update_world|gmRollDice|askPlayerToRoll|askJev|askUserQuestion|Ask JEV|enabled tools|\{\{check/i);
        expect(body.tools).toBeUndefined();
        expect(mocks.process.mock.calls[0][1].gmLed).not.toBe(true);
      } else {
        expect(messages).toContain('<update_world>');
        expect(messages).not.toContain('<state_changes>');
        expect(messages).not.toContain('No other model');
        expect(body.tools.map((tool: Row) => tool.function.name)).toContain('gmRollDice');
        if (mode === 'decided') {
          expect(messages).toContain("The player character's own attempt is settled");
          expect(messages).not.toMatch(/\{\{check:|askPlayerToRoll|Ask JEV/);
          expect(body.tools.map((tool: Row) => tool.function.name)).not.toContain('askPlayerToRoll');
        } else {
          expect(messages).toContain('{{check:');
          expect(body.tools.map((tool: Row) => tool.function.name)).toContain('askPlayerToRoll');
        }
        expect(mocks.process.mock.calls[0][1].gmLed).toBe(true);
      }
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it.each(['Classic', 'Compact'].flatMap(style => (['routine', 'timeout', 'disabled'] as const).map(route => ({ style, route }))))(
    '$style first-request check routing: $route', async ({ style, route }) => {
      const request = { ...turn, playerText: 'I open my notebook.' };
      const ctx = { ...coast(), chapters: [], arcs: [], sagas: [], recentEntries: [] };
      const packet = buildTurnPrompt(ctx, recall(request.playerText), 'turn', {
        playerAction: request.playerText, continuityTarget: style === 'Compact' ? 8000 : undefined,
      });
      expect(Boolean(packet.continuity)).toBe(style === 'Compact');
      const prepared = await mocks.prepare();
      Object.assign(prepared, { ctxWithTimeline: ctx, prompt: packet, narrativePrompt: request.playerText,
        narrativeSystem: `${packet.system}\n${packet.stableContext}`, narrativeSystemDynamic: packet.dynamicPrompt,
        narrativeSystemCacheBoundaries: [packet.system.length] });
      mocks.resolveService.mockResolvedValue({ profile, setting: { metadata: { gmLedReactions: 'off',
        ...(route === 'disabled' ? { actionCheck: 'off' } : {}) } },
        generation: { model: 'typesafe/jev-1.13' }, provenance: { enabled: true } });
      const decisions = vi.mocked(requestSceneFloorDecision);
      // Inject the budget sentinel here; sceneFloor.test.ts drives the actual timer.
      if (route !== 'disabled') decisions.mockResolvedValueOnce((route === 'timeout' ? null : { durationMs: 10,
        json: { model: 'typesafe/jev-1.13', answers: { action_risk: { type: 'choice', choice: 'routine', confidence: 0.95,
          probabilities: { routine: 0.95, uncertain: 0.05 } } } } }) as Awaited<ReturnType<typeof requestSceneFloorDecision>>);
      const { generateServerTextWithMetrics } = await vi.importActual<typeof import('$lib/server/turn/provider')>('$lib/server/turn/provider');
      mocks.provider.mockImplementationOnce(generateServerTextWithMetrics);
      const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ choices: [{
        message: { content: withUpdate({}) }, finish_reason: 'stop',
      }] }));
      vi.stubGlobal('fetch', fetcher);
      try {
        const completed = await startAgentRun({ turn: request }, 'game');
        expect(completed.status, String(completed.error)).toBe('completed');
        expect(completed.result).toMatchObject({ turn: { narration: passage } });
        expect(decisions).toHaveBeenCalledTimes(route === 'disabled' ? 0 : 1);
        if (route !== 'disabled') expect(decisions.mock.calls[0][0].questions).toHaveProperty('action_risk');
        expect(mocks.provider).toHaveBeenCalledTimes(1);
        expect(fetcher).toHaveBeenCalledTimes(1);
        const body = JSON.parse(String(fetcher.mock.calls[0][1].body));
        const messages = JSON.stringify(body.messages);
        const tools = body.tools.map((tool: Row) => tool.function.name);
        expect(tools).toContain('gmRollDice');
        expect(messages).toContain('gmRollDice for the world and its people');
        if (route === 'disabled') {
          expect(tools).toContain('askPlayerToRoll');
          expect(messages).toContain('askPlayerToRoll for the player character');
          expect(messages).not.toContain('<action_check>');
        } else {
          expect.soft(tools).not.toContain('askPlayerToRoll');
          expect.soft(messages).not.toMatch(/askPlayerToRoll|\{\{(?:check|roll):|uncertain ones roll/);
          expect.soft(messages).toContain('<action_check>');
          expect.soft(messages).not.toContain('Odds were');
          if (route === 'routine') {
            expect.soft(messages).toContain("Decisions assessed the player's attempt as routine.");
            expect.soft(messages).toContain('Do not roll for it');
          } else {
            expect.soft(messages).toContain('Judge the attempt yourself');
            expect.soft(messages).toMatch(/truly in doubt.*gmRollDice/);
            expect.soft(messages).not.toMatch(/attempt is (?:settled|routine)|With none|Do not roll for it/);
          }
        }
      } finally { vi.unstubAllGlobals(); }
    });

  it.each([200, 400])('keeps secret guidance out of Pi receipts and accounting (HTTP %i)', async status => {
    const leaks = await import('$lib/server/turn/secretLeaks');
    const { secretNoteDigest } = await import('$lib/server/turn/secretWire');
    const { generateServerTextWithMetrics } = await vi.importActual<typeof import('$lib/server/turn/provider')>('$lib/server/turn/provider');
    const marker = 'Secret synthetic proof for Pi.';
    const load = vi.spyOn(leaks, 'loadLeakableSecrets').mockResolvedValue([{ id: 'f', title: 'Proof', statement: marker,
      status: 'active', visibility: 'secret', metadata: { secret: { leak: { conditions: [{ kind: 'location', locationId: 'bridge' }] } } } } as never]);
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => status === 400 ? new Response(`Invalid: ${marker}`, { status })
      : Response.json({ choices: [{ message: { content: withUpdate({}) }, finish_reason: 'stop' }] }));
    vi.stubGlobal('fetch', fetcher);
    mocks.provider.mockImplementationOnce(generateServerTextWithMetrics);
    try {
      const completed = await startAgentRun({ turn }, 'game');
      expect(completed.status, String(completed.error)).toBe(status === 400 ? 'failed' : 'completed');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(String(fetcher.mock.calls[0][1].body)).toContain(marker);
      if (status === 200) expect(seen.generated.secretNoteHash).toBe(secretNoteDigest(seen.options.narrationSpecialists.secretSurfacingNote));
      else expect(mocks.logs).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }), expect.anything());
      expect(JSON.stringify([run?.continuation.receipts, events, mocks.logs.mock.calls, completed.error])).not.toContain(marker);
    } finally { load.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('takes the passage and its update from one reply: one request, no helper pass, no narration request', async () => {
    scripted(response(withUpdate({ time_delta: '10 minutes', characters: [{ name: 'Keeper Odo', present: true, developments: ['Odo chose the strangers over his orders.'] }],
      dueEventFeedback: [{ id: 'event_sails', outcome: 'signal', evidenceSpan: 'the grey sails gathering there' }] })));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    const sent = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    // Investigation is off by default, so the lore book's lookups are not offered: only the dice.
    expect((sent.tools ?? []).map(tool => tool.name).sort()).toEqual(['askPlayerToRoll', 'gmRollDice']);
    expect(String(sent.system)).not.toContain('Look something up');
    expect(sent.maxTokens).toBe(1024 + 2000);
    expect(String(sent.system)).toContain('Narrate the scene and record its changes');
    const asked = String(sent.messages?.at(-1)?.content);
    expect(asked).toContain('"id":"event_sails"');
    expect(asked.endsWith('Do not stop after the passage.')).toBe(true);
    expect(asked).not.toMatch(/Return only GM narration prose|Do not include JSON/);
    expect(asked).not.toContain('<state_changes>');
    expect(run?.continuation.narrationSpecialists).toMatchObject({ floor: null, actorDecisions: [] });
    expect(seen.options.gmLed).toBe(true);
    // No summary of the turn is asked for; the records are the update.
    expect(String(sent.system)).toContain('When nothing lasting changed, the block is just {}.');
    expect(seen.options.gmWorldUpdate).toMatchObject({ summaries: [], warnings: [], dueEventFeedback: [{ id: 'event_sails', outcome: 'signal' }] });
    expect(seen.options.gmWorldUpdate.update).toMatchObject({ time_delta: '10 minutes', characters: [{ name: 'Keeper Odo', present: true, developments: ['Odo chose the strangers over his orders.'] }] });
    expect(seen.generated.accounting).toMatchObject({ kind: 'reuse', sourceOperation: 'turn.pi.investigation' });
    // The player reads the passage; the block never reaches the story.
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    expect(npcNameLookups).toBe(0);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(1);
  });

  it('names new NPCs once in the same request and sends the same name to narration and canon', async () => {
    const second = { ...npcUpdate, name: '[[npc:2]]', description: 'The envoy’s Ghiscari interpreter.' };
    const scene = `${introduction} [[npc:2]], her interpreter, hands Odo a sealed letter.`;
    const quote = `"${npc}," says the Ghiscari envoy as she lowers her hood.`;
    scripted(response(npcReply(scene, { update: { characters: [{ ...npcUpdate, creation_evidence: quote }, second],
      relationships: [{ sourceName: npc, targetName: second.name, type: 'allied-with', label: 'Envoy and interpreter', strength: 60 }] } })));

    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(npcNameLookups).toBe(1);
    expect(generateLocalNpcName).toHaveBeenCalledTimes(2);
    const [first, interpreter] = seen.options.gmWorldUpdate.update.characters;
    expect(seen.options.gmWorldUpdate.locallyNamedCharacters).toEqual([first.name, interpreter.name]);
    expect(first.name).toMatch(/ zo Khar-Ghet$/);
    expect(interpreter.name).toMatch(/ zo Khar-Ghet$/);
    expect(first.name).not.toBe(interpreter.name);
    const final = scene.replaceAll(npc, first.name).replaceAll(second.name, interpreter.name);
    expect(first.creation_evidence).toBe(quote.replaceAll(npc, first.name));
    expect(seen.options.gmWorldUpdate.update.relationships[0]).toMatchObject({ sourceName: first.name, targetName: interpreter.name });
    expect(seen.options.gmWorldUpdate.warnings).toEqual([]);
    expect(chunks).toEqual([final]);
    expect(completed.result).toMatchObject({ turn: { narration: final } });
    expect(run?.continuation.gmLedOutput).toMatchObject({ narration: final });
  });

  it('keeps an explicit NPC name and skips local generation on a named introduction', async () => {
    const supplied = 'Merash zo Merag';
    const action = { ...turn, playerText: `I ask the envoy ${supplied} to join us.` };
    const scene = introduction.replace(npc, supplied);
    scripted(response(npcReply(scene, { characters: [{ ...npcUpdate, name: supplied }] })));
    const completed = await startAgentRun({ turn: action }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(seen.options.gmWorldUpdate.update.characters[0].name).toBe(supplied);
    expect(chunks).toEqual([scene]);
    expect(npcNameLookups).toBe(0);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
  });

  it('keeps a returning Summer Islander and names a new YiTish visitor in Volantis', async () => {
    const established = { type: 'character', name: 'Maelo', aliases: ['Reef Whistler'] };
    npcNamesInCanon = [established];
    const scene = `[ 09:50 | Day 3 | Volantis ]\nMaelo, whom you knew as Reef Whistler, is working as a dock broker now. He introduces ${npc}, a visitor from Yi Ti, and makes room for you both.`;
    scripted(response(npcReply(scene, { characters: [
      { name: established.name, entityId: 'summer_islander', currentAction: 'Brokering dock berths' },
      { name: npc, description: 'A visitor from Yi Ti.', npc_name: { culture: 'Yi Ti' } },
    ] })));

    const completed = await startAgentRun({ turn: { ...turn, playerText: 'I ask Reef Whistler to introduce his visitor.' } }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(generateLocalNpcName).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ culture: 'Yi Ti' }));
    const [returning, visitor] = seen.options.gmWorldUpdate.update.characters;
    expect(returning.name).toBe(established.name);
    expect(visitor.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(chunks).toEqual([scene.replace(npc, visitor.name)]);
  });

  it('leaves an unknown-origin contact without an assigned name or family', async () => {
    const scene = '[ 09:50 | Day 3 | Volantis ]\nA hooded courier waits by the stairs and passes you a sealed note.';
    scripted(response(npcReply(scene, {})));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(chunks).toEqual([scene]);
    expect(seen.options.gmWorldUpdate.update.characters).toEqual([]);
    expect(mocks.provider.mock.calls[0][0].system).toContain('Never infer their culture, lineage or house from the scene location.');
    expect(npcNameLookups).toBe(0);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
  });

  it('offers name tokens only to a story set in ASOIAF', async () => {
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, ctxWithTimeline: { ...prepared.ctxWithTimeline, story: { ...prepared.ctxWithTimeline.story, genre: 'Fantasy' } } });
    scripted(response(withUpdate({})));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider.mock.calls[0][0].system).not.toContain('[[npc:1]]');
    expect(run!.continuation.gmLed).toMatchObject({ npcNaming: false });
  });

  it.each([
    ['an ambiguous origin', introduction, { ...npcUpdate, npc_name: { culture: 'essosi' } }],
    ['an existing character ID', introduction, { ...npcUpdate, entityId: 'keeper_odo' }],
    ['a token only in the update', passage, npcUpdate],
  ])('rejects %s before displaying or generating a name', async (_case, scene, character) => {
    scripted(response(npcReply(scene, { characters: [character] })));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status).toBe('failed');
    expect(completed.error).toContain('GameMaster NPC naming');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(mocks.process).not.toHaveBeenCalled();
    expect(chunks).toEqual([]);
    expect(npcNameLookups).toBe(0);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
  });

  it('rejects a name token carrying an established alias before generating', async () => {
    npcNamesInCanon = [{ type: 'character', name: 'Odo', aliases: ['Keeper Odo'] }];
    scripted(response(npcReply(introduction, { characters: [{ ...npcUpdate, aliases: ['Keeper Odo'] }] })));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status).toBe('failed');
    expect(completed.error).toContain('reused an established alias');
    expect(chunks).toEqual([]);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
  });

  it('does not offer or resolve the local naming protocol with GM Names off', async () => {
    mocks.settings.mockResolvedValue({ effective: { ...shippedAgentSettings, gmNames: false }, sources: {} });
    scripted(response(npcReply(introduction, { characters: [npcUpdate] })));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status).toBe('failed');
    expect(completed.error).toContain('NPC naming is disabled');
    expect(mocks.provider.mock.calls[0][0].system).not.toContain('[[npc:1]]');
    expect(chunks).toEqual([]);
    expect(npcNameLookups).toBe(0);
    expect(generateLocalNpcName).not.toHaveBeenCalled();
  });

  it('reuses a checkpointed name on recovery even when the name inventory changes', async () => {
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: npcReply(introduction, { characters: [npcUpdate] }) }]);
    run!.continuation.gmLed = { baseMessages: 1, npcNaming: true };
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(generateLocalNpcName).toHaveBeenCalledTimes(1);
    const [character] = seen.options.gmWorldUpdate.update.characters;

    npcNamesInCanon = [{ type: 'character', name: character.name }];
    run!.status = 'committing';
    run!.lease_until = new Date(0).toISOString();
    canonicalCommits = 0;
    const resumed = await recovered();
    expect(resumed.status, String(resumed.error)).toBe('completed');
    expect(resumed.result).toEqual(completed.result);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(npcNameLookups).toBe(1);
    expect(generateLocalNpcName).toHaveBeenCalledTimes(1);
  });

  it('with investigation on, looks something up first, then writes the passage and records the change', async () => {
    mocks.settings.mockImplementation(async () => ({ effective: { ...shippedAgentSettings, gmInvestigation: true }, sources: {} }));
    mocks.command.mockImplementation(async () => ({ status: 'succeeded', result: { results: [] } }));
    scripted(response('', [call('s1', 'search', { query: 'bridge promise' })]), response(withUpdate({})));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(2);
    const offered = ((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).tools ?? []).map(tool => tool.name);
    expect(offered).toEqual(expect.arrayContaining(['search', 'read', 'recall', 'bash', 'gmRollDice']));
    expect(offered).not.toContain('update');
    expect(offered).not.toContain('askJev');
    expect(offered).not.toContain('generateNames');
    expect(Object.keys(gmToolDefinitions)).not.toContain('generateNames');
    expect(String((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).system)).toContain('Look something up');
    expect(String((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).system)).not.toMatch(/name generator/i);
    expect(mocks.command).toHaveBeenCalledWith(expect.objectContaining({ command: 'world.search' }));
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    // An empty block is a turn that changed nothing: it is the update, and no extraction net runs for it.
    expect(seen.options.gmWorldUpdate).toMatchObject({ operationCount: 0, summaries: [], warnings: [] });
  });

  it('keeps what repeats every turn in the cached system prompt and passes the history range to the provider', async () => {
    const prepared = await mocks.prepare();
    const history = { start: 3, end: 7, splits: [5] };
    mocks.prepare.mockResolvedValue({ ...prepared, narrativeSystemHistory: history,
      prompt: { ...prepared.prompt, situationalRules: [{ id: 'coin', label: 'Coin and scale', trigger: 'When money changes hands', text: 'Commoners count coppers.' }] } });
    scripted(response(withUpdate({})));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const sent = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    // Every situational section goes to a GM-led turn, the same text each time: it belongs with the instruction.
    expect(String(sent.system)).toContain('<situational_rules>');
    expect(String(sent.system)).toContain('## Coin and scale\nCommoners count coppers.');
    expect(String(sent.messages?.at(-1)?.content)).not.toContain('<situational_rules>');
    expect(sent.systemHistory).toEqual(history);
    expect(run?.continuation.narrationSpecialists.situationalRules).toHaveLength(1);
  });

  it('keeps the instruction in the cached system prompt on Claude too, where the older run puts it in the turn message', async () => {
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, narrativeProfile: { ...profile, providerType: 'anthropic' }, narrativeGeneration: { model: 'claude-opus-5-5', maxTokens: 1024 } });
    scripted(response(withUpdate({})));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    const sent = mocks.provider.mock.calls[0][0] as ServerGenerationOptions;
    expect((sent.tools ?? []).length).toBeGreaterThan(0);
    expect(String(sent.system)).toContain('Narrate the scene and record its changes');
    expect(String(sent.messages?.at(-1)?.content)).not.toContain('Narrate the scene and record its changes');
    expect(String(sent.messages?.at(-1)?.content).endsWith('Do not stop after the passage.')).toBe(true);
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
  });

  it('keeps the valid part of a faulty update and lists what was lost', async () => {
    scripted(response(withUpdate({ summary: 'Odo was hurt and warmed to them.', mood_ring: 'blue',
      characters: [{ name: 'Keeper Odo', present: true }],
      faction_standing: [{ faction: 'The Garrison', delta: 5, reason: 'The bridge was opened to strangers.', quote: 'a boy runs for the garrison' }],
      effects: [{ op: 'condition_add', target: 'Keeper Odo', condition: 'bruised ribs', source: { quote: 'The mob drags Odo from the gatehouse' } }] })));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    const update = seen.options.gmWorldUpdate;
    expect(update.update.characters).toMatchObject([{ name: 'Keeper Odo', present: true }]);
    expect(update.update.faction_standing ?? []).toEqual([]);
    expect(update.warnings.join('\n')).toContain('part of it was invalid and left out');
    expect(update.warnings).toContain('GameMaster update: unknown field "mood_ring" was ignored.');
    expect(update.warnings).toContain('GameMaster update: effects[0] (condition_add): source.quote is not a verbatim span of the passage.');
  });

  it.each(['{"bad":', 'not JSON', 'null', '[]', '{"x":1],"y":2],"z":3}'])('keeps the extraction fallback for a closed unreadable block %s', async body => {
    scripted(response(`${passage}\n<update_world>${body}</update_world>`));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(seen.options.gmWorldUpdate).toBeNull();
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
  });

  it('validates a whole compact update after removing a single stray bracket', async () => {
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, prompt: { ...prepared.prompt, continuity: {} } });
    const quote = 'Keeper Odo takes the Ring.';
    const raw = withUpdate({ effects: [{ op: 'item_transfer', target: 'player', item: 'Ring', to: 'Keeper Odo',
      quantity: 1, source: { quote } }], characters: [{ name: 'Keeper Odo', present: true }] });
    scripted(response(raw.replace(passage, passage + ' ' + quote).replace('"name":"Keeper Odo",', '"name":"Keeper Odo"],')));
    const completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(seen.options.gmWorldUpdate.update.effects).toMatchObject([{ op: 'item_transfer', source: { quote } }]);
    expect(seen.options.gmWorldUpdate.warnings.join(' ')).toContain('removed one unmatched');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
  });

  it('leaves a turn with no block, or an unreadable one, to the extraction net and still strips it', async () => {
    scripted(response(passage));
    let completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(seen.options).toMatchObject({ gmLed: true, gmWorldUpdate: null });
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    run = null; tools = []; canonicalCommits = 0;
    scripted(response(`${passage}\n\n<update_world>\n{"summary": "The keeper let them cr`));
    completed = await startAgentRun({ turn }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(seen.options.gmWorldUpdate).toBeNull();
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    expect(mocks.provider).toHaveBeenCalledTimes(2);
  });

  it('keeps out-of-character requests on the older path', async () => {
    scripted(response('It is the third day.'));
    const asked = { ...turn, playerText: 'OOC: what day is it?', actionType: 'ooc' };
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, oocMode: true, narrativePrompt: asked.playerText });
    mocks.process.mockImplementation(async (_request: unknown, options: Row) => {
      // The older path reuses its tool-free draft only for the prompt the turn itself builds.
      const prompt = [asked.playerText, renderNarrationSpecialistContext(options.narrationSpecialists, options.agentRunObservations)].filter(Boolean).join('\n\n');
      const generated = await options.generateNarration({ ...narration, system: 'GM fixture', systemDynamic: '', prompt });
      Object.assign(seen, { options, generated });
      canonicalCommits++;
      return { narration: generated.text, serverVersion: 1 };
    });
    const completed = await startAgentRun({ turn: asked }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect((mocks.provider.mock.calls[0][0] as ServerGenerationOptions).tools ?? []).toHaveLength(0);
    expect(run?.continuation.gmLed).toBeUndefined();
    expect(seen.options.gmLed).toBeUndefined();
  });

  it('runs without tools on a GameMaster model that refuses them, after one failed turn', async () => {
    const refusal = 'Server LLM request failed (404): No endpoints found that support tool use.';
    expect(refusesTools(refusal)).toBe(true);
    expect(refusesTools('Server LLM request failed (429): rate limited')).toBe(false);
    expect(refusesTools('deadline_exceeded')).toBe(false);
    const stubborn = { ...profile, id: 'profile-without-tools' };
    const prepared = await mocks.prepare();
    mocks.prepare.mockResolvedValue({ ...prepared, narrativeProfile: stubborn });
    mocks.provider.mockImplementation(async (options: ServerGenerationOptions) => {
      await options.onBeforeRequest?.({ body: {}, serializedBody: '{}', inputTokens: 100, reservedOutputTokens: 1024, contextWindowTokens: 128000 });
      if (options.tools?.length) throw new Error(refusal);
      return response(withUpdate({ summary: 'The keeper let them cross.' }));
    });
    const failed = await startAgentRun({ turn }, 'game');
    expect(failed.status).toBe('failed');
    expect(String(failed.error)).toContain('Send the turn again');
    run = null; tools = []; canonicalCommits = 0;
    const completed = await startAgentRun({ turn: { ...turn, clientTurnId: 'turn-again' } }, 'game');
    expect(completed.status, String(completed.error)).toBe('completed');
    expect((mocks.provider.mock.calls.at(-1)![0] as ServerGenerationOptions).tools ?? []).toHaveLength(0);
    expect(String((mocks.provider.mock.calls.at(-1)![0] as ServerGenerationOptions).system)).not.toContain('Look something up');
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
  });

  it.each(['saved reply', 'saved GM output'])('consumes a settled check with a %s without exposing the marker or losing the update', async source => {
    const marker = '{{check:Stealth:hard:cross the bridge unseen}}';
    const draft = `${passage} ${marker}`;
    const reply = npcReply(draft, { summary: 'The keeper let them cross.', characters: [{ name: 'Keeper Odo', present: true }] });
    const playerText = 'I cross the bridge unseen.';
    savedRun([{ role: 'user', content: playerText }, { role: 'assistant', content: reply }]);
    run!.request = { ...turn, playerText };
    run!.continuation.gmLed = { baseMessages: 1 };
    run!.continuation.narrationSpecialists = { contextFingerprint: 'authored-fixture', playerText, actionCheck,
      gmToolObservations: [], actorDecisions: [] };
    if (source === 'saved GM output') {
      run!.continuation.gmLedOutput = { narration: draft, update: { update: { characters: [{ name: 'Keeper Odo', present: true }] },
        summaries: ['The keeper let them cross.'], operationCount: 1, warnings: [], dueEventFeedback: [] } };
    }
    // No configured Decisions service on resume: the saved result is still authoritative.
    mocks.provider.mockRejectedValue(new Error('A finished GM-led run must not call the provider.'));
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    expect(chunks.join('')).toBe(passage);
    expect(seen.options.narrationSpecialists.actionCheck).toEqual(actionCheck);
    expect(seen.options.settledPlayerCheck).toEqual({ source: 'decisions', check: actionCheck });
    expect(seen.options.gmWorldUpdate).toMatchObject({ summaries: ['The keeper let them cross.'],
      update: { characters: [{ name: 'Keeper Odo', present: true }] } });
    expect(run!.continuation.state.messages.at(-1).content).toBe(reply);
    if (source === 'saved GM output') expect(run!.continuation.gmLedOutput.narration).toBe(draft);
  });

  it('rejects marker-only GM output on checkpoint replay rather than lending its summary to fresh narration', async () => {
    const draft = '{{check:Stealth:hard:cross the bridge unseen}}';
    const reply = npcReply(draft, { summary: 'The keeper let them cross.' });
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: reply }]);
    run!.continuation.gmLed = { baseMessages: 1 };
    run!.continuation.narrationSpecialists = { contextFingerprint: 'authored-fixture', playerText: turn.playerText, actionCheck,
      gmToolObservations: [], actorDecisions: [] };
    run!.continuation.gmLedOutput = { narration: draft, update: { update: {}, summaries: ['The keeper let them cross.'],
      operationCount: 0, warnings: [], dueEventFeedback: [] } };
    scripted(response(passage));
    const completed = await recovered();
    expect(completed.status).toBe('failed');
    expect(completed.error).toMatch(/empty response/i);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
    expect(canonicalCommits).toBe(0);
  });

  it.each(['answered roll', 'answered question', 'unavailable check'] as const)('hands off a GM run with no reply after an %s', async path => {
    savedRun([{ role: 'user', content: turn.playerText }]);
    run!.status = 'committing';
    run!.continuation.gmLed = { baseMessages: 1 };
    run!.continuation.narrationSpecialists = { contextFingerprint: 'authored-fixture', playerText: turn.playerText,
      actionCheck: null, actionCheckUnavailable: true, gmToolObservations: [], actorDecisions: [] };
    run!.observations = path === 'answered roll' ? [{ tool: 'askPlayerToRoll', callId: 'crossing', result: {
      diceExpression: '1d1', groups: [{ kind: 'dice', notation: '1d1', label: null, sign: 1, rolls: [1], kept: [true], subtotal: 1 }], total: 1,
    } }] : path === 'answered question' ? [{ tool: 'askUserQuestion', callId: 'route', result: { optionId: 'crossing' } }] : [];
    scripted(response(passage));
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).toHaveBeenCalledTimes(1);
    expect(seen.options.gmWorldUpdate).toBeNull();
    expect(seen.options.settledPlayerCheck).toEqual(path === 'answered roll' ? { source: 'player_roll' } : undefined);
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
  });

  it('finishes a run that restarted after its reply without asking the model again', async () => {
    savedRun([{ role: 'user', content: turn.playerText }, { role: 'assistant', content: withUpdate({ summary: 'The keeper let them cross.', characters: [{ name: 'Keeper Odo', present: true }] }) }]);
    run!.continuation.gmLed = { baseMessages: 1 };
    mocks.provider.mockRejectedValue(new Error('A finished GM-led run must not call the provider.'));
    const completed = await recovered();
    expect(completed.status, String(completed.error)).toBe('completed');
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(completed.result).toMatchObject({ turn: { narration: passage } });
    expect(seen.options.gmWorldUpdate).toMatchObject({ summaries: ['The keeper let them cross.'] });
  });
});
