import { z } from 'zod';
import { actorPsychologySchema } from '$lib/contracts/actorPsychology';
import { gmTurnReceiptSchema, type GmTurnReceipt, type TurnRequest } from '$lib/contracts/memory';
import type { GameplayEffectSummary } from '$lib/contracts/gameplayEffects';
import type { SceneFloor } from './sceneFloor';
import { isOpenParallelPov, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { NPC_AGENCY_FIELDS } from '$lib/contracts/npcAgency';
import { parseJsonFromGeneratedText } from './provider';
import { sliceWellFormedText, toWellFormedText } from './wellFormedText';
import type { ModelTaskProvenance } from '$lib/contracts/modelTasks';
import type { PromptPresetUse } from '$lib/contracts/promptPresets';
import { stableJson, hashText, throwIfAborted, asRecord, asStringArray, sourceIds, asNumber, withBudget } from './turnValues';
import { ROUTINE_STATUS_PATTERN, WIKI_PREFETCH_PATTERN, KNOWLEDGE_ACTION_PATTERN, SOCIAL_STAKES_PATTERN, ACTOR_DEPTH_PATTERN, ACTOR_CALL_PATTERN, SCENE_CHECK_PATTERN, MEMORY_LOOKBACK_PATTERN, STORY_OPENING_LOOKBACK_PATTERN, isOutOfCharacterTurn, normalizedReference, textReferencesName, entityAliases, uniqueStrings, compactRouterText } from './turnSignals';
import { shouldPrefetchWikiContext, WIKI_CONTEXT_LIMIT, WIKI_CONTEXT_PAGE_LIMIT, WIKI_CONTEXT_PAGE_CHARS, WIKI_CONTEXT_MAX_CHARS } from './wikiContext';
import type { TurnContextReceipt } from './turnDiagnostics';


export function shouldRunGmExploration(request: Pick<TurnRequest, 'playerText' | 'actionType'>): boolean {
	if (isOutOfCharacterTurn(request) || request.actionType === 'think') return false;
	if (ROUTINE_STATUS_PATTERN.test(request.playerText)) return false;
	if (parseParallelPovCommand(request.playerText)) return true;
	return SOCIAL_STAKES_PATTERN.test(request.playerText)
		|| ACTOR_CALL_PATTERN.test(request.playerText)
		|| ACTOR_DEPTH_PATTERN.test(request.playerText)
		|| SCENE_CHECK_PATTERN.test(request.playerText)
		|| MEMORY_LOOKBACK_PATTERN.test(request.playerText)
		|| WIKI_PREFETCH_PATTERN.test(request.playerText)
		|| KNOWLEDGE_ACTION_PATTERN.test(request.playerText);
}

export function shouldRunActiveRecallInvestigation(input: {
	request: Pick<TurnRequest, 'playerText' | 'actionType'>;
	retrievedNodeCount: number;
	contextSkipped: Array<{ source: string; reason: string }>;
}): boolean {
	if (!shouldRunGmExploration(input.request)) return false;
	if (MEMORY_LOOKBACK_PATTERN.test(input.request.playerText)) return true;
	if (WIKI_PREFETCH_PATTERN.test(input.request.playerText) || KNOWLEDGE_ACTION_PATTERN.test(input.request.playerText)) return true;
	return input.retrievedNodeCount === 0 && input.contextSkipped.some((item) => item.source === 'memory_retrieval');
}

export const GM_EXPLORATION_COMMANDS = [
	'campaign.status',
	'campaign.bootstrap',
	'campaign.transcriptPage',
	'campaign.entriesAround',
	'campaign.page.read',
	'campaign.cacheStatus',
	'world.records',
	'world.search',
	'world.actor.brief',
	'world.affinity.read',
	'world.scene.check',
	'world.relationship.web',
	'world.record.get',
	'plot.thread.board',
	'wiki.search',
	'wiki.brief',
	'wiki.context',
	'wiki.follow',
	'wiki.page',
	'wiki.pages',
	'wiki.status',
	'wiki.storyVault.status',
	'memory.retrieve',
	'timeline.brief',
] as const;

export type GmExplorationCommand = typeof GM_EXPLORATION_COMMANDS[number];

export interface GmExplorationToolCall {
	command: GmExplorationCommand;
	args: Record<string, unknown>;
}

export interface GmActivity {
	stage: 'planning' | 'tool' | 'narrating';
	label: string;
	command?: GmExplorationCommand;
	round: number;
}

export interface GmToolObservation extends GmExplorationToolCall {
	ok: boolean;
	result: string;
	round: number;
	transcriptPosition?: number;
	worldRecordRef?: { type: string; recordId: string };
	wikiPagePaths?: string[];
	sourceIds?: string[];
	omissionReason?: string | null;
	failureReason?: string | null;
}

export interface DeterministicGmToolPlanInput {
	request: Pick<TurnRequest, 'playerText' | 'actionType' | 'clientContext'>;
	entities: Array<{
		id: string;
		type: string;
		name: string;
		state?: unknown;
	}>;
	worldNames?: string[];
	beliefActorIds?: string[];
	currentLocationId?: string | null;
	currentTurn?: number;
	retrievedNodeCount?: number;
	retrievedTranscriptPosition?: number;
	researchEnabled?: boolean;
	retrievalTrace?: Array<{ included: boolean; signals: string[] }>;
	wikiPageCount?: number;
	wikiPagePaths?: string[];
	contextSkipped?: Array<{ source: string; reason: string }>;
}

function wikiPageName(path: string): string {
	const name = (path.split(/[\\/]/).at(-1) ?? '').replace(/\.md$/i, '').replace(/--[a-z0-9_]{8}$/i, '').replace(/[_-]/g, ' ');
	return /^(?:memory|events)[\\/]/i.test(path) ? name.replace(/^(?:memory|event) /i, '') : name;
}

function mostSpecificNamedWikiPage(paths: string[], text: string): string | undefined {
	return paths.filter(path => textReferencesName(text, wikiPageName(path)))
		.sort((a, b) => normalizedReference(wikiPageName(b)).length - normalizedReference(wikiPageName(a)).length)[0];
}

export function buildDeterministicGmToolCalls(input: DeterministicGmToolPlanInput): GmExplorationToolCall[] {
	const { request } = input;
	if (isOutOfCharacterTurn(request) || request.actionType === 'think') return [];
	const text = request.playerText;
	const entityById = new Map(input.entities.map((entity) => [entity.id, entity]));
	const mentionedActors = input.entities.filter((entity) => entity.type === 'character'
		&& [entity.name, ...entityAliases(entity)].some((name) => textReferencesName(text, name)));
	const presentActorIds = uniqueStrings(request.clientContext?.presentNpcIds ?? []);
	const sceneActorIds = uniqueStrings(request.clientContext?.sceneEntityIds ?? [])
		.filter((id) => entityById.get(id)?.type === 'character');
	const actorIds = uniqueStrings([
		...mentionedActors.map((entity) => entity.id),
		...presentActorIds,
		...sceneActorIds,
	]).slice(0, 8);
	const focusedActorIds = uniqueStrings(mentionedActors.map((entity) => entity.id));
	const parallelPov = parseParallelPovCommand(text);
	const openingLookback = input.researchEnabled === true && !parallelPov && STORY_OPENING_LOOKBACK_PATTERN.test(text);
	const calls: GmExplorationToolCall[] = [];
	const add = (command: GmExplorationCommand, args: Record<string, unknown>) => {
		const key = `${command}:${stableJson(args)}`;
		if (!calls.some((call) => `${call.command}:${stableJson(call.args)}` === key)) calls.push({ command, args });
	};

	if (parallelPov && !isOpenParallelPov(parallelPov)) {
		const actor = input.entities.find((entity) => entity.type === 'character'
			&& [entity.name, ...entityAliases(entity)].some((name) => normalizedReference(name) === normalizedReference(parallelPov.character)));
		add('world.actor.brief', actor
			? { actorId: actor.id, currentTurn: input.currentTurn, eventLimit: 10 }
			: { name: parallelPov.character, currentTurn: input.currentTurn, eventLimit: 10 });
	}
	const requestedPagePath = input.researchEnabled === true && !parallelPov
		? text.replaceAll('\\', '/').match(/\b((?:raw\/(?:turns|events)|characters|factions|lore|rules|schedules|chapters|arcs|memory)\/[a-z0-9_./-]+\.md)\b/i)?.[1]?.toLowerCase()
		: undefined;
	if (requestedPagePath) {
		const kind = requestedPagePath.startsWith('raw/turns/') ? 'raw_turn'
			: requestedPagePath.startsWith('raw/events/') ? 'raw_event' : requestedPagePath.split('/')[0];
		add('campaign.page.read', { kind, path: requestedPagePath });
	}
	if (openingLookback) {
		add('campaign.entriesAround', { position: 0, radius: 8 });
	} else if (input.researchEnabled === true && !parallelPov && MEMORY_LOOKBACK_PATTERN.test(text) && Number.isInteger(input.retrievedTranscriptPosition)) {
		add('campaign.entriesAround', { position: input.retrievedTranscriptPosition, radius: 2 });
	}

	if ((ACTOR_DEPTH_PATTERN.test(text) || ACTOR_CALL_PATTERN.test(text)) && mentionedActors[0]
		&& (!(input.beliefActorIds ?? []).includes(mentionedActors[0].id) || !presentActorIds.includes(mentionedActors[0].id))) {
		add('world.actor.brief', { actorId: mentionedActors[0].id, currentTurn: input.currentTurn, eventLimit: 10 });
	}
	if (SCENE_CHECK_PATTERN.test(text)) {
		add('world.scene.check', {
			locationId: request.clientContext?.locationId ?? input.currentLocationId ?? undefined,
			actorIds,
			proposedAction: text.slice(0, 1200),
		});
	}

	const memoryUnavailable = (input.contextSkipped ?? []).some((item) => item.source === 'memory_retrieval');
	if (input.researchEnabled === true && !openingLookback && MEMORY_LOOKBACK_PATTERN.test(text) && (memoryUnavailable || (input.retrievedNodeCount ?? 0) === 0)) {
		add('memory.retrieve', {
			query: text,
			currentTurn: input.currentTurn,
			sceneEntityIds: request.clientContext?.sceneEntityIds ?? [],
			presentNpcIds: request.clientContext?.presentNpcIds ?? [],
			locationId: request.clientContext?.locationId ?? input.currentLocationId ?? null,
			threadIds: request.clientContext?.threadIds ?? [],
			currentFactionId: request.clientContext?.currentFactionId ?? null,
			includeSecret: !parallelPov,
		});
	}

	const mentionedWorldNames = [
		...input.entities.filter((entity) => entity.type !== 'character'
			&& [entity.name, ...entityAliases(entity)].some((name) => textReferencesName(text, name))).map((entity) => entity.name),
		...(input.worldNames ?? []).filter((name) => textReferencesName(text, name)),
	];
	const mentionedWorldEntityCount = mentionedWorldNames.length;
	const knowledgeInquiry = WIKI_PREFETCH_PATTERN.test(text) || KNOWLEDGE_ACTION_PATTERN.test(text);
	const wikiPaths = /\bask\s+.+\s+about\b/i.test(text) && mentionedActors.length > 0
		? (input.wikiPagePaths ?? []).filter(path => !mentionedActors.some(actor =>
			normalizedReference(wikiPageName(path)) === normalizedReference(actor.name)))
		: input.wikiPagePaths ?? [];
	const namedWikiPage = input.researchEnabled === true && !parallelPov && knowledgeInquiry && mentionedWorldEntityCount === 0
		? mostSpecificNamedWikiPage(wikiPaths, text)
		: undefined;
	if (namedWikiPage) add('wiki.page', { path: namedWikiPage });
	if (input.researchEnabled === true && !parallelPov && !requestedPagePath && !namedWikiPage && mentionedWorldEntityCount === 0
		&& /\b(?:lore|history|legend|customs?|traditions?|research|read|study|translate|origin)\b/i.test(text)) {
		add('wiki.search', { query: text, limit: 6, exact: true });
	}
	if (input.researchEnabled === true && !parallelPov && knowledgeInquiry && !namedWikiPage
		&& (mentionedWorldEntityCount > 0 || ((input.retrievedNodeCount ?? 0) === 0 && (input.wikiPageCount ?? 0) === 0))) {
		add('world.search', { q: (mentionedWorldNames[0] ?? text).slice(0, 500), limit: 6, includeSemantic: false });
	}
	if (SOCIAL_STAKES_PATTERN.test(text) && actorIds.length > 0) {
		add('world.affinity.read', { actorIds: focusedActorIds.length > 0 ? focusedActorIds : actorIds, historyLimit: 6 });
	}
	if (input.researchEnabled === true && (input.wikiPageCount ?? 0) === 0 && shouldPrefetchWikiContext(request, {
		retrievedNodeCount: input.retrievedNodeCount,
		retrievalTrace: input.retrievalTrace,
		mentionedWorldEntityCount,
	})) {
		add('wiki.context', { query: text, limit: WIKI_CONTEXT_LIMIT, followDepth: 1, pageLimit: WIKI_CONTEXT_PAGE_LIMIT, pageChars: WIKI_CONTEXT_PAGE_CHARS, maxChars: WIKI_CONTEXT_MAX_CHARS });
	}

	return calls.slice(0, GM_EXPLORATION_MAX_CALLS);
}

const gmExplorationPlanSchema = z.object({
	readyToNarrate: z.boolean().default(false),
	calls: z.array(z.object({
		command: z.enum(GM_EXPLORATION_COMMANDS),
		args: z.record(z.string(), z.unknown()).default({}),
	}).strict()).max(2).default([]),
}).strict();

export type GmExplorationPlan = z.infer<typeof gmExplorationPlanSchema>;

const GM_EXPLORATION_MAX_ROUNDS = 1;
export const GM_EXPLORATION_MAX_CALLS = 2;
const GM_EXPLORATION_RESULT_CHAR_LIMIT = 12_000;
const GM_EXPLORATION_TOTAL_CHAR_LIMIT = 24_000;
const GM_EXPLORATION_TOOL_BUDGET_MS = 7_000;

export function parseGmExplorationPlan(text: string): GmExplorationPlan {
	if (!text.trim()) throw new Error('GM exploration planner returned an empty response.');
	return gmExplorationPlanSchema.parse(parseJsonFromGeneratedText(text));
}

export function preciseGmReadSourceIds(observations: readonly GmToolObservation[]): string[] {
	return [...new Set(observations.filter((observation) => observation.ok && !observation.omissionReason
		&& ['campaign.entriesAround', 'campaign.page.read', 'world.record.get', 'wiki.page'].includes(observation.command))
		.flatMap((observation) => observation.sourceIds ?? []))];
}

export function chooseDeterministicEvidenceFollowUp(observations: GmToolObservation[], playerText = ''): GmExplorationPlan {
	const position = observations.find((observation) => observation.command === 'memory.retrieve' && observation.ok)?.transcriptPosition;
	if (position !== undefined && !observations.some((observation) => observation.command === 'campaign.entriesAround')) {
		return { readyToNarrate: false, calls: [{ command: 'campaign.entriesAround', args: { position, radius: 2 } }] };
	}
	const pagePaths = observations.flatMap((observation) => (observation.command === 'wiki.context' || observation.command === 'wiki.search') && observation.ok ? observation.wikiPagePaths ?? [] : []);
	const namedPagePath = mostSpecificNamedWikiPage(pagePaths, playerText);
	if (namedPagePath && !observations.some((observation) => observation.command === 'wiki.page')) {
		return { readyToNarrate: false, calls: [{ command: 'wiki.page', args: { path: namedPagePath } }] };
	}
	const ref = observations.find((observation) => observation.command === 'world.search' && observation.ok)?.worldRecordRef;
	if (ref && !observations.some((observation) => observation.command === 'world.record.get')) {
		return { readyToNarrate: false, calls: [{ command: 'world.record.get', args: ref }] };
	}
	return { readyToNarrate: true, calls: [] };
}

export const GM_RECALL_COMMANDS = [
	'memory.retrieve', 'campaign.entriesAround', 'campaign.transcriptPage', 'campaign.page.read', 'world.search',
	'world.record.get', 'world.actor.brief', 'timeline.brief',
	'wiki.search', 'wiki.context', 'wiki.page', 'wiki.follow', 'wiki.pages',
] as const;

export type ActiveRecallReceipt = Pick<GmTurnReceipt['activeRecall'], 'status' | 'reason' | 'model' | 'searchedSourceIds' | 'omissions'>;
const actorDecisionProposalSchema = z.object({
	psychology: actorPsychologySchema.optional(),
	status: z.enum(['propose', 'insufficient_evidence']),
	immediateAction: z.string().min(1).max(420).nullable(),
	objective: z.string().min(1).max(300).nullable(),
	condition: z.string().max(300).nullable(),
	rationale: z.string().min(1).max(520),
	knowledgeSourceIds: z.array(z.string().min(1)).max(24),
	decision: z.object({ mode: z.enum(['action', 'psychology_then_action']), requestCount: z.number().int().nonnegative(),
		choice: z.string().nullable(), modelConfidence: z.number().min(0).max(1).nullable(), validation: z.enum(['valid', 'invalid']) }).strict().optional(),
}).strict();

export type ActorDecisionReceipt = GmTurnReceipt['actorDecisions'][number];

export const agentJevDecisionSchema = z.object({
	psychology: actorPsychologySchema.optional(),
	status: z.enum(['proposed', 'held']), purpose: z.literal('immediate_response'), actorId: z.string().min(1),
	playerActionHash: z.string().length(64), evidenceHash: z.string().length(64),
	decisionTaskVersion: z.literal('immediate_response_v1'),
	candidateOptions: z.array(z.object({ id: z.string().min(1), description: z.string().min(3).max(200) }).strict()).min(2).max(5),
	optionId: z.string().min(1), selectedDescription: z.string().min(3).max(200).nullable(),
	selectedMemoryId: z.string().nullable().optional(), selectedMemoryText: z.string().max(220).nullable().optional(),
	confidence: z.number().min(0.7).max(1), sourceIds: z.array(z.string()), model: z.string().min(1),
	configuredModel: z.string().min(1),
}).passthrough();

/** The evidence identity shared by planner decisions and the turn's reuse check. */
export function agentJevEvidenceHash(actorEvidence: unknown, sourceIds: string[]): string {
	return hashText(stableJson({ actorEvidence, sourceIds }));
}

export function reusableAgentJevDecision(input: {
	rows: readonly unknown[]; actorId: string; playerText: string; actorEvidence: unknown;
	sourceIds: string[]; model: string; playerActionHash?: string;
}): z.infer<typeof agentJevDecisionSchema> | null {
	const playerActionHash = input.playerActionHash ?? hashText(input.playerText);
	const evidenceHash = agentJevEvidenceHash(input.actorEvidence, input.sourceIds);
	const allowed = new Set([input.actorId, ...input.sourceIds]);
	for (const row of [...input.rows].reverse()) {
		const parsed = agentJevDecisionSchema.safeParse(row);
		if (!parsed.success) continue;
		const decision = parsed.data;
		if (decision.actorId !== input.actorId || decision.playerActionHash !== playerActionHash
			|| decision.evidenceHash !== evidenceHash || decision.configuredModel !== input.model
			|| decision.sourceIds.some(id => !allowed.has(id))) continue;
		if (decision.status === 'proposed' && (!decision.selectedDescription || decision.optionId === 'hold')) continue;
		if (decision.status === 'proposed' && !decision.candidateOptions.some(option =>
			option.id === decision.optionId && option.description === decision.selectedDescription)) continue;
		if (decision.status === 'held' && decision.optionId !== 'hold') continue;
		if (decision.selectedMemoryId && (!decision.sourceIds.includes(decision.selectedMemoryId) || !decision.selectedMemoryText)) continue;
		return decision;
	}
	return null;
}

export function hasMatchingAgentJevAttempt(input: Parameters<typeof reusableAgentJevDecision>[0]): boolean {
	const playerActionHash = input.playerActionHash ?? hashText(input.playerText);
	const evidenceHash = agentJevEvidenceHash(input.actorEvidence, input.sourceIds);
	const allowed = new Set([input.actorId, ...input.sourceIds]);
	return input.rows.some(row => {
		const attempt = asRecord(row);
		return attempt.networkAttempted === true && attempt.purpose === 'immediate_response'
			&& attempt.actorId === input.actorId && attempt.playerActionHash === playerActionHash
			&& attempt.evidenceHash === evidenceHash && attempt.configuredModel === input.model
			&& Array.isArray(attempt.sourceIds) && attempt.sourceIds.every(id => typeof id === 'string' && allowed.has(id));
	});
}

export function parseActorDecisionProposal(text: string, permittedSourceIds: readonly string[]): z.infer<typeof actorDecisionProposalSchema> {
	if (!text.trim()) throw new Error('Actor decision worker returned an empty response.');
	const proposal = actorDecisionProposalSchema.parse(parseJsonFromGeneratedText(text));
	const permitted = new Set(permittedSourceIds);
	if (proposal.knowledgeSourceIds.some((id) => !permitted.has(id))) throw new Error('Actor decision cited evidence outside its isolated actor view.');
	if (proposal.status === 'propose' && (!proposal.immediateAction || !proposal.objective)) throw new Error('Actor decision proposal requires an action and objective.');
	return proposal;
}


function clippedRecallString(value: unknown, max: number): string | undefined {
	if (typeof value !== 'string') return undefined;
	const clean = value.trim();
	return clean ? clean.slice(0, max) : undefined;
}

export function boundedRecallArgs(command: GmExplorationCommand, raw: Record<string, unknown>): Record<string, unknown> {
	const textKeys = ['q', 'query', 'type', 'recordId', 'actorId', 'name', 'entryId', 'page', 'path', 'title', 'layer', 'tag', 'kind'] as const;
	const output: Record<string, unknown> = {};
	for (const key of textKeys) {
		const value = clippedRecallString(raw[key], key === 'q' || key === 'query' ? 1_200 : 240);
		if (value) output[key] = value;
	}
	for (const key of ['limit', 'eventLimit', 'historyLimit', 'currentTurn', 'position', 'radius', 'cursor', 'beforePosition'] as const) {
		const value = raw[key];
		if (typeof value === 'number' && Number.isFinite(value)) output[key] = Math.max(0, Math.min(['currentTurn', 'position', 'cursor', 'beforePosition'].includes(key) ? 1_000_000_000 : key === 'radius' ? 8 : 12, Math.trunc(value)));
	}
	if (command === 'memory.retrieve') {
		output.query ??= output.q ?? '';
		output.includeSecret = true;
	}
	if (command === 'timeline.brief') output.includeSecret = true;
	if (command === 'world.search') output.q ??= output.query;
	if (command === 'wiki.search' || command === 'wiki.context') output.query ??= output.q;
	if (command === 'campaign.transcriptPage') { output.beforePosition ??= output.cursor; delete output.cursor; }
	if (command === 'campaign.entriesAround') { output.radius ??= 3; if (output.position === undefined) throw new Error('Neighbor reads require a numeric position.'); }
	if (command === 'campaign.page.read' && !output.kind) throw new Error('Campaign page reads require a kind.');
	if (command === 'wiki.context') {
		output.followDepth = 1;
		output.pageLimit = WIKI_CONTEXT_PAGE_LIMIT;
		output.pageChars = WIKI_CONTEXT_PAGE_CHARS;
		output.maxChars = GM_EXPLORATION_RESULT_CHAR_LIMIT;
	}
	return output;
}

export function normalizeGmToolArgs(call: GmExplorationToolCall): Record<string, unknown> {
	if (call.command === 'campaign.bootstrap' || call.command === 'memory.retrieve' || call.command === 'timeline.brief') {
		return { ...call.args, includeSecret: call.args.includeSecret !== false };
	}
	return call.args;
}

function gmToolTarget(args: Record<string, unknown>): string {
	for (const key of ['q', 'query', 'title', 'page', 'path', 'name', 'recordId']) {
		const value = args[key];
		if (typeof value === 'string' && value.trim()) {
			const clean = value.trim();
			return clean.length > 42 ? `${clean.slice(0, 39)}...` : clean;
		}
	}
	return '';
}

export function gmToolActivityLabel(call: GmExplorationToolCall): string {
	if (call.command === 'world.records' && call.args.type === 'events') return 'Reading the event log';
	const labels: Record<GmExplorationCommand, string> = {
		'campaign.status': 'Reading campaign state',
		'campaign.bootstrap': 'Surveying the campaign',
		'campaign.transcriptPage': 'Reviewing earlier transcript',
		'campaign.entriesAround': 'Inspecting a past scene',
		'campaign.page.read': 'Reading a campaign record',
		'campaign.cacheStatus': 'Checking context caches',
		'world.records': 'Browsing canonical world records',
		'world.search': 'Searching canonical world state',
		'world.actor.brief': 'Building an actor brief',
		'world.affinity.read': 'Checking affinity',
		'world.scene.check': 'Checking scene feasibility',
		'world.relationship.web': 'Mapping relationships',
		'world.record.get': 'Inspecting canonical evidence',
		'plot.thread.board': 'Reviewing active plot threads',
		'wiki.search': 'Searching the lore wiki',
		'wiki.brief': 'Building a lore brief',
		'wiki.context': 'Following relevant lore',
		'wiki.follow': 'Following lore connections',
		'wiki.page': 'Reading a lore page',
		'wiki.pages': 'Browsing lore pages',
		'wiki.status': 'Checking the lore system',
		'wiki.storyVault.status': 'Checking the campaign vault',
		'memory.retrieve': 'Retrieving story memory',
		'timeline.brief': 'Checking timeline pressure',
	};
	const target = gmToolTarget(call.args);
	return target ? `${labels[call.command]}: ${target}` : labels[call.command];
}

export function buildGmTurnReceipt(input: {
	observations: GmToolObservation[];
	activeRecall?: ActiveRecallReceipt;
	actorDecisions?: ActorDecisionReceipt[];
	contextReceipt: TurnContextReceipt;
	statePatchCount: number;
	eventCount: number;
	memoryNodeCount: number;
	stateExtractionMode: 'deferred' | 'sync' | 'none';
	stateExtractionStatus?: 'skipped' | 'queued' | 'running' | 'succeeded' | 'failed';
	stateExtractionJobId?: string | null;
	stateExtractionError?: string | null;
	situationSourceCount?: number;
	locationAnchored?: boolean;
	plotSourceCount?: number;
	warningCount: number;
	modelTasks?: Array<ModelTaskProvenance | undefined | null>;
	promptPreset?: PromptPresetUse | null;
	effects?: GameplayEffectSummary[];
	floor?: SceneFloor | null;
	situationalRules?: GmTurnReceipt['situationalRules'];
}): GmTurnReceipt {
	const extractionStatus = input.stateExtractionStatus ?? (input.stateExtractionMode === 'none' ? 'skipped' : 'succeeded');
	const contextProblems = input.contextReceipt.skipped
		.filter((item) => ['memory_retrieval', 'timeline', 'wiki_context', 'dynamic_context'].includes(item.source));
	const contextDetail = contextProblems.length > 0
		? contextProblems.map((item) => `${item.source.replaceAll('_', ' ')}: ${item.reason.replaceAll('_', ' ')}`).join('; ').slice(0, 500)
		: null;
	return gmTurnReceiptSchema.parse({
		modelTasks: (input.modelTasks ?? []).filter((task): task is ModelTaskProvenance => Boolean(task)),
		promptPreset: input.promptPreset ?? null,
		activeRecall: input.activeRecall ?? { status: 'not_requested', reason: null, model: null, searchedSourceIds: [], omissions: [] },
		actorDecisions: input.actorDecisions ?? [],
		steps: [
			{
				id: 'context',
				label: 'Loading memory, timeline, and lore',
				status: contextProblems.some((item) => item.reason === 'unavailable') ? 'failed' : contextProblems.length > 0 ? 'skipped' : 'succeeded',
				detail: contextDetail,
			},
			{ id: 'situation', label: 'Reviewing situation and stakes', status: (input.situationSourceCount ?? 0) > 0 ? 'succeeded' : 'skipped', detail: (input.situationSourceCount ?? 0) > 0 ? `${input.situationSourceCount} scene source${input.situationSourceCount === 1 ? '' : 's'}` : null },
			{ id: 'location', label: 'Anchoring location and elapsed time', status: input.locationAnchored ? 'succeeded' : 'skipped' },
			{ id: 'plot', label: 'Reviewing faction and plot pressure', status: (input.plotSourceCount ?? 0) > 0 ? 'succeeded' : 'skipped', detail: (input.plotSourceCount ?? 0) > 0 ? `${input.plotSourceCount} active source${input.plotSourceCount === 1 ? '' : 's'}` : null },
			{
				id: 'explore',
				label: 'Exploring campaign records',
				status: input.activeRecall?.status === 'unavailable' || input.activeRecall?.status === 'timed_out' || input.activeRecall?.status === 'invalid'
					? 'failed'
					: input.observations.length > 0 ? 'succeeded' : 'skipped',
				detail: input.activeRecall?.reason ?? (input.observations.length > 0 ? `${input.observations.length} tool call${input.observations.length === 1 ? '' : 's'}` : null),
			},
			{ id: 'narrate', label: 'Weaving the scene', status: 'succeeded' },
			{
				id: 'canon',
				label: 'Reconciling durable canon',
				status: extractionStatus === 'queued' || extractionStatus === 'running' ? 'running' : extractionStatus,
				detail: input.stateExtractionJobId ?? input.stateExtractionError ?? null,
			},
		],
		tools: input.observations.map((observation) => ({
			command: observation.command,
			label: gmToolActivityLabel(observation),
			round: observation.round,
			ok: observation.ok,
			sourceIds: observation.sourceIds ?? [],
			omissionReason: observation.omissionReason ?? null,
			failureReason: observation.failureReason ?? null,
		})),
		context: {
			recentEntries: input.contextReceipt.included.recentEntries,
			memoryNodes: input.contextReceipt.included.memoryNodes,
			wikiChunks: input.contextReceipt.included.wikiChunks,
			timelineEvents: input.contextReceipt.included.timelineEvents,
			totalTokens: input.contextReceipt.included.totalTokens,
			truncated: input.contextReceipt.truncated,
		},
		effects: (input.effects ?? []).slice(0, 32),
		// Manner and voice guide the GM, not the player-visible record.
		floor: input.floor?.reactions ? {
			...input.floor,
			reactions: input.floor.reactions.map(({ id, name, stance, strength, alternative, odds }) =>
				({ id, name, stance, strength, alternative, odds })),
		} : input.floor ?? null,
		situationalRules: input.situationalRules ?? null,
		changes: {
			statePatches: input.statePatchCount,
			events: input.eventCount,
			memoryNodes: input.memoryNodeCount,
		},
		stateExtractionMode: input.stateExtractionMode,
		stateExtractionStatus: extractionStatus,
		stateExtractionJobId: input.stateExtractionJobId ?? null,
		stateExtractionError: input.stateExtractionError ?? null,
		warningCount: input.warningCount,
	});
}

export async function publishDeferredGmReceipt(input: {
	transaction: <T>(work: (tx: {
		enqueue: () => Promise<string>;
		persist: (receipt: GmTurnReceipt) => Promise<boolean>;
	}) => Promise<T>) => Promise<T>;
	buildReceipt: (jobId: string) => GmTurnReceipt;
}): Promise<{ jobId: string; receipt: GmTurnReceipt }> {
	return input.transaction(async (tx) => {
		const jobId = await tx.enqueue();
		const receipt = input.buildReceipt(jobId);
		if (!await tx.persist(receipt)) throw new Error('Assistant entry disappeared before deferred state extraction was published.');
		return { jobId, receipt };
	});
}

function compactCanonicalRecordForGm(value: unknown): Record<string, unknown> {
	const record = asRecord(value);
	const result: Record<string, unknown> = {};
	const scalarKeys = [
		'id', 'type', 'kind', 'name', 'title', 'status', 'visibility', 'secrecy', 'number', 'position',
		'role', 'rank', 'category', 'priority', 'progress', 'pressure', 'strength', 'bidirectional',
		'created_turn', 'occurred_turn', 'scheduled_turn', 'world_time', 'updated_at',
		'createdTurn', 'occurredTurn', 'scheduledTurn', 'worldTime', 'updatedAt',
	];
	for (const key of scalarKeys) {
		const item = record[key];
		if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') result[key] = item;
	}
	for (const key of ['description', 'body', 'summary', 'content', 'goal', 'project', 'terms', 'belief', 'scene_outcome', 'overall_tone']) {
		const item = record[key];
		if (typeof item === 'string' && item.trim()) result[key] = compactRouterText(item, 900);
	}
	for (const key of [
		'actor_entity_ids', 'target_entity_ids', 'faction_ids', 'thread_ids', 'location_ids',
		'actorEntityIds', 'targetEntityIds', 'factionIds', 'threadIds', 'locationIds',
		'source_entry_ids', 'source_event_ids', 'source_patch_ids',
	]) {
		const item = record[key];
		if (Array.isArray(item) && item.length) result[key] = item.slice(0, 12);
	}
	const state = asRecord(record.state);
	if (Object.keys(state).length) {
		result.state = Object.fromEntries(Object.entries(state)
			.filter(([key]) => ['status', 'currentLocation', 'currentLocationId', 'currentAction', 'emotionalState', 'currentDisposition', 'relationship', 'goals', 'pressures', 'present', 'isPresent', 'partyMember', ...NPC_AGENCY_FIELDS.map(field => field.key), 'nextOpportunityRecordedAt'].includes(key)));
	}
	return Object.keys(result).length > 0 ? result : { id: record.id ?? null };
}

export function compactWorldRecordsResult(value: unknown, args: Record<string, unknown>, maxChars: number): string | null {
	const page = asRecord(value);
	if (!Array.isArray(page.records)) return null;
	const cursor = typeof args.cursor === 'string' || typeof args.cursor === 'number'
		? Math.max(0, Number.parseInt(String(args.cursor), 10) || 0)
		: 0;
	const compactRecords = page.records.map(compactCanonicalRecordForGm);
	const base = {
		storyId: page.storyId ?? null,
		type: page.type ?? args.type ?? 'entities',
		limit: page.limit ?? args.limit ?? compactRecords.length,
		records: [] as Record<string, unknown>[],
		nextCursor: page.nextCursor ?? null,
		pageRecordCount: compactRecords.length,
	};
	for (const record of compactRecords) {
		base.records.push(record);
		const candidate = stableJson(base);
		if (candidate.length > maxChars) {
			base.records.pop();
			break;
		}
	}
	if (base.records.length < compactRecords.length) {
		base.nextCursor = String(cursor + base.records.length);
	}
	const serialized = stableJson({
		...base,
		returnedRecordCount: base.records.length,
		pageCompacted: base.records.length < compactRecords.length,
	});
	return serialized.length <= maxChars ? serialized : null;
}

export function compactWorldSearchResult(value: unknown, maxChars: number): string | null {
	const page = asRecord(value);
	if (!Array.isArray(page.results)) return null;
	const summaries = page.results.map((item) => {
		const result = asRecord(item);
		const record = asRecord(result.record);
		const payload = asRecord(result.payload);
		const snippetSource = [
			record.body,
			record.content,
			record.summary,
			record.description,
			record.statement,
			record.goal,
			record.project,
			record.terms,
			record.belief,
			record.scene_outcome,
			record.details,
			record.overall_tone,
			record.label,
			record.role,
			payload.text,
		].find((candidate) => typeof candidate === 'string' && candidate.trim());
		return Object.fromEntries(Object.entries({
			source: result.source,
			score: result.score,
			recordType: result.recordType ?? payload.recordType,
			recordId: result.recordId ?? payload.recordId ?? record.id,
			title: result.title ?? payload.title ?? record.title ?? record.name,
			status: record.status ?? payload.status,
			visibility: record.visibility ?? payload.visibility,
			snippet: typeof snippetSource === 'string' ? compactRouterText(snippetSource, 240) : undefined,
		}).filter(([, itemValue]) => itemValue !== undefined && itemValue !== null && itemValue !== ''));
	});
	const resultCount = typeof page.resultCount === 'number' && Number.isFinite(page.resultCount)
		? Math.max(summaries.length, Math.trunc(page.resultCount))
		: summaries.length;
	const base = {
		storyId: page.storyId ?? null,
		query: typeof page.query === 'string' ? compactRouterText(page.query, 240) : null,
		resultCount,
		returnedResultCount: 0,
		omittedResultCount: resultCount,
		results: [] as Record<string, unknown>[],
	};
	for (const summary of summaries) {
		base.results.push(summary);
		base.returnedResultCount = base.results.length;
		base.omittedResultCount = Math.max(0, resultCount - base.results.length);
		if (stableJson(base).length > maxChars) {
			base.results.pop();
			base.returnedResultCount = base.results.length;
			base.omittedResultCount = Math.max(0, resultCount - base.results.length);
			break;
		}
	}
	const serialized = stableJson(base);
	return serialized.length <= maxChars ? serialized : null;
}

/**
 * The affinity read as the narrator needs it: who, the score, the standing and the recent changes, one line each.
 * The raw result is two thirds entry ids and timestamps (7,300 characters a turn on The Black Walls, sent uncached);
 * the receipt keeps those ids from the result itself. Null when the result is not the expected shape.
 */
export function compactAffinityResult(value: unknown): string | null {
	const data = asRecord(asRecord(value).data);
	if (!Array.isArray(data.affinities)) return null;
	const player = asRecord(data.player);
	const lines = data.affinities.map(item => asRecord(item)).map((affinity) => {
		const level = typeof affinity.level === 'number' ? (affinity.level > 0 ? `+${affinity.level}` : String(affinity.level)) : 'not established';
		const standing = [affinity.currentDisposition, affinity.status].find((text): text is string => typeof text === 'string' && text.trim().length > 0);
		const history = (Array.isArray(affinity.history) ? affinity.history : []).map(change => asRecord(change).description)
			.filter((text): text is string => typeof text === 'string' && text.trim().length > 0);
		return [`- ${String(affinity.actorName ?? affinity.actorId ?? 'unknown')}: ${level}${standing ? ` (${standing.trim()})` : ''}`,
			...history.map(text => `    ${text.trim()}`)].join('\n');
	});
	return [
		`Affinity toward ${typeof player.name === 'string' ? player.name : 'the player character'}${typeof data.scale === 'string' ? `. Scale: ${data.scale}` : ''}`,
		...lines,
		...asStringArray(asRecord(value).warnings).map(warning => `Note: ${warning}`),
		...asStringArray(asRecord(value).unresolved).map(name => `Not found: ${name}`),
	].join('\n');
}

function compactGmToolResult(value: unknown, maxChars: number, call?: GmExplorationToolCall): string {
	if (maxChars <= 0) return '(observation omitted: turn tool-result budget reached)';
	if (call?.command.startsWith('wiki.')) {
		const page = asRecord(value);
		const markdown = call.command === 'wiki.page' ? page.body : page.contextMarkdown;
		if (typeof markdown === 'string') {
			const text = [page.path ? `Source: ${page.path}` : '', markdown].filter(Boolean).join('\n\n');
			return text.length <= maxChars ? text : `${sliceWellFormedText(text, maxChars - 3).trimEnd()}...`;
		}
	}
	if (call?.command === 'world.records') {
		const page = compactWorldRecordsResult(value, call.args, maxChars);
		if (page) return page;
	}
	if (call?.command === 'world.search') {
		const search = compactWorldSearchResult(value, maxChars);
		if (search) return search;
		const page = asRecord(value);
		const resultCount = Array.isArray(page.results) ? page.results.length : 0;
		return `(world.search returned ${resultCount} result(s), but the remaining observation budget was too small; narrow the query and retry)`;
	}
	if (call?.command === 'world.affinity.read') {
		const affinity = compactAffinityResult(value);
		if (affinity) return affinity.length <= maxChars ? affinity : `${sliceWellFormedText(affinity, Math.max(0, maxChars - 3)).trimEnd()}...`;
	}
	let serialized: string;
	try {
		serialized = stableJson(value);
	} catch {
		serialized = String(value);
	}
	const clean = toWellFormedText(serialized).trim();
	if (clean.length <= maxChars) return clean;
	return `${sliceWellFormedText(clean, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function toolSourceIds(value: unknown): string[] {
	const record = asRecord(value);
	const ids: string[] = [];
	if (typeof record.path === 'string') ids.push(record.path);
	if (typeof record.relativePath === 'string') ids.push(record.relativePath);
	const detail = asRecord(record.record);
	if (typeof detail.id === 'string') ids.push(detail.id);
	for (const key of ['sourceIds', 'sourceEntryIds', 'sourceEventIds', 'sourcePatchIds']) {
		ids.push(...asStringArray(record[key]));
	}
	for (const key of ['results', 'records', 'nodes', 'entries', 'events', 'facts', 'citations', 'pages']) {
		const rows = Array.isArray(record[key]) ? record[key] : [];
		for (const row of rows) {
			const item = asRecord(row);
			for (const idKey of ['recordId', 'sourceId', 'entryId', 'eventId', 'patchId', 'id', 'path']) {
				if (typeof item[idKey] === 'string') ids.push(item[idKey]);
			}
		}
	}
	return sourceIds(...ids).slice(0, 32);
}

function toolObservationMetadata(value: unknown, compact: string): {
	sourceIds: string[];
	omissionReason: string | null;
} {
	let compactValue: unknown = null;
	try {
		compactValue = JSON.parse(compact);
	} catch {
		// Non-JSON tool text has no structured source list.
	}
	const compactRecord = asRecord(compactValue);
	const resultCount = asNumber(compactRecord.resultCount, asNumber(asRecord(value).resultCount, 0));
	const returnedResultCount = asNumber(compactRecord.returnedResultCount, asNumber(asRecord(value).returnedResultCount, 0));
	if (resultCount > returnedResultCount) {
		return {
			sourceIds: toolSourceIds(compactValue ?? value),
			omissionReason: `${Math.trunc(resultCount - returnedResultCount)} result(s) omitted by the bounded observation limit.`,
		};
	}
	if (compact.includes('observation omitted:') || compact.includes('remaining observation budget')) {
		return { sourceIds: toolSourceIds(compactValue ?? value), omissionReason: 'Observation budget reached; tool output was omitted or narrowed.' };
	}
	let rawLength = 0;
	try { rawLength = stableJson(value).length; } catch { /* best-effort diagnostic only */ }
	return {
		sourceIds: toolSourceIds(compactValue ?? value),
		omissionReason: rawLength > compact.length + 3 && compact.endsWith('...')
			? 'Tool output was truncated to the bounded observation limit.'
			: null,
	};
}

function gmToolBudgetMs(command: GmExplorationCommand): number {
	return GM_EXPLORATION_TOOL_BUDGET_MS;
}

export async function runGmExplorationLoop(input: {
	choose: (round: number, observations: GmToolObservation[], callsRemaining: number) => Promise<GmExplorationPlan>;
	runTool: (call: GmExplorationToolCall & { id: string; round: number; signal?: AbortSignal }) => Promise<unknown>;
	onActivity?: (activity: GmActivity) => void | Promise<void>;
	initialCalls?: GmExplorationToolCall[];
	maxRounds?: number;
	maxCalls?: number;
	maxObservationChars?: number;
	signal?: AbortSignal;
}): Promise<GmToolObservation[]> {
	const observations: GmToolObservation[] = [];
	const seen = new Set<string>();
	const maxRounds = Math.max(0, Math.trunc(input.maxRounds ?? GM_EXPLORATION_MAX_ROUNDS));
	const maxCalls = Math.max(1, Math.trunc(input.maxCalls ?? GM_EXPLORATION_MAX_CALLS));
	const maxObservationChars = Math.max(1, Math.trunc(input.maxObservationChars ?? GM_EXPLORATION_TOTAL_CHAR_LIMIT));
	let observationChars = 0;
	for (const [index, call] of (input.initialCalls ?? []).slice(0, maxCalls).entries()) {
		throwIfAborted(input.signal);
		const key = `${call.command}:${stableJson(call.args)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		await input.onActivity?.({ stage: 'tool', label: gmToolActivityLabel(call), command: call.command, round: 0 });
		try {
			const timedOut = Symbol('gm_tool_timeout');
			const budgetMs = gmToolBudgetMs(call.command);
			const result = await withBudget<unknown | typeof timedOut>(
				() => input.runTool({ ...call, id: `gm_0_${index + 1}`, round: 0, signal: input.signal }),
				budgetMs,
				timedOut,
			);
			throwIfAborted(input.signal);
			if (result === timedOut) throw new Error(`${call.command} exceeded the ${budgetMs}ms turn budget.`);
			const compact = compactGmToolResult(result, Math.min(GM_EXPLORATION_RESULT_CHAR_LIMIT, maxObservationChars - observationChars), call);
			const metadata = toolObservationMetadata(result, compact);
			const nodes = asRecord(result).nodes;
			const transcriptPosition = call.command === 'memory.retrieve' && Array.isArray(nodes)
				? nodes.map((node) => asRecord(asRecord(node).metadata).sourcePosition)
					.find((position): position is number => typeof position === 'number' && Number.isInteger(position) && position >= 0)
				: undefined;
			const results = asRecord(result).results;
			const worldMatches = call.command === 'world.search' && Array.isArray(results)
				? results.map((row) => asRecord(row)).filter((row) => typeof row.recordType === 'string' && typeof row.recordId === 'string')
				: [];
			const exactMatches = worldMatches.filter((row) => typeof row.title === 'string'
				&& normalizedReference(row.title) === normalizedReference(String(call.args.q ?? '')));
			const worldRecordRef = exactMatches.length === 1 ? exactMatches[0]
				: worldMatches.length === 1 ? worldMatches[0] : undefined;
			const pages = asRecord(result).pages;
			const wikiResults = call.command === 'wiki.search' ? results : pages;
			const wikiPagePaths = (call.command === 'wiki.context' || call.command === 'wiki.search') && Array.isArray(wikiResults)
				? wikiResults.map((page) => asRecord(page).path).filter((path): path is string => typeof path === 'string' && path.length > 0)
				: undefined;
			observationChars += compact.length;
			observations.push({ ...call, ok: true, result: compact, round: 0, ...metadata, transcriptPosition,
				worldRecordRef: worldRecordRef ? { type: String(worldRecordRef.recordType), recordId: String(worldRecordRef.recordId) } : undefined,
				wikiPagePaths,
				failureReason: null });
		} catch (error) {
			const failureReason = error instanceof Error ? error.message : String(error);
			observations.push({ ...call, ok: false, result: failureReason, round: 0, sourceIds: [], omissionReason: null, failureReason });
		}
	}

	for (let round = 1; round <= maxRounds && observations.length < maxCalls; round += 1) {
		throwIfAborted(input.signal);
		await input.onActivity?.({ stage: 'planning', label: round === 1 ? 'Reviewing the turn context' : 'Reassessing after tool results', round });
		let plan: GmExplorationPlan;
		try {
			plan = await input.choose(round, observations, maxCalls - observations.length);
		} catch (error) {
			if (observations.length > 0) break;
			throw error;
		}
		if (plan.readyToNarrate || plan.calls.length === 0) break;

		const calls = plan.calls
			.filter((call) => {
				const key = `${call.command}:${stableJson(call.args)}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.slice(0, maxCalls - observations.length);
		if (calls.length === 0) break;

		const roundResults = await Promise.all(calls.map(async (call, index) => {
			throwIfAborted(input.signal);
			await input.onActivity?.({ stage: 'tool', label: gmToolActivityLabel(call), command: call.command, round });
			try {
				const timedOut = Symbol('gm_tool_timeout');
				const budgetMs = gmToolBudgetMs(call.command);
				const result = await withBudget<unknown | typeof timedOut>(
					() => input.runTool({ ...call, id: `gm_${round}_${index + 1}`, round, signal: input.signal }),
					budgetMs,
					timedOut,
				);
				throwIfAborted(input.signal);
				if (result === timedOut) throw new Error(`${call.command} exceeded the ${budgetMs}ms turn budget.`);
				return { call, ok: true as const, value: result };
			} catch (error) {
				return { call, ok: false as const, error: error instanceof Error ? error.message : String(error) };
			}
		}));
		const roundObservations: GmToolObservation[] = [];
		for (const completed of roundResults) {
			if (!completed.ok) {
				roundObservations.push({ ...completed.call, ok: false, result: completed.error, round, sourceIds: [], omissionReason: null, failureReason: completed.error });
				continue;
			}
			const remaining = Math.max(0, maxObservationChars - observationChars);
			const compact = compactGmToolResult(completed.value, Math.min(GM_EXPLORATION_RESULT_CHAR_LIMIT, remaining), completed.call);
			const metadata = toolObservationMetadata(completed.value, compact);
			observationChars += compact.length;
			roundObservations.push({ ...completed.call, ok: true, result: compact, round, ...metadata, failureReason: null });
		}
		observations.push(...roundObservations);
		if (observationChars >= maxObservationChars) break;
	}

	await input.onActivity?.({ stage: 'narrating', label: 'Composing the scene', round: Math.max(1, observations.at(-1)?.round ?? 1) });
	return observations;
}

/**
 * The automatic scene check as the narrator reads it: who can be reached, what stands in the way, and warnings.
 * The raw result repeats the place, its source entries and a dozen "Turn resolved" events the context already
 * holds: 12,000 characters sent uncached on every turn that mentions movement (2026-12-08).
 */
export function compactSceneCheck(result: string): string {
	try {
		const data = asRecord(asRecord(JSON.parse(result)).data);
		const actors = Array.isArray(data.actors) ? data.actors.map(asRecord) : [];
		if (!actors.length && !data.targetLocation) return result;
		const list = (value: unknown) => (Array.isArray(value) ? value : []).map(item => typeof item === 'string' ? item : JSON.stringify(item)).filter(Boolean);
		const blocked = actors.filter(actor => actor.reachability !== 'yes' || list(actor.constraints).length || actor.reason);
		const lore = asRecord(data.locationLore);
		return [
			`Place: ${asRecord(data.targetLocation).name ?? 'unknown'}.`,
			actors.length ? `Can take part here now: ${actors.filter(actor => !blocked.includes(actor)).map(actor => actor.name).join(', ') || 'nobody'}.` : '',
			...blocked.map(actor => `${actor.name}: reachable ${actor.reachability ?? 'unknown'}${typeof actor.travelTime === 'number' && actor.travelTime > 0 ? `, travel ${actor.travelTime}` : ''}${actor.reason ? `, ${actor.reason}` : ''}${list(actor.constraints).length ? `; constraints: ${list(actor.constraints).join('; ')}` : ''}`),
			list(data.constraints).length ? `Constraints: ${list(data.constraints).join('; ')}` : '',
			list(lore.warnings).length ? `Warnings: ${list(lore.warnings).join('; ')}` : '',
			lore.incomplete === true ? 'The place lore is incomplete.' : '',
		].filter(Boolean).join('\n').slice(0, 2_400);
	} catch {
		return result;
	}
}

export function formatGmToolObservations(observations: GmToolObservation[]): string {
	return observations.map((observation, index) => [
		`Observation ${index + 1} (${observation.command}, ${observation.ok ? 'succeeded' : 'failed'}):`,
		(observation.command === 'world.scene.check' && observation.ok ? compactSceneCheck(observation.result ?? '') : observation.result) || '(no result)',
	].join('\n')).join('\n\n');
}
