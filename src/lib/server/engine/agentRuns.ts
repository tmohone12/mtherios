import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentRunHash as hash } from './agentRunHash';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import { turnRequestSchema, turnResponseSchema, pendingTurnResponseSchema, type TurnSubmissionResponse } from '$lib/contracts/memory';
import { sourceListArgsSchema, sourceSearchArgsSchema, sourceReadArgsSchema } from '$lib/contracts/sourceFiles';
import { listSourceFiles, searchSourceFiles, readSourceFile } from './sourceFiles';
import { AGENT_RUNTIME_VERSION, DEFAULT_AGENT_RUNTIME_LIMITS, configuredAgentRuntimeLimits, createAgentRuntimeBudget, runAgentRuntime, withAgentRuntimeBudget, type AgentRuntimeState, type AgentRuntimeLimits, type AgentRuntimeContextProjection } from './agentRuntime';
import { getAgentSettings } from './agentSettings';
import { currentJevObservations, formatPiNarratorObservations, sameAgentQuestion } from './agentRunPlanner';
import { assertAgentToolAllowed, type AgentAuthority } from './agentPolicy';
import { updateContentInTransaction } from './content';
import { MutationError } from './mutationSafety';
import { generateServerTextWithMetrics, withServerProviderHooks, parseJsonFromGeneratedText, renderedTools, type NativeToolDefinition, type ServerGenerationOptions, type ServerGenerationResult, type ServerGenerationMessage } from '$lib/server/turn/provider';
import { boundedRecallArgs, viewpointRecallScope, compactWorldRecordsResult, compactWorldSearchResult, decideNarrationSpecialists, GM_RECALL_COMMANDS, gmLedReactionsActive, gmLedDueEventCandidates, gmLedEligible, narratorGenerationOptions, normalizeGmToolArgs, prepareTurnContext, processTurn, renderNarrationSpecialistContext, type GmWorldUpdate, type NarrationSpecialists, type ProcessTurnOptions } from '$lib/server/turn/orchestrator';
import { ACCEPTED_PLAYER_ROLL_CONTEXT, createSettledCheckStream, settledDecisionsCheck, stripSettledCheckRequests, type SettledPlayerCheck } from '$lib/server/turn/actionCheck';
import { renderSituationalRulesBlock } from '$lib/server/turn/situationalRules';
import { FEUDAL_PROMPT_PACK_ID, resolveServerStoryPromptPack } from '$lib/server/turn/narrativePreset';
import { parseStateExtractionResult, salvageStateExtractionResult } from '../turn/worldUpdate';
import { compactGmTurnReminder, createGmWorldUpdateStream, GM_LED_TURN_REMINDER, GM_LED_UPDATE_TOKEN_RESERVE, GM_UPDATE_RECOVERY_CAP, gmLedInstruction, gmLedTurnContext, gmLedReply, gmWorldUpdateQuoteProblems, readGmWorldUpdateArgs, recoverGmUpdateObject, renderGmLedDueEvents, splitGmWorldUpdate, type GmWorldUpdateBlock } from '$lib/server/turn/gmLed';
import { hasGmNpcNameMarker, resolveGmNpcNames } from '$lib/server/turn/gmNpcNames';
import { settleStoryForTurn } from '$lib/server/jobs/turnJobs';
import { countTokens } from '$lib/utils/tokens';
import { executeEngineCommand } from './command';
import { publishEngineEvent } from './events';
import { actorBriefArgsSchema, getActorDecisionView } from './gmTools';
import { resolveServiceGeneration } from './llmSettings';
import { generationAttemptResult, recordGenerationApiCalls, reuseGenerationResult } from './generationAccounting';
import { cacheKeepAliveCount, cancelCacheKeepAlive, keepAliveSuits, scheduleCacheKeepAlive } from '$lib/server/turn/cacheKeepAlive';
import { preparedNarratorRules } from '$lib/server/turn/promptPacket';
import { parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { boundedJevSourceIds, chooseJevOption, decisionModeFrom, isJevModel } from '$lib/server/turn/jev';
import { runCompactResearch } from './research';
import { publicResearchReceipt } from './researchHistory';
import { takenNames } from './generatedNames';
import { parseSystemDice, rollSystemDice } from './systemDice';
import { readStoryImageCardHistory } from './storyImageCards';
import { getLocationMap, saveLocationMap } from './locationMaps';
import { locationMapBodySchema, locationMapSaveSchema } from '$lib/contracts/locationMap';
import type { AgentTool } from '$lib/contracts/agentTools';
import { withQueryEmbeddingReuse } from './queryEmbeddingReuse';
import { agentEmbeddingRevision } from './agentEmbeddingRevision';
import { sceneEvidenceEnabled } from '../scene/selection';
import { sceneActionTopics, sceneActorDecisionView, sceneClaimLookup, sceneFloorActors, sceneGmLookup, scopedJevChoice } from '../scene/actorTools';
import { isStoryDirectionTurn } from '../turn/turnSignals';

type Row = Record<string, unknown>;
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type GmLedState = { baseMessages: number; npcNaming?: boolean; compact?: boolean };
type GmLedOutput = { narration: string; update: GmWorldUpdate | null };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === 'string' ? value : String(value ?? '');
const activeGmRuns = new Map<string, { controller: AbortController; finished: Promise<void>; leaseOwner: string }>();
const activeRunNarration = new Map<string, string>();
export function getActiveRunNarration(runId: string): string {
  return activeRunNarration.get(runId) ?? '';
}
const isPiRun = (run: Row) => object(run.continuation).runtime === AGENT_RUNTIME_VERSION;
const retiredRunMessage = 'This run predates GM-led gameplay. Cancel it and start a new turn.';
function assertResumable(run: Row) {
  if (!isPiRun(run)) throw new MutationError('REVISION_CONFLICT', retiredRunMessage);
  const saved = object(run.continuation);
  if (!gmLedEligible(turnRequestSchema.parse(run.request))) return;
  // Never re-label a legacy prompt, outstanding tool batch or prose draft as GM-led.
  const base = object(saved.gmLed).baseMessages;
  if (typeof base === 'number' && Number.isSafeInteger(base) && base > 0) return;
  const messages = object(saved.state).messages;
  if (run.status !== 'running' || saved.gmLed || saved.narrationSpecialists || saved.directDraft || saved.narrations ||
    run.pending_decision || (Array.isArray(messages) && messages.length)) {
    throw new MutationError('REVISION_CONFLICT', retiredRunMessage);
  }
}
/**
 * Per run: the request this turn opened with, to be sent again between turns so the provider's cache of it stays
 * alive (turn/cacheKeepAlive.ts). Kept only until the run completes.
 */
const keepAliveRequests = new Map<string, () => ServerGenerationOptions>();
/** Time kept for the narration pass from a Pi run's time budget; Gemini narration took up to ~60 s live. */
const NARRATION_TIME_RESERVE_MS = 60_000;
function jevActionContext(playerText: string, observations: readonly unknown[]) {
  const playerInteractions = observations.filter(row => ['askUserQuestion', 'askPlayerToRoll'].includes(text(object(row).tool)))
    .map(row => { const item = object(row); return { tool: item.tool, callId: item.callId, result: item.result }; });
  return { playerInteractions, actionHash: hash(playerInteractions.length ? { playerText, playerInteractions } : playerText) };
}
function spentDecisionRequests(run: Row) {
  const prior = object(run.continuation).narrationSpecialists as NarrationSpecialists | undefined;
  const floor = prior?.floorRequestsUsed ?? 0;
  const reactions = prior?.actorDecisions?.reduce((sum, r) => sum + (r.decision?.requestCount ?? 0), 0) ?? 0;
  return floor + reactions + (run.observations as Row[]).reduce((sum, row) => {
    const result = object(row.result);
    return sum + (row.tool === 'askJev' && result.networkAttempted ? result.decisionMode === 'psychology_then_action' ? 2 : 1 : 0);
  }, 0);
}
/** Only the server's answered-roll observation, not a pause or a question, settles the attempt. */
function settledCheckForRun(specialists: NarrationSpecialists | undefined, observations: readonly unknown[]): SettledPlayerCheck | undefined {
  const decided = settledDecisionsCheck(specialists);
  if (decided?.source === 'decisions') return decided;
  if (observations.some(value => {
    const row = object(value), result = object(row.result);
    return row.tool === 'askPlayerToRoll' && typeof row.callId === 'string' && typeof result.diceExpression === 'string'
      && Array.isArray(result.groups) && result.groups.length > 0
      && typeof result.total === 'number' && Number.isSafeInteger(result.total);
  })) return { source: 'player_roll' };
  return decided;
}
const runIdSchema = z.object({ runId: z.string().min(1).max(100), storyId: z.string().min(1).max(200) }).strict();
const startSchema = z.object({ turn: turnRequestSchema, wait: z.boolean().default(true) }).strict();
const responseSchema = runIdSchema.extend({ wait: z.boolean().default(true), interactionId: z.string().min(1).max(100), expectedRevision: z.number().int().positive(), response: z.object({ optionId: z.string().min(1).max(100).optional(), text: z.string().trim().min(1).max(1000).optional(), roll: z.literal(true).optional() }).strict() }).strict();
const questionSchema = z.object({ prompt: z.string().trim().min(1).max(1000), options: z.array(z.object({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(200) }).strict()).min(1).max(8), allowCustom: z.boolean().default(false) }).strict();
export const askJevArgsSchema = z.object({ actorId: z.string().min(1).max(200), question: z.string().trim().min(3).max(300), purpose: z.enum(['immediate_response', 'other']).default('other'), options: z.array(z.object({ id: z.string().regex(/^[a-z0-9_:-]{1,80}$/).refine(id => id !== 'hold'), description: z.string().trim().min(3).max(200) }).strict()).min(2).max(5).refine(options => new Set(options.map(option => option.id)).size === options.length) }).strict();
const readCommands = ['campaign.status', 'world.actor.brief', 'world.scene.check', 'plot.thread.board'] as const;
const sourceRead = sourceReadArgsSchema.extend({ kind: z.literal('source') });
const sourceList = sourceListArgsSchema.extend({ kind: z.literal('source') });
const sourceSearch = sourceSearchArgsSchema.extend({ kind: z.literal('source') });
const toolSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('read'), callId: z.string().min(1).max(200), args: z.union([z.object({ command: z.enum(readCommands), args: z.record(z.string(), z.unknown()).default({}) }).strict(), sourceRead]) }).strict(),
  z.object({ tool: z.literal('list'), callId: z.string().min(1).max(200), args: z.union([z.object({ type: z.string().min(1).max(100).optional(), limit: z.number().int().min(1).max(20).default(10) }).strict(), sourceList]) }).strict(),
  z.object({ tool: z.literal('research'), callId: z.string().min(1).max(200), args: z.object({ question: z.string().trim().min(3).max(500) }).strict() }).strict(),
  z.object({ tool: z.literal('recall'), callId: z.string().min(1).max(200), args: z.object({ command: z.enum(GM_RECALL_COMMANDS), args: z.record(z.string(), z.unknown()).default({}) }).strict() }).strict(),
  z.object({ tool: z.literal('search'), callId: z.string().min(1).max(200), args: z.union([z.object({ query: z.string().trim().min(1).max(300) }).strict(), sourceSearch]) }).strict(),
  z.object({ tool: z.literal('askUserQuestion'), callId: z.string().min(1).max(200), args: questionSchema }).strict(),
  z.object({ tool: z.literal('gmRollDice'), callId: z.string().min(1).max(200), args: z.object({ reason: z.string().trim().min(1).max(500), diceExpression: z.string().trim().min(1).max(200), fileName: z.string().trim().min(1).max(200).optional() }).strict() }).strict(),
  z.object({ tool: z.literal('askJev'), callId: z.string().min(1).max(200), args: askJevArgsSchema }).strict(),
  z.object({ tool: z.literal('askPlayerToRoll'), callId: z.string().min(1).max(200), args: z.object({ reason: z.string().trim().min(1).max(500), diceExpression: z.string().trim().min(1).max(200), skillName: z.string().trim().min(1).max(100).optional(), targetCharacterSlug: z.string().trim().min(1).max(100).optional() }).strict() }).strict(),
  z.object({ tool: z.literal('update'), callId: z.string().min(1).max(200), args: z.object({ id: z.string().min(1).max(200), expectedRevision: z.number().int().positive(), expectedTypeRevision: z.number().int().positive(), changes: z.record(z.string(), z.unknown()) }).strict() }).strict(),
  z.object({ tool: z.literal('bash'), callId: z.string().min(1).max(200), args: z.object({ command: z.string().trim().min(1).max(2000) }).strict() }).strict(),
  z.object({ tool: z.literal('map'), callId: z.string().min(1).max(200), args: z.object({ action: z.enum(['get', 'save']), locationId: z.string().min(1).max(200), expectedRevision: z.number().int().min(0).optional(), map: locationMapBodySchema.optional(), reason: z.string().trim().min(1).max(2000).optional() }).strict() }).strict(),
]);
type ToolCall = z.infer<typeof toolSchema>;
/** A retired tool name may still arrive from an old saved planner decision or ledger row; reject it safely. */
const retiredToolSchema = z.object({ tool: z.literal('generateNames'), callId: z.string().min(1).max(200), args: z.record(z.string(), z.unknown()) }).strict();
type RetiredToolCall = z.infer<typeof retiredToolSchema>;
const RETIRED_NAME_TOOL_RESULT = { status: 'unavailable', reason: 'Name generation is retired. No names were generated or applied.' };
const implemented = ['read', 'list', 'search', 'research', 'recall', 'bash', 'askUserQuestion', 'gmRollDice', 'askJev', 'askPlayerToRoll', 'update', 'map'] as const satisfies readonly AgentTool[];
/**
 * What every GM-led turn (turn/gmLed.ts) may use: the dice and the player's answers. The lore book's lookups
 * (search, read, recall, bash) join them only where the investigation switch is on: a story that turned
 * investigation off for its cost keeps it off, and its turns stay one request unless a die is rolled.
 */
const GM_LED_TOOLS: readonly AgentTool[] = ['gmRollDice', 'askPlayerToRoll', 'askUserQuestion'];
/** GM-led turns use their own update block and handle decisions and NPC introductions in the reply. */
const GM_LED_EXCLUDED_TOOLS: readonly AgentTool[] = ['update', 'askJev'];
const SCENE_TOOLS: readonly AgentTool[] = [...GM_LED_TOOLS, 'search', 'read', 'recall', 'askJev'];
type PreparedScene = Awaited<ReturnType<typeof prepareTurnContext>>;

async function assertSceneRevision(storyId: string, revision: number | undefined, db: Tx | Db = getDb()) {
  if (revision === undefined) return;
  const [story] = await db.execute(sql`select server_version from stories where id=${storyId}`);
  if (!Number.isSafeInteger(revision) || story?.server_version !== revision) {
    throw new MutationError('REVISION_CONFLICT', 'Story revision changed while this turn was pending. Start from the current scene.');
  }
}
const viewpointTool: NativeToolDefinition = {
  name: 'recall', description: 'Look up a personal memory of the current viewpoint character by topic.',
  parameters: { type: 'object', additionalProperties: false, required: ['command', 'args'], properties: {
    command: { type: 'string', enum: ['memory.retrieve'] },
    args: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string' } } },
  } },
};
/**
 * GameMaster models (by provider fingerprint) that refused a request because it carried tools. A GM-led turn needs
 * none of them to narrate and record, so later turns on such a model run without lookups or dice instead of failing.
 * Kept for the life of the process; the first turn after a restart finds out again.
 */
