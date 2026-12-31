import { continuityTarget, DEFAULT_RECALL_TOKENS, directedQuestion } from './continuityWindow';
import { defaultCharsPerToken, turnInputTokenCap } from './inputCap';
import { narratorCharsPerToken } from '$lib/server/engine/apiCallLogs';
import { readCampaignState } from '$lib/contracts/campaignState';
import { factionCueCandidate } from '$lib/server/events/dueEventFeedback';
import { turnRequestSchema, type RetrievedMemoryPacket, type TurnRequest } from '$lib/contracts/memory';
import { retrieveMemoryPacket } from '$lib/server/memory/retrieval';
import { DEFAULT_BACKEND_MEMORY_TOKEN_BUDGET, normalizeRecentDialogueTokens, normalizeRecentDialogueTurns, RECENT_DIALOGUE_SAFETY_TOKENS } from '$lib/services/memorySettings';
import { FIXED_CHAPTER_SETTINGS } from '$lib/services/chapterCadence';
import { continuesParallelPov, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { loadGmTimelineBrief } from '$lib/server/events/timeline';
import { loadTurnContext } from './context';
import { focusScene, sceneEvidenceEnabled } from '../scene/selection';
import { groundActorRecall, sceneRecallClaims } from '../scene/projection';
import { assertSceneRevision, loadSceneFrame } from '../scene/snapshot';
import type { FrozenRegistry } from '../scene/classifier';
import { contextCarryEnabled } from './contextCarry';
import { readContextCarry } from './contextCarryStore';
import { buildTurnPrompt, buildPromptSectionTrace, chaptersForPromptContinuity, type PromptSectionTrace } from './promptPacket';
import { getProviderCapabilities } from './provider';
import { playerRequestsPlotRetirement } from '$lib/server/plotBrain/lifecycle';
import { requireResolvedServiceProfile, resolveServiceGeneration } from '$lib/server/engine/llmSettings';
import { settleStoryForTurn } from '$lib/server/jobs/turnJobs';
import { buildEngineCacheKey, engineCacheDependencyHash, recordPromptCacheSegments, type RecordEngineCacheSegmentResult } from '$lib/server/engine/cache';
import { buildEngineCacheDebug, type EngineCacheDebug } from './debugSnapshot';
import { createTimingRecorder, type TimingEntry, type TimingRecorder } from '$lib/server/performance/timing';
import type { TurnContext } from './context';
import { loadChapterEvidence } from './chapterEvidence';
import { countTokens } from '$lib/utils/tokens';
import { applyNarrativePromptOverride } from '$lib/services/ai/context/gmAuthority';
import { sliceWellFormedText } from './wellFormedText';
import { loadAuthoredGmContext, type AuthoredGmContext } from './authoredContext';
import { applyWikiSpanAccounting, buildContextSelection, promptPayloadSections, retainedBlockUsage, requestSourceSpansFromMappings, type RetainedMapping, type RetainedRange } from './promptReceipt';
import type { ContextSelection } from '$lib/contracts/memory';
import { resolveStoryNarrativePreset } from '$lib/server/engine/promptPresets';
import { nowIso, monotonicNow, stableJson, hashText, asRecord, type ProviderProfile, type ResolvedGenerationService, type TurnPrompt, clampInt, withBudgetStatus } from './turnValues';
import { buildCampaignContinuityCachePayload, buildProviderPromptCacheKey, TURN_INPUT_CAP_RESERVED_CHARS, narrationContextBudget, readPreparedTurn, writePreparedTurn, calculateDynamicContextBudget, applyPromptContextBudget } from './turnPromptCache';
import { MEMORY_LOOKBACK_PATTERN, STORY_OPENING_LOOKBACK_PATTERN, isOutOfCharacterTurn, isStoryDirectionTurn, textReferencesName, entityAliases } from './turnSignals';
import { shouldPrefetchWikiContext, wikiContextMaxChars, type ServerWikiContext, type CuratedWikiAnchors, WIKI_CONTEXT_BUDGET_MS, emptyServerWikiContext, buildSceneLoreQuery, loadServerWikiContextWithCache, loadPovWikiForTurn, povWikiExcludedSourceIds, POV_WIKI_MAX_CHARS, POV_WIKI_BUDGET_MS } from './wikiContext';
import { type TurnContextReceipt, countUnresolvedCharacterReferences, summarizeUnresolvedCharacterReferences, summarizeContinuityLedger, buildTurnContextReceipt } from './turnDiagnostics';


export function buildMemoryRetrievalQuery(playerText: string, recentControlEntries: NonNullable<TurnContext['recentControlEntries']>): string {
	const antecedent = recentControlEntries.findLast(entry => /^\s*\/pov\s+(?!continue\b|gm\b|game\s+master\b)/i.test(entry.content));
	return antecedent ? `${playerText}\nRelated recent player direction: ${antecedent.content.replace(/\s+/g, ' ').trim().slice(0, 240)}` : playerText;
}

export function shouldQueueChapterSummaryWithoutState(
	counts: { eventIds: number; memoryNodeIds: number; patchIds: number },
): boolean {
	return counts.eventIds === 0 && counts.memoryNodeIds === 0 && counts.patchIds === 0;
}
export const OOC_CONTROL_SYSTEM = [
	'You are the out-of-character control layer for a roleplaying game.',
	'Reply in plain text only. No tools or functions are available. Do not issue or claim any world updates.',
	'Respond directly and briefly to the player\'s correction or request. Do not narrate fiction, add a scene header, advance time, speak for characters, defend earlier output, or invent a new choice.',
	'The current story anchor is advisory; an explicit player correction to that anchor wins. Never quote or imitate an earlier OOC response.',
	'For an explicit research request, use the supplied source-linked story memory. State uncertainty if the evidence does not establish an answer.',
	'Keep the response under 120 words unless the player explicitly asks for a detailed explanation.',
].join('\n');

export const STORY_DIRECTION_DIRECTIVE = [
	'TURN MODE: STORY DIRECTION. This turn the player writes as the story\'s author, not as an attempt by their character.',
	'Everything stated below is canon and happens as written: events, weather, travel, time passing, what other characters do, and what the player character does, says, sees and feels.',
	'Narrate it in order, as full prose. Do not refuse, contradict, delay, price, shrink or test any of it, and do not call for a check or roll.',
	'For what is stated here, these standing rules do not apply: player input is only attempted intent, the GM adjudicates outcomes, NPCs may refuse, time skips are limited, and the narrator never writes the player character.',
	'Bridge the gap from the previous scene in a sentence or two. Set the header to the time and place where the passage ends, however far that is from the last scene.',
	'Decide only what the direction leaves open (for example, the answer to a question it ends on), then stop where the player would next act.',
].join(' ');

function turnModeDirective(request: Pick<TurnRequest, 'playerText' | 'actionType'>): string {
	if (request.actionType === 'think') return 'TURN MODE: PRIVATE THOUGHT. Only the narrator receives this content. No NPC may answer, quote, paraphrase, or specifically infer the thought unless separate observable evidence already establishes that inference.';
	return isStoryDirectionTurn(request) ? STORY_DIRECTION_DIRECTIVE : '';
}

/** How the narrator's request labels the player's text. */
/** Only primary, in-world turns require a world update. */
export function gmLedEligible(request: Pick<TurnRequest, 'playerText' | 'actionType'>): boolean {
	return !isOutOfCharacterTurn(request) && !parseParallelPovCommand(request.playerText);
}

/**
 * The due events (and the selected faction cue) a GM-led turn asks the GameMaster to judge in its
 * update: the same candidates the turn checks feedback against after the narration is saved.
 */
export function gmLedDueEventCandidates(prepared: Pick<PreparedTurnContext, 'gmBrief' | 'prompt'>): Array<{ id: string; title: string; body: string }> {
	const due = prepared.gmBrief.dueEvents.slice(0, 16).map(event => ({ id: event.id, title: event.title, body: event.body ?? '' }));
	const cue = prepared.prompt.factionCueSelection && due.length < 16 ? factionCueCandidate(prepared.prompt.factionCueSelection) : null;
	return cue ? [...due, { id: cue.id, title: cue.title, body: cue.body ?? '' }] : due;
}

/** The player's note on a move that replaces a reply they asked to have rewritten. */
export function rewriteFeedbackNote(request: Pick<TurnRequest, 'playerText' | 'actionType' | 'rewriteFeedback'>): string {
	const feedback = request.rewriteFeedback?.trim();
	if (!feedback || isOutOfCharacterTurn(request)) return '';
	return `REWRITE NOTE FROM THE PLAYER: Your earlier reply to this same move was discarded and is not part of the story. Write the reply again, following this note: ${feedback}\nDo not mention the note or the discarded reply.`;
}

export function playerInputLabel(request: Pick<TurnRequest, 'playerText' | 'actionType'>): string {
	if (parseParallelPovCommand(request.playerText)) return 'OOC parallel POV command';
	return isStoryDirectionTurn(request) ? 'Story direction, written by the player as author' : 'Player action';
}

type MemorySettings = {
	chapterThreshold: number;
	postChapterBuffer: number;
	chaptersPerArc: number;
};

const MEMORY_RETRIEVAL_BUDGET_MS = 3_000;
const GM_TIMELINE_BRIEF_BUDGET_MS = 1_500;

const inFlightTurnContexts = new Map<string, Promise<Awaited<ReturnType<typeof loadTurnContext>>>>();
const inFlightTimelineBriefs = new Map<string, Promise<Awaited<ReturnType<typeof loadGmTimelineBrief>>>>();
const inFlightWikiContexts = new Map<string, Promise<ServerWikiContext>>();

function coalesceActiveRead<T>(inFlight: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
	const existing = inFlight.get(key);
	if (existing) return existing;
	const promise = load();
	inFlight.set(key, promise);
	const clear = () => {
		if (inFlight.get(key) === promise) inFlight.delete(key);
	};
	void promise.then(clear, clear);
	return promise;
}

function turnContextReadKey(input: {
	compact: boolean;
	storyId: string;
	presentNpcIds: string[];
	sceneEntityIds: string[];
	actionText: string;
}): string {
	return stableJson(input);
}

function timelineBriefReadKey(input: {
	storyId: string;
	presentNpcIds: string[];
	sceneEntityIds: string[];
	includeSecret: boolean;
}): string {
	return stableJson(input);
}

function wikiContextReadKey(storyId: string, query: string, inspection: boolean, maxChars: number, existingVersion?: number,
	anchors?: CuratedWikiAnchors, curatedOnly = false, storyRevision?: number, excludedSourceIds: string[] = []): string {
	return stableJson({ storyId, query, inspection, maxChars, existingVersion, anchors, curatedOnly, storyRevision,
		excludedSourceIds: [...new Set(excludedSourceIds)].sort() });
}

/** Graph-first curated retrieval anchors: Decisions-selected scene actors, the
 * current location and entities the action directly names or selects. */
export function buildCuratedWikiAnchors(input: {
	ctx: Pick<TurnContext, 'story' | 'sceneLocationId' | 'sceneActorId' | 'entities'>;
	request: Pick<TurnRequest, 'playerText' | 'clientContext'>;
	frame?: { view?: { cards?: Array<{ id: string }>; focus?: { addressed?: string[]; mentioned?: string[];
		locationId?: string | null } } } | null;
}): CuratedWikiAnchors {
	const selected = new Set<string>();
	const direct = new Set<string>();
	const focus = input.frame?.view?.focus;
	for (const card of input.frame?.view?.cards ?? []) if (card.id?.trim()) selected.add(card.id.trim());
	for (const id of focus?.addressed ?? []) if (id?.trim()) selected.add(id.trim());
	for (const id of input.request.clientContext?.presentNpcIds ?? []) if (id?.trim()) selected.add(id.trim());
	for (const id of input.request.clientContext?.sceneEntityIds ?? []) if (id?.trim()) direct.add(id.trim());
	for (const id of focus?.mentioned ?? []) if (id?.trim()) direct.add(id.trim());
	const playerId = typeof input.ctx.story.settings?.playerEntityId === 'string'
		? input.ctx.story.settings.playerEntityId.trim() : '';
	if (playerId) selected.add(playerId);
	for (const entity of input.ctx.entities) {
		if (entity.type === 'character' && (entity.id === input.ctx.sceneActorId
			|| [entity.name, ...(entityAliases(entity))].some((name) => textReferencesName(input.request.playerText, name)))) {
			selected.add(entity.id);
		} else if (entity.type !== 'character' && [entity.name, ...(entityAliases(entity))]
			.some((name) => textReferencesName(input.request.playerText, name))) {
			direct.add(entity.id);
		}
	}
	const locationId = focus?.locationId !== undefined ? focus.locationId
		: input.ctx.sceneLocationId !== undefined ? input.ctx.sceneLocationId : input.ctx.story.currentLocationId;
	return {
		selectedActorIds: [...selected].filter(Boolean).sort(),
		locationId: locationId?.trim() || null,
		directEntityIds: [...direct].filter((id) => !selected.has(id)).sort(),
	};
}

function emptyRetrievedMemoryPacket(storyId: string, query: string): RetrievedMemoryPacket {
	return {
		storyId,
		query,
		packet: '',
		nodes: [],
		tokenEstimate: 0,
		retrievalDebug: ['normal_turn_retrieval=off'],
		retrievalTrace: [],
	};
}

export interface PreparedTurnPromptSummary {
	systemChars: number;
	systemDynamicChars: number;
	playerPromptChars: number;
	messageCount: number;
	messageChars: number;
	totalChars: number;
	tokenEstimate: number;
}

export interface PreparedTurnSummary {
	storyId: string;
	clientTurnId: string;
	playerEntryId: string;
	preparedAt: string;
	contextCounts: Record<string, number>;
	prompt: PreparedTurnPromptSummary;
	retrievedMemory: {
		nodeCount: number;
		tokenEstimate: number;
		nodeIds: string[];
	};
	wikiContext: {
		pageCount: number;
		seedCount: number;
		charCount: number;
		citations: string[];
		semanticError?: string | null;
	} | null;
	timeline: {
		currentTurn: number;
		currentWorldTime: string | null;
		dueEventCount: number;
		recentEventCount: number;
		scheduledEventCount: number;
		npcEventCount: number;
	};
	cache: EngineCacheDebug | null;
	warnings: string[];
	timings: TimingEntry[];
}

export interface PreparedTurnPreview {
	inspection: true;
	storyId: string;
	clientTurnId: string;
	preparedAt: string;
	preparationMs: number;
	draftFingerprint: string;
	settingsFingerprint: string;
	model: {
		id: string | null;
		providerType: string;
		capacityTokens: number;
		capacitySource: string;
	};
	prompt: PreparedTurnPromptSummary;
	budgets: {
		contextTokens: number;
		recentDialogueTokens: number;
		recentDialogueTurns?: number;
		memoryTokens: number;
	};
	selection: ContextSelection;
	sourceReferences: Array<{ kind: string; id: string; status: 'sent' | 'partial' | 'omitted'; position: number | null }>;
	warnings: string[];
}

export interface PreparedTurnContext {
	sceneRegistry?: FrozenRegistry;
	sceneRecallClaims?: ReturnType<typeof sceneRecallClaims>;
	request: TurnRequest;
	oocMode: boolean;
	/** The narrative preset revision used for this preparation (null for OOC or before presets exist). */
	narrativePresetUse: import('$lib/contracts/promptPresets').PromptPresetUse | null;
	playerEntryId: string;
	preparedAt: string;
	preparedCacheHit: boolean;
	warnings: string[];
	memoryTokenBudget: number;
	memorySettings: MemorySettings;
	retrieved: RetrievedMemoryPacket;
	ctxWithTimeline: TurnContext & { gmBrief: NonNullable<TurnContext['gmBrief']> };
	gmBrief: NonNullable<TurnContext['gmBrief']>;
	wikiContext: ServerWikiContext | null;
	authoredContext: AuthoredGmContext;
	prompt: TurnPrompt;
	promptSectionTrace: PromptSectionTrace[];
	narrativeService: ResolvedGenerationService;
	narrativeProfile: ProviderProfile;
	narrativeGeneration: ResolvedGenerationService['generation'];
	narrativeSystem: string;
	narrativeSystemCacheBoundary: number | null;
	narrativeSystemCacheBoundaries: number[];
	/**
	 * The range of `narrativeSystem` that grows with the story (canon timeline, then settled campaign facts) and
	 * where its pieces begin: one for the sagas and arcs, one per chapter since, one for what changes most (the
	 * arcs' live threads and the facts). See provider.ts `systemHistory`.
	 */
	narrativeSystemHistory?: { start: number; end: number; splits: number[] } | null;
	narrativeSystemDynamic: string;
	narrativeContextSource: string;
	narrativeContextRecords: TurnPrompt['contextRecords'];
	stableContextSent: string;
	retainedMappings: RetainedMapping[];
	narrativePrompt: string;
	narrativePromptCacheKey: string;
	narrativeDebugPrompt: string;
	contextCounts: Record<string, number>;
	engineCacheDebug: EngineCacheDebug | null;
	contextReceipt: TurnContextReceipt;
}

export function emptyGmTimelineBrief(
	storyId: string,
	currentTurn = 0,
	currentWorldTime: string | null = null,
): NonNullable<TurnContext['gmBrief']> {
	return {
		storyId,
		currentTurn,
		currentWorldTime,
		dueEvents: [],
		recentEvents: [],
		scheduledEvents: [],
		npcEvents: [],
	};
}

function turnContextCounts(ctx: Awaited<ReturnType<typeof loadTurnContext>>): Record<string, number> {
	const gmDueEvents = ctx.gmBrief?.dueEvents.length ?? 0;
	const gmRecentEvents = ctx.gmBrief?.recentEvents.length ?? 0;
	const gmScheduledEvents = ctx.gmBrief?.scheduledEvents.length ?? 0;
	const gmNpcEvents = ctx.gmBrief?.npcEvents.length ?? 0;
	const continuityChapters = chaptersForPromptContinuity(ctx.chapters, ctx.arcs);
	return {
		campaignState: readCampaignState(ctx.story.metadata).length,
		recentEntries: ctx.recentEntries.length,
		entities: ctx.entities.length,
		factions: ctx.factions.length,
		factionMemberships: ctx.factionMemberships.length,
		factionResources: ctx.factionResources.length,
		factionGoals: ctx.factionGoals.length,
		factionProjects: ctx.factionProjects.length,
		agreements: ctx.agreements.length,
		threads: ctx.threads.length,
		events: ctx.events.length,
		beliefs: ctx.beliefs.length,
		facts: ctx.facts.length,
		locationPlaces: ctx.locationLore?.chain.length ?? 0,
		locationLore: ctx.locationLore?.facts.length ?? 0,
		patchProposals: ctx.patchProposals.length,
		unresolvedCharacterReferences: countUnresolvedCharacterReferences(ctx.patchProposals),
		continuityWarnings: ctx.continuityWarnings.length,
		chapters: continuityChapters.length,
		arcs: ctx.arcs.length,
		sagas: ctx.sagas.length,
		gmDueEvents,
		gmRecentEvents,
		gmScheduledEvents,
		gmNpcEvents,
		gmTimelineEvents: gmDueEvents + gmRecentEvents + gmScheduledEvents,
	};
}

export function summarizePreparedTurnContext(
	prepared: PreparedTurnContext,
	timings: TimingEntry[] = [],
): PreparedTurnSummary {
	const messageChars = prepared.prompt.messages.reduce((sum, message) => sum + message.content.length, 0);
	const totalChars = prepared.narrativeSystem.length
		+ prepared.narrativeSystemDynamic.length
		+ prepared.narrativePrompt.length
		+ messageChars;
	return {
		storyId: prepared.request.storyId,
		clientTurnId: prepared.request.clientTurnId,
		playerEntryId: prepared.playerEntryId,
		preparedAt: prepared.preparedAt,
		contextCounts: { ...prepared.contextCounts },
		prompt: {
			systemChars: prepared.narrativeSystem.length,
			systemDynamicChars: prepared.narrativeSystemDynamic.length,
			playerPromptChars: prepared.narrativePrompt.length,
			messageCount: prepared.prompt.messages.length,
			messageChars,
			totalChars,
			tokenEstimate: Math.max(1, Math.ceil(totalChars / 4)),
		},
		retrievedMemory: {
			nodeCount: prepared.retrieved.nodes.length,
			tokenEstimate: prepared.retrieved.tokenEstimate,
			nodeIds: prepared.retrieved.nodes.map((node) => node.id),
		},
		wikiContext: prepared.wikiContext ? {
			pageCount: prepared.wikiContext.pageCount,
			seedCount: prepared.wikiContext.seedCount,
			charCount: prepared.wikiContext.markdown.length,
			citations: [...prepared.wikiContext.citations],
			semanticError: prepared.wikiContext.semanticError ?? null,
		} : null,
		timeline: {
			currentTurn: prepared.gmBrief.currentTurn,
			currentWorldTime: prepared.gmBrief.currentWorldTime,
			dueEventCount: prepared.gmBrief.dueEvents.length,
			recentEventCount: prepared.gmBrief.recentEvents.length,
			scheduledEventCount: prepared.gmBrief.scheduledEvents.length,
			npcEventCount: prepared.gmBrief.npcEvents.length,
		},
		cache: prepared.engineCacheDebug,
		warnings: [...prepared.warnings],
		timings,
	};
}

export function effectiveTurnRequest(input: unknown): TurnRequest {
	return turnRequestSchema.parse(input);
}

/** A cutaway may revisit learned claims. Its actor and location come from
 * the resolved scene, never from a tool argument or the browser cast. */
export function viewpointRecallScope(ctx: Pick<TurnContext, 'sceneActorId' | 'sceneLocationId'>) {
	const actor = ctx.sceneActorId;
	if (!actor) return undefined;
	return { anchor: 'actor' as const, actorEntityId: actor, presentNpcIds: [actor], sceneEntityIds: [actor],
		locationId: ctx.sceneLocationId ?? null, includeSecret: false, includeSemantic: false };
}

export async function prepareTurnContext(
	input: unknown,
	options: {
		recorder?: TimingRecorder;
		cachePrepared?: boolean;
		extraReserveTokens?: number;
		extraOutputTokens?: number;
		consumePrepared?: boolean;
		inspection?: boolean;
	} = {},
): Promise<PreparedTurnContext> {
	const request = effectiveTurnRequest(input);
	const oocMode = isOutOfCharacterTurn(request);
	const parallelPov = parseParallelPovCommand(request.playerText);
	const oocResearchMode = oocMode && /\b(?:research|look up|search|remember|recall)\b/i.test(request.playerText);
	const recorder = options.recorder ?? createTimingRecorder({
		pipeline: 'backend.turn.prepare',
		metadata: {
			storyId: request.storyId,
			clientTurnId: request.clientTurnId,
		},
	});
	const cached = !options.inspection && options.consumePrepared ? await readPreparedTurn(request, true) : null;
	if (cached) {
		recorder.record('turn.prepare.cache_hit', 0, {
			preparedAt: cached.preparedAt,
			contextCounts: cached.contextCounts,
		});
		return { ...cached, preparedCacheHit: true };
	}
	// Finish previous memory work before loading the next turn.
	if (!options.inspection) await recorder.time('turn.memory.settle', {}, () => settleStoryForTurn(request.storyId));

	const playerEntryId = `entry_${request.clientTurnId}`;
	const warnings: string[] = [];
	const contextSkipped: TurnContextReceipt['skipped'] = [];
	const narrativeService = await recorder.time('turn.service_config.narrative', {}, () => resolveServiceGeneration('narrative'));
	const narrativeProfile = requireResolvedServiceProfile('narrative', narrativeService);
	const narrativeGeneration = narrativeService.generation;
	const modelCapacityTokens = getProviderCapabilities(narrativeProfile, narrativeGeneration.model).maxContextTokens;
	const modelInputRoom = narrationContextBudget({
		capacityTokens: modelCapacityTokens, maxTokens: (narrativeGeneration.maxTokens ?? 4096) + (options.extraOutputTokens ?? 0),
		fixedTokens: 0,
	});
	const sceneMode = !oocMode && sceneEvidenceEnabled();
	const target = oocMode ? undefined : continuityTarget(process.env, modelInputRoom);
	const continuityInputRoom = target;
	// Keep the small preset for constrained windows, not every compact turn.
	const constrained = Boolean(target && target <= 8_000);
	const memoryTokenBudget = Math.min(constrained ? DEFAULT_RECALL_TOKENS : 2400,
		clampInt(request.clientContext?.memoryTokenBudget, 160, 2400, DEFAULT_BACKEND_MEMORY_TOKEN_BUDGET));
	// Context search operates on the whole GM vault. Never supply its private notes to a parallel scene.
	const prefetchLore = !sceneMode && !parallelPov && shouldPrefetchWikiContext(request, target ? { retrievedNodeCount: 0 } : undefined);
	// In scene-evidence mode, graph-first curated synthesis is scoped to the
	// Decisions-selected actors, current location and direct entities.
	const prefetchCuratedGraph = !oocMode && !parallelPov && (sceneMode || prefetchLore);
	const wikiLimit = !prefetchCuratedGraph ? 0 : constrained ? 900
		: Math.min(wikiContextMaxChars(request), target ? Math.floor(target / 4) : Infinity);
	const povWikiLimit = parallelPov ? Math.min(POV_WIKI_MAX_CHARS, target ? Math.max(1200, Math.floor(target / 4)) : Infinity) : 0;
	const wikiBudget = target ? 1_500 : WIKI_CONTEXT_BUDGET_MS;
	const useSemanticRecall = !target || prefetchLore
		|| MEMORY_LOOKBACK_PATTERN.test(request.playerText) || STORY_OPENING_LOOKBACK_PATTERN.test(request.playerText);
	const memorySettings = {
		...FIXED_CHAPTER_SETTINGS,
	};

	const actorRecall = Boolean(target && parallelPov);
	const retrievalRequest = {
		storyId: request.storyId,
		query: request.playerText,
		includeSecret: !parallelPov && !sceneMode,
		sceneEntityIds: parallelPov ? [] : request.clientContext?.sceneEntityIds ?? [],
		presentNpcIds: parallelPov ? [] : request.clientContext?.presentNpcIds ?? [],
		locationId: parallelPov ? null : request.clientContext?.locationId ?? null,
		threadIds: parallelPov ? [] : request.clientContext?.threadIds ?? [],
		currentFactionId: parallelPov ? null : request.clientContext?.currentFactionId ?? null,
		tokenBudget: memoryTokenBudget,
		...(!useSemanticRecall ? { includeSemantic: false } : {}),
		// History is selected separately from recall in both modes.
		excludeHistorySummaries: true,
	};
	const turnContextPromise = recorder.time('turn.context_load', {
			presentNpcIds: retrievalRequest.presentNpcIds.length,
			sceneEntityIds: retrievalRequest.sceneEntityIds.length,
		}, () => coalesceActiveRead(
			inFlightTurnContexts,
			turnContextReadKey({
				compact: Boolean(target),
				storyId: request.storyId,
				presentNpcIds: retrievalRequest.presentNpcIds,
				sceneEntityIds: retrievalRequest.sceneEntityIds,
				actionText: request.playerText,
			}),
			() => loadTurnContext(request.storyId, retrievalRequest.presentNpcIds, retrievalRequest.sceneEntityIds, request.playerText, Boolean(target)),
		));
	const [retrievalResult, ctx, gmBriefResult] = await recorder.time('turn.context_assembly', {
		parallel: true,
		memoryTokenBudget,
	}, () => Promise.all([
		((oocMode && !oocResearchMode) || (parallelPov && !actorRecall)) ? Promise.resolve({
			ok: true as const,
			value: emptyRetrievedMemoryPacket(request.storyId, request.playerText),
			budgetExceeded: false,
		}) : recorder.time('turn.memory_retrieval', {
			memoryTokenBudget,
			sceneEntityIds: retrievalRequest.sceneEntityIds.length,
			presentNpcIds: retrievalRequest.presentNpcIds.length,
			budgetMs: MEMORY_RETRIEVAL_BUDGET_MS,
		}, async () => {
			try {
				// A player-visible source may still contain private details the POV actor
				// never learned. Project claims before ranking or serializing the packet.
				const pov = actorRecall ? await turnContextPromise : null;
				let scope = pov ? viewpointRecallScope(pov) : undefined;
				if (sceneMode && !pov) {
					const base = await turnContextPromise;
					const focus = focusScene(base,request.playerText,base,base.recentEntries.at(-1)?.position ?? 0);
					scope = viewpointRecallScope({sceneActorId:focus.addressed[0] ?? focus.playerId,sceneLocationId:focus.locationId});
					if (!scope) return {ok:true as const,budgetExceeded:false,value:emptyRetrievedMemoryPacket(request.storyId,request.playerText)};
					scope.includeSemantic = useSemanticRecall;
				}
				if (pov && !scope) return { ok: true as const, budgetExceeded: false,
					value: emptyRetrievedMemoryPacket(request.storyId, request.playerText) };
				const query = !pov && /\b(?:that one|this one|remember|research (?:that|this|it)|how (?:they|we) met)\b/i.test(request.playerText)
					? buildMemoryRetrievalQuery(request.playerText, (await turnContextPromise).recentControlEntries ?? [])
					: request.playerText;
				const result = await withBudgetStatus(
					() => retrieveMemoryPacket({ ...retrievalRequest, ...scope, query }, {
				compactTurn: Boolean(target),
				excludeThoughts: Boolean(target && !parallelPov && directedQuestion(request.playerText, request.actionType)),
			}),
					MEMORY_RETRIEVAL_BUDGET_MS,
					emptyRetrievedMemoryPacket(request.storyId, request.playerText),
				);
				return { ok: true as const, ...result };
			} catch (error) {
				return {
					ok: false as const,
					error,
					value: emptyRetrievedMemoryPacket(request.storyId, request.playerText),
					budgetExceeded: false,
				};
			}
		}),
		turnContextPromise,
		oocMode || parallelPov ? Promise.resolve({
			ok: true as const,
			value: emptyGmTimelineBrief(request.storyId),
			budgetExceeded: false,
		}) : recorder.time('turn.gm_timeline_brief', {
			sceneEntityIds: retrievalRequest.sceneEntityIds.length,
			presentNpcIds: retrievalRequest.presentNpcIds.length,
			budgetMs: GM_TIMELINE_BRIEF_BUDGET_MS,
		}, async () => {
			try {
				const brief = await withBudgetStatus(
					() => coalesceActiveRead(
						inFlightTimelineBriefs,
						timelineBriefReadKey({
							storyId: request.storyId,
							sceneEntityIds: retrievalRequest.sceneEntityIds,
							presentNpcIds: retrievalRequest.presentNpcIds,
							includeSecret: !sceneMode,
						}),
						() => loadGmTimelineBrief({
							storyId: request.storyId,
							sceneEntityIds: retrievalRequest.sceneEntityIds,
							presentNpcIds: retrievalRequest.presentNpcIds,
							includeSecret: !sceneMode,
						}),
					),
					GM_TIMELINE_BRIEF_BUDGET_MS,
					emptyGmTimelineBrief(request.storyId),
				);
				return { ok: true as const, ...brief };
			} catch (error) {
				return { ok: false as const, error, value: emptyGmTimelineBrief(request.storyId), budgetExceeded: false };
			}
		}),
	]));
	let retrieved = retrievalResult.value;
	warnings.push(...retrieved.retrievalDebug.filter(line => line.endsWith('other memory sources retained.')));
	if (retrievalResult.ok) {
		if (retrievalResult.budgetExceeded) {
			contextSkipped.push({ source: 'memory_retrieval', reason: 'budget_exceeded' });
			warnings.push(`Memory retrieval skipped after ${MEMORY_RETRIEVAL_BUDGET_MS}ms budget.`);
		}
	} else {
		const error = retrievalResult.error;
		contextSkipped.push({ source: 'memory_retrieval', reason: 'unavailable' });
		warnings.push(`Memory retrieval unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	let gmBrief = oocMode || parallelPov
		? emptyGmTimelineBrief(request.storyId, ctx.story.currentTurn, ctx.story.currentWorldTime)
		: gmBriefResult.ok && !gmBriefResult.budgetExceeded
		? gmBriefResult.value
		: emptyGmTimelineBrief(request.storyId, ctx.story.currentTurn, ctx.story.currentWorldTime);
	if (gmBriefResult.ok) {
		if (gmBriefResult.budgetExceeded) {
			contextSkipped.push({ source: 'timeline', reason: 'budget_exceeded' });
			warnings.push(`GM timeline brief skipped after ${GM_TIMELINE_BRIEF_BUDGET_MS}ms budget.`);
		}
	} else {
		const error = gmBriefResult.error;
		contextSkipped.push({ source: 'timeline', reason: 'unavailable' });
		warnings.push(`GM timeline brief unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const frame = sceneMode ? await recorder.time('turn.scene_evidence', {}, () => loadSceneFrame(ctx, request.playerText, gmBrief,
		!options.inspection && !parallelPov && request.actionType !== 'think' && !isStoryDirectionTurn(request))) : null;
	if (frame) {
		gmBrief = frame.ctx.gmBrief ?? emptyGmTimelineBrief(ctx.story.id,ctx.story.currentTurn,ctx.story.currentWorldTime);
		retrieved = groundActorRecall(retrieved,frame);
	}
	const archive = !frame && target && ctx.chapterFocus && !parallelPov
		? await recorder.time('turn.chapter_evidence', {}, () => loadChapterEvidence(ctx, retrieved))
		: {};
	const ctxWithTimeline: TurnContext & { gmBrief: NonNullable<TurnContext['gmBrief']>; povWiki?: string } = {
		...(frame?.ctx ?? ctx),
		...archive,
		events: frame?.ctx.events ?? (parallelPov ? ctx.events.filter(event => event.visibility === 'public' || event.visibility === 'player_known') : ctx.events),
		gmBrief,
	};
	if (parallelPov) {
		// Even without general scene routing, use the same visibility and parent checks
		// for cutaway history. Never copy the primary transcript into this channel.
		if (!frame) {
			const scoped = await loadSceneFrame(ctx, request.playerText, gmBrief, false);
			ctxWithTimeline.povContinuation = scoped.ctx.povContinuation;
			ctxWithTimeline.povEarlier = scoped.ctx.povEarlier;
		}
		// Parallel POV gets a separate actor-scoped public wiki context. Never
		// use the GM-only curated synthesis path (wikiContextMarkdown).
		if (continuesParallelPov(parallelPov) && !ctxWithTimeline.povContinuation && !options.inspection) {
			throw new Error('No eligible parallel scene to continue. Use /pov followed by the character and scene.');
		}
		const povActorId = ctxWithTimeline.sceneActorId ?? null;
		const povActor = povActorId
			? ctxWithTimeline.entities.find((entity) => entity.id === povActorId)
				?? ctx.entities.find((entity) => entity.id === povActorId)
				?? null
			: null;
		const actorSafe = Boolean(povActor
			&& povActor.storyId === ctxWithTimeline.story.id
			&& povActor.status === 'active'
			&& (povActor.visibility === 'public' || povActor.visibility === 'player_known')
			&& !asRecord(povActor.metadata).mergedInto);
		if (povActor && actorSafe) {
			const retractedSourceIds = [...new Set([
				...(ctxWithTimeline.retractedSourceIds ?? []),
				...(frame?.view.focus.retractedSourceIds ?? []),
				...(ctx.retractedSourceIds ?? []),
			])];
			const excludedPovWikiSourceIds = povWikiExcludedSourceIds({
				actor: { id: povActor.id, name: povActor.name, aliases: entityAliases(povActor) },
				recentEntries: ctx.recentEntries,
				retractedSourceIds,
				currentTurn: ctxWithTimeline.story.currentTurn,
			});
			const povWikiResult = await recorder.time('turn.pov_wiki', {
				actorId: povActor.id,
				budgetMs: POV_WIKI_BUDGET_MS,
			}, async () => {
				try {
					return await withBudgetStatus(
						() => loadPovWikiForTurn({
							storyId: request.storyId,
							actorId: povActor.id,
							actorName: povActor.name,
							actorAliases: entityAliases(povActor),
							storyRevision: ctxWithTimeline.story.serverVersion,
							excludedSourceIds: excludedPovWikiSourceIds,
							entities: ctx.entities,
							maxChars: povWikiLimit,
						}),
						POV_WIKI_BUDGET_MS,
						'',
					);
				} catch {
					return { value: '', budgetExceeded: false };
				}
			});
			if (povWikiResult.budgetExceeded) contextSkipped.push({ source: 'pov_wiki', reason: 'budget_exceeded' });
			const povWiki = povWikiResult.value.trim();
			if (povWiki) ctxWithTimeline.povWiki = povWiki;
		}
	}
	const { query: wikiQuery, ...topic } = buildSceneLoreQuery(ctxWithTimeline, request.playerText);
	const graphAnchors = prefetchCuratedGraph ? { ...buildCuratedWikiAnchors({ ctx: ctxWithTimeline, request, frame }), topic } : undefined;
	const excludedSourceIds = [...new Set([...(ctxWithTimeline.retractedSourceIds ?? []),
		...(frame?.view.focus.retractedSourceIds ?? [])])];
	const wikiContextResult = !prefetchCuratedGraph ? {
		ok: true as const, value: emptyServerWikiContext(), budgetExceeded: false,
	} : await recorder.time('turn.wiki_context', {
		budgetMs: wikiBudget,
		maxChars: wikiLimit,
		curatedGraph: true,
	}, async () => {
		try {
			const existingVersion = target ? ctxWithTimeline.story.serverVersion : undefined;
			const result = await withBudgetStatus(
				() => coalesceActiveRead(
					inFlightWikiContexts,
					wikiContextReadKey(request.storyId, wikiQuery, Boolean(options.inspection), wikiLimit, existingVersion,
						graphAnchors, !prefetchLore, ctxWithTimeline.story.serverVersion, excludedSourceIds),
					() => loadServerWikiContextWithCache(request.storyId, wikiQuery, {
						inspection: options.inspection, maxChars: wikiLimit, exact: Boolean(target), existingVersion,
						graphAnchors, curatedOnly: !prefetchLore, storyRevision: ctxWithTimeline.story.serverVersion,
						excludedSourceIds,
					}),
				),
				wikiBudget,
				emptyServerWikiContext(),
			);
			return { ok: true as const, ...result };
		} catch (error) {
			return {
				ok: false as const,
				error,
				value: emptyServerWikiContext(),
				budgetExceeded: false,
			};
		}
	});
	const wikiContext: ServerWikiContext = wikiContextResult.value;
	if (wikiContextResult.ok) {
		if (wikiContext.vaultUnavailable) contextSkipped.push({ source: 'wiki_context', reason: 'unavailable' });
		if (wikiContextResult.budgetExceeded) {
			contextSkipped.push({ source: 'wiki_context', reason: 'budget_exceeded' });
			warnings.push(`Wiki context skipped after ${wikiBudget}ms budget.`);
		}
	} else {
		const error = wikiContextResult.error;
		contextSkipped.push({ source: 'wiki_context', reason: 'unavailable' });
		warnings.push(`Wiki context unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const authoredContext = await recorder.time('turn.authored_context', {}, () => loadTurnAuthoredContext(ctxWithTimeline));
	// The story's explicitly selected (or default) preset revision; reads only.
	const narrativePreset = oocMode ? null : await recorder.time('turn.narrative_preset', {}, () => resolveStoryNarrativePreset(request.storyId));
	const contextCounts = turnContextCounts(ctxWithTimeline);
	// The cap is in the provider's own tokens, so it is converted with what this model's recent narrator calls
	// measured. A lookup that fails falls back to the model family's usual ratio.
	const inputCapTokens = oocMode || target ? 0 : turnInputTokenCap();
	const inputCapCharsPerToken = inputCapTokens > 0
		? await narratorCharsPerToken(narrativeGeneration.model ?? null).catch(() => null) ?? defaultCharsPerToken(narrativeGeneration.model) : 0;
	const prompt = recorder.timeSync('turn.prompt_assembly', {
		retrievedMemoryNodes: retrieved.nodes.length,
		wikiContextChars: wikiContext?.markdown.length ?? 0,
		...contextCounts,
	}, () => buildTurnPrompt(ctxWithTimeline, retrieved, playerEntryId, {
		currentFactionId: request.clientContext?.currentFactionId ?? null,
		sceneEntityIds: request.clientContext?.sceneEntityIds ?? [],
		presentNpcIds: request.clientContext?.presentNpcIds ?? [],
		wikiContextMarkdown: wikiContext?.markdown ?? null,
		anchoredWiki: wikiContext.curatedGraph === true && wikiContext.seedCount > 0,
		appendOnlyDialogue: !target,
		continuityTarget: target,
		continuityInputRoom,
		extraReserveTokens: options.extraReserveTokens,
		authoredContext: oocMode ? undefined : authoredContext,
		recentDialogueTokens: request.clientContext?.recentDialogueTokens,
		recentDialogueTurns: request.clientContext?.recentDialogueTurns,
		playerAction: request.playerText,
		playerActionType: request.actionType,
		suppressStrategicPressure: oocMode || playerRequestsPlotRetirement(request.playerText),
		narrativePreset,
		// Reference pages already in the dialogue window are not sent again (contextCarry.ts).
		...(!oocMode && !target && !frame && contextCarryEnabled() ? { contextCarry: (entryId: string) => readContextCarry(request.storyId, entryId) } : {}),
		...(inputCapTokens > 0 ? { inputCap: { capTokens: inputCapTokens, charsPerToken: inputCapCharsPerToken, reservedChars: TURN_INPUT_CAP_RESERVED_CHARS } } : {}),
	}));
	if (prompt.continuity) {
		const window = prompt.continuity;
		recorder.record('turn.continuity', 0, { ...window });
		for (const source of window.held) contextSkipped.push({ source, reason: 'compact_input_budget' });
		if (window.overTarget) warnings.push(`Preserving required GM context takes an estimated ${window.overTarget} tokens above the ${window.target}-token target.`);
	}
	if (prompt.inputCap?.dialogueExchangesDropped || prompt.inputCap?.contextBlocksDropped.length || prompt.inputCap?.overCapChars) {
		const cap = prompt.inputCap;
		if (cap.dialogueExchangesDropped) contextSkipped.push({ source: 'recent_dialogue', reason: 'input_cap' });
		for (const block of cap.contextBlocksDropped) contextSkipped.push({ source: block, reason: 'input_cap' });
		warnings.push([`Input cap of ${cap.capTokens} tokens:`,
			cap.dialogueExchangesDropped ? `left out the oldest ${cap.dialogueExchangesDropped} exchanges of this chapter's dialogue;` : '',
			cap.contextBlocksDropped.length ? `left out ${cap.contextBlocksDropped.join(', ')};` : '',
			cap.overCapChars ? `still about ${Math.round(cap.overCapChars / cap.charsPerToken)} tokens over, because the instructions, history and required scene context are never shortened.` : 'the request fits.',
		].filter(Boolean).join(' '));
	}
	let promptSectionTrace = buildPromptSectionTrace(prompt.compiledPrompt);
	if (oocMode) prompt.messages.length = 0;
	// A preset already contains any migrated global override; the legacy override applies only
	// before preset storage exists.
	const narrativeInstructions = oocMode
		? OOC_CONTROL_SYSTEM
		: narrativePreset ? prompt.system : applyNarrativePromptOverride(prompt.system, narrativeService.systemPromptOverride);
	const currentLocation = ctxWithTimeline.entities.find((entity) => entity.id === ctxWithTimeline.story.currentLocationId)?.name ?? 'unknown';
	const modeDirective = turnModeDirective(request);
	const narrativePrompt = oocMode
		? `OOC request:\n${request.playerText}\n\nAdvisory current anchor: story=${ctxWithTimeline.story.title}; turn=${gmBrief.currentTurn}; time=${gmBrief.currentWorldTime ?? 'unknown'}; location=${currentLocation}. The player correction wins when it says this anchor is stale.${oocResearchMode ? `\n\nSearch query: ${retrieved.query}\nSource-linked story memory:\n${(retrieved.renderedItems ?? []).slice(0, 4).map(item => `[${item.id}] ${item.text.slice(0, 1500)}`).join('\n') || 'No matching memory was retrieved.'}` : ''}`
		: [`${modeDirective ? `${modeDirective}\n\n` : ''}${playerInputLabel(request)}:\n${request.playerText}`, rewriteFeedbackNote(request)].filter(Boolean).join('\n\n');
	const contextAfterDialogue = !oocMode;
	const requestedContextBudget = request.clientContext?.contextBudget;
	// Selected history is atomic. Never silently clip the reference or player state to meet a model limit.
	const stableContextSent = !oocMode ? prompt.stableContext : '';
	const narrativeSystem = stableContextSent
		? `${narrativeInstructions}\n\n<context_data>\n${stableContextSent}\n</context_data>` : narrativeInstructions;
	const systemCacheBoundary = stableContextSent && prompt.stableHistoryContext
		? `${narrativeInstructions}\n\n<context_data>\n${prompt.stableHistoryContext}`.length : -1;
	const referenceCacheBoundary = stableContextSent && prompt.stableReferenceContext
		? `${narrativeInstructions}\n\n<context_data>\n${prompt.stableReferenceContext}`.length : narrativeInstructions.length;
	// Cached blocks, slowest-changing first: instructions and reference, then the canon timeline, then the World
	// state and settled facts (with whatever closes the system prompt), then the dialogue.
	const timelineCacheBoundary = stableContextSent && prompt.stableTimelineContext
		? `${narrativeInstructions}\n\n<context_data>\n${prompt.stableTimelineContext}`.length : -1;
	const systemCacheBoundaries = stableContextSent
		? [...new Set([referenceCacheBoundary, timelineCacheBoundary])].filter(offset => offset > 0 && offset < narrativeSystem.length) : [];
	const stableBase = `${narrativeInstructions}\n\n<context_data>\n`.length;
	const timelineRecords = stableContextSent ? prompt.stableContextRecords.filter(record => ['sagas', 'arcs', 'chapters'].includes(record.kind)) : [];
	const narrativeSystemHistory = prompt.stableReferenceContext && timelineRecords.length && timelineCacheBoundary > referenceCacheBoundary ? {
		start: referenceCacheBoundary, end: timelineCacheBoundary,
		splits: [...timelineRecords.filter(record => record.kind === 'chapters').map(record => stableBase + record.start),
			stableBase + Math.max(...timelineRecords.map(record => record.end))],
	} : null;
	const narrativeContextSource = stableContextSent ? prompt.dynamicPrompt : prompt.prompt;
	const narrativeContextRecords = stableContextSent ? prompt.dynamicContextRecords : prompt.contextRecords;
	const fixedInputTokens = countTokens([
		narrativeSystem,
		narrativePrompt,
		...prompt.messages.map((message) => message.content),
	].join('\n\n'));
	const dynamicContextBudget = calculateDynamicContextBudget({
		contextWindowTokens: modelCapacityTokens,
		configuredContextBudget: typeof requestedContextBudget === 'number' && requestedContextBudget > 0
			? requestedContextBudget : null,
		fixedInputTokens,
		outputReserveTokens: narrativeGeneration.maxTokens ?? 4096,
		framingReserveTokens: 512,
	});
	if (!oocMode && dynamicContextBudget.maxDynamicContextTokens < 64 && narrativeContextSource.trim()) {
		if (target) throw new Error(`Required GM context does not fit this model's ${modelCapacityTokens}-token capacity after reserving output and framing. Review pinned text or use a larger context window.`);
		throw new Error(`Narrative request including complete arc history cannot fit the effective model capacity (${modelCapacityTokens} tokens) after reserving ${narrativeGeneration.maxTokens ?? 4096} output tokens and provider framing. Reduce recent dialogue or use a model with a larger context window; arc history will not be silently omitted.`);
	}
	if (!oocMode && dynamicContextBudget.clamped) {
		warnings.push(`Dynamic context budget clamped to ${dynamicContextBudget.maxDynamicContextTokens} tokens by the effective model capacity.`);
		contextSkipped.push({ source: 'dynamic_context', reason: 'clamped_by_model_capacity' });
	}
	let retainedRanges: RetainedRange[] = [];
	const requiredDueRecords = narrativeContextRecords.filter(record => record.kind === 'timelineEvents' && prompt.requiredDueEventIds.includes(record.id));
	const promptBudget = applyPromptContextBudget(narrativeContextSource, oocMode ? 0 : dynamicContextBudget.maxDynamicContextTokens, ranges => { retainedRanges = ranges; },
		narrativeContextRecords.filter(record => ['campaignState', 'locationLore', 'locationPlaces', 'entities', 'chapters', 'arcs', 'sagas', 'timelineEvents', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)),
		[...narrativeContextRecords.filter(record => ['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)), ...requiredDueRecords]);
	if (!oocMode && narrativeContextRecords.some(record => record.kind === 'campaignState'
		&& !retainedRanges.some(range => range.start <= record.start && range.end >= record.end))) {
		throw new Error('The current campaign brief cannot fit the narrative context budget. Increase the context budget or consolidate campaign facts; required current state will not be silently omitted.');
	}
	if (!oocMode) {
		const omittedRequired = narrativeContextRecords.filter(record => (['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs'].includes(record.kind) || requiredDueRecords.includes(record))
			&& !retainedRanges.some(range => range.start <= record.start && range.end >= record.end));
		if (omittedRequired.length) throw new Error(`Required scene or actor context cannot fit the narrative context budget (${dynamicContextBudget.maxDynamicContextTokens} tokens). Missing: ${omittedRequired.map(record => `${record.kind} ~${countTokens(narrativeContextSource.slice(record.start,record.end))} tokens`).join('; ')}. Increase the model/context budget or shorten required scene data.`);
		const omittedAuthored = narrativeContextRecords.filter(record => ['contentPinned', 'contentPartial'].includes(record.kind)
			&& !retainedRanges.some(range => range.start <= record.start && range.end >= record.end));
		if (omittedAuthored.length) {
			const contributions = authoredContext.records.map(record => `${record.mode} ${record.title} [${record.id}]: ~${record.tokens} tokens`).join('; ');
			throw new Error(`Authored GM context cannot fit the narrative context budget (${dynamicContextBudget.maxDynamicContextTokens} tokens). ${contributions}. Change large Pinned items to Partial or Searchable, shorten descriptions, or increase the model/context budget. No selected authored item was silently clipped.`);
		}
	}
	if (!oocMode && promptBudget.truncated) {
		contextSkipped.push({ source: 'dynamic_context', reason: 'truncated_by_context_budget' });
		warnings.push(`Dynamic prompt context budget applied: ${countTokens(narrativeContextSource)} -> ${countTokens(promptBudget.value)} tokens.`);
	}
	const narrativeSystemDynamic = oocMode ? '' : promptBudget.value;
	const narrativeStablePromptHash = hashText(narrativeSystem.slice(0, referenceCacheBoundary));
	const narrativePromptCacheKey = buildProviderPromptCacheKey({
		providerType: narrativeProfile.providerType,
		model: narrativeGeneration.model ?? null,
		storyId: request.storyId,
		// Routing affinity must survive chapter, character and lore edits. Exact
		// provider prefix matching still invalidates any content that changed.
		stablePromptHash: hashText(narrativeInstructions),
		storyStaticHash: prompt.compiledPrompt.stablePrefix[0]?.contentHash ?? null,
	});
	const narrativeDebugPrompt = `${narrativeSystemDynamic}\n\n${narrativePrompt}`;
	const promptMessageChars = prompt.messages.reduce((sum, message) => sum + message.content.length, 0);
	recorder.record('turn.prompt_payload', 0, {
		systemChars: narrativeSystem.length,
		stablePrefixTokens: countTokens(narrativeSystem),
		stablePrefixHash: hashText(narrativeSystem),
		systemDynamicChars: narrativeSystemDynamic.length,
		promptChars: narrativePrompt.length,
		messageCount: prompt.messages.length,
		messageChars: promptMessageChars,
		promptCacheKeyHash: hashText(narrativePromptCacheKey),
	});
	let promptCacheStats: { hitCount: number; missCount: number; segments: RecordEngineCacheSegmentResult[] } | null = null;
	const continuityChapters = target ? [] : chaptersForPromptContinuity(ctxWithTimeline.chapters, ctxWithTimeline.arcs);
	try {
		if (options.inspection) {
			// Preview is a read-only inspection: do not create or touch cache rows.
			promptCacheStats = null;
		} else {
		promptCacheStats = await recorder.time('turn.engine_cache.prompt_segments', {
			retrievedMemoryNodes: retrieved.nodes.length,
			wikiContextChars: wikiContext?.markdown.length ?? 0,
			}, () => recordPromptCacheSegments({
			storyId: request.storyId,
			segments: [
				{
					kind: 'prompt_system',
					cacheKey: buildEngineCacheKey({
						storyId: request.storyId,
						kind: 'prompt_system',
						parts: ['narrative', narrativeProfile.providerType, narrativeGeneration.model ?? 'default'],
					}),
					value: narrativeInstructions,
					dependencyHashes: [engineCacheDependencyHash({
						service: 'narrative',
						providerType: narrativeProfile.providerType,
						model: narrativeGeneration.model ?? null,
						systemPromptOverride: narrativeService.systemPromptOverride ?? null,
					})],
				},
				target ? {
					kind: 'campaign_continuity',
					cacheKey: buildEngineCacheKey({ storyId: request.storyId, kind: 'campaign_continuity', parts: ['selected-history-v1'] }),
					value: prompt.stableTimelineContext.slice(prompt.stableReferenceContext.length),
					dependencyHashes: timelineRecords.map(record => engineCacheDependencyHash({
						id: record.id, text: prompt.stableContext.slice(record.start, record.end),
					})),
					metadata: { selected: timelineRecords.length },
				} : {
					kind: 'campaign_continuity',
					cacheKey: buildEngineCacheKey({
						storyId: request.storyId,
						kind: 'campaign_continuity',
						parts: ['chapters-arcs-sagas'],
					}),
					value: stableJson(buildCampaignContinuityCachePayload(ctxWithTimeline)),
					dependencyHashes: [
						...continuityChapters.map((chapter) => engineCacheDependencyHash({
							id: chapter.id,
							type: 'chapter',
							number: chapter.number,
							updatedAt: chapter.updatedAt,
							sceneOutcome: chapter.sceneOutcome,
							openThreads: chapter.openThreads,
						})),
						...ctxWithTimeline.arcs.map((arc) => engineCacheDependencyHash({
							id: arc.id,
							type: 'arc',
							number: arc.number,
							updatedAt: arc.updatedAt,
							summary: arc.summary,
							openThreadIds: arc.openThreadIds,
						})),
						...ctxWithTimeline.sagas.map((saga) => engineCacheDependencyHash({
							id: saga.id,
							type: 'saga',
							number: saga.number,
							updatedAt: saga.updatedAt,
							summary: saga.summary,
							lingeringThreads: saga.lingeringThreads,
						})),
					],
					metadata: {
						chapterCount: continuityChapters.length,
						coveredChapterCount: ctxWithTimeline.chapters.length - continuityChapters.length,
						arcCount: ctxWithTimeline.arcs.length,
						sagaCount: ctxWithTimeline.sagas.length,
					},
				},
				{
					kind: 'tool_schema',
					cacheKey: buildEngineCacheKey({
						storyId: request.storyId,
						kind: 'tool_schema',
						parts: ['world-state-update', 'v1'],
					}),
					value: 'worldStateUpdateSchema:v1',
					dependencyHashes: [engineCacheDependencyHash('worldStateUpdateSchema:v1')],
				},
			],
			}));
		}
	} catch (error) {
		warnings.push(`Engine prompt cache unavailable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const selection = buildContextSelection({
		packet: prompt, ranges: oocMode ? [] : retainedRanges, includeDialogue: !oocMode,
		includeStable: Boolean(stableContextSent), dynamicRecords: narrativeContextRecords,
		loaded: {
			playerCorrections: prompt.contextRecords.filter(record => record.kind === 'playerCorrections').length,
			requiredPlayer: prompt.contextRecords.filter(record => record.kind === 'requiredPlayer').length,
			requiredScene: prompt.contextRecords.filter(record => record.kind === 'requiredScene').length,
			requiredActors: prompt.contextRecords.filter(record => record.kind === 'requiredActors').length,
			requiredBeliefs: prompt.contextRecords.filter(record => record.kind === 'requiredBeliefs').length,
			contentPinned: oocMode ? 0 : authoredContext.records.filter(record => record.mode === 'pinned').length,
			contentPartial: oocMode ? 0 : authoredContext.records.filter(record => record.mode === 'partial').length,
			campaignState: readCampaignState(ctxWithTimeline.story.metadata).length,
			recentEntries: ctxWithTimeline.recentEntries.length, memoryNodes: retrieved.nodes.length,
			sceneCheckpointNotes: ctxWithTimeline.sceneCheckpoint?.notes.length ?? 0,
			...(prompt.sceneCheckpoint?.exchanges?.length ? {
				sceneExchangeSources: prompt.contextRecords.filter(record => record.kind === 'sceneExchangeSources').length,
			} : {}),
			timelineEvents: new Set([...ctxWithTimeline.events, ...gmBrief.dueEvents, ...gmBrief.recentEvents, ...gmBrief.scheduledEvents].map(item => item.id)).size,
			chapters: ctxWithTimeline.chapters.length, arcs: ctxWithTimeline.arcs.length, sagas: ctxWithTimeline.sagas.length,
			factionSheets: ctxWithTimeline.factions.length, beliefs: ctxWithTimeline.beliefs.length,
			agreements: ctxWithTimeline.agreements.length, threads: ctxWithTimeline.threads.length,
			...(target ? { relationships: ctxWithTimeline.relationships?.length ?? 0 } : {}),
			wikiBlocks: wikiContext?.markdown.trim() || ctxWithTimeline.povWiki ? 1 : 0,
			locationPlaces: ctxWithTimeline.locationLore?.chain.length ?? 0,
			locationLore: ctxWithTimeline.locationLore?.facts.length ?? 0,
		},
	});
	selection.sections = promptPayloadSections(narrativeSystem, narrativeSystemDynamic, prompt.messages, narrativePrompt, contextAfterDialogue);
	selection.retrievals = ctxWithTimeline.povWiki && ctxWithTimeline.sceneActorId ? [{
		kind: 'wikiBlocks', query: request.playerText, reason: 'Viewpoint-scoped public context from current wiki or canonical summaries',
		sourceIds: [`pov:${ctxWithTimeline.sceneActorId}`],
		sent: false,
	}] : wikiContext?.sourcePaths.length ? [{
		kind: 'wikiBlocks', query: wikiQuery,
		reason: wikiContext.curatedGraph ? 'Curated wiki matched against the action, scene, selected actors and referenced entities' : 'Bounded search for scene setting and the player action', sourceIds: wikiContext.sourcePaths,
		sent: false,
	}] : [];
	const sent = (kind: string) => selection.groups.find(group => group.kind === kind)?.sent ?? 0;
	const sentIds = (kind: string) => selection.groups.find(group => group.kind === kind)?.sentIds ?? [];
	const selectedSourceIds = selection.groups.filter(group => group.kind !== 'recentEntries').flatMap(group => group.kind === 'campaignState'
		? readCampaignState(ctxWithTimeline.story.metadata).filter(fact => group.sentIds.includes(fact.key)).map(fact => fact.sourceEntryId)
		: [...group.sentIds, ...group.partialIds]);
	promptSectionTrace = promptSectionTrace.map(section => {
		const content = section.id === 'prompt_system' ? narrativeInstructions
			: section.id === 'campaign_history' ? stableContextSent
			: section.id === 'turn_context' ? narrativeSystemDynamic : prompt.messages.map(message => message.content).join('\n\n');
		const sourceIds = section.id === 'prompt_system' ? [ctxWithTimeline.story.id]
			: section.id === 'campaign_history' ? (stableContextSent ? prompt.stableContextRecords.map(record => record.id) : [])
			: section.id === 'turn_context' ? selectedSourceIds : (oocMode ? [] : prompt.dialogueSourceIds);
		return { ...section, charCount: content.length, tokenEstimate: content ? countTokens(content) : 0,
			contentHash: hashText(content), sourceIds: [...new Set(sourceIds)], sourceIdCount: new Set(sourceIds).size };
	});
	for (const group of selection.groups) {
		if (group.loaded > group.selected) contextSkipped.push({ source: group.kind, reason: `${group.loaded - group.selected} not selected by relevance, visibility or section limits` });
		if (group.partial || group.omittedIds.length) contextSkipped.push({ source: group.kind, reason: `${group.partial} partial and ${group.omittedIds.length} omitted after final context budget` });
	}
	const contextReceipt = buildTurnContextReceipt({
		turnId: request.clientTurnId,
		storyId: request.storyId,
		truncated: promptBudget.truncated,
		selection,
		recentEntryCount: sent('recentEntries'),
		memoryNodeCount: sent('memoryNodes'),
		wikiChunkCount: sent('wikiBlocks'),
		timelineEventCount: sent('timelineEvents'),
		chapterCount: sent('chapters'),
		arcCount: sent('arcs'),
		chaptersSuppressedByArcs: target ? 0 : Math.max(0, ctxWithTimeline.chapters.length - continuityChapters.length),
		promptChars: selection.sections.reduce((sum, section) => sum + section.chars, 0),
		promptTokens: selection.sections.reduce((sum, section) => sum + section.tokens, 0),
		// These loaded ledger records are available for inspection, but have no
		// dedicated rendered record in the narrator request.
		factCount: 0,
		patchProposalCount: 0,
		unresolvedCharacterReferenceCount: 0,
		continuityWarningCount: 0,
		factionIds: sentIds('factionSheets'),
		skipped: contextSkipped,
		unresolvedCharacterReferences: summarizeUnresolvedCharacterReferences(ctxWithTimeline.patchProposals),
		continuityLedger: summarizeContinuityLedger(ctxWithTimeline),
		cacheSegments: (promptCacheStats?.segments ?? []).map(({ entry, hit, invalidated }) => ({
			kind: entry.kind,
			cacheKey: entry.cacheKey,
			contentHash: entry.contentHash,
			hit,
			invalidated,
			tokenEstimate: entry.tokenEstimate,
			dependencyCount: entry.dependencyHashes.length,
		})),
		budgets: {
			dynamicContextTokensMax: oocMode ? 0 : dynamicContextBudget.maxDynamicContextTokens,
			recentDialogueTokensMax: oocMode ? 0 : prompt.continuity ? prompt.continuity.dialogueLimit : request.clientContext?.recentDialogueTurns !== undefined || request.clientContext?.recentDialogueTokens === undefined
				? RECENT_DIALOGUE_SAFETY_TOKENS : normalizeRecentDialogueTokens(request.clientContext.recentDialogueTokens),
			recentDialogueTurnsMax: oocMode ? 0 : prompt.continuity ? prompt.continuity.turnLimit : request.clientContext?.recentDialogueTurns !== undefined || request.clientContext?.recentDialogueTokens === undefined
				? normalizeRecentDialogueTurns(request.clientContext?.recentDialogueTurns) : undefined,
			memoryTokensUsed: retainedBlockUsage(narrativeContextSource, retrieved.packet, oocMode ? [] : retainedRanges).tokens,
			memoryTokensMax: memoryTokenBudget,
			wikiCharsUsed: 0,
			wikiCharsMax: parallelPov ? povWikiLimit : wikiLimit,
			...(prompt.continuity ? { continuity: prompt.continuity } : {}),
			...(prompt.inputCap && !oocMode ? { inputCap: prompt.inputCap } : {}),
		},
	});
	applyWikiSpanAccounting(contextReceipt, oocMode ? [] : requestSourceSpansFromMappings(
		narrativeContextRecords.filter(record => record.kind === 'wikiBlocks'), promptBudget.mappings));
	const prepared: PreparedTurnContext = {
		...(frame ? {sceneRegistry:frame.registry, sceneRecallClaims:sceneRecallClaims(frame)} : {}),
		request,
		oocMode,
		playerEntryId,
		preparedAt: nowIso(),
		preparedCacheHit: false,
		warnings,
		memoryTokenBudget,
		memorySettings,
		retrieved,
		ctxWithTimeline,
		gmBrief,
		wikiContext,
		authoredContext,
		prompt,
		promptSectionTrace,
		narrativePresetUse: narrativePreset?.use ?? null,
		narrativeService,
		narrativeProfile,
		narrativeGeneration,
		narrativeSystem,
		narrativeSystemCacheBoundary: systemCacheBoundary > 0 ? systemCacheBoundary : null,
		narrativeSystemCacheBoundaries: systemCacheBoundaries,
		narrativeSystemHistory,
		narrativeSystemDynamic,
		narrativeContextSource,
		narrativeContextRecords,
		stableContextSent,
		retainedMappings: promptBudget.mappings,
		narrativePrompt,
		narrativePromptCacheKey,
		narrativeDebugPrompt,
		contextCounts,
		engineCacheDebug: buildEngineCacheDebug(promptCacheStats) ?? null,
		contextReceipt,
	};
	if (options.cachePrepared && !options.inspection) writePreparedTurn(prepared);
	return prepared;
}

function loadTurnAuthoredContext(ctx: TurnContext) {
	if (!ctx.scenePov) return loadAuthoredGmContext(ctx);
	const actor = ctx.entities.find(entity => entity.id === ctx.sceneActorId);
	return loadAuthoredGmContext({ ...ctx, scenePov: actor ? { ...ctx.scenePov, character: actor.name } : null });
}

export async function assertAuthoredContextFresh(prepared: PreparedTurnContext) {
	if (prepared.sceneRegistry) {
		const {storyId, revision} = prepared.sceneRegistry.focus;
		await assertSceneRevision(storyId, revision);
	}
	const current = await loadTurnAuthoredContext(prepared.ctxWithTimeline);
	if (current.fingerprint !== prepared.authoredContext.fingerprint)
		throw new Error('Authored content or a shared type policy changed after prompt preparation. Retry the turn to build a fresh GM context.');
}

export async function prepareTurnRequest(input: unknown): Promise<PreparedTurnSummary> {
	const request = effectiveTurnRequest(input);
	const recorder = createTimingRecorder({
		pipeline: 'backend.turn.prepare',
		metadata: {
			storyId: request.storyId,
			clientTurnId: request.clientTurnId,
		},
	});
	const prepared = await prepareTurnContext(request, { recorder, cachePrepared: true });
	return summarizePreparedTurnContext(prepared, recorder.timings);
}

export async function previewTurnContext(input: unknown): Promise<PreparedTurnPreview> {
	const request = effectiveTurnRequest(input);
	const startedAt = monotonicNow();
	const recorder = createTimingRecorder({
		pipeline: 'backend.turn.preview',
		metadata: { storyId: request.storyId, clientTurnId: request.clientTurnId },
	});
	const prepared = await prepareTurnContext(request, { recorder, inspection: true });
	const selection = prepared.contextReceipt.selection ?? buildContextSelection({
		packet: prepared.prompt,
		ranges: [],
		loaded: {},
		includeDialogue: !prepared.oocMode,
		includeStable: Boolean(prepared.stableContextSent), dynamicRecords: prepared.narrativeContextRecords,
	});
	const previewSelection: ContextSelection = selection.sceneCheckpoint
		? {
			...selection,
			sceneCheckpoint: {
				...selection.sceneCheckpoint,
				notes: selection.sceneCheckpoint.notes.map((note) => ({
					...note,
					text: sliceWellFormedText(note.text, 240),
				})),
			},
		}
		: selection;
	const entryPositions = new Map(prepared.ctxWithTimeline.recentEntries.map((entry) => [entry.id, entry.position]));
	const sourceReference = (kind: string, id: string, status: 'sent' | 'partial' | 'omitted') => ({
		kind,
		id,
		status,
		position: entryPositions.get(id) ?? null,
	});
	const sourceReferences = previewSelection.groups.flatMap((group) => [
		...group.sentIds.map((id) => sourceReference(group.kind, id, 'sent')),
		...group.partialIds.map((id) => sourceReference(group.kind, id, 'partial')),
		...group.omittedIds.map((id) => sourceReference(group.kind, id, 'omitted')),
	]);
	const summary = summarizePreparedTurnContext(prepared, recorder.timings);
	const modelId = prepared.narrativeGeneration.model ?? null;
	const modelCapabilities = getProviderCapabilities(prepared.narrativeProfile, modelId ?? undefined);
	const settingsFingerprint = hashText(stableJson({
		model: modelId,
		providerType: prepared.narrativeProfile.providerType,
		generation: prepared.narrativeGeneration,
		contextBudget: request.clientContext?.contextBudget ?? 0,
		recentDialogueTokens: request.clientContext?.recentDialogueTokens ?? null,
		recentDialogueTurns: request.clientContext?.recentDialogueTurns ?? null,
		memoryTokenBudget: request.clientContext?.memoryTokenBudget ?? DEFAULT_BACKEND_MEMORY_TOKEN_BUDGET,
	}));
	return {
		inspection: true,
		storyId: request.storyId,
		clientTurnId: request.clientTurnId,
		preparedAt: prepared.preparedAt,
		preparationMs: Math.max(0, Math.round(monotonicNow() - startedAt)),
		draftFingerprint: hashText(`${request.actionType ?? 'do'}:${request.playerText}`),
		settingsFingerprint,
		model: {
			id: modelId,
			providerType: prepared.narrativeProfile.providerType,
			capacityTokens: modelCapabilities.maxContextTokens,
			capacitySource: modelCapabilities.contextWindowSource,
		},
		prompt: summary.prompt,
		budgets: {
			contextTokens: prepared.contextReceipt.budgets.dynamicContextTokensMax ?? 0,
			recentDialogueTokens: request.clientContext?.recentDialogueTurns !== undefined || request.clientContext?.recentDialogueTokens === undefined
				? RECENT_DIALOGUE_SAFETY_TOKENS : normalizeRecentDialogueTokens(request.clientContext.recentDialogueTokens),
			recentDialogueTurns: request.clientContext?.recentDialogueTurns !== undefined || request.clientContext?.recentDialogueTokens === undefined
				? normalizeRecentDialogueTurns(request.clientContext?.recentDialogueTurns) : undefined,
			memoryTokens: prepared.memoryTokenBudget,
		},
		selection: previewSelection,
		sourceReferences: sourceReferences.slice(0, 400),
		warnings: [...new Set([...prepared.warnings, 'Context before GM tool observations.'])],
	};
}