const gmLedToolRefusals = new Set<string>();
/** Closes a /pov turn's message: the instructions above it are the GM-led ones, and this scene is not such a turn. */
const POV_SHAPE_NOTE = 'This turn is a parallel POV scene, not a turn of the player character. Write the scene as prose. Resolve uncertainty in the fiction; do not roll dice or ask the player anything.';
/** A provider error saying the model or its route does not take tool definitions (OpenRouter: "No endpoints found that support tool use"). */
export function refusesTools(reason: string | null | undefined): boolean {
  return /\b(?:tools?|function[ _-]?call(?:ing|s)?)\b/i.test(reason ?? '') && /support|not enabled|not allowed|unavailable|no endpoints/i.test(reason ?? '');
}
const toolDescriptions: Record<ToolCall['tool'], string> = {
  read: 'Read current game state. Commands: campaign.status, world.actor.brief, world.scene.check, plot.thread.board. world.actor.brief requires args.actorId or args.name; use a known actor from context or search first.',
  list: 'List bounded canonical world records in this game.',
  research: 'Locally research public game history and current records; returns short source-linked excerpts. No provider is called by this tool.',
  recall: 'Read bounded GM-only historical or lore evidence when the prepared context leaves a material gap. Search first, then read a specific result in a later round. These results are for GM reasoning and must not be narrated as player-known facts without scene evidence.',
  search: 'Search canonical world records in this game. Returns compact hits (recordType, recordId, title, snippet); read one in full with recall world.record.get.',
  askUserQuestion: 'Pause this turn for one player answer. Supply stable option IDs and labels.',
  gmRollDice: 'Roll game-system dice on the server for a GM or NPC action. Optional fileName shows the public cover of one exact game file on the roll card. Returns raw faces, kept dice, group subtotals, and total; interpret success using the game rules.',
  askJev: 'Ask the configured Decisions model about one known NPC using that NPC\'s isolated beliefs and witnessed evidence. Keep the question under 300 characters and each plausible action under 200 characters. Set purpose to immediate_response only when options describe the NPC\'s immediate response to this player action; the turn can reuse that choice. The server adds a hold option. Its answer is advisory, not a completed action or a source of new facts.',
  askPlayerToRoll: 'Pause for a player-controlled server roll using the game rules. Supply a reason and a bounded dice expression.',
  update: 'Edit an existing game-owned custom content document only. Its ID and exact item/type revisions must come from that document, not a character, world record, campaign file, or story clock. Canonical world changes are handled by the turn update pipeline.',
  bash: `Read-only shell over this story's records, for exact lookups search misses: every transcript entry, chapter, arc, saga, character, location, item, faction, event, thread, belief, relationship, agreement and fact is a file. Supports ls, cat, grep (-i -n -c -l -v -w -o -E -F -A/-B/-C -m), head, tail, wc, find, sed -n 'A,Bp', sort, uniq -c, cut, pipes, && and ;. grep with no path searches everything; transcript files are named by position (/transcript/001523-player.md). Start with cat /README.md. Nothing can be written. Records not marked player_known are GM knowledge.`,
  map: 'Read or save a location map in this game. Get returns the current map and revision. Save requires the full bounded map document and that exact expected revision. Drawing changes the map only; it never moves characters.',
};
const definitions = {} as Record<ToolCall['tool'], NativeToolDefinition>;
/** The GM planner's native tool definitions, as sent to providers. */
export const gmToolDefinitions: Readonly<Record<ToolCall['tool'], NativeToolDefinition>> = definitions;
for (const option of toolSchema.options) {
  const name = option.shape.tool.value;
  const parameters = z.toJSONSchema(option.shape.args, { io: 'input' });
  delete parameters.$schema;
  definitions[name] = { name, description: toolDescriptions[name], parameters };
}
definitions.read.description += ' For project/campaign documents use kind:source and the exact sourceRef returned by list/search. Range reads return source revision/hash and a continuation.';
definitions.list.description += ' Use kind:source to browse content or canonical folders. Follow returned cursors.';
definitions.search.description += ' Use kind:source for literal search across content or canonical documents; then read the exact sourceRef and range.';

export function sceneToolDefinition(tool: ToolCall['tool']): NativeToolDefinition {
  const field = { type: 'string', minLength: 1, maxLength: 200 };
  const args = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
  if (tool === 'search') return { name: tool, description: 'Find a public record by name or role. Verify a hit with recall world.record.get.',
    parameters: args({ query: field }) };
  if (tool === 'read') return { name: tool, description: 'Check a public actor identity by exact actorId. GM evidence only.',
    parameters: args({ command: { type: 'string', enum: ['world.actor.brief'] }, args: args({ actorId: field }) }) };
  if (tool === 'recall') return { name: tool, description: 'memory.retrieve with {query} searches only the focal actor’s verified history. Follow a hit with world.record.get using {recordType,recordId}. An actor’s claim is not shared knowledge.',
    parameters: args({ command: { type: 'string', enum: ['memory.retrieve', 'world.record.get'] },
      args: { type: 'object', additionalProperties: false, properties: { query: field, recordType: { type: 'string', enum: ['entity','claim','history'] }, recordId: field } } }) };
  if (tool === 'gmRollDice') return { ...definitions[tool], description: 'Roll system dice for an uncertain action. Use the server result.',
    parameters: args({ reason: field, diceExpression: field }) };
  return definitions[tool];
}

const ARGUMENT_WRAPPERS = new Set(['input', 'arguments', 'parameters', 'params']);
const SOURCE_SEARCH_KEYS = new Set(['sourceKind', 'path', 'mountId']);
const RETIRED_SOURCE_KINDS = new Set(['mounts', 'mounted']);
const clampText = (value: unknown, max: number) => {
  if (typeof value !== 'string') return value;
  const clean = value.trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), Math.floor(max * 0.6))).trimEnd()}…`;
};
/**
 * Deterministic repair of argument shapes providers return for the GM tools (api_call_logs/agent runs, Oct 2026):
 * Gemini wraps arguments in `{input: {...}}`, GLM names the search query `pattern` or omits kind:source,
 * and long askJev text overruns the schema limits. Anything still invalid is returned to the model as an error.
 */
export function repairGmToolArguments(tool: string, raw: Record<string, unknown>): Record<string, unknown> {
  let args = object(raw);
  for (let depth = 0; depth < 2; depth++) {
    const keys = Object.keys(args);
    if (keys.length !== 1 || !ARGUMENT_WRAPPERS.has(keys[0]) || !Object.keys(object(args[keys[0]])).length) break;
    args = object(args[keys[0]]);
  }
  if ((tool === 'read' || tool === 'recall') && typeof args.command === 'string') {
    const { command, args: nested, ...flat } = args;
    if (Object.keys(flat).length) args = { command, args: { ...flat, ...object(nested) } };
  }
  if (tool === 'search') {
    const { pattern, q, text: textQuery, keyword, kind, ...rest } = args;
    const query = rest.query ?? pattern ?? q ?? textQuery ?? keyword;
    const kindText = text(kind);
    const staleMount = RETIRED_SOURCE_KINDS.has(kindText) || RETIRED_SOURCE_KINDS.has(text(rest.sourceKind)) || 'mountId' in rest;
    const sourceKind = ['content', 'canonical'].includes(kindText) ? kind
      : RETIRED_SOURCE_KINDS.has(kindText) ? kindText : rest.sourceKind;
    const source = kindText === 'source' || staleMount || sourceKind !== undefined || Object.keys(rest).some(key => SOURCE_SEARCH_KEYS.has(key));
    args = source ? { ...rest, kind: 'source', ...(sourceKind !== undefined ? { sourceKind } : {}), ...(query !== undefined ? { query } : {}) }
      : query !== undefined ? { query } : rest;
  }
  if (tool === 'bash' && typeof args.command !== 'string') {
    const { cmd, script, commandLine, ...rest } = args;
    const command = cmd ?? script ?? commandLine;
    if (typeof command === 'string') args = { ...rest, command };
  }
  if (tool === 'askJev') {
    args = { ...args, question: clampText(args.question, 300),
      ...(Array.isArray(args.options) ? { options: args.options.map(option => {
        const item = object(option);
        const id = typeof item.id === 'string' ? item.id.toLowerCase().replace(/[^a-z0-9_:-]+/g, '_').slice(0, 80) : item.id;
        return { ...item, id, description: clampText(item.description, 200) };
      }) } : {}) };
  }
  return args;
}

async function event(tx: Tx, runId: string, eventType: string, data: unknown) {
  await tx.execute(sql`insert into agent_run_events(run_id,event_type,data) values(${runId},${eventType},${JSON.stringify(data)}::jsonb)`);
}
export async function resolveGmRollFilePortrait(db: Db | Tx, projectId: string, gameId: string, fileName: string): Promise<string | null> {
  const name = fileName.trim().replaceAll('\\', '/').toLowerCase();
  if (!name || name.length > 200) return null;
  const matches = await db.execute(sql`select a.id as asset_id from content_items i
    join content_types t on t.id=i.type_id
    left join assets a on a.id=i.cover_asset_id and a.project_id=i.project_id and a.game_id=i.game_id and a.visibility='public'
    where i.project_id=${projectId} and i.game_id=${gameId} and i.deleted_at is null and i.visibility='public'
      and i.branch_id is null and i.pov_character is null
      and (lower(i.id)=${name} or lower(i.title)=${name} or lower(i.slug || '.' || t.extension)=${name}
        or lower(case when i.folder='' then i.slug || '.' || t.extension else i.folder || '/' || i.slug || '.' || t.extension end)=${name})
    order by i.id limit 2`);
  if (matches.length !== 1 || !matches[0].asset_id) return null;
  return `/api/assets/${encodeURIComponent(String(matches[0].asset_id))}?projectId=${encodeURIComponent(projectId)}&gameId=${encodeURIComponent(gameId)}`;
}
async function scopedRun(runId: string, storyId: string, lock = false, db: Db | Tx = getDb(), checkOwner = true): Promise<Row> {
  const [run] = await db.execute(sql`select * from agent_runs where id=${runId} and game_id=${storyId} ${lock ? sql`for update` : sql``}`);
  if (!run) throw new MutationError('SCOPE_DENIED', 'Agent run not found in this game.');
  const owner = activeGmRuns.get(runId);
  if (checkOwner && lock && owner && isPiRun(run as Row) && object(run.continuation).leaseOwner !== owner.leaseOwner)
    throw new MutationError('REVISION_CONFLICT', 'This process no longer owns the agent run lease.');
  return run as Row;
}
// Preparation cannot know the final tool schemas, specialist instructions or
// tool follow-ups. Copy counts only from completed GM requests, never their bodies.
function gmInputReceipt(receipts: unknown): ReturnType<NonNullable<ProcessTurnOptions['readGmInput']>> {
  if (!Array.isArray(receipts)) return;
  const completed = receipts.map(object).filter(row => (row.stage === 'investigation' || row.stage === 'narration') && row.status === 'completed'
    && typeof row.inputTokens === 'number' && Number.isSafeInteger(row.inputTokens) && row.inputTokens >= 0);
  if (!completed.length) return;
  const sumUsage = (key: string) => {
    let total = 0;
    for (const row of completed) {
      const value = object(row.usage)[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
      total += value;
    }
    return total;
  };
  return {
    requests: completed.length, firstInput: Number(completed[0].inputTokens),
    totalInput: completed.reduce((sum, row) => sum + Number(row.inputTokens), 0),
    providerInput: sumUsage('inputTokens'), cacheRead: sumUsage('cachedInputTokens'), costUsd: sumUsage('providerCostUsd'),
  };
}

function publicRequestReceipt(value: unknown) {
  const receipt = object(value);
  return { ...Object.fromEntries(['index', 'stage', 'model', 'provider', 'reasoningEffort', 'inputTokens', 'reservedOutputTokens', 'contextWindowTokens', 'requestHash', 'requestBytes', 'contextFingerprint', 'status', 'usage', 'finishReason', 'durationMs'].filter(key => key in receipt).map(key => [key, receipt[key]])),
    sourceCount: Array.isArray(receipt.sourceIds) ? receipt.sourceIds.length : 0, omittedCount: Array.isArray(receipt.omitted) ? receipt.omitted.length : 0 };
}
/**
 * The saved receipts before a new one is added. A flex resend (`request.flexResend`) replaces the dispatch
 * the busy flex pool refused, at the same stage and index: that receipt is marked refused, never left
 * dispatching, and only the resend's receipt completes.
 */
function receiptsBeforeDispatch(receipts: unknown, stage: string, index: number, request: { flexResend?: true }): unknown[] {
  const rows = Array.isArray(receipts) ? receipts : [];
  if (!request.flexResend) return rows;
  return rows.map(value => { const receipt = object(value);
    return receipt.stage === stage && receipt.index === index && receipt.status === 'dispatching' ? { ...receipt, status: 'refused', refusal: 'flex_capacity' } : value; });
}
type RunEventRow = Row & { event_type: string; seq: number | string; data: unknown };

function publicRunEvent(row: RunEventRow) {
  const data = object(row.data);
  if (row.event_type === 'provider.requested') return { ...row, data: publicRequestReceipt(data) };
  if (row.event_type === 'context.compacted') return { ...row, data: { omittedCount: Array.isArray(data.omitted) ? data.omitted.length : 0, inputTokens: data.inputTokens } };
  if (row.event_type === 'tool.completed') return { ...row, data: { callId: data.callId, tool: data.tool, status: data.status ?? 'completed' } };
  return row;
}
async function snapshot(runId: string, storyId: string) {
  const run = await scopedRun(runId, storyId);
  const interactions = await getDb().execute(sql`select id,kind,prompt,options,options_meta,status,response,revision,expires_at from agent_interactions where run_id=${runId} order by created_at,id`);
  const rolls = await getDb().execute(sql`select call_id,result from agent_tool_calls where run_id=${runId} and tool='gmRollDice' and status='completed' order by created_at,call_id`);
  const images = await getDb().execute(sql`select t.call_id,t.tool,t.result->>'jobId' as job_id,j.status as job_status,j.last_error as job_error,j.metadata->'imageResult' as image_result,a.usage as image_usage
    from agent_tool_calls t left join backend_jobs j on j.id=t.result->>'jobId' and j.project_id=${run.project_id} and j.story_id=${run.game_id}
      and j.payload->'origin'->>'runId'=t.run_id and j.payload->'origin'->>'callId'=t.call_id
    left join assets a on a.origin_job_id=j.id and a.project_id=${run.project_id}
    where t.run_id=${runId} and t.tool in ('generateImage','generateFileImage') and t.status='completed' order by t.created_at,t.call_id`);
  const researchRows = await getDb().execute(sql`select call_id,result from agent_tool_calls where run_id=${runId} and tool='research' and status='completed' order by created_at,call_id`);
  const research = [];
  for (const row of researchRows) {
    const result = await publicResearchReceipt(row.result, { projectId: String(run.project_id), gameId: storyId });
    if (result) research.push({ call_id: row.call_id, result });
  }
  const saved = object(run.continuation);
  const activity = await getDb().execute<RunEventRow>(sql`select seq,event_type,data from agent_run_events where run_id=${runId} and event_type in ('run.started','run.committing','run.completed','run.failed','tool.reserved','tool.completed','provider.requested','context.compacted','runtime.checkpoint') order by seq desc limit 80`);
  // Native messages contain private evidence and provider continuation blocks.
  const continuation = isPiRun(run) ? { runtime: saved.runtime, budget: object(saved.state).budget ?? null, receipts: Array.isArray(saved.receipts) ? saved.receipts.map(publicRequestReceipt) : [] }
    : { runtime: 'legacy', budget: null, receipts: [] };
  const sourceRows = await getDb().execute(sql`select call_id,result from agent_tool_calls where run_id=${runId} and tool='read' and status='completed' and result->>'visibility' in ('public','player_known') and result->>'sourceRef' is not null order by created_at,call_id`);
  const sources = sourceRows.map(row => { const source = object(row.result); return { callId: row.call_id, runId, sourceRef: source.sourceRef, path: source.path ?? source.sourceRef, revision: source.revision, sha256: source.sha256, startLine: source.startLine, endLine: source.endLine, truncated: source.truncated ?? false }; });
  return { id: run.id, role: run.role, projectId: run.project_id, gameId: run.game_id, clientTurnId: run.client_turn_id, status: run.status, revision: run.revision, expiresAt: run.expires_at, usage: run.usage, continuation, activity: activity.reverse().map(publicRunEvent), sources, error: run.error, result: run.result, interactions, rolls, images, research };
}
async function expire(runId: string, storyId: string) {
  await getDb().transaction(async tx => {
    const run = await scopedRun(runId, storyId, true, tx);
    if (!['running', 'awaiting_input'].includes(text(run.status))) return;
    if (new Date(text(run.expires_at)).getTime() > Date.now()) return;
    await tx.execute(sql`update agent_runs set status='failed',error='Run expired before completion.',revision=revision+1,updated_at=now() where id=${runId}`);
    await tx.execute(sql`update agent_interactions set status='expired',revision=revision+1,updated_at=now() where run_id=${runId} and status='pending'`);
    await event(tx, runId, 'run.failed', { reason: 'expired' });
  });
}

export async function startAgentRun(input: unknown, storyId: string, options: ProcessTurnOptions = {}) {
  const { turn, wait } = startSchema.parse(input);
  if (turn.storyId !== storyId || storyId === '__app__') throw new MutationError('SCOPE_DENIED', 'Run game scope does not match the gateway.');
  const [game] = await getDb().execute(sql`select id,shelf_id from stories where id=${storyId}`);
  if (!game) throw new MutationError('SCOPE_DENIED', 'Game not found.');
  const { providerProfile: _unusedProfile, ...safeTurn } = turn;
  const fingerprint = hash(safeTurn);
  const [existing] = await getDb().execute(sql`select id,request from agent_runs where game_id=${storyId} and client_turn_id=${turn.clientTurnId}`);
  if (existing) {
    if (hash(existing.request) !== fingerprint) throw new MutationError('REVISION_CONFLICT', 'This client turn ID was used with different input.');
    return snapshot(text(existing.id), storyId);
  }
  const runId = `run_${randomUUID()}`;
  // The next turn has begun: its own request reads the cache, and nothing more is sent to keep it warm.
  cancelCacheKeepAlive(storyId);
  // Every new turn uses the Pi runtime. The legacy planner runtime is retired: a saved
  // `gmPiRuntime: false` no longer selects it; existing legacy runs stay readable.
  const continuation = { runtime: AGENT_RUNTIME_VERSION, messages: [], receipts: [] };
  try {
    await getDb().transaction(async tx => {
      const [pending] = await tx.execute(sql`select id from agent_runs where game_id=${storyId} and status in ('running','awaiting_input','committing') limit 1`);
      if (pending) throw new MutationError('REVISION_CONFLICT', 'Another agent run is pending in this game.');
      await tx.execute(sql`insert into agent_runs(id,project_id,game_id,client_turn_id,status,request,continuation,lease_until,expires_at) values(${runId},${game.shelf_id},${storyId},${turn.clientTurnId},'running',${JSON.stringify(safeTurn)}::jsonb,${JSON.stringify(continuation)}::jsonb,now()+interval '30 seconds',now()+interval '24 hours')`);
      await event(tx, runId, 'run.started', { clientTurnId: turn.clientTurnId });
    });
  } catch (error) {
    const [raced] = await getDb().execute(sql`select id,request from agent_runs where game_id=${storyId} and client_turn_id=${turn.clientTurnId}`);
    if (!raced || hash(raced.request) !== fingerprint) throw error;
    return snapshot(text(raced.id), storyId);
  }
  if (wait) await advance(runId, storyId, options);
  else void advance(runId, storyId, options).catch(error => console.error('[Agent recovery]', error));
  return snapshot(runId, storyId);
}

/** Browser, CLI, MCP and compatible HTTP turns share this admission path. */
export async function submitAgentTurn(input: unknown, options: ProcessTurnOptions = {}): Promise<TurnSubmissionResponse> {
  const turn = turnRequestSchema.parse(input);
  const run = await startAgentRun({ turn }, turn.storyId, options);
  if (run.status === 'completed') return turnResponseSchema.parse(object(run.result).turn);
  if (run.status === 'failed' || run.status === 'cancelled') throw new Error(text(run.error) || `Agent run ${run.status}.`);
  return pendingTurnResponseSchema.parse({ status: run.status, runId: run.id, storyId: turn.storyId, clientTurnId: turn.clientTurnId, interactions: run.interactions });
}

export async function getAgentRun(input: unknown) {
  const { runId, storyId } = runIdSchema.parse(input);
  await expire(runId, storyId);
  const run = await scopedRun(runId, storyId);
  if (['running', 'committing'].includes(text(run.status)) && new Date(text(run.lease_until)).getTime() < Date.now()) {
    if (isPiRun(run)) { void advance(runId, storyId).catch(error => console.error('[Agent recovery]', error)); return snapshot(runId, storyId); }
    const [claimed] = await getDb().execute(sql`update agent_runs set lease_until=now()+interval '3 minutes',updated_at=now() where id=${runId} and game_id=${storyId} and status in ('running','committing') and lease_until < now() returning id`);
    if (claimed) void advance(runId, storyId).catch(error => console.error('[Agent recovery]', error));
  }
  return snapshot(runId, storyId);
}

export async function retryFailedAgentRun(input: unknown) {
  const { runId, storyId } = runIdSchema.parse(input);
  await scopedRun(runId, storyId);
  throw new MutationError('REVISION_CONFLICT', 'Legacy planner retries are retired. Stopped Pi budgets cannot be reset.');
}

export async function getCurrentAgentRun(input: unknown) {
  const { storyId } = z.object({ storyId: z.string().min(1).max(200) }).strict().parse(input);
  const [run] = await getDb().execute(sql`select id from agent_runs where game_id=${storyId} and status in ('running','awaiting_input','committing','completed') and (status='completed' or expires_at>now()) order by case when status='completed' then 1 else 0 end, created_at desc limit 1`);
  return run ? getAgentRun({ runId: text(run.id), storyId }) : null;
}

export async function getAgentRunHistory(input: unknown) {
  const { storyId, clientTurnIds } = z.object({ storyId: z.string().min(1).max(200), clientTurnIds: z.array(z.string().min(1).max(200)).max(500) }).strict().parse(input);
  if (!clientTurnIds.length) return { interactions: [], rolls: [], images: [], research: [] };
  const ids = [...new Set(clientTurnIds)];
  const scope = sql`r.client_turn_id in (${sql.join(ids.map(id => sql`${id}`), sql`,`)})`;
  const interactions = await getDb().execute(sql`select r.client_turn_id,i.kind,i.prompt,i.options,i.response from agent_interactions i join agent_runs r on r.id=i.run_id where r.game_id=${storyId} and ${scope} and r.status='completed' and i.status='answered' order by r.created_at,i.created_at limit 1000`);
  const rolls = await getDb().execute(sql`select r.client_turn_id,t.result from agent_tool_calls t join agent_runs r on r.id=t.run_id where r.game_id=${storyId} and ${scope} and r.status='completed' and t.tool='gmRollDice' and t.status='completed' order by r.created_at,t.created_at limit 1000`);
  const images = await getDb().execute(sql`select r.client_turn_id,t.call_id,t.tool,t.result->>'jobId' as job_id,j.status as job_status,j.last_error as job_error,j.metadata->'imageResult' as image_result,a.usage as image_usage
    from agent_tool_calls t join agent_runs r on r.id=t.run_id
    left join backend_jobs j on j.id=t.result->>'jobId' and j.project_id=r.project_id and j.story_id=r.game_id
      and j.payload->'origin'->>'runId'=t.run_id and j.payload->'origin'->>'callId'=t.call_id
    left join assets a on a.origin_job_id=j.id and a.project_id=r.project_id
    where r.game_id=${storyId} and ${scope} and r.status='completed' and t.tool in ('generateImage','generateFileImage') and t.status='completed' order by r.created_at,t.created_at limit 1000`);
  const manualImages = await getDb().execute(sql`select j.payload->'browserOrigin'->>'clientTurnId' as client_turn_id,
    j.payload->'browserOrigin'->>'callId' as call_id,'generateImage' as tool,j.id as job_id,
    j.status as job_status,j.last_error as job_error,j.metadata->'imageResult' as image_result,a.usage as image_usage
    from backend_jobs j join stories s on s.id=j.story_id and s.shelf_id=j.project_id
      left join assets a on a.origin_job_id=j.id and a.project_id=j.project_id and a.game_id=j.story_id
    where j.story_id=${storyId} and j.type='generate_image' and j.payload->>'kind'='manual_scene'
      and j.payload->'browserOrigin'->>'clientTurnId' in (${sql.join(ids.map(id => sql`${id}`), sql`,`)})
    order by j.created_at,j.id limit 1000`);
  const researchRows = await getDb().execute(sql`select r.client_turn_id,r.project_id,t.call_id,t.result
    from agent_tool_calls t join agent_runs r on r.id=t.run_id
    where r.game_id=${storyId} and ${scope} and r.status='completed' and t.tool='research' and t.status='completed'
    order by r.created_at,t.created_at limit 1000`);
  const research = [];
  for (let start = 0; start < researchRows.length; start += 8) {
    const batch = await Promise.all(researchRows.slice(start, start + 8).map(async row => {
      const result = await publicResearchReceipt(row.result, { projectId: String(row.project_id), gameId: storyId });
      return result ? { client_turn_id: row.client_turn_id, call_id: row.call_id, result } : null;
    }));
    research.push(...batch.filter((row): row is NonNullable<typeof row> => row !== null));
  }
  const cards = await readStoryImageCardHistory(storyId, ids);
  const cardOrigins = new Set(cards.map(card => `${card.client_turn_id}\0${card.call_id}`));
  return { interactions, rolls, images: [...images, ...manualImages].filter(row => !cardOrigins.has(`${row.client_turn_id}\0${row.call_id}`)).concat(cards), research };
}

export async function respondAgentRun(input: unknown) {
  const request = responseSchema.parse(input);
  // Finish the pause checkpoint before accepting an answer into native history.
  await activeGmRuns.get(request.runId)?.finished;
  await expire(request.runId, request.storyId);
  const shouldAdvance = await getDb().transaction(async tx => {
    const run = await scopedRun(request.runId, request.storyId, true, tx);
    const [interaction] = await tx.execute(sql`select * from agent_interactions where id=${request.interactionId} and run_id=${request.runId} for update`);
    if (!interaction) throw new MutationError('SCOPE_DENIED', 'Interaction not found in this run.');
    if (interaction.status === 'answered') {
      if (interaction.kind === 'roll' && request.response.roll === true && !request.response.optionId && !request.response.text) return false;
      if (hash(interaction.response) === hash(request.response)) return false;
      throw new MutationError('REVISION_CONFLICT', 'This interaction has a different accepted answer.');
    }
    if (run.status !== 'awaiting_input' || interaction.status !== 'pending') throw new MutationError('REVISION_CONFLICT', 'This run is not awaiting this answer.');
    assertResumable(run);
    if (Number(interaction.revision) !== request.expectedRevision) throw new MutationError('REVISION_CONFLICT', 'Interaction revision changed. Reload it.');
    if (new Date(text(interaction.expires_at)).getTime() <= Date.now()) throw new MutationError('REVISION_CONFLICT', 'Interaction expired.');
    const sceneRevision = object(run.continuation).sceneRevision as number | undefined;
    if (sceneEvidenceEnabled() !== (sceneRevision !== undefined)) {
      throw new MutationError('REVISION_CONFLICT', 'Scene evidence mode changed while this turn was pending. Start from the current scene.');
    }
    if (sceneRevision !== undefined) await assertSceneRevision(request.storyId, sceneRevision, tx);
    let accepted: unknown;
    let tool: 'askUserQuestion' | 'askPlayerToRoll';
    if (interaction.kind === 'roll') {
      if (request.response.roll !== true || request.response.optionId || request.response.text) throw new MutationError('INVALID_FIELD', 'Use the server roll action for this interaction.');
      const meta = object(interaction.options_meta);
      const diceExpression = z.string().min(1).max(200).parse(meta.diceExpression);
      accepted = { reason: interaction.prompt, skillName: meta.skillName ?? null, targetCharacterId: meta.targetCharacterId ?? null, targetCharacterName: meta.targetCharacterName ?? null, ...rollSystemDice(diceExpression) };
      tool = 'askPlayerToRoll';
    } else if (interaction.kind === 'question') {
      if (request.response.roll) throw new MutationError('INVALID_FIELD', 'Choose an answer for this question.');
      const options = interaction.options as Array<{ id: string }>;
      const allowCustom = Boolean(object(interaction.options_meta).allowCustom);
      if (Boolean(request.response.optionId) === Boolean(request.response.text)) throw new MutationError('INVALID_FIELD', 'Select one option or give one custom answer.');
      if (request.response.optionId && !options.some(option => option.id === request.response.optionId)) throw new MutationError('INVALID_FIELD', 'Unknown question option.');
      if (request.response.text && !allowCustom) throw new MutationError('INVALID_FIELD', 'This question requires an option.');
      accepted = request.response;
      tool = 'askUserQuestion';
    } else throw new MutationError('INVALID_FIELD', 'Unsupported interaction kind.');
    await tx.execute(sql`update agent_interactions set status='answered',response=${JSON.stringify(accepted)}::jsonb,answered_by='local-gateway',revision=revision+1,updated_at=now() where id=${request.interactionId}`);
    await tx.execute(sql`update agent_tool_calls set status='completed',result=${JSON.stringify(accepted)}::jsonb,updated_at=now() where run_id=${request.runId} and call_id=${interaction.call_id}`);
    const observations = [...(run.observations as unknown[]), { tool, callId: interaction.call_id, result: accepted }];
    const continuation = object(run.continuation);
    const state = continuation.state as AgentRuntimeState;
    delete continuation.leaseOwner;
    state.budget.pausedAt ??= Date.now();
    state.messages = state.messages.map(message => message.role === 'tool' && message.toolCallId === interaction.call_id
      ? { ...message, content: JSON.stringify(accepted), isError: false } : message);
    if (!state.messages.some(message => message.role === 'tool' && message.toolCallId === interaction.call_id))
      state.messages.push({ role: 'tool', toolName: tool, toolCallId: text(interaction.call_id), content: JSON.stringify(accepted) });
    const decision = state.messages.findLast(message => message.role === 'assistant' && message.toolCalls?.some(call => call.id === interaction.call_id));
    if (decision?.role === 'assistant') for (const call of (decision.toolCalls ?? []).slice((decision.toolCalls ?? []).findIndex(call => call.id === interaction.call_id) + 1)) {
      if (!state.messages.some(message => message.role === 'tool' && message.toolCallId === call.id))
        state.messages.push({ role: 'tool', toolName: call.name, toolCallId: call.id, content: 'Skipped after an interaction paused this batch.', isError: true });
    }
    state.messages.push({ role: 'user', content: `The player answered the persisted ${interaction.kind}: ${JSON.stringify(accepted)}. Continue from this accepted answer.` });
    await tx.execute(sql`update agent_runs set status='running',observations=${JSON.stringify(observations)}::jsonb,continuation=${JSON.stringify(continuation)}::jsonb,lease_until=now()+interval '30 seconds',revision=revision+1,updated_at=now() where id=${request.runId}`);
    await event(tx, request.runId, 'interaction.answered', { interactionId: request.interactionId, response: accepted });
    return true;
  });
  if (shouldAdvance) {
    if (request.wait) await advance(request.runId, request.storyId);
    else void advance(request.runId, request.storyId).catch(error => console.error('[Agent recovery]', error));
  }
  return snapshot(request.runId, request.storyId);
}

export async function cancelAgentRun(input: unknown) {
  const { runId, storyId } = runIdSchema.parse(input);
  await getDb().transaction(async tx => {
    const run = await scopedRun(runId, storyId, true, tx);
    if (run.status === 'cancelled') return;
    if (!['running', 'awaiting_input', 'committing'].includes(text(run.status))) throw new MutationError('REVISION_CONFLICT', 'This run can no longer be cancelled.');
    const [committed] = await tx.execute(sql`select id from story_entries where story_id=${storyId} and id=${`narration_${text(run.client_turn_id)}`} limit 1`);
    if (committed) throw new MutationError('REVISION_CONFLICT', 'This turn has already committed. Reload its result.');
    await tx.execute(sql`update agent_runs set status='cancelled',revision=revision+1,updated_at=now() where id=${runId}`);
    await tx.execute(sql`update agent_interactions set status='cancelled',revision=revision+1,updated_at=now() where run_id=${runId} and status='pending'`);
    await event(tx, runId, 'run.cancelled', {});
  });
  activeGmRuns.get(runId)?.controller.abort(new Error('Run cancelled.'));
  return snapshot(runId, storyId);
}

export async function listAgentRunEvents(input: unknown) {
  const request = runIdSchema.extend({ after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50) }).parse(input);
  await scopedRun(request.runId, request.storyId);
  const rows = await getDb().execute<RunEventRow>(sql`select seq,run_id,event_type,data,created_at from agent_run_events where run_id=${request.runId} and seq > ${request.after} order by seq limit ${request.limit}`);
  return rows.map(publicRunEvent);
}

async function reserveCall(run: Row, call: { tool: string; callId: string; args: unknown }) {
  const argsHash = hash({ tool: call.tool, args: call.args });
  return getDb().transaction(async tx => {
    const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
    if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped before the tool call.');
    const [existing] = await tx.execute(sql`select * from agent_tool_calls where run_id=${run.id} and call_id=${call.callId}`);
    if (existing) {
      if (existing.args_hash !== argsHash) throw new MutationError('REVISION_CONFLICT', 'Provider reused a call ID with different arguments.');
      return existing as Row;
    }
    const [{ count }] = await tx.execute(sql`select count(*)::int as count from agent_tool_calls where run_id=${run.id}`);
    const limit = object(object(current.continuation).limits).maxToolCalls ?? DEFAULT_AGENT_RUNTIME_LIMITS.maxToolCalls;
    if (Number(count) >= Number(limit)) throw new Error('Tool call limit reached.');
    const [saved] = await tx.execute(sql`insert into agent_tool_calls(run_id,call_id,tool,args_hash,args,status) values(${run.id},${call.callId},${call.tool},${argsHash},${JSON.stringify(call.args)}::jsonb,'reserved') returning *`);
    await event(tx, text(run.id), 'tool.reserved', { callId: call.callId, tool: call.tool });
    return saved as Row;
  });
}

/** Reject a retired name-helper call: record an unavailable receipt, never call a provider or change canon. */
async function rejectRetiredCall(run: Row, call: RetiredToolCall) {
  const [existing] = await getDb().execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId}`);
  if (existing && ['completed', 'failed'].includes(text(existing.status))) return;
  if (!existing) await reserveCall(run, call);
  await getDb().transaction(async tx => {
    const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
    if (current.status !== 'running') return;
    const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
    if (savedCall && ['completed', 'failed'].includes(text(savedCall.status))) return;
    await completeCall(tx, current, call, RETIRED_NAME_TOOL_RESULT);
  });
}

async function executeCall(run: Row, call: ToolCall, viewpoint?: ReturnType<typeof viewpointRecallScope> | null, scene?: PreparedScene) {
  if (viewpoint === null || (viewpoint && (call.tool !== 'recall' || call.args.command !== 'memory.retrieve'))) {
    throw new MutationError('INVALID_FIELD', 'Only personal memories are available in this viewpoint.');
  }
  const authority: AgentAuthority = { role: 'gm', projectId: text(run.project_id), gameId: text(run.game_id) };
  const settings = await getAgentSettings({ projectId: run.project_id, gameId: run.game_id });
  assertAgentToolAllowed(authority, call.tool, { projectId: authority.projectId, gameId: authority.gameId, id: 'id' in call.args ? text(call.args.id) : undefined }, settings.effective, implemented);
  const ledger = await reserveCall(run, call);
  if (ledger.status === 'failed' || ledger.status === 'completed') return;
  if (scene && !GM_LED_TOOLS.includes(call.tool) && call.tool !== 'askJev') {
    // Unrecognized calls fail closed here too, including malformed/source variants
    // and commands replayed from a provider that ignored the advertised schema.
    const command = call.tool === 'search' && !('kind' in call.args) ? 'world.search'
      : (call.tool === 'read' || call.tool === 'recall') && 'command' in call.args ? call.args.command : '';
    const args: Record<string, unknown> = 'args' in call.args ? call.args.args : call.args;
    const scope = { sceneEvidence: scene.ctxWithTimeline.sceneEvidence,
      entities: scene.sceneRegistry?.entities ?? scene.ctxWithTimeline.entities };
    const result = viewpoint || command === 'memory.retrieve' || args.recordType === 'claim' || args.recordType === 'history'
      ? sceneClaimLookup(scope, scene.sceneRecallClaims, command, args, viewpoint?.actorEntityId)
      : sceneGmLookup(scope, command, args);
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status === 'running') await completeCall(tx, current, call, result, viewpoint ?? undefined);
    });
    return;
  }
  if (call.tool === 'read' && 'command' in call.args && call.args.command === 'world.actor.brief' && !actorBriefArgsSchema.safeParse(call.args.args).success) {
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status === 'running') await completeCall(tx, current, call, { status: 'invalid_args', error: 'world.actor.brief requires args.actorId or args.name.' });
    });
    return;
  }
  if (call.tool === 'askUserQuestion') {
    const distinct = new Set(call.args.options.map(option => option.id));
    if (distinct.size !== call.args.options.length) throw new MutationError('INVALID_FIELD', 'Question option IDs must be distinct.');
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped before the question.');
      const [prior] = await tx.execute(sql`select id from agent_interactions where run_id=${run.id} and call_id=${call.callId}`);
      if (prior) return;
      const answered = await tx.execute(sql`select prompt,options,options_meta,response from agent_interactions where run_id=${run.id} and status='answered'`);
      const repeated = answered.find(item => sameAgentQuestion(call.args, { prompt: text(item.prompt), options: item.options as Array<{ id: string; label: string }>, allowCustom: Boolean(object(item.options_meta).allowCustom) }));
      if (repeated) {
        await completeCall(tx, current, call, { alreadyAnswered: repeated.response });
        await event(tx, text(run.id), 'interaction.reused', { callId: call.callId });
        return;
      }
      const interactionId = `interaction_${randomUUID()}`;
      await tx.execute(sql`insert into agent_interactions(id,run_id,call_id,kind,prompt,options,options_meta,status,expires_at) values(${interactionId},${run.id},${call.callId},'question',${call.args.prompt},${JSON.stringify(call.args.options)}::jsonb,${JSON.stringify({ allowCustom: call.args.allowCustom })}::jsonb,'pending',now()+interval '24 hours')`);
      await tx.execute(sql`update agent_runs set status='awaiting_input',lease_until=null,revision=revision+1,updated_at=now() where id=${run.id}`);
      await event(tx, text(run.id), 'interaction.pending', { interactionId, callId: call.callId, prompt: call.args.prompt, options: call.args.options, allowCustom: call.args.allowCustom });
    });
    return;
  }
  if (call.tool === 'askPlayerToRoll') {
    parseSystemDice(call.args.diceExpression);
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped before the roll request.');
      const [prior] = await tx.execute(sql`select id from agent_interactions where run_id=${run.id} and call_id=${call.callId}`);
      if (prior) return;
      const interactionId = `interaction_${randomUUID()}`;
      const slug = call.args.targetCharacterSlug ?? '';
      const normalized = slug.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const matches = normalized ? await tx.execute(sql`select distinct e.id,e.name from entities e left join entity_aliases a on a.story_id=e.story_id and a.entity_id=e.id where e.story_id=${run.game_id} and e.type='character' and e.visibility in ('public','player_known') and (e.id=${slug} or trim(regexp_replace(lower(e.name),'[^a-z0-9]+',' ','g'))=${normalized} or a.normalized_alias=${normalized}) order by e.id limit 2`) : [];
      const character = matches.length === 1 ? matches[0] : null;
      const meta = { diceExpression: call.args.diceExpression, skillName: call.args.skillName ?? null, targetCharacterSlug: slug || null, targetCharacterId: character?.id ?? null, targetCharacterName: character?.name ?? null };
      await tx.execute(sql`insert into agent_interactions(id,run_id,call_id,kind,prompt,options,options_meta,status,expires_at) values(${interactionId},${run.id},${call.callId},'roll',${call.args.reason},'[]'::jsonb,${JSON.stringify(meta)}::jsonb,'pending',now()+interval '24 hours')`);
      await tx.execute(sql`update agent_runs set status='awaiting_input',lease_until=null,revision=revision+1,updated_at=now() where id=${run.id}`);
      await event(tx, text(run.id), 'interaction.pending', { interactionId, callId: call.callId, kind: 'roll', reason: call.args.reason, ...meta });
    });
    return;
  }
  if (call.tool === 'askJev') {
    let result: Record<string, unknown>;
    const turn = turnRequestSchema.parse(run.request);
    const actionContext = jevActionContext(turn.playerText, run.observations as unknown[]);
    let attempt: Record<string, unknown> = { question: call.args.question, purpose: call.args.purpose,
      actorId: call.args.actorId, playerActionHash: actionContext.actionHash, advisory: true };
    try {
      if (object(ledger.result).networkAttempted === true) {
        attempt = object(ledger.result);
        result = { ...attempt, status: 'unavailable', reason: 'JEV request was interrupted; its result is unknown and will not be requested again.' };
      } else {
        const service = await resolveServiceGeneration('actorDecision');
        if (!service.profile || !isJevModel(service.generation.model) || (scene && service.provenance?.enabled !== true)) {
          result = { ...attempt, status: 'unavailable', reason: 'JEV is not enabled for Actor Decisions.' };
        } else {
          const actorView = scene ? sceneActorDecisionView(scene.ctxWithTimeline, call.args.actorId)
            : await getActorDecisionView(text(run.game_id), { actorId: call.args.actorId, eventLimit: 6 });
          const card = text(object(actorView.data).card);
          const choices = scene ? scopedJevChoice(card, call.args.question, call.args.options) : call.args.options;
          if (scene && (actorView.unresolved.length || !choices)) {
            result = { status: 'insufficient_evidence', advisory: true,
              reason: 'Use a named focal actor and distinct actions grounded only in their own card.' };
          } else if (actorView.unresolved.length || !choices) {
            result = { ...attempt, status: 'insufficient_evidence', reason: actorView.unresolved.join(' '), sourceIds: boundedJevSourceIds(actorView.sourceIds) };
          } else {
              const answered = !scene && actionContext.playerInteractions.length
                ? await getDb().execute(sql`select call_id,prompt,options from agent_interactions
                    where run_id=${run.id} and status='answered' order by created_at,id limit 8`) : [];
              const interactionEvidence = (scene ? [] : actionContext.playerInteractions).map(item => {
                const match = answered.find(row => row.call_id === item.callId);
                const selected = (Array.isArray(match?.options) ? match.options : [])
                  .find(option => object(option).id === object(item.result).optionId);
                return { ...item, prompt: match?.prompt ?? null, selectedLabel: object(selected).label ?? null };
              });
            const actorEvidence = object(actorView.data);
            const availableSourceIds = new Set(boundedJevSourceIds([call.args.actorId, ...actorView.sourceIds]));
            const memoryOptions = [
              ...((Array.isArray(actorEvidence.beliefs) ? actorEvidence.beliefs : []) as unknown[]).map(item => ({
                id: text(object(item).id), description: text(object(item).belief),
              })),
              ...((Array.isArray(actorEvidence.witnessedEvents) ? actorEvidence.witnessedEvents : []) as unknown[]).map(item => ({
                id: text(object(item).id), description: `${text(object(item).title)}: ${text(object(item).body)}`,
              })),
              ...((Array.isArray(actorEvidence.commitments) ? actorEvidence.commitments : []) as unknown[]).map(item => ({
                id: text(object(item).id), description: text(object(item).terms),
              })),
            ].filter(item => availableSourceIds.has(item.id) && item.description.trim()).slice(0, 5)
              .map(item => ({ ...item, description: item.description.slice(0, 220) }));
            const decisionMode = decisionModeFrom(service.setting?.metadata);
            const evidenceHash = hash({ actorEvidence: actorView.data, sourceIds: actorView.sourceIds });
            // Equivalent decision tasks reuse one answer, whatever their tool-call IDs.
            const decisionKey = hash({ actorId: call.args.actorId, playerActionHash: actionContext.actionHash, evidenceHash,
              question: call.args.question, purpose: call.args.purpose, options: choices, interactions: interactionEvidence,
              policy: { decisionTaskVersion: 'immediate_response_v1', mode: decisionMode, profileRevision: service.provenance?.profileRevision ?? null },
              model: service.generation.model });
            const [equivalent] = await getDb().execute(sql`select call_id, result from agent_tool_calls where run_id=${run.id} and tool='askJev'
              and status='completed' and call_id<>${call.callId} and result->>'decisionKey'=${decisionKey}
              and result->>'status' in ('proposed','held','insufficient_evidence') order by updated_at desc limit 1`);
            attempt = { ...attempt, networkAttempted: true, evidenceHash, decisionKey, decisionMode,
              configuredModel: service.generation.model,
              sourceIds: boundedJevSourceIds([call.args.actorId, ...actorView.sourceIds]) };
            const used = scene ? spentDecisionRequests(run) : 0;
            if (equivalent) {
              result = { ...object(equivalent.result), networkAttempted: false, reusedFromCallId: text(equivalent.call_id) };
            } else if (scene && used + (decisionMode === 'psychology_then_action' ? 2 : 1) > (service.provenance?.limits.maxRequests ?? 4)) {
              result = { ...attempt, networkAttempted: false, status: 'unavailable', reason: 'Decisions request limit reached.' };
            } else {
            // ponytail: an interrupted request may lose advice; replaying it risks a second paid decision.
            const [claimed] = await getDb().execute(sql`update agent_tool_calls set result=${JSON.stringify(attempt)}::jsonb,updated_at=now()
              where run_id=${run.id} and call_id=${call.callId} and status='reserved' and result is null returning call_id`);
            if (!claimed) {
              result = { ...attempt, status: 'unavailable', reason: 'JEV request was already attempted; its result is unknown.' };
            } else {
              if (scene) await assertSceneRevision(text(run.game_id), scene.ctxWithTimeline.story.serverVersion);
              const decision = await chooseJevOption({ profile: service.profile, model: service.generation.model!,
                storyId: text(run.game_id), operation: 'agent.askJev', psychology: decisionMode === 'psychology_then_action',
                evidence: { question: call.args.question, playerAction: scene ? sceneActionTopics(card, turn.playerText) : turn.playerText,
                  playerInteractions: interactionEvidence, actorEvidence: actorView.data },
                sourceIds: [call.args.actorId, ...actorView.sourceIds],
                options: [...choices, { id: 'hold', description: 'Hold or defer because this actor lacks a supported reason to choose a proposed action now.' }],
                memoryOptions });
              const selected = decision ? call.args.options[choices.findIndex(option => option.id === decision.optionId)] : undefined;
              result = decision ? { ...attempt, status: decision.optionId === 'hold' ? 'held' : 'proposed',
                decisionTaskVersion: 'immediate_response_v1', candidateOptions: call.args.options,
                optionId: selected?.id ?? decision.optionId,
                selectedDescription: selected?.description ?? null,
                selectedMemoryId: decision.memoryId,
                selectedMemoryText: memoryOptions.find(option => option.id === decision.memoryId)?.description ?? null,
                confidence: decision.confidence, sourceIds: decision.sourceIds, model: decision.model,
				...(decision.psychology ? { psychology: decision.psychology } : {}),
                usage: decision.usage } : { ...attempt, status: 'insufficient_evidence' };
            }
            }
          }
        }
      }
    } catch (error) {
      result = { ...attempt, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
    }
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') return;
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'gmRollDice') {
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped before the roll.');
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status === 'completed') return;
      const portraitUrl = !scene && call.args.fileName ? await resolveGmRollFilePortrait(tx, text(run.project_id), text(run.game_id), call.args.fileName) : null;
      const result = { reason: call.args.reason, fileName: call.args.fileName ?? null, portraitUrl, ...rollSystemDice(call.args.diceExpression) };
      await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'update') {
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped before the update.');
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status === 'completed') return;
      const [item] = await tx.execute(sql`select game_id,branch_id,pov_character from content_items where id=${call.args.id} and project_id=${run.project_id} and deleted_at is null`);
      if (!item || item.game_id !== run.game_id || item.branch_id || item.pov_character) {
        await completeCall(tx, current, call, { status: 'invalid_target', reason: 'This is not an unscoped game-owned custom document. Continue the turn without this tool; canonical world changes belong in the turn update pipeline.' });
        return;
      }
      const result = await updateContentInTransaction(tx, { ...call.args, projectId: run.project_id, gameId: run.game_id }, { role: 'gm', runId: run.id, callId: call.callId, initiatedBy: 'local-user' });
      await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'map') {
    const result = call.args.action === 'get'
      ? await getLocationMap(text(run.game_id), { locationId: call.args.locationId })
      : await saveLocationMap(text(run.game_id), locationMapSaveSchema.parse({ locationId: call.args.locationId,
          expectedRevision: call.args.expectedRevision, map: call.args.map, reason: call.args.reason }), { kind: 'agent', runId: text(run.id), callId: call.callId,
            leaseOwner: object(run.continuation).leaseOwner });
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') return;
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'bash') {
    const response = await executeEngineCommand({ storyId: text(run.game_id), command: 'campaign.shell', args: { command: call.args.command }, clientCommandId: `${run.id}:${call.callId}` });
    const result = response.status === 'succeeded' ? response.result : { status: 'unavailable', error: response.error ?? 'campaign.shell failed.' };
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') return;
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'research') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      runCompactResearch({ storyId: text(run.game_id), projectId: text(run.project_id), question: call.args.question, runId: text(run.id), callId: call.callId }),
      new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'unavailable', question: call.args.question, reason: 'Local Research exceeded its 7-second budget.', statements: [], unresolved: [call.args.question], gaps: ['timeout'], mode: 'local_extract' }), 7_000); }),
    ]).catch(error => ({ status: 'unavailable', question: call.args.question, reason: error instanceof Error ? error.message : String(error), statements: [], unresolved: [call.args.question], gaps: ['local Research failed'], mode: 'local_extract' })).finally(() => clearTimeout(timer));
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') return;
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result);
    });
    return;
  }
  if (call.tool === 'recall') {
    let result: unknown;
    try {
      const bounded = boundedRecallArgs(call.args.command, call.args.args);
      const args = viewpoint ? { ...viewpoint, query: bounded.query, tokenBudget: 700 } : bounded;
      const response = await executeEngineCommand({ storyId: text(run.game_id), command: call.args.command,
        args: normalizeGmToolArgs({ command: call.args.command, args }), clientCommandId: `${run.id}:${call.callId}` });
      // A personal memory result contains only the eligible claim text. Do
      // not expose source routes, search diagnostics or the unprojected row.
      const evidence = viewpoint ? { packet: text(object(response.result).packet) } : response.result;
      result = response.status === 'succeeded' ? boundedGmToolResult(evidence) : { status: 'unavailable', error: response.error ?? `${call.args.command} failed.` };
    } catch (error) {
      result = { status: 'unavailable', error: error instanceof Error ? error.message : String(error) };
    }
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') return;
      const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
      if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result, viewpoint ?? undefined);
    });
    return;
  }
  if ((call.tool === 'read' || call.tool === 'list' || call.tool === 'search') && 'kind' in call.args) {
    const prepared = await prepareTurnContext(run.request, { inspection: true });
    const last = prepared.ctxWithTimeline.recentEntries.at(-1);
    const scope = { ...authority, branchId: last?.branchId ?? null, povCharacter: prepared.ctxWithTimeline.scenePov?.character ?? null };
    const { kind: _kind, ...args } = call.args;
    const result = call.tool === 'read' ? await readSourceFile(scope, args) : call.tool === 'list' ? await listSourceFiles(scope, args) : await searchSourceFiles(scope, args);
    await getDb().transaction(async tx => {
      const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
      if (current.status !== 'running') throw new MutationError('REVISION_CONFLICT', 'Run stopped during file read.');
      await completeCall(tx, current, call, result);
    });
    return;
  }
  const command = call.tool === 'read' && 'command' in call.args ? call.args.command : call.tool === 'list' ? 'world.records' : 'world.search';
  const args = command === 'campaign.status' ? GM_CAMPAIGN_STATUS_LIMITS
    : call.tool === 'read' && 'args' in call.args ? call.args.args : call.tool === 'list' ? { ...('type' in call.args && call.args.type ? { type: call.args.type } : {}), limit: call.args.limit } : { q: 'query' in call.args ? call.args.query : '', limit: 10, includeSemantic: false };
  const response = await executeEngineCommand({ storyId: text(run.game_id), command, args, clientCommandId: `${run.id}:${call.callId}` });
  const result = response.status !== 'succeeded' ? { status: 'unavailable', error: response.error ?? `${command} failed.` }
    : boundedGmToolResult(command === 'campaign.status' ? gmCampaignStatus(response.result) : response.result);
  await getDb().transaction(async tx => {
    const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
    if (current.status !== 'running') return;
    const [savedCall] = await tx.execute(sql`select status from agent_tool_calls where run_id=${run.id} and call_id=${call.callId} for update`);
    if (savedCall?.status !== 'completed') await completeCall(tx, current, call, result);
  });
}

/** The campaign projection is the control surface (megabytes: every entry, arc and entity); the GM reads a brief of it. */
const GM_CAMPAIGN_STATUS_LIMITS = { entryLimit: 1, entityLimit: 0, chapterLimit: 2, arcLimit: 1, sagaLimit: 1 };
// Results are stored whole (the model sees a compacted projection); only one past the durable limit is cut.
const GM_TOOL_RESULT_BYTES = 900_000, GM_TOOL_EXCERPT_CHARS = 60_000;
const clip = (value: unknown, max: number) => { const flat = text(value).replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };

export function gmCampaignStatus(projection: unknown) {
  const view = object(projection), story = object(view.story), metadata = object(story.metadata);
  const rows = (key: string) => (Array.isArray(view[key]) ? view[key] : []) as unknown[];
  const arc = object(rows('arcs').at(-1));
  return {
    title: story.title ?? null, currentTurn: story.currentTurn ?? null, currentWorldTime: story.currentWorldTime ?? null,
    currentLocationId: story.currentLocationId ?? null,
    campaignState: clip(JSON.stringify(metadata.campaignState ?? null), 4_000),
    playerReputation: metadata.playerReputation ? clip(metadata.playerReputation, 600) : null,
    counts: view.counts ?? {},
    openThreads: rows('threads').slice(0, 10).map(row => { const thread = object(row);
      return { id: thread.id, status: thread.status ?? null, description: clip(thread.description, 300) }; }),
    latestChapters: rows('chapters').slice(-2).map(row => { const chapter = object(row);
      return { number: chapter.number, title: chapter.title, outcome: clip(chapter.sceneOutcome, 600) }; }),
    latestArc: arc.id ? { number: arc.number, title: arc.title, summary: clip(arc.summary, 1_200) } : null,
    recentEvents: rows('recentEvents').slice(0, 10).map(row => { const event = object(row);
      return { id: event.id, type: event.type ?? null, title: clip(event.title, 120), worldTime: event.worldTime ?? null, body: clip(event.body, 240) }; }),
    note: 'Brief of the campaign control surface. Use recall or search for transcript, chapters, arcs or records in detail.',
  };
}

/** A result past the durable tool-result limit is returned as a marked excerpt instead of failing the run. */
export function boundedGmToolResult(result: unknown) {
  const serialized = JSON.stringify(result ?? null);
  if (Buffer.byteLength(serialized, 'utf8') <= GM_TOOL_RESULT_BYTES) return result;
  return { status: 'truncated', note: `Result was ${serialized.length} characters; showing the first ${GM_TOOL_EXCERPT_CHARS}. Narrow the request for more.`,
    excerpt: serialized.slice(0, GM_TOOL_EXCERPT_CHARS) };
}

// Turn diagnostics and index columns on stored rows; the model never needs them to reason about the story.
const GM_MODEL_OMITTED_KEYS = new Set(['content_search_vector', 'contextReceipt', 'gmTurnReceipt', 'engineCache', 'generationTimings',
  'retrievedMemoryIds', 'dueEventCandidates', 'dueEventFeedbackReceipt', 'dueEventSourceFingerprint', 'wikiContextCitations', 'projectionFingerprint']);
const GM_SEARCH_MODEL_CHARS = 8_000, GM_RECORD_MODEL_CHARS = 32_000;
const withoutDiagnostics = (value: unknown): unknown => Array.isArray(value) ? value.map(withoutDiagnostics)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !GM_MODEL_OMITTED_KEYS.has(key)).map(([key, item]) => [key, withoutDiagnostics(item)]))
  : value;

/**
 * What the investigation model reads for an engine-command receipt; agent_tool_calls keeps the receipt whole.
 * Search hits and record reads returned whole rows, turn diagnostics and the tsvector included: one search sent
 * 898k characters (an arc's metadata alone was 747k) and the next request was 705k input tokens (Oct 2026).
 * Searches and lists get the narrator explorer's compact hits; memory.retrieve and source files keep their own bounds.
 */
export function gmToolResultForModel(call: ToolCall, result: unknown): string {
  const serialized = JSON.stringify(result ?? null);
  // Shell output reads as a terminal: the exit status, then the text, not a JSON-escaped string.
  if (call.tool === 'bash' && typeof object(result).output === 'string') return `exit ${object(result).exitCode}
${object(result).output}`;
  if ('kind' in call.args || (call.tool !== 'search' && call.tool !== 'list' && call.tool !== 'read' && call.tool !== 'recall')) return serialized;
  const command = call.tool === 'search' ? 'world.search' : call.tool === 'list' ? 'world.records' : 'command' in call.args ? call.args.command : '';
  if (command === 'memory.retrieve') return serialized;
  const compact = command === 'world.search' ? compactWorldSearchResult(result, GM_SEARCH_MODEL_CHARS)
    : command === 'world.records' ? compactWorldRecordsResult(result, object(call.args), GM_SEARCH_MODEL_CHARS) : null;
  if (compact) return compact;
  const view = JSON.stringify(withoutDiagnostics(result ?? null));
  if (view.length <= GM_RECORD_MODEL_CHARS) return view;
  return JSON.stringify({ status: 'truncated', note: `Result was ${view.length} characters; showing the first ${GM_RECORD_MODEL_CHARS}. Narrow the request (one recordId, a smaller radius or limit) for the rest.`,
    excerpt: view.slice(0, GM_RECORD_MODEL_CHARS) });
}

async function completeCall(tx: Tx, run: Row, call: { tool: string; callId: string; args: unknown }, result: unknown,
  viewpoint?: ReturnType<typeof viewpointRecallScope>) {
  const serialized = JSON.stringify(result ?? null);
  if (Buffer.byteLength(serialized, 'utf8') > 1_000_000) throw new Error('Tool result exceeds the durable artifact limit; request a smaller source range.');
  const value = result ?? null;
  const observations = [...(run.observations as unknown[]), { tool: call.tool, callId: call.callId,
    ...(call.tool === 'recall' ? { command: object(call.args).command } : {}),
    ...(viewpoint ? { viewpoint: { actorId: viewpoint.actorEntityId, locationId: viewpoint.locationId } } : {}), result: value }];
  await tx.execute(sql`update agent_tool_calls set status='completed',result=${JSON.stringify(value)}::jsonb,updated_at=now() where run_id=${run.id} and call_id=${call.callId}`);
  await tx.execute(sql`update agent_runs set observations=${JSON.stringify(observations)}::jsonb,revision=revision+1,updated_at=now() where id=${run.id}`);
  await event(tx, text(run.id), 'tool.completed', ['read', 'list', 'search', 'recall'].includes(call.tool) || (call.tool === 'askJev' && object(run.continuation).sceneRevision !== undefined)
    ? { callId: call.callId, tool: call.tool, status: object(value).status ?? 'completed' }
    : { callId: call.callId, tool: call.tool, result: value });
}

/** New runs share Pi scheduling; the existing ledger remains the only effect owner. */
async function advancePi(runId: string, storyId: string, options: ProcessTurnOptions, leaseOwner: string) {
  return withQueryEmbeddingReuse({ signal: options.signal, revision: async () => {
    const run = await scopedRun(runId, storyId);
    if (!['running', 'committing'].includes(text(run.status)) || object(run.continuation).leaseOwner !== leaseOwner)
      throw new Error('Run stopped before query embedding reuse.');
    const budget = object(object(run.continuation).state).budget as AgentRuntimeState['budget'] | undefined;
    if (budget?.stopReason) throw new Error(budget.stopReason);
    if (budget && Date.now() >= budget.deadlineAt) throw new Error('deadline_exceeded');
    return agentEmbeddingRevision(storyId);
  } }, () => advancePiWithQueryReuse(runId, storyId, options, leaseOwner));
}

async function advancePiWithQueryReuse(runId: string, storyId: string, options: ProcessTurnOptions, leaseOwner: string) {
  if (activeGmRuns.has(runId)) return;
  const controller = new AbortController();
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  activeGmRuns.set(runId, { controller, finished, leaseOwner });
  const cancel = () => controller.abort(options.signal?.reason ?? new Error('Turn cancelled.'));
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const heartbeat = setInterval(() => {
    void getDb().execute(sql`update agent_runs set lease_until=now()+interval '30 seconds' where id=${runId} and game_id=${storyId} and status in ('running','committing') and continuation->>'leaseOwner'=${leaseOwner} returning id`)
      .then(rows => { if (!rows.length) controller.abort(new Error('Agent run lease was lost.')); })
      .catch(error => controller.abort(error));
  }, 10_000);
  try {
    let run = await scopedRun(runId, storyId);
    if (!['running', 'committing'].includes(text(run.status))) return;
    const claimed = await getDb().transaction(async tx => {
      const current = await scopedRun(runId, storyId, true, tx, false);
      const saved = object(current.continuation);
      if (!['running', 'committing'].includes(text(current.status)) || (saved.leaseOwner && new Date(text(current.lease_until)).getTime() > Date.now())) return false;
      await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...saved, leaseOwner })}::jsonb,lease_until=now()+interval '30 seconds' where id=${runId}`);
      return true;
    });
    if (!claimed) return;
    run = await scopedRun(runId, storyId);
    if (run.status === 'committing') {
      const [committed] = await getDb().execute(sql`select id from story_entries where story_id=${storyId} and id=${`narration_${text(run.client_turn_id)}`} limit 1`);
      if (committed) { await completeTurn(run, { ...options, signal: controller.signal }); return; }
    }
    assertResumable(run);
    // Finish outstanding memory jobs before reading context.
    await settleStoryForTurn(storyId, controller.signal);
    const saved = object(run.continuation);
    const sceneMode = sceneEvidenceEnabled();
    let sceneRevision = saved.sceneRevision as number | undefined;
    if ((saved.sceneFingerprint || saved.narrationSpecialists || sceneRevision !== undefined) && sceneMode !== (sceneRevision !== undefined)) {
      throw new Error('Scene evidence mode changed while this turn was pending. Start from the current scene.');
    }
    // Check the durable checkpoint before even preparing a resumed request.
    if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
    const narrative = await resolveServiceGeneration('narrative');
    const limits = (saved.limits as AgentRuntimeLimits | undefined) ?? configuredAgentRuntimeLimits(narrative.setting?.metadata);
    const preparationState: AgentRuntimeState = saved.state as AgentRuntimeState ?? { messages: [], budget: createAgentRuntimeBudget(limits) };
    if (preparationState.budget.pausedAt != null) {
      preparationState.budget.deadlineAt = Date.now() + Math.max(0, limits.timeoutMs - preparationState.budget.elapsedMs);
      delete preparationState.budget.pausedAt;
    }
    const preparationStarted = Date.now(), previousElapsed = preparationState.budget.elapsedMs;
    const savePreparation = async (state: AgentRuntimeState) => {
      state.budget.elapsedMs = Math.min(limits.timeoutMs, previousElapsed + Date.now() - preparationStarted);
      await getDb().transaction(async tx => {
        const current = await scopedRun(runId, storyId, true, tx), continuation = object(current.continuation);
        if (!['running', 'committing'].includes(text(current.status)) || continuation.leaseOwner !== leaseOwner || controller.signal.aborted) throw new Error('Run stopped during context preparation.');
        await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, limits, state, ...(sceneMode ? { sceneRevision } : {}) })}::jsonb,lease_until=now()+interval '30 seconds' where id=${runId}`);
      });
    };
    await savePreparation(preparationState);
    const preparationBudget: Parameters<typeof withAgentRuntimeBudget>[0] = { state: preparationState, limits, signal: controller.signal, onSave: savePreparation,
      onRequest: async (generation, index, request) => {
        if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
        await getDb().transaction(async tx => {
          const current = await scopedRun(runId, storyId, true, tx), continuation = object(current.continuation);
          const receipt = { index, stage: 'preparation', model: generation.model, provider: generation.profile.providerType,
            inputTokens: request.inputTokens, reservedOutputTokens: request.reservedOutputTokens,
            requestHash: hash(request.serializedBody), requestBytes: Buffer.byteLength(request.serializedBody),
            ...(sceneMode ? { redacted: true } : { serializedBody: request.serializedBody }), status: 'dispatching' };
          await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, receipts: [...receiptsBeforeDispatch(continuation.receipts, 'preparation', index, request), receipt] })}::jsonb where id=${runId}`);
          await event(tx, runId, 'provider.requested', receipt);
        });
      },
      onGeneration: async (result, index) => {
        await getDb().transaction(async tx => {
          const current = await scopedRun(runId, storyId, true, tx), continuation = object(current.continuation);
          const receipts = (Array.isArray(continuation.receipts) ? continuation.receipts : []).map(value => {
            const receipt = object(value); return receipt.stage === 'preparation' && receipt.index === index && receipt.status === 'dispatching' ? { ...receipt, status: 'completed', usage: result.usage } : receipt;
          });
          await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, receipts })}::jsonb,usage=${JSON.stringify([...(current.usage as unknown[]), { stage: 'preparation', model: result.model, ...result.usage }])}::jsonb where id=${runId}`);
        });
      },
    };
    // A full (not inspection) preparation, cached for this turn: the narration pass consumes this same
    // context, so a draft the investigation finishes with is compared against what it was written from
    // instead of a second build that can differ (a wiki read timing out, Oct 2026).
    const settings = await getAgentSettings({ projectId: run.project_id, gameId: run.game_id });
    const decisionService = await resolveServiceGeneration('actorDecision');
    const jevAvailable = Boolean(decisionService.profile && isJevModel(decisionService.generation.model));
    const allowed = implemented.filter(tool => {
      if (tool === 'askJev' && !jevAvailable) return false;
      if (sceneMode && (!SCENE_TOOLS.includes(tool) || (tool === 'askJev' && decisionService.provenance?.enabled !== true))) return false;
      try { assertAgentToolAllowed({ role: 'gm', projectId: text(run.project_id), gameId: storyId }, tool,
        { projectId: text(run.project_id), gameId: storyId }, settings.effective, implemented); return true; } catch { return false; }
    });
    // Include enabled schemas in the first request allowance. A provider that refuses
    // tools can leave spare room. Never add a tool or a model call to fill it.
    const possibleTools = allowed.filter(tool => settings.effective.gmInvestigation
      ? sceneMode || !GM_LED_EXCLUDED_TOOLS.includes(tool) : GM_LED_TOOLS.includes(tool));
    const requestedTurn = turnRequestSchema.parse(run.request);
    const cutaway = Boolean(parseParallelPovCommand(requestedTurn.playerText));
    const gmLed = gmLedEligible(requestedTurn);
    const toolTokens = countTokens(JSON.stringify(cutaway
      ? [viewpointTool] : possibleTools.map(tool => sceneMode ? sceneToolDefinition(tool) : definitions[tool])));
    const turnRoom = { extraReserveTokens: Math.max(0, toolTokens - 330),
      extraOutputTokens: gmLed ? GM_LED_UPDATE_TOKEN_RESERVE : 0 };
    let prepared = await withAgentRuntimeBudget(preparationBudget, () => prepareTurnContext(run.request, { cachePrepared: true, ...turnRoom }));
    if (sceneMode) {
      const ctx = prepared.ctxWithTimeline;
      sceneRevision ??= ctx.story.serverVersion;
      if (!Number.isSafeInteger(sceneRevision) || ctx.story.id !== storyId || sceneRevision !== ctx.story.serverVersion ||
        (!prepared.oocMode && (ctx.sceneEvidence?.focus.revision !== sceneRevision || ctx.sceneEvidence.focus.storyId !== storyId))) {
        throw new Error('Scene evidence no longer matches the frozen turn. Start from the current scene.');
      }
      await assertSceneRevision(storyId, sceneRevision);
      await savePreparation(preparationState);
    }
    // The scene floor, secrets, actor decisions and deterministic reads are decided once, before the
    // investigation, which reads them too; narration reuses them. Otherwise the investigation's
    // finished draft never matched the narration prompt and every such turn was narrated twice (Oct 2026).
    // A run checkpointed before this keeps narration deciding them, as it did.
    // baseMessages excludes earlier dialogue and this turn's prompt on recovery.
    const gmLedState = gmLed ? (saved.gmLed as GmLedState | undefined) ?? {
      baseMessages: prepared.prompt.messages.length + 1, compact: Boolean(prepared.prompt.continuity),
      npcNaming: gmLedNpcNaming(settings.effective.gmNames, prepared.ctxWithTimeline.story),
    } : undefined;
    const povShape = !prepared.oocMode && cutaway;
    const gmLedShape = gmLed || povShape;
    let narrationSpecialists = saved.narrationSpecialists as NarrationSpecialists | undefined;
    if (!narrationSpecialists && !preparationState.messages.length && run.status !== 'committing') {
      const request = turnRequestSchema.parse(run.request);
      const decided = await withAgentRuntimeBudget(preparationBudget, () => decideNarrationSpecialists({ request, prepared,
        options: { researchAlreadyPerformed: true, runGmTool: piGmToolRunner(run), onGmActivity: options.onGmActivity, signal: controller.signal, gmLed } }));
      narrationSpecialists = decided;
      await getDb().transaction(async tx => {
        const current = await scopedRun(runId, storyId, true, tx), continuation = object(current.continuation);
        if (continuation.leaseOwner !== leaseOwner || controller.signal.aborted) throw new Error('Run stopped during context preparation.');
        await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, narrationSpecialists: decided, ...(gmLedState ? { gmLed: gmLedState } : {}) })}::jsonb where id=${runId}`);
      });
    }
    const turnSystemDynamic = gmLed ? gmLedTurnContext(prepared.narrativeSystemDynamic) : prepared.narrativeSystemDynamic;
    await savePreparation(preparationState);
    const sceneFingerprint = ({ ctxWithTimeline: ctx }: typeof prepared) => hash({
      turn: ctx.story.currentTurn, location: ctx.story.currentLocationId, pov: ctx.scenePov?.character ?? null,
      branch: ctx.recentEntries.at(-1)?.branchId ?? null,
      ...(cutaway ? { actor: ctx.sceneActorId ?? null, cutawayLocation: ctx.sceneLocationId ?? null } : {}),
    });
    const originalScene = sceneFingerprint(prepared);
    if (saved.sceneFingerprint && saved.sceneFingerprint !== originalScene) throw new Error('Scene changed while this agent run was pending. Start from the current scene.');
    const providerFingerprint = hash({ profileId: prepared.narrativeProfile.id, provider: prepared.narrativeProfile.providerType,
      model: prepared.narrativeGeneration.model, reasoningEffort: prepared.narrativeGeneration.reasoningEffort });
    // A GM-led turn always has its dice (unless its model refuses tools); lookups and the rest come only with the
    // investigation switch. Otherwise, with investigation off the GM pass gets no tools, so it writes the narration in one request.
    // A settled result, not current Decisions settings, owns the attempt (including on resume).
    const settledPlayerCheck = prepared.oocMode || cutaway ? undefined : settledCheckForRun(narrationSpecialists, run.observations as unknown[]);
    const playerCheckDecided = Boolean(settledPlayerCheck);
    const gmJudgesCheck = gmLed && !playerCheckDecided && narrationSpecialists?.actionCheckUnavailable === true;
    const suppressCheckRequests = playerCheckDecided || gmJudgesCheck;
    const stripCheckCards = settledPlayerCheck?.source === 'routine';
    const requestPrepared = (context: typeof prepared) => preparedNarratorRules(context,
      cutaway ? 'parallel' : stripCheckCards || (gmLed && suppressCheckRequests) ? 'decidedCheck' : null);
    const viewpoint = cutaway ? (prepared.prompt.continuity && viewpointRecallScope(prepared.ctxWithTimeline)) || null : undefined;
    // OOC is a read-only answer, even when investigation is enabled for scene turns.
    const eligibleTools: ToolCall['tool'][] = prepared.oocMode ? [] : cutaway
      ? viewpoint && settings.effective.gmInvestigation && settings.effective.gmResearch && allowed.includes('recall')
        && !gmLedToolRefusals.has(providerFingerprint) ? ['recall'] : []
      : gmLed && !gmLedToolRefusals.has(providerFingerprint) ? possibleTools : [];
    const enabled = eligibleTools.filter(tool => {
      if (tool === 'askJev' && sceneMode) return requestedTurn.actionType !== 'think' && !isStoryDirectionTurn(requestedTurn)
        && sceneFloorActors(prepared.ctxWithTimeline).length > 0;
      return !suppressCheckRequests || tool !== 'askPlayerToRoll';
    });
    // Use the exact rule selection saved for this turn, including on a resume.
    const specialistContext = narrationSpecialists ? renderNarrationSpecialistContext(narrationSpecialists, undefined, {
      withoutSituationalRules: gmLedShape, settledPlayerCheck, gmCanRoll: gmJudgesCheck && enabled.includes('gmRollDice'),
    }) : '';
    const standingRules = gmLedShape ? renderSituationalRulesBlock(narrationSpecialists?.situationalRules) : '';
    // What the narration pass (orchestrator) would send for this turn: a /pov draft is matched against it below.
    const narrationPassPrompt = [prepared.narrativePrompt, narrationSpecialists ? renderNarrationSpecialistContext(narrationSpecialists) : ''].filter(Boolean).join('\n\n');
    // The same closing request the narration pass sends, so a tool-free draft is reused as the narration.
    // A GM-led turn judges its due events and records its changes in the update block that closes its reply.
    const investigationPrompt = [gmLed ? gmLedTurnContext(prepared.narrativePrompt) : prepared.narrativePrompt, specialistContext,
      ...(gmLed ? [renderGmLedDueEvents(gmLedDueEventCandidates(prepared)),
        prepared.prompt.continuity ? compactGmTurnReminder(prepared.prompt.handoffHint, prepared.prompt.questionHint) : GM_LED_TURN_REMINDER]
        : [povShape ? POV_SHAPE_NOTE : ''])].filter(Boolean).join('\n\n');

    if (saved.providerFingerprint && saved.providerFingerprint !== providerFingerprint) throw new Error('The saved run provider/model changed. Restore its settings or cancel this run.');
    let projection: AgentRuntimeContextProjection | undefined;
    const prior = object((await scopedRun(runId, storyId)).continuation).state as AgentRuntimeState;
    const instruction = prepared.oocMode ? '' : cutaway ? [
      'Write only from the viewpoint character’s senses, beliefs and personal knowledge. Treat every missing detail as unknown.',
      enabled.includes('recall') ? 'Use recall only for a material gap in this person’s own memories.' : '',
      standingRules,
    ].filter(Boolean).join('\n\n') : [gmLedInstruction({ tools: enabled, sceneEvidence: sceneMode, compactScene: prepared.prompt.compactScene, playerCheckDecided, npcReactionsDecided: gmLedReactionsActive(decisionService),
      npcNaming: gmLedState?.npcNaming }), standingRules].filter(Boolean).join('\n\n');
    const investigationTools = enabled.map(tool => {
      const definition = cutaway ? viewpointTool : sceneMode ? sceneToolDefinition(tool) : definitions[tool];
      return gmJudgesCheck && tool === 'gmRollDice'
        ? { ...definition, description: `${definition.description} Also use for the player character's attempt if <action_check> leaves it to your judgment and its result is truly in doubt.` }
        : definition;
    });
    // What the narration pass actually sends: the same list uncallable on Claude, none elsewhere.
    // Its reserve and final budget count only these.
    const narrationTools = renderedTools({ profile: prepared.narrativeProfile, model: prepared.narrativeGeneration.model,
      tools: investigationTools, toolChoice: 'none' });
    const investigationSystem = (context = requestPrepared(prepared)) => context.narrativeSystem
      + (instruction ? `\n${instruction}` : '')
      + (settledPlayerCheck?.source === 'player_roll' ? `\n\n${ACCEPTED_PLAYER_ROLL_CONTEXT}` : '');
    const roundPressure = async (context: typeof prepared) => {
      const owner = context.prompt.standingOwnerId;
      return gmLed && owner && process.env.MYTHENGINE_STANDING_GRANT && !context.oocMode && !context.ctxWithTimeline.scenePov
        && (context.ctxWithTimeline.recentEntries.at(-1)?.branchId ?? 'main') === 'main'
        && narrator.profile.providerType === 'openai' && context.narrativeProfile.providerType === 'openai'
        && narrator.profile.baseUrl === context.narrativeProfile.baseUrl && narrator.model === context.narrativeGeneration.model
        ? (await import('./standing')).privatePressure(storyId, owner, narrator.profile.baseUrl, narrator.model) : '';
    };
    const messages: ServerGenerationMessage[] = prior.messages.length ? prior.messages : [
      ...prepared.prompt.messages, { role: 'user', content: investigationPrompt },
    ];
    const narrationToolTokens = narrationTools.length ? countTokens(JSON.stringify(narrationTools)) : 0;
    const persist = async (state: AgentRuntimeState, reason: string, narration = false) => {
      await getDb().transaction(async tx => {
        const current = await scopedRun(runId, storyId, true, tx);
        if (!['running', 'awaiting_input', 'committing'].includes(text(current.status)) || controller.signal.aborted)
          throw new MutationError('REVISION_CONFLICT', 'Run stopped before its checkpoint.');
        const currentSaved = object(current.continuation);
        if (currentSaved.leaseOwner !== leaseOwner) throw new MutationError('REVISION_CONFLICT', 'This runtime no longer owns the run lease.');
        const continuation = { ...currentSaved, runtime: AGENT_RUNTIME_VERSION, limits, providerFingerprint, sceneFingerprint: originalScene,
          ...(narration ? { narrationState: state, state: { ...object(currentSaved.state), budget: state.budget } } : { state }) };
        await tx.execute(sql`update agent_runs set continuation=${JSON.stringify(continuation)}::jsonb,lease_until=now()+interval '30 seconds',updated_at=now() where id=${runId}`);
        await event(tx, runId, 'runtime.checkpoint', { reason, stage: narration ? 'narration' : 'investigation', budget: state.budget });
      });
    };
    // Keep only the numeric summary here. The ledger already owns the full
    // requests, including any rounds that completed before a resume.
    let gmInput = gmInputReceipt(saved.receipts);
    const requestReceipt = async (generation: ServerGenerationOptions, index: number, request: { serializedBody: string; inputTokens: number; reservedOutputTokens: number; contextWindowTokens: number; flexResend?: true }, stage: string) => {
      if (sceneMode && stage !== 'specialist') await assertSceneRevision(storyId, sceneRevision);
      const receipt = { index, stage, model: generation.model ?? null, provider: generation.profile.providerType,
        reasoningEffort: generation.reasoningEffort ?? null, contextWindowTokens: request.contextWindowTokens,
        inputTokens: request.inputTokens, reservedOutputTokens: request.reservedOutputTokens,
        requestHash: hash(request.serializedBody), requestBytes: Buffer.byteLength(request.serializedBody, 'utf8'),
        contextFingerprint: prepared.authoredContext.fingerprint,
        // Keep measured bytes/hash, never duplicate the private guidance in receipts or event streams.
        ...(prepared.ctxWithTimeline.sceneEvidence || request.serializedBody.includes('<private_standing>') || request.serializedBody.includes('<secrets_surfacing>') || (narrationSpecialists?.secretSurfacingNote && stage !== 'specialist')
          ? { redacted: true } : { serializedBody: request.serializedBody }),
        sourceIds: [
          ...prepared.narrativeContextRecords.filter(record => (generation.systemDynamic ?? '').includes(prepared.narrativeContextSource.slice(record.start, record.end))).map(record => `${record.kind}:${record.id}`),
          ...prepared.prompt.stableContextRecords.filter(record => generation.system.includes(prepared.stableContextSent.slice(record.start, record.end))).map(record => `${record.kind}:${record.id}`),
        ],
        status: 'dispatching', toolCallIds: (generation.messages ?? []).filter(message => message.role === 'tool').map(message => message.toolCallId),
        omitted: projection?.omitted ?? [], historySourceIds: prepared.prompt.dialogueSourceIds };
      await getDb().transaction(async tx => {
        const current = await scopedRun(runId, storyId, true, tx);
        if (!['running', 'committing'].includes(text(current.status)) || controller.signal.aborted || object(current.continuation).leaseOwner !== leaseOwner) throw new Error('Run stopped before provider dispatch.');
        const continuation = object(current.continuation);
        await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, receipts: [...receiptsBeforeDispatch(continuation.receipts, stage, index, request), receipt] })}::jsonb where id=${runId}`);
        await event(tx, runId, 'provider.requested', receipt);
      });
    };
    const logGeneration = async (result: ServerGenerationResult, stage: string, generation?: ServerGenerationOptions, index?: number) => {
      const profile = generation?.profile ?? prepared.narrativeProfile;
      if (stage !== 'specialist') await recordGenerationApiCalls({ storyId, serviceId: 'narrative', operation: `turn.pi.${stage}`,
        profile, result, status: 'success', metadata: { runId, clientTurnId: text(run.client_turn_id) } });
      await getDb().transaction(async tx => {
        const current = await scopedRun(runId, storyId, true, tx);
        const continuation = object(current.continuation);
        const receipts = (Array.isArray(continuation.receipts) ? continuation.receipts : []).map(value => {
          const receipt = object(value); return receipt.stage === stage && receipt.status === 'dispatching' && (index === undefined || receipt.index === index)
            ? { ...receipt, status: 'completed', usage: result.usage, attempts: result.attempts ?? [], finishReason: result.finishReason, durationMs: result.durationMs } : receipt;
        });
        await tx.execute(sql`update agent_runs set usage=${JSON.stringify([...(current.usage as unknown[]), { stage, model: result.model, ...result.usage }])}::jsonb,continuation=${JSON.stringify({ ...continuation, receipts })}::jsonb where id=${runId}`);
        await event(tx, runId, 'provider.completed', { stage, model: result.model, finishReason: result.finishReason, usage: result.usage, attempts: result.attempts ?? [] });
        if (stage === 'investigation' || stage === 'narration') gmInput = gmInputReceipt(receipts);
      });
    };
    const { system: _narratorSystem, ...narrator } = narratorGenerationOptions(requestPrepared(prepared));
    // Reasoning and visible output share the same cap, including on a standalone update pass.
    const gmOutputTokens = (prepared.narrativeGeneration.maxTokens ?? 4096) + turnRoom.extraOutputTokens;
    // A keep-alive sends this turn's own first request again, word for word, and asks for almost no output. The
    // first design sent what the next turn would open with (this request's dialogue, the player message, the
    // passage and a one-word question); its first send after a turn read only the instructions from the cache,
    // 7 times in 7 on 2026-12-08, although a second turn a minute later read nine tenths. A repeat of a request
    // the provider has just seen is read like that second turn, and the next turn shares all but its tail.
    const keepAliveTurn = turnRequestSchema.parse(run.request);
    const keepAliveMessages = [...messages];
    if (!sceneMode && !prepared.prompt.continuity && gmLed && !prepared.oocMode && keepAliveTurn.actionType !== 'think' && cacheKeepAliveCount() > 0 && keepAliveSuits(prepared.narrativeGeneration.model)) {
      while (keepAliveRequests.size >= 8) keepAliveRequests.delete(keepAliveRequests.keys().next().value as string);
      keepAliveRequests.set(runId, () => {
        const context = requestPrepared(prepared);
        return { ...narrator, system: investigationSystem(context), systemDynamic: turnSystemDynamic,
          systemCacheBoundary: context.narrativeSystemCacheBoundary ?? undefined,
          systemCacheBoundaries: context.narrativeSystemCacheBoundaries, systemHistory: context.narrativeSystemHistory ?? undefined,
          messages: keepAliveMessages, prompt: '', appendPrompt: false, tools: investigationTools, parallelToolCalls: false, maxRetries: 0,
          providerOutputLimit: false, maxTokens: 16, timeoutMs: 60_000 };
      });
    }
    const clientTurnId = text(run.client_turn_id);
    const emitNarrationChunk = async (chunk: string) => {
      if (!chunk) return;
      activeRunNarration.set(runId, `${activeRunNarration.get(runId) ?? ''}${chunk}`);
      try {
        publishEngineEvent({ storyId, type: 'narration.chunk', data: { runId, clientTurnId, text: chunk } });
      } catch { /* Non-fatal: final passage still commits durably. */ }
      await options.onNarrationChunk?.(chunk);
    };
    const resetNarrationStream = () => {
      if (!activeRunNarration.get(runId)) return;
      activeRunNarration.set(runId, '');
      try {
        publishEngineEvent({ storyId, type: 'narration.reset', data: { runId, clientTurnId } });
      } catch { /* Non-fatal */ }
    };
    const finishNarrationStream = () => {
      try {
        publishEngineEvent({ storyId, type: 'narration.done', data: { runId, clientTurnId } });
      } catch { /* Non-fatal */ }
    };
    const settledCheckStream = suppressCheckRequests ? createSettledCheckStream(emitNarrationChunk, stripCheckCards) : null;
    const gmLedStream = gmLed ? createGmWorldUpdateStream(
      settledCheckStream ? chunk => settledCheckStream.push(chunk) : emitNarrationChunk,
      async () => { await settledCheckStream?.finish(); finishNarrationStream(); },
    ) : null;
    let firstRequestOfAdvance = true;
    const result = run.status === 'committing' ? { status: 'completed', reason: null } : await runAgentRuntime({ system: investigationSystem(), messages,
      completionReserve: () => ({ requests: 1, tokens: countTokens(JSON.stringify({ system: gmLed ? investigationSystem() : prepared.narrativeSystem,
        systemDynamic: turnSystemDynamic, messages: prepared.prompt.messages, prompt: investigationPrompt, tools: narrationTools }))
        + gmOutputTokens + 8192,
        // Narration keeps time of its own: a slow investigation round is cut off, not the turn (2026-10 runs failed with
        // deadline_exceeded after one 55-116 s investigation call left narration under a minute).
        timeMs: Math.min(NARRATION_TIME_RESERVE_MS, Math.floor(limits.timeoutMs / 2)) }),
      budget: prior?.budget, limits, signal: controller.signal,
      ...(gmLedStream ? { streamWithTools: true, onToolCallReset: () => { gmLedStream.reset(); settledCheckStream?.reset(); resetNarrationStream(); } } : {}),
      generation: { ...narrator, maxTokens: gmOutputTokens, systemDynamic: turnSystemDynamic,
        ...(gmLedStream ? { onTextDelta: (chunk: string) => gmLedStream.push(chunk) } : {}),
        onAttempt: attempt => recordGenerationApiCalls({ storyId, serviceId: 'narrative', operation: 'turn.pi.investigation',
          profile: prepared.narrativeProfile, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined,
          metadata: { runId, clientTurnId } }) },
      tools: investigationTools, repairToolArguments: repairGmToolArguments, onSave: persist,
      onRequest: (generation, index, request) => requestReceipt(generation, index, request, generation.agentBudgetManaged ? 'investigation' : 'specialist'),
      onGeneration: async (result, index, generation) => {
        await logGeneration(result, generation?.agentBudgetManaged ? 'investigation' : 'specialist', generation, index);
        if (gmLed) {
          if (gmLedStream && generation?.agentBudgetManaged && !result.toolCalls?.length && !result.message?.toolCalls?.length) {
            await gmLedStream.finish();
          }
          // The latest request's receipt stands for the passage's usage when the turn takes the passage from this run.
          if (generation?.agentBudgetManaged) await getDb().transaction(async tx => {
            const current = await scopedRun(runId, storyId, true, tx);
            if (current.status === 'running') await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...object(current.continuation), gmLedResult: { ...result, message: undefined, toolCalls: undefined } })}::jsonb where id=${runId}`);
          });
          return;
        }
        if (generation?.agentBudgetManaged && !result.toolCalls?.length && !result.message?.toolCalls?.length) {
          await getDb().transaction(async tx => {
            const current = await scopedRun(runId, storyId, true, tx);
            const saved = object(current.continuation), state = saved.state as AgentRuntimeState;
            if (current.status === 'running' && state.budget.toolCalls === 0) await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...saved, directDraft: { result: povShape ? { ...result, text: splitGmWorldUpdate(result.text).narration } : result, contextFingerprint: prepared.authoredContext.fingerprint, prompt: povShape ? narrationPassPrompt : investigationPrompt, system: requestPrepared(prepared).narrativeSystem, systemDynamic: prepared.narrativeSystemDynamic } })}::jsonb where id=${runId}`);
          });
        }
      },
      prepareContext: async () => {
        run = await scopedRun(runId, storyId);
        if (run.status !== 'running') throw new Error('Run is no longer running.');
        // The first request of this advance reads the context prepared moments ago; later rounds refresh it.
        if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
        else if (firstRequestOfAdvance) firstRequestOfAdvance = false;
        else prepared = await prepareTurnContext(run.request, { inspection: true, ...turnRoom });
        if (hash({ profileId: prepared.narrativeProfile.id, provider: prepared.narrativeProfile.providerType,
          model: prepared.narrativeGeneration.model, reasoningEffort: prepared.narrativeGeneration.reasoningEffort }) !== providerFingerprint) throw new Error('The run provider/model changed during investigation.');
        if (sceneFingerprint(prepared) !== originalScene) throw new Error('Scene changed during the agent investigation.');
        // Pi calls this before every round. Never reuse an earlier round's authorization or cue.
        const pressure = await roundPressure(prepared);
        if (pressure) keepAliveRequests.delete(runId);
        const context = requestPrepared(prepared);
        return { system: investigationSystem(context) + pressure, systemDynamic: turnSystemDynamic,
          systemCacheBoundaries: context.narrativeSystemCacheBoundaries, systemHistory: context.narrativeSystemHistory ?? null };
      },
      onContext: async context => {
        projection = context;
        if (context.omitted.length) await getDb().transaction(tx => event(tx, runId, 'context.compacted', { omitted: context.omitted, inputTokens: context.inputTokens }));
      },
      onEvent: async runtimeEvent => {
        if (runtimeEvent.type === 'tool_execution_start') {
          await options.onGmActivity?.({ stage: 'tool', label: `Using ${runtimeEvent.toolName}`, round: 0 });
        }
      },
      executeTool: async call => {
        const current = await scopedRun(runId, storyId);
        if (current.status !== 'running' || controller.signal.aborted) throw new Error('Run stopped before tool dispatch.');
        if (sceneMode) {
          await assertSceneRevision(storyId, sceneRevision);
          if (!enabled.some(tool => tool === call.name)) throw new Error('Tool is unavailable for this scene.');
        }
        try {
          if (call.name === 'generateNames') await rejectRetiredCall(current, retiredToolSchema.parse({ tool: call.name, callId: call.id, args: call.arguments ?? {} }));
          else await executeCall(current, toolSchema.parse({ tool: call.name, callId: call.id, args: call.arguments }), viewpoint, sceneMode ? prepared : undefined);
        } catch (error) {
          const latest = await scopedRun(runId, storyId);
          if (!(error instanceof MutationError) || !['REVISION_CONFLICT', 'SCHEMA_CONFLICT', 'INVALID_FIELD', 'SOURCE_CHANGED', 'SOURCE_RANGE_INVALID', 'SOURCE_UNAVAILABLE'].includes(error.code)
            || latest.status !== 'running' || object(latest.continuation).leaseOwner !== leaseOwner || controller.signal.aborted) throw error;
          await getDb().transaction(async tx => {
            const latest = await scopedRun(runId, storyId, true, tx);
            if (latest.status !== 'running') throw error;
            const result = { status: 'failed', error: error.code, message: error.message };
            await tx.execute(sql`update agent_tool_calls set status='failed',result=${JSON.stringify(result)}::jsonb,error=${error.message},updated_at=now() where run_id=${runId} and call_id=${call.id} and status='reserved'`);
            await event(tx, runId, 'tool.completed', { callId: call.id, tool: call.name, status: 'failed' });
          });
        }
        const latest = await scopedRun(runId, storyId);
        const [receipt] = await getDb().execute(sql`select status,result,error from agent_tool_calls where run_id=${runId} and call_id=${call.id}`);
        if (latest.status === 'awaiting_input') return { content: JSON.stringify({ status: 'awaiting_player', callId: call.id }), pause: true };
        if (latest.status !== 'running' || !receipt || !['completed', 'failed'].includes(text(receipt.status))) throw new Error('Tool did not produce a completed receipt.');
        const parsed = toolSchema.safeParse({ tool: call.name, callId: call.id, args: call.arguments });
        return { content: parsed.success ? gmToolResultForModel(parsed.data, receipt.result) : JSON.stringify(receipt.result ?? null),
          details: { callId: call.id, tool: call.name }, isError: receipt.status === 'failed' };
      },
    });
    if (result.status === 'paused') return;
    if (gmLedShape && result.status === 'stopped' && investigationTools.length && refusesTools(result.reason)) {
      gmLedToolRefusals.add(providerFingerprint);
      throw new Error(`${result.reason} This GameMaster model does not take tools. Send the turn again: it will run without lookups or dice.`);
    }
    if (result.status !== 'completed') throw new Error(result.reason ?? 'Agent runtime stopped.');
    if (result.reason === 'completion_budget_reserved') {
      await getDb().transaction(tx => event(tx, runId, 'runtime.handoff', {reason: result.reason, stage: 'investigation'}));
    }
    await getDb().transaction(async tx => {
      const current = await scopedRun(runId, storyId, true, tx);
      if (object(current.continuation).leaseOwner !== leaseOwner) throw new Error('Run lease changed before narration.');
      if (current.status === 'committing') return;
      if (current.status !== 'running' || controller.signal.aborted) throw new Error('Run stopped before narration.');
      await tx.execute(sql`update agent_runs set status='committing',pending_decision=null,lease_until=now()+interval '30 seconds',revision=revision+1,updated_at=now() where id=${runId}`);
      await event(tx, runId, 'run.committing', { runtime: AGENT_RUNTIME_VERSION });
    });
    let completedRun = await scopedRun(runId, storyId);
    const generatePass = async (generation: ServerGenerationOptions, updateOnly = false) => {
      const current = await scopedRun(runId, storyId);
      const saved = object(current.continuation);
      const direct = object(saved.directDraft);
      if (!gmLed && direct.result && direct.contextFingerprint === prepared.authoredContext.fingerprint && direct.prompt === generation.prompt
        && direct.system === generation.system && direct.systemDynamic === generation.systemDynamic) {
        const result = direct.result as ServerGenerationResult;
        if (result.attempts) await recordGenerationApiCalls({ storyId, serviceId: 'narrative', operation: 'turn.pi.investigation', profile: generation.profile, result, status: 'success', metadata: { runId, clientTurnId: text(run.client_turn_id) } });
        await generation.onTextDelta?.(result.text);
        await getDb().transaction(tx => event(tx, runId, 'provider.reused', { sourceOperation: 'turn.pi.investigation', attemptIds: result.attempts?.map(attempt => attempt.attemptId) ?? [] }));
        return reuseGenerationResult(result, { operation: 'turn.pi.investigation', runId });
      }
      const key = hash({ system: generation.system, systemDynamic: generation.systemDynamic, messages: generation.messages, prompt: generation.prompt, model: generation.model, maxTokens: generation.maxTokens, reasoningEffort: generation.reasoningEffort });
      const record = object(object(saved.narrations)[key]);
      if (record.result) { const result = record.result as ServerGenerationResult;
        if (result.attempts) await recordGenerationApiCalls({ storyId, serviceId: 'narrative', operation: 'turn.pi.narration', profile: generation.profile, result, status: 'success', metadata: { runId, clientTurnId: text(run.client_turn_id) } });
        await generation.onTextDelta?.(result.text);
        await getDb().transaction(tx => event(tx, runId, 'provider.reused', { sourceOperation: 'turn.pi.narration', attemptIds: result.attempts?.map(attempt => attempt.attemptId) ?? [] }));
        return reuseGenerationResult(result, { operation: 'turn.pi.narration', runId }); }
      const state = saved.state as AgentRuntimeState;
      let completed: ServerGenerationResult | undefined;
      const narrate = async (recordKey: string, sharedPrefix: boolean) => {
        const priorNarration = object(object(saved.narrations)[recordKey]).state as AgentRuntimeState | undefined;
        // With sharedPrefix the investigation's tool list rides along uncallable, so this request repeats its prefix.
        return runAgentRuntime({ system: generation.system,
          messages: priorNarration?.messages ?? [...(generation.messages ?? []), { role: 'user', content: generation.prompt }],
          generation: { ...generation, ...(sharedPrefix ? { toolChoice: 'none' as const } : {}), onAttempt: attempt => recordGenerationApiCalls({ storyId, serviceId: 'narrative', operation: 'turn.pi.narration',
            profile: generation.profile, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined,
            metadata: { runId, clientTurnId: text(run.client_turn_id) } }) }, tools: sharedPrefix ? investigationTools : [], budget: state.budget, limits, signal: controller.signal,
          onContext: context => { projection = context; },
          onSave: async (state, reason) => {
            await persist(state, reason, true);
            await getDb().transaction(async tx => {
              const current = await scopedRun(runId, storyId, true, tx);
              if (current.status !== 'committing' || controller.signal.aborted) throw new Error('Run stopped before narration checkpoint.');
              const saved = object(current.continuation);
              const narrations = object(saved.narrations);
              await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...saved, narrations: { ...narrations, [recordKey]: { ...object(narrations[recordKey]), state } } })}::jsonb where id=${runId}`);
            });
          },
          onRequest: (options, index, request) => requestReceipt(options, index, request, 'narration'),
          onGeneration: async result => {
            completed = result;
            await getDb().transaction(async tx => {
              const current = await scopedRun(runId, storyId, true, tx);
              if (current.status !== 'committing' || controller.signal.aborted) throw new Error('Run stopped before narration receipt.');
              const saved = object(current.continuation), narrations = object(saved.narrations);
              // The accepted narration is stored under the request's own key, so a resumed run reuses it.
              await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...saved, narrations: { ...narrations, [key]: { ...object(narrations[key]), result } } })}::jsonb where id=${runId}`);
            });
            await logGeneration(result, 'narration');
          },
          executeTool: async () => { throw new Error('Final narration cannot execute tools.'); } });
      };
      let final = await narrate(key, !updateOnly);
      if (!updateOnly && final.status !== 'completed' && ['tool_call_with_tool_choice_none', 'unknown_tool'].includes(final.reason ?? '')) {
        // The provider ignored tool_choice 'none': narrate once more the pre-cache way, with no tools, from a fresh
        // conversation (the failed attempt's tool call has no result to pair with).
        completed = undefined;
        await getDb().transaction(tx => event(tx, runId, 'narration.retry_without_tools', { reason: final.reason }));
        final = await narrate(`${key}:toolless`, false);
      }
      if (final.status !== 'completed') throw new Error(final.reason ?? 'Narration did not complete.');
      // A crash after the assistant checkpoint can lose metrics, never its accepted text.
      return reuseGenerationResult(completed ?? { text: final.text, model: generation.model ?? '', endpoint: 'durable-checkpoint', durationMs: 0,
        promptChars: generation.prompt.length, responseChars: final.text.length,
        usage: { requestTokens: null, responseTokens: null, totalTokens: null, inputTokens: null, cachedInputTokens: null,
          cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, estimatedCostUsd: null, providerCostUsd: null } }, { operation: 'turn.pi.narration', runId });
    };
    // A budget handoff still owes the same GM reply. Finish it without callable
    // tools, using the durable narration budget and the accepted dice/answers.
    let handoff: ServerGenerationResult | undefined;
    let block = gmLed ? gmLedRunBlock(completedRun) : null;
    if (gmLed && !block && !object(completedRun.continuation).gmLedOutput) {
      if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
      const observations = formatPiNarratorObservations(currentJevObservations(completedRun.observations as unknown[]).rows);
      handoff = await generatePass({ ...narrator, system: investigationSystem(), systemDynamic: turnSystemDynamic,
        maxTokens: gmOutputTokens,
        messages: prepared.prompt.messages, prompt: [observations && `<agent_tool_observations>\n${observations}\n</agent_tool_observations>`, investigationPrompt].filter(Boolean).join('\n\n') });
      block = splitGmWorldUpdate(handoff.text);
      completedRun = await scopedRun(runId, storyId);
    }
    // A clean stop can leave just the prose. Continue that same conversation once,
    // under the run budget and narration checkpoint, without tools or a second passage.
    let closingRequest: NonNullable<ProcessTurnOptions['gmRequest']>['closing'];
    const checkpoint = object(completedRun.continuation);
    if (gmLed && !handoff && !checkpoint.gmLedOutput && block?.status === 'missing' && block.narration
      && object(checkpoint.gmLedResult).finishReason === 'stop') {
      if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
      const messages = (checkpoint.state as AgentRuntimeState).messages;
      const prompt = 'Your previous passage is final. Supply only its missing <update_world> JSON object followed by </update_world>. Record only changes established in that passage. If nothing changed, return <update_world>{}</update_world>. Do not repeat or continue the passage.';
      closingRequest = { messages: messages.map(m => ({ content: m.content ?? '' })), prompt };
      const closing = await generatePass({ ...narrator, system: investigationSystem(), systemDynamic: turnSystemDynamic,
        messages, maxTokens: Math.min(gmOutputTokens, GM_UPDATE_RECOVERY_CAP), prompt }, true);
      const suffix = splitGmWorldUpdate(closing.text);
      if (suffix.status === 'declared' && !suffix.narration && closing.finishReason !== 'length') {
        block = { ...suffix, narration: block.narration };
      }
      completedRun = await scopedRun(runId, storyId);
    }
    const output = gmLed ? await prepareGmLedOutput(completedRun, block, leaseOwner, controller.signal) : null;
    const passage = output && suppressCheckRequests ? stripSettledCheckRequests(output.narration, stripCheckCards).trim() : output?.narration;
    if (output && !passage) throw new Error('GameMaster narration returned an empty response after removing a settled check request.');
    if (gmLed && (!passage || !output?.update)) throw new Error('Missing or invalid GameMaster update_world block. Use {} for no changes.');
    let served = false;
    const generateNarration = async (generation: ServerGenerationOptions) => {
      if (!passage || served) return generatePass(generation);
      served = true;
      if (!activeRunNarration.get(runId)) await generation.onTextDelta?.(passage);
      if (handoff) return { ...handoff, text: passage, responseChars: passage.length };
      await getDb().transaction(tx => event(tx, runId, 'provider.reused', { sourceOperation: 'turn.pi.investigation', attemptIds: [] }));
      const last = object(completedRun.continuation).gmLedResult as ServerGenerationResult | undefined;
      return reuseGenerationResult({ ...(last ?? { model: generation.model ?? '', endpoint: 'durable-checkpoint', durationMs: 0, promptChars: generation.prompt.length,
        usage: { requestTokens: null, responseTokens: null, totalTokens: null, inputTokens: null, cachedInputTokens: null,
          cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, estimatedCostUsd: null, providerCostUsd: null } }),
        text: passage, responseChars: passage.length, finishReason: 'stop' }, { operation: 'turn.pi.investigation', runId });
    };
    if (sceneMode) await assertSceneRevision(storyId, sceneRevision);
    await withAgentRuntimeBudget({ state: object(completedRun.continuation).state as AgentRuntimeState,
      limits, signal: controller.signal, onSave: persist,
      reloadState: async () => object((await scopedRun(runId, storyId)).continuation).state as AgentRuntimeState,
      onRequest: (generation, index, request) => requestReceipt(generation, index, request, 'specialist'),
      onGeneration: (result, index, generation) => logGeneration(result, 'specialist', generation, index),
    }, () => completeTurn(completedRun, { ...options, onNarrationChunk: emitNarrationChunk, signal: controller.signal, generateNarration, narrationToolTokens, settledPlayerCheck, gmJudgesPlayerCheck: gmJudgesCheck, readGmInput: () => gmInput,
      ...(prepared.ctxWithTimeline.sceneEvidence ? { expectedSceneRevision: sceneRevision } : {}),
      ...(gmLed ? { gmWorldUpdate: output?.update ?? null,
        gmRequest: { system: investigationSystem(), dynamic: turnSystemDynamic, action: investigationPrompt, closing: closingRequest } } : {}) }, viewpoint ?? undefined));
  } finally {
    clearInterval(heartbeat);
    activeGmRuns.delete(runId);
    activeRunNarration.delete(runId);
    release();
    options.signal?.removeEventListener('abort', cancel);
  }
}

async function advance(runId: string, storyId: string, options: ProcessTurnOptions = {}) {
  const leaseOwner = randomUUID();
  try {
    if (!isPiRun(await scopedRun(runId, storyId))) throw new Error(retiredRunMessage);
    await advancePi(runId, storyId, options, leaseOwner);
  } catch (error) {
    await getDb().transaction(async tx => {
      const run = await scopedRun(runId, storyId, true, tx);
      if (!['running', 'committing'].includes(text(run.status))) return;
      if (isPiRun(run) && object(run.continuation).leaseOwner !== leaseOwner) return;
      await tx.execute(sql`update agent_runs set status='failed',error=${error instanceof Error ? error.message : String(error)},revision=revision+1,updated_at=now() where id=${runId}`);
      await event(tx, runId, 'run.failed', { error: error instanceof Error ? error.message : String(error) });
    });
  }
}

/** Deterministic GM reads for narration, keyed to the run so a repeat replays the same command. */
function piGmToolRunner(run: Row): NonNullable<ProcessTurnOptions['runGmTool']> {
  return async call => {
    const response = await executeEngineCommand({ storyId: text(run.game_id), command: call.command, clientCommandId: `${run.id}:gm:${call.id}`, args: normalizeGmToolArgs(call) });
    if (response.status !== 'succeeded') throw new Error(response.error || `${call.command} failed.`);
    return response.result;
  };
}

/**
 * Whether a GM-led turn may introduce NPCs with [[npc:N]] name tokens (turn/gmNpcNames.ts). The name profiles
 * are ASOIAF cultures only, so a story in another setting never gets them: on 2026-11-24 a fantasy story with
 * elves had 4 of 13 turns refused because the GM used a token for a culture no profile covers.
 */
export function gmLedNpcNaming(gmNames: boolean, story: Parameters<typeof resolveServerStoryPromptPack>[0]): boolean {
  return gmNames && resolveServerStoryPromptPack(story).id === FEUDAL_PROMPT_PACK_ID;
}

/**
 * Resolve and checkpoint names before the passage is sent to the player or the update reaches canon.
 * A resumed run uses the same names even if the campaign's name inventory has since changed.
 */
async function prepareGmLedOutput(run: Row, block: GmWorldUpdateBlock | null, leaseOwner: string, signal: AbortSignal): Promise<GmLedOutput | null> {
  const saved = object(run.continuation);
  if (saved.gmLedOutput) return saved.gmLedOutput as GmLedOutput;
  const compact = object(saved.gmLed).compact === true;
  if (!block || !hasGmNpcNameMarker(block)) return gmLedTurnOutput(block, compact);
  if (!(saved.gmLed as GmLedState).npcNaming) throw new Error('GameMaster NPC naming is disabled for this turn.');

  const runId = text(run.id), storyId = text(run.game_id);
  return getDb().transaction(async tx => {
    const current = await scopedRun(runId, storyId, true, tx);
    const continuation = object(current.continuation);
    if (current.status !== 'committing' || continuation.leaseOwner !== leaseOwner || signal.aborted) {
      throw new Error('Run stopped before resolving NPC names.');
    }
    const resolved = await resolveGmNpcNames(block, runId, async () => {
      const records = await tx.execute(sql`
        select type, name, state->'aliases' as aliases from entities where story_id=${storyId}
        union all select e.type, a.alias, null from entity_aliases a
          join entities e on e.id=a.entity_id and e.story_id=a.story_id where a.story_id=${storyId}
        union all select 'faction', name, null from factions where story_id=${storyId}
      `);
      return takenNames(records.map(row => ({ type: text(row.type), name: text(row.name),
        aliases: Array.isArray(row.aliases) ? row.aliases.filter((alias): alias is string => typeof alias === 'string') : [] })));
    });
    const parsed = gmLedTurnOutput(resolved.block, compact);
    const update = parsed?.update;
    if (!update || !resolved.names.every(name => update.update.characters.some(character => character.name === name))) {
      throw new Error('GameMaster NPC naming: a new character did not pass world update validation.');
    }
    const output = { narration: parsed.narration, update: { ...update, locallyNamedCharacters: resolved.names } };
    if (signal.aborted) throw new Error('Run stopped before saving NPC names.');
    await tx.execute(sql`update agent_runs set continuation=${JSON.stringify({ ...continuation, gmLedOutput: output })}::jsonb where id=${runId}`);
    return output;
  });
}

function gmLedRunBlock(run: Row): GmWorldUpdateBlock | null {
  const saved = object(run.continuation), gmLed = saved.gmLed as GmLedState | undefined;
  const reply = gmLed ? gmLedReply((object(saved.state).messages ?? []) as ServerGenerationMessage[], gmLed.baseMessages) : null;
  return reply ? splitGmWorldUpdate(reply) : null;
}

/**
 * Parse the closing block and validate salvageable operations. Missing or unreadable
 * updates are not declarations of an empty change set.
 */
function gmLedTurnOutput(block: GmWorldUpdateBlock | null, compact: boolean): GmLedOutput | null {
  if (!block?.narration) return null;
  if (block.body === null || block.status === 'incomplete') return { narration: block.narration, update: null };
  const warnings: string[] = [];
  let args;
  try {
    const raw = parseJsonFromGeneratedText(block.body);
    const data = raw === null && compact ? recoverGmUpdateObject(block.body) : raw;
    // The provider parser returns null on failure. Treating it as {} would
    // report success for an unreadable reply.
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { narration: block.narration, update: null };
    if (raw !== data) warnings.push('GameMaster update: removed one unmatched ] before validating the update.');
    args = readGmWorldUpdateArgs(data);
  } catch { return { narration: block.narration, update: null }; }
  const source = JSON.stringify({ update: args.update, dueEventFeedback: args.dueEventFeedback });
  let parsed;
  try { parsed = parseStateExtractionResult(source); }
  catch (error) {
    parsed = salvageStateExtractionResult(source);
    if (!parsed) return { narration: block.narration, update: null };
    warnings.push(`GameMaster update: part of it was invalid and left out (${error instanceof Error ? error.message : String(error)}).`);
  }
  warnings.push(...[...args.ignored.map(key => `unknown field "${key}" was ignored.`), ...parsed.warnings,
    ...gmWorldUpdateQuoteProblems(parsed.update, block.narration)].map(problem => problem.startsWith('GameMaster update:') ? problem : `GameMaster update: ${problem}`));
  return { narration: block.narration, update: { update: parsed.update, dueEventFeedback: parsed.dueEventFeedback.slice(0, 16),
    summaries: args.summary ? [args.summary] : [], warnings, operationCount: parsed.operationCount } };
}

async function completeTurn(run: Row, options: ProcessTurnOptions = {}, viewpoint?: ReturnType<typeof viewpointRecallScope>) {
  const current = currentJevObservations(run.observations as unknown[]);
  const request = turnRequestSchema.parse(run.request);
  const cutaway = Boolean(parseParallelPovCommand(request.playerText));
  // Ordinary Pi completion drops raw recall. A cutaway can carry only the
  // projected packet, and only to the same resolved actor and location.
  const observations = cutaway ? (viewpoint ? current.rows.flatMap(value => {
    const row = object(value), scope = object(row.viewpoint), packet = text(object(row.result).packet);
    return row.tool === 'recall' && row.command === 'memory.retrieve' && scope.actorId === viewpoint.actorEntityId
      && scope.locationId === viewpoint.locationId && packet ? [packet] : [];
  }).join('\n\n') : '')
    : formatPiNarratorObservations(current.rows);
  const actionHash = jevActionContext(request.playerText, run.observations as unknown[]).actionHash;
  const saved = object(run.continuation);
  const gmLed = gmLedEligible(request);
  // A committed recovery carries no in-memory update; read it back from the run checkpoint.
  let gmWorldUpdate = options.gmWorldUpdate;
  if (gmLed && gmWorldUpdate === undefined) {
    const compact = object(saved.gmLed).compact === true;
    const checkpoint = saved.gmLedOutput as GmLedOutput | undefined;
    gmWorldUpdate = checkpoint?.update ?? gmLedTurnOutput(gmLedRunBlock(run), compact)?.update ?? null;
    if (!gmWorldUpdate) {
      // A budget handoff stores its reply only in the narration cache.
      for (const value of Object.values(object(saved.narrations)).reverse()) {
        const reply = text(object(object(value).result).text);
        if (!reply) continue;
        const recovered = gmLedTurnOutput(splitGmWorldUpdate(reply), compact)?.update ?? null;
        if (recovered) { gmWorldUpdate = recovered; break; }
      }
    }
  }
  // Historical pre-GM-led runs have no checkpoint; let processTurn verify any cached entries.
  if (gmLed && saved.gmLed !== undefined && !gmWorldUpdate) throw new Error('Missing or invalid GameMaster update_world block. Use {} for no changes.');
  const turn = await processTurn(run.request, {
    ...options,
    readGmInput: options.readGmInput ?? (() => gmInputReceipt(saved.receipts)),
    gmLed: gmLed || undefined, gmWorldUpdate: gmLed ? gmWorldUpdate : undefined,
    agentRunId: text(run.id), agentRunObservations: observations,
    agentRunLeaseOwner: text(saved.leaseOwner),
    agentJevDecisions: (current.rows as Array<{ tool?: string; result?: unknown }>).filter(item => item.tool === 'askJev').map(item => item.result),
    agentJevActionHash: actionHash,
    suppressAutomaticActorDecisions: current.playerIntervened,
    researchAlreadyPerformed: true,
    narrationSpecialists: saved.narrationSpecialists as NarrationSpecialists | undefined,
    runGmTool: piGmToolRunner(run),
  });
  await getDb().transaction(async tx => {
    const current = await scopedRun(text(run.id), text(run.game_id), true, tx);
    if (current.status === 'completed') return;
    if (current.status !== 'committing') throw new MutationError('REVISION_CONFLICT', 'Run changed while completing its turn.');
    await tx.execute(sql`update agent_runs set status='completed',result=${JSON.stringify({ turn })}::jsonb,lease_until=null,revision=revision+1,updated_at=now() where id=${run.id}`);
    await event(tx, text(run.id), 'run.completed', { clientTurnId: run.client_turn_id, serverVersion: turn.serverVersion });
  });
  // The turn is saved. A run started with `wait: false` (every browser turn) returns before this point, so without
  // this event another device with the story open would not learn of the new passage. Never fails the turn.
  try {
    publishEngineEvent({ storyId: text(run.game_id), type: 'state.changed',
      data: { agentRun: { runId: text(run.id), clientTurnId: text(run.client_turn_id), status: 'completed' }, serverVersion: turn.serverVersion } });
  } catch (error) { console.warn('[Agent run] completion event failed:', error); }
  // Between turns, re-read the prefix the next turn will open with so the provider does not forget it. Never fails the turn.
  const keepAlive = keepAliveRequests.get(text(run.id));
  keepAliveRequests.delete(text(run.id));
  if (keepAlive && turn.narration) {
    const storyId = text(run.game_id), clientTurnId = text(run.client_turn_id);
    // The turn's exchange as it is stored. Null when it is no longer the story's last exchange: the reply was
    // deleted or rewritten, the story rewound or removed, and the next turn will not open like this one.
    const lastExchange = async () => {
      const rows = [...await getDb().execute(sql`select id, content from story_entries where story_id=${storyId} order by position desc limit 2`)] as unknown as Array<{ id: string; content: string }>;
      return rows.length === 2 && rows[0].id === `narration_${clientTurnId}` && rows[1].id === `entry_${clientTurnId}` ? { player: rows[1].content, narration: rows[0].content } : null;
    };
    try {
      const stored = await lastExchange();
      if (stored) {
        const generation = keepAlive();
        scheduleCacheKeepAlive(storyId, async () => {
          const now = await lastExchange();
          if (!now || now.player !== stored.player || now.narration !== stored.narration) return false;
          // Hooks of its own, so the finished run's budget and checkpoint do not refuse the request (a timer armed
          // during a run inherits that run's hooks). `MTHERIOS_KEEPALIVE_DEBUG=on` keeps the last body sent, per
          // story, in the data folder's logs, to compare with the turn's own request when a read comes back short.
          let sentBody = '';
          const result = await withServerProviderHooks({ beforeRequest: async (_options, request) => { sentBody = request.serializedBody; return async () => {}; } },
            () => generateServerTextWithMetrics(generation));
          if (process.env.MTHERIOS_KEEPALIVE_DEBUG === 'on' && process.env.MTHERIOS_DATA_ROOT && sentBody && !sentBody.includes('<secrets_surfacing>')) {
            await writeFile(path.join(process.env.MTHERIOS_DATA_ROOT, 'logs', `keepalive-${storyId.replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}.json`), sentBody).catch(() => {});
          }
          // The request did its work once it was answered; a call log that cannot be written does not end the series.
          try {
            await recordGenerationApiCalls({ storyId, serviceId: 'cacheKeepAlive', operation: 'turn.cache_keepalive', profile: generation.profile, result, status: 'success',
              metadata: { runId: text(run.id), clientTurnId } });
          } catch (error) { console.warn('[cache keep-alive] call log failed:', error); }
          return true;
        });
      }
    } catch (error) { console.warn('[cache keep-alive] not scheduled:', error); }
  }
}
