import { narrateTurn } from './turnNarration';
import { mergeTurnMemoryUpdates, TURN_MEMORY_INSTRUCTION } from './turnMemoryEnvelope';
import { persistTurnEntries } from './turnPersistence';
import { selectClassifierPrior } from '../scene/classifier';
import { explainScene } from '../scene/projection';
import { guardDueFeedback } from '../scene/due';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { applyDueEventFeedback, applyFactionCueFeedback, factionCueCandidate, dueEventFeedbackSchema, type DueEventCandidate } from '$lib/server/events/dueEventFeedback';
import { getDb } from '$lib/server/db/client';
import { storyEntries, storyEvents } from '$lib/server/db/schema';
import type { GmTurnReceipt, TurnResponse } from '$lib/contracts/memory';
import { getSyncChanges } from '$lib/server/memory/canonical';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { summarizeGameplayEffect } from '$lib/contracts/gameplayEffects';
import { floorAdherence } from './sceneFloor';
import { verifyPostNarration } from './postNarrationVerification';
import { applyWorldVerification, buildWorldVerificationCandidates } from './gmVerification';
import { buildConversationCandidates, conversationChoiceMetadata } from '$lib/server/memory/sceneCheckpoint';
import { checkCompactEvidence } from './gmLed';
import { parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { promoteDueTimelineEvents } from '$lib/server/events/timeline';
import { runImmediateClassifierExtraction, type ClassifierExtractionLedger } from './turnClassifier';
import { saveContextCarry } from './contextCarryStore';
import { preparedNarratorRules, selectProtagonistEntity } from './promptPacket';
import { generateServerTextWithMetrics, getProviderCapabilities } from './provider';
import { applyValidatedTurnUpdate, turnUpdateOperationCount, type ApplyTurnUpdateInput } from './patchValidator';
import { ensureSceneHeader, narrationHasSceneHeader } from './sceneHeader';
import { loadWorldClock, WORLD_CLOCK_MAX_POV_HEADER_ADVANCE_MINUTES } from '$lib/server/events/worldClock';
import { playerRequestsPlotRetirement } from '$lib/server/plotBrain/lifecycle';
import { retirePlotBrainFrame } from '$lib/server/plotBrain/reconciler';
import { resolveServiceGeneration } from '$lib/server/engine/llmSettings';
import { generationAttemptResult } from '$lib/server/engine/generationAccounting';
import { appendTurnEvidence } from '$lib/server/engine/campaignVault';
import { getCampaignProjection } from '$lib/server/engine/projections';
import { enqueueChapterSummaryJob, enqueuePlotBrainJob, enqueueTurnStateExtractionJob, recordCompletedInlineTurnMemory, releaseTurnStateExtractionJob, turnStateSourceFingerprint } from '$lib/server/jobs/outbox';
import { kickStoryJobs } from '$lib/server/jobs/turnJobs';
import { buildTurnDebugSnapshot } from './debugSnapshot';
import { createTimingRecorder } from '$lib/server/performance/timing';
import { countTokens } from '$lib/utils/tokens';
import { settledDecisionsCheck, withActionCheckMarker } from './actionCheck';
import { buildContextSelection, promptRequestSummary, requestSourceSpansFromMappings, type RetainedRange } from './promptReceipt';
import { serviceTierOption, type ModelTaskProvenance } from '$lib/contracts/modelTasks';
import { nowIso, monotonicNow, hashText, type GenerationTiming, throwIfAborted } from './turnValues';
import { type ProcessTurnOptions, decideNarrationSpecialists, renderFloorPortrayalContext, renderNarrationSpecialistContext } from './turnDecisions';
import { shouldQueueChapterSummaryWithoutState, narratorChangesInstruction, summarizePreparedTurnContext, effectiveTurnRequest, prepareTurnContext } from './turnContext';
import { narrationContextBudget, applyPromptContextBudget } from './turnPromptCache';
import { classifierGenerationMaxTokens, shouldExtractDurableState } from './classifierExtraction';
import { isStoryDirectionTurn } from './turnSignals';
import { buildGmTurnReceipt, publishDeferredGmReceipt, formatGmToolObservations } from './gmExploration';
import { buildTurnPerformanceSummary, logSlowTurn, generationErrorResult, timingFromResult, logGenerationCall } from './turnDiagnostics';
import { existingTurn, reserveTurnCommand, markTurnCommandApplied, markTurnCommandFailed } from './turnRecovery';

export { chaptersForPromptContinuity } from './promptPacket';
export { playerRequestsPlotRetirement } from '$lib/server/plotBrain/lifecycle';


export async function processTurn(input: unknown, options: ProcessTurnOptions = {}): Promise<TurnResponse> {
	const turnStartedAt = monotonicNow();
	const request = effectiveTurnRequest(input);
	const { assertNoPendingAgentRun, assertAgentRunCanCommit } = await import('$lib/server/engine/agentRunGuard');
	await assertNoPendingAgentRun(request.storyId, options.agentRunId);
	const parallelPov = parseParallelPovCommand(request.playerText);
	const retireCurrentPlot = playerRequestsPlotRetirement(request.playerText);
	const recorder = createTimingRecorder({
		pipeline: 'backend.turn.generation',
		metadata: {
			storyId: request.storyId,
			clientTurnId: request.clientTurnId,
		},
	});
	recorder.record('turn.request_start', 0, {
		localVersion: request.localVersion,
		hasClientContext: Boolean(request.clientContext),
	});
	const existing = await recorder.time('turn.idempotency_check', {}, () => existingTurn(request.storyId, request.clientTurnId, request.localVersion));
	if (existing) {
		recorder.record('turn.response_cached', 0, { serverVersion: existing.serverVersion });
		return existing;
	}

	const reservedAt = nowIso();
	const reserved = await recorder.time('turn.command.reserve', {}, () => reserveTurnCommand(request, reservedAt));
	if (!reserved) {
		const existingAfterReserve = await recorder.time('turn.idempotency_check_after_reserve_conflict', {}, () => existingTurn(request.storyId, request.clientTurnId, request.localVersion));
		if (existingAfterReserve) {
			recorder.record('turn.response_cached_after_reserve_conflict', 0, { serverVersion: existingAfterReserve.serverVersion });
			return existingAfterReserve;
		}
		throw new Error(`Turn ${request.clientTurnId} is already reserved or running for story ${request.storyId}.`);
	}

	let entriesCommitted = false;
	try {
	const db = getDb();
	const createdAt = reservedAt;
	const assistantEntryId = `narration_${request.clientTurnId}`;
	let prepared = preparedNarratorRules(await prepareTurnContext(request, { recorder, consumePrepared: true }), parallelPov ? 'parallel' : null);
	if (options.expectedSceneRevision !== undefined && options.expectedSceneRevision !== prepared.sceneRegistry?.focus.revision) {
		throw new Error('The scene changed during investigation. Prepare a fresh turn.');
	}
	const narrativeService = prepared.narrativeService;
	let actorDecisionProvenance: ModelTaskProvenance | undefined;
	const {
		oocMode,
		playerEntryId,
		retrieved,
		gmBrief,
		wikiContext,
		prompt,
		narrativeProfile,
		narrativeGeneration,
		narrativeSystemDynamic: preparedNarrativeSystemDynamic,
		narrativeContextSource,
		narrativeContextRecords,
		stableContextSent,
		retainedMappings: preparedRetainedMappings,
		narrativePrompt,
		narrativeDebugPrompt: preparedNarrativeDebugPrompt,
		contextCounts,
		engineCacheDebug,
		contextReceipt,
		memoryTokenBudget,
		memorySettings,
		ctxWithTimeline,
	} = prepared;
	let narrativeSystemDynamic = preparedNarrativeSystemDynamic;
	const contextAfterDialogue = !oocMode;
	let finalRetainedMappings = preparedRetainedMappings;
	let narrativeDebugPrompt = preparedNarrativeDebugPrompt;
	const warnings: string[] = [...prepared.warnings];
	const gmLed = options.gmLed === true && !oocMode && !parallelPov;
	const classifierService = await recorder.time('turn.service_config.classifier', {}, () => resolveServiceGeneration('classifier'));
	// The Classifier role never borrows the GameMaster model implicitly; an unconfigured
	// classifier leaves extraction pending with an explicit reason.
	const classifierExplicitlyDisabled = classifierService.setting?.enabled === false;
	const classifierProfile = classifierService.profile;
	const effectiveClassifierServiceId = classifierService.profile ? 'classifier' : null;
	const classifierGeneration = {
		...classifierService.generation,
		temperature: classifierService.generation.temperature ?? 0.2,
		maxTokens: classifierGenerationMaxTokens(classifierService.generation),
	};
	if (classifierService.missingReason) {
		warnings.push(`${classifierExplicitlyDisabled ? 'Classifier disabled' : 'Classifier unavailable'}: ${classifierService.missingReason}`);
	}
	const deferStateExtraction = request.clientContext?.deferStateExtraction !== false;
	const generationTimings: GenerationTiming[] = [];
	// A Pi run decided these before its investigation; reusing them keeps its draft's prompt and this one identical.
	const priorSpecialists = options.narrationSpecialists && !options.suppressAutomaticActorDecisions
		&& options.narrationSpecialists.contextFingerprint === prepared.authoredContext.fingerprint
		&& options.narrationSpecialists.playerText === request.playerText ? options.narrationSpecialists : null;
	const specialists = await decideNarrationSpecialists({ request, prepared, options, recorder, prior: priorSpecialists });
	warnings.push(...specialists.warnings);
	generationTimings.push(...specialists.generationTimings);
	const { gmToolObservations, activeRecall, actorDecisions, actorCandidates, secretLeaks } = specialists;
	actorDecisionProvenance = specialists.actorDecisionProvenance;
	const sceneFloor = specialists.floor;
	const floorGuides = sceneFloor?.mode === 'on' && sceneFloor.status === 'decided';
	const floorSpeakerIds = new Set(floorGuides ? sceneFloor!.actors.filter(actor => actor.role === 'answer' || actor.role === 'speak').map(actor => actor.id) : []);
	const gmObservationText = formatGmToolObservations(gmToolObservations);
	const settledPlayerCheck = oocMode || parallelPov ? null : options.settledPlayerCheck
		?? settledDecisionsCheck(specialists) ?? null;
	if (settledPlayerCheck?.source === 'routine' || (gmLed && (settledPlayerCheck || specialists.actionCheckUnavailable))) {
		prepared = preparedNarratorRules(prepared, 'decidedCheck');
	}
	const { narrativeSystem } = prepared;
	const narrativeSpecialistContext = renderNarrationSpecialistContext(specialists, options.agentRunObservations, { settledPlayerCheck });
	// Keep the experimental footer off until every streamed and persisted path can
	// reliably separate machine metadata from player-visible narration.
	const inlineTurnMemoryEnabled = !oocMode && !parallelPov && !classifierExplicitlyDisabled && process.env.MTHERIOS_INLINE_TURN_MEMORY === '1';
	const narratorChangesAsked = Boolean(narratorChangesInstruction(prepared, gmLed));
	const effectiveNarrativePrompt = [narrativePrompt, narrativeSpecialistContext, narratorChangesInstruction(prepared, gmLed),
		inlineTurnMemoryEnabled ? TURN_MEMORY_INSTRUCTION : ''].filter(Boolean).join('\n\n');
	const requiredDueRecords = narrativeContextRecords.filter(record => record.kind === 'timelineEvents' && prompt.requiredDueEventIds.includes(record.id));
	// A Pi narration repeats the investigation's tool list for its cached prefix; trim the scene to fit it.
	const narrationToolTokens = options.generateNarration ? Math.max(0, options.narrationToolTokens ?? 0) : 0;
	if (!oocMode) {
		const modelCapacityTokens = getProviderCapabilities(narrativeProfile, narrativeGeneration.model).maxContextTokens;
		const fixedTokens = countTokens([narrativeSystem, ...prompt.messages.map(message => message.content), effectiveNarrativePrompt].join('\n\n'));
		const finalDynamicBudget = narrationContextBudget({ capacityTokens: modelCapacityTokens, maxTokens: narrativeGeneration.maxTokens,
			fixedTokens, toolTokens: narrationToolTokens });
		if (finalDynamicBudget === 0) throw new Error('Final narration has no remaining context capacity for required scene evidence.');
		if (countTokens(narrativeSystemDynamic) > finalDynamicBudget) {
			let finalRetainedRanges: RetainedRange[] = [];
			const revised = applyPromptContextBudget(narrativeContextSource, finalDynamicBudget,
				ranges => { finalRetainedRanges = ranges; },
				narrativeContextRecords.filter(record => ['campaignState', 'locationLore', 'locationPlaces', 'entities', 'chapters', 'arcs', 'sagas', 'timelineEvents', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)),
				[...narrativeContextRecords.filter(record => ['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)), ...requiredDueRecords]);
			const omitted = narrativeContextRecords.filter(record => (['campaignState', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind) || requiredDueRecords.includes(record))
				&& !finalRetainedRanges.some(range => range.start <= record.start && range.end >= record.end));
			if (omitted.length) throw new Error(`Final narration request cannot fit required scene evidence and tool observations in this model context. Omitted: ${omitted.map(record => `${record.kind}:${record.id}`).join(', ')}`);
			contextReceipt.truncated ||= revised.truncated;
			narrativeSystemDynamic = revised.value;
			finalRetainedMappings = revised.mappings;
			narrativeDebugPrompt = `${narrativeSystemDynamic}\n\n${narrativePrompt}`;
			warnings.push(`Final narration context budget applied after tool observations: ${countTokens(preparedNarrativeSystemDynamic)} -> ${countTokens(revised.value)} tokens.`);
		}
	}
	const floorPortrayalContext = renderFloorPortrayalContext(specialists);
	if (floorPortrayalContext) narrativeDebugPrompt += `\n\n${floorPortrayalContext}`;
	const factionCueRecord = prompt.factionCueSelection
		? narrativeContextRecords.find(record => record.kind === 'factionCue' && record.id === prompt.factionCueSelection?.cardId)
		: null;
	const factionCueSent = Boolean(factionCueRecord && finalRetainedMappings.some(mapping =>
		mapping.sourceStart <= factionCueRecord.start && mapping.sourceEnd >= factionCueRecord.end));
	const stableOffset = stableContextSent ? narrativeSystem.lastIndexOf(stableContextSent) : -1;
	const stableSourceSpans = stableOffset < 0 ? [] : prompt.stableContextRecords.map(record => ({
		kind: record.kind, id: record.id, section: 'system' as const,
		start: stableOffset + record.start, end: stableOffset + record.end,
	}));
	const requestSourceSpans = [...stableSourceSpans, ...requestSourceSpansFromMappings(narrativeContextRecords.filter(record =>
		['contentPinned', 'contentPartial', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs'].includes(record.kind)), finalRetainedMappings)];
	if (contextReceipt.selection) {
		const finalSelection = buildContextSelection({ packet: prompt,
			ranges: finalRetainedMappings.map(mapping => ({ start: mapping.sourceStart, end: mapping.sourceEnd })),
			loaded: Object.fromEntries(contextReceipt.selection.groups.map(group => [group.kind, group.loaded])),
			includeDialogue: !oocMode, includeStable: Boolean(stableContextSent), dynamicRecords: narrativeContextRecords });
		contextReceipt.selection.groups = finalSelection.groups;
		for (const [kind, key] of [['recentEntries', 'recentEntries'], ['memoryNodes', 'memoryNodes'],
			['wikiBlocks', 'wikiChunks'], ['timelineEvents', 'timelineEvents'], ['chapters', 'chapters'], ['arcs', 'arcs']] as const) {
			contextReceipt.included[key] = finalSelection.groups.find(group => group.kind === kind)?.sent ?? 0;
		}
		const primaryRequest = promptRequestSummary('primary', narrativeSystem, narrativeSystemDynamic, prompt.messages, effectiveNarrativePrompt, requestSourceSpans, contextAfterDialogue);
		contextReceipt.selection.sections = primaryRequest.sections;
		contextReceipt.selection.requests = [primaryRequest];
		contextReceipt.included.totalChars = primaryRequest.totalChars;
		contextReceipt.included.totalTokens = primaryRequest.totalTokens;
	}
	let { narration, secretWireHash, rollContinued, narratorChanges, inlineMemoryEnvelope,
		inlineMemoryAccepted, inlineMemoryError } = await narrateTurn({
		prepared, request, options, specialists, settledPlayerCheck, assistantEntryId, narrativeSystemDynamic,
		effectiveNarrativePrompt, narrativeDebugPrompt, gmObservationText, inlineTurnMemoryEnabled,
		narratorChangesAsked, gmLed, narrationToolTokens, requiredDueRecords, stableSourceSpans,
		requestSourceSpans, contextAfterDialogue, warnings, generationTimings, recorder,
	});

	if (!narration.trim()) {
		throw new Error('Terminal narrative generation returned an empty response. No backend turn was persisted.');
	}
	// A disconnected stream must not turn a completed provider response into a
	// new canonical turn after the caller has explicitly cancelled the request.
	throwIfAborted(options.signal);
	// The world clock and scene location are proposed from the turn's header line. When the
	// narrator leaves it out of a time-tracked story, the Classifier role writes it from the
	// passage; the clock validates it like any narrated header.
	const sceneHeader = await ensureSceneHeader({
		narration,
		eligible: !oocMode && !parallelPov && request.actionType !== 'think' && !gmLed,
		storyLabel: ctxWithTimeline.story.currentWorldTime,
		previousEntries: ctxWithTimeline.recentEntries,
		location: ctxWithTimeline.entities.find(entity => entity.id === ctxWithTimeline.story.currentLocationId)?.name ?? null,
		playerText: request.playerText,
		...(isStoryDirectionTurn(request) ? { maxAdvanceMinutes: WORLD_CLOCK_MAX_POV_HEADER_ADVANCE_MINUTES } : {}),
		signal: options.signal,
	}, {
		resolve: () => resolveServiceGeneration('sceneHeader'),
		loadClock: () => loadWorldClock(request.storyId, db, ctxWithTimeline.story.currentWorldTime),
		generate: async (headerRequest, headerService) => {
			const headerProfile = headerService.profile!;
			try {
				const headerResult = await generateServerTextWithMetrics({
					profile: headerProfile,
					onAttempt: attempt => logGenerationCall({ storyId: request.storyId, clientTurnId: request.clientTurnId, serviceId: 'sceneHeader',
						operation: 'turn.scene_header', profile: headerProfile, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined }),
					model: headerService.generation.model,
					temperature: headerService.generation.temperature ?? 0.1,
					maxTokens: headerService.generation.maxTokens ?? 1500,
					// Some models require reasoning; the profile's setting applies, as for other Classifier tasks.
					reasoningEffort: headerService.generation.reasoningEffort,
					...serviceTierOption(headerService.generation),
					system: headerRequest.system,
					prompt: headerRequest.prompt,
					maxRetries: 0,
					signal: options.signal,
				});
				generationTimings.push(timingFromResult('turn.scene_header', 'sceneHeader', headerResult, 'success'));
				return headerResult;
			} catch (error) {
				const failed = generationErrorResult(error);
				if (failed) generationTimings.push(timingFromResult('turn.scene_header', 'sceneHeader', failed, 'error'));
				throw error;
			}
		},
	});
	narration = sceneHeader.narration;
	const sceneHeaderReceipt = sceneHeader.receipt;
	const gmInput = options.readGmInput?.();
	if (gmInput && contextReceipt.budgets.continuity) {
		contextReceipt.budgets.continuity = { ...contextReceipt.budgets.continuity, wire: gmInput };
	}
	if (sceneHeader.warning) warnings.push(sceneHeader.warning);
	const dueIds = !oocMode && !parallelPov ? gmBrief.dueEvents.slice(0, 16).map(event => event.id) : [];
	const dueRows = prepared.sceneRegistry ? prepared.sceneRegistry.due ?? [] : dueIds.length ? await db.select({
		id: storyEvents.id, title: storyEvents.title, body: storyEvents.body,
		status: storyEvents.status, serverVersion: storyEvents.serverVersion,
		scheduledTurn: storyEvents.scheduledTurn,
	}).from(storyEvents).where(and(eq(storyEvents.storyId, request.storyId), inArray(storyEvents.id, dueIds))) : [];
	const realDueEventCandidates: DueEventCandidate[] = dueIds.flatMap(id => {
		const row = dueRows.find(item => item.id === id);
		const sent = gmBrief.dueEvents.find(item => item.id === id);
		return row && sent && row.title === sent.title && row.body === sent.body ? [row] : [];
	});
	const cueCandidate = factionCueSent && prompt.factionCueSelection && realDueEventCandidates.length < 16
		? factionCueCandidate(prompt.factionCueSelection) : null;
	const dueEventCandidates = cueCandidate ? [...realDueEventCandidates, cueCandidate] : realDueEventCandidates;
	if (dueEventCandidates.length) inlineMemoryAccepted = false;
	if (inlineMemoryAccepted && inlineMemoryEnvelope?.changes.some(change => !narration.includes(change.quote))) {
		inlineMemoryAccepted = false;
		inlineMemoryError = 'final_source_quote_missing';
	}
	// A GM-led turn's own update is the state change. A turn the GameMaster recorded nothing for, or one whose
	// passage ran on past a check after the update was written, keeps the Classifier's extraction as its net.
	let gmWorldUpdate = gmLed && !rollContinued ? options.gmWorldUpdate ?? null : null;
	if (gmWorldUpdate && prompt.continuity) {
		const checked = checkCompactEvidence(gmWorldUpdate.update, narration);
		if (checked.warnings.length) gmWorldUpdate = {
			...gmWorldUpdate, update: checked.update, operationCount: turnUpdateOperationCount(checked.update),
			warnings: [...gmWorldUpdate.warnings, ...checked.warnings],
		};
	}
	if (gmLed && !gmWorldUpdate && options.gmWorldUpdate) warnings.push('The GameMaster wrote its update before a check continued the passage; state extraction covers the whole turn instead.');
	if (gmWorldUpdate?.summaries.length) narratorChanges = { status: 'declared', changes: gmWorldUpdate.summaries.slice(0, 12) };
	const effectiveActionType = oocMode ? 'ooc' : (request.actionType ?? 'do');
	// Verify the final prose before adding the mechanical action marker. A discarded
	// pre-roll update never joins this request and still needs normal extraction.
	const verificationEligible = !oocMode && !parallelPov && request.actionType !== 'think';
	const world = verificationEligible ? buildWorldVerificationCandidates(gmWorldUpdate, narration) : [];
	const secrets = verificationEligible && secretLeaks && specialists.secretSurfacingNote
		? { surfacing: secretLeaks.surfacing, note: specialists.secretSurfacingNote, wireHash: secretWireHash } : undefined;
	const recent = ctxWithTimeline.recentEntries;
	const nextPosition = (recent.at(-1)?.position ?? 0) + 1;
	const metadata = { actionType: effectiveActionType, clientTurnId: request.clientTurnId, source: 'server_turn' };
	const conversation = (world.length || secrets) && !ctxWithTimeline.timeSkip && !isStoryDirectionTurn(request)
		? buildConversationCandidates([
			...recent,
			{ id: playerEntryId, type: 'user_action', content: request.playerText, position: nextPosition, parentId: null, branchId: null, metadata },
			{ id: assistantEntryId, type: 'narration', content: narration, position: nextPosition + 1, parentId: playerEntryId, branchId: null, metadata },
		], assistantEntryId, new Set(ctxWithTimeline.retractedSourceIds), selectProtagonistEntity(ctxWithTimeline.entities)?.name) : [];
	const verification = await verifyPostNarration({
		storyId: request.storyId, clientTurnId: request.clientTurnId, narration, signal: options.signal, secrets, world, conversation,
	});
	const mode = process.env.MYTHENGINE_GM_VERIFICATION === 'enforce' ? 'enforce' : 'shadow';
	const checkedWorld = world.length && verification.choices.size
		? applyWorldVerification(gmWorldUpdate, narration, verification.choices, mode) : null;
	if (checkedWorld) gmWorldUpdate = checkedWorld.gmWorldUpdate;
	let stateExtractionMode: 'deferred' | 'sync' | 'none' = gmWorldUpdate ? 'sync' : !oocMode && !classifierExplicitlyDisabled
		&& (dueEventCandidates.length > 0 || inlineMemoryAccepted || shouldExtractDurableState(request.playerText, narration))
		? inlineMemoryAccepted ? 'sync' : deferStateExtraction ? 'deferred' : 'sync'
		: 'none';

	const floorReceipt = sceneFloor ? { ...sceneFloor, adherence: floorAdherence(sceneFloor, narration, request.playerText) } : null;
	if (settledPlayerCheck?.source === 'decisions') narration = withActionCheckMarker(narration, settledPlayerCheck.check, narrationHasSceneHeader(narration));
	const secretsReceipt = verificationEligible && secretLeaks && (secretLeaks.surfacing.length || secretLeaks.askIncrements.length) ? {
		triggered: secretLeaks.surfacing.length, asked: secretLeaks.askIncrements.length,
		verified: verification.revealedFactIds.length,
	} : null;
	const retrievedMemoryIds = retrieved.nodes.map(node => node.id);
	const deferredJob = {
		...(prepared.sceneRegistry ? {scenePriorRevision:prepared.sceneRegistry.focus.revision} : {}),
		timelineTurn: gmBrief.currentTurn, memorySettings, retrievedMemoryIds, dueEventCandidates,
		...(cueCandidate && prompt.factionCueSelection ? { factionCue: prompt.factionCueSelection } : {}),
	};
	const sourceFingerprint = prompt.factionCueSelection || dueEventCandidates.length
		? turnStateSourceFingerprint(request.playerText, narration) : null;
	const factionCueReceipt = prompt.factionCueSelection ? {
		...prompt.factionCueSelection, status: factionCueSent ? 'selected' : 'omitted_from_request',
		sourceFingerprint,
	} : null;
	const prior = prepared.sceneRegistry && selectClassifierPrior(prepared.sceneRegistry,request.playerText,narration);
	const view = prepared.ctxWithTimeline.sceneEvidence;
	const assistantEntryMetadata = {
		...(prior ? { scenePriorRevision:prior.revision } : {}),
		clientTurnId: request.clientTurnId,
		contextReceipt,
		...(secretsReceipt ? { secrets: secretsReceipt } : {}),
		source: 'server_turn',
		actionType: effectiveActionType,
		...(oocMode ? { narrativeMode: 'ooc', nonCanon: true } : {}),
		retrievedMemoryIds,
		wikiContextCitations: wikiContext?.citations ?? [],
		wikiContextPageCount: wikiContext?.pageCount ?? 0,
		wikiContextSeedCount: wikiContext?.seedCount ?? 0,
		generationTimings,
		...(sceneHeaderReceipt ? { sceneHeader: sceneHeaderReceipt } : {}),
		stateExtraction: { mode: stateExtractionMode, ...(gmLed ? { source: gmWorldUpdate ? 'gm_update' : 'classifier' } : {}) },
		...conversationChoiceMetadata(conversation, verification.choices),
		...(gmLed ? { gmLed: { updateDeclared: Boolean(options.gmWorldUpdate), operations: gmWorldUpdate?.operationCount ?? 0,
			...(checkedWorld?.disagreements.length ? { verification: { mode, disagreements: checkedWorld.disagreements } } : {}),
			used: Boolean(gmWorldUpdate), lost: (gmWorldUpdate ?? options.gmWorldUpdate)?.warnings.slice(0, 12) ?? [] } } : {}),
		...(narratorChanges ? { narratorChanges } : {}),
		...(factionCueReceipt ? { factionCueReceipt } : {}),
		...(dueEventCandidates.length ? { dueEventCandidates, dueEventSourceFingerprint: sourceFingerprint } : {}),
		...(inlineTurnMemoryEnabled ? { turnMemory: { version: 1, envelope: inlineMemoryEnvelope,
			accepted: inlineMemoryAccepted, error: inlineMemoryError } } : {}),
		memoryTokenBudget,
		engineCache: engineCacheDebug ?? null,
		...(parallelPov ? { narrativeMode: 'parallel_pov', parallelPov } : {}),
	};
	const factionPresentationUpdate = !oocMode && !parallelPov && prompt.factionSceneKey ? {
		observedSceneKey: prompt.factionSceneKey,
		...(factionCueSent && factionCueReceipt ? {
			sceneKey: factionCueReceipt.sceneKey, attemptedSourceKey: factionCueReceipt.sourceKey,
			attemptedCardId: factionCueReceipt.cardId, attemptEntryId: assistantEntryId, attemptStatus: 'selected',
		} : {}),
	} : null;
	const persistedTurn = await persistTurnEntries({
		...(prior && view ? {scenePacket:{prior,selection:view.cards.map(c => explainScene(view,c.id))}} : {}),
		db, recorder, request, effectiveActionType, oocMode, parallelPov, playerEntryId, assistantEntryId,
		createdAt, narration, assistantEntryMetadata, factionPresentationUpdate,
		assertCanCommit: tx => assertAgentRunCanCommit(tx, request.storyId, options.agentRunId, options.signal, options.agentRunLeaseOwner),
		secrets: secretsReceipt && secretLeaks ? {
			receipt: secretsReceipt, evaluation: secretLeaks, currentTurn: ctxWithTimeline.story.currentTurn,
			verifiedFactIds: verification.revealedFactIds,
		} : null,
		deferredExtraction: stateExtractionMode === 'deferred' ? deferredJob : null,
	});
	const { position, turnVersion, playerEntryValue, assistantEntryValue } = persistedTurn;
	entriesCommitted = true;
	if (persistedTurn.secretUpdateFailed) warnings.push('Some secret updates could not be recorded.');
	// What this turn's request sent of the reference pages, kept so later requests replay it with this message.
	saveContextCarry(request.storyId, playerEntryId, prepared.prompt.contextCarry);

	let parsedUpdate = {
		update: worldStateUpdateSchema.parse({}),
		dueEventFeedback: [] as z.infer<typeof dueEventFeedbackSchema>[],
		warnings: [] as string[],
		operationCount: 0,
	};
	let classifierLedger: ClassifierExtractionLedger | null = null;
	let stateExtractionJobId: string | null = null;
	let stateExtractionError: string | null = null;
	let publishedDeferredGmReceipt: GmTurnReceipt | null = null;
	let stateExtractionStatus: 'skipped' | 'queued' | 'running' | 'succeeded' | 'failed' = stateExtractionMode === 'none'
		? 'skipped'
		: stateExtractionMode === 'deferred'
			? 'queued'
			: 'running';
	const classifierResponseFormat = classifierProfile
		? getProviderCapabilities(classifierProfile, classifierGeneration.model).structuredOutputs
			? 'json_schema'
			: 'json_object'
		: 'unavailable';
	const classifierLogMetadata = {
		configuredServiceId: 'classifier',
		effectiveServiceId: effectiveClassifierServiceId,
		legacyNarrativeFallback: false,
		maxOutputTokens: classifierGeneration.maxTokens,
		responseFormat: classifierResponseFormat,
		responseSchemaName: 'mtherios_state_patch',
	} as const;
	if (gmWorldUpdate) {
		parsedUpdate = { update: gmWorldUpdate.update, dueEventFeedback: gmWorldUpdate.dueEventFeedback, warnings: gmWorldUpdate.warnings, operationCount: gmWorldUpdate.operationCount };
		stateExtractionStatus = 'succeeded';
	}
	if (inlineMemoryAccepted && inlineMemoryEnvelope && stateExtractionMode === 'sync') {
		try {
			const update = mergeTurnMemoryUpdates(inlineMemoryEnvelope);
			parsedUpdate = { update, dueEventFeedback: [], warnings: [], operationCount: turnUpdateOperationCount(update) };
			stateExtractionStatus = 'succeeded';
		} catch (error) {
			inlineMemoryAccepted = false;
			inlineMemoryError = error instanceof Error ? error.message : String(error);
		}
	}
	if (classifierProfile && stateExtractionMode === 'sync' && !inlineMemoryAccepted && !gmWorldUpdate) {
		const outcome = await runImmediateClassifierExtraction({
			scenePrior: prior,
			request, narration, campaignMetadata: prepared.ctxWithTimeline.story.metadata, dueEventCandidates,
			narratorChanges: narratorChanges?.changes, profile: classifierProfile, generation: classifierGeneration,
			systemPromptOverride: classifierService.systemPromptOverride, logMetadata: classifierLogMetadata,
			signal: options.signal, recorder, generationTimings, warnings,
		});
		stateExtractionStatus = outcome.status;
		if (outcome.status === 'succeeded') {
			parsedUpdate = outcome.parsed;
			classifierLedger = outcome.ledger;
		} else {
			stateExtractionError = outcome.error;
		}
	}

	warnings.push(...parsedUpdate.warnings);
	let applied: Awaited<ReturnType<typeof applyValidatedTurnUpdate>> = {
		eventIds: [],
		patchIds: [],
		memoryNodeIds: [],
		warnings: [],
		effects: [],
	};
	const applySource = {
		...(prior ? {sceneEvidence:true} : {}),
		storyId: request.storyId, playerEntryId, assistantEntryId, narration,
		retrievedMemoryIds, serverVersion: turnVersion, memorySettings,
	};
	const logClassifierApply = async (status: 'success' | 'error', error?: unknown) => {
		if (!classifierProfile || !classifierLedger) return;
		const { operation, result, system, prompt } = classifierLedger;
		await logGenerationCall({
			storyId: request.storyId, clientTurnId: request.clientTurnId, serviceId: 'classifier',
			operation, profile: classifierProfile, result, status, ...(status === 'error' ? { error } : {}),
			metadata: {
				...classifierLogMetadata, parseOutcome: 'valid',
				applyOutcome: status === 'error' ? 'error' : parsedUpdate.operationCount > 0 ? 'applied' : 'no_changes',
				operationCount: parsedUpdate.operationCount,
				...(status === 'success' ? {
					appliedEventCount: applied.eventIds.length, appliedPatchCount: applied.patchIds.length,
					appliedMemoryNodeCount: applied.memoryNodeIds.length, applyWarningCount: applied.warnings.length,
				} : {}),
				finishReason: result.finishReason ?? null, reasoningTokens: result.usage.reasoningTokens ?? null,
				debugSnapshot: buildTurnDebugSnapshot({ kind: 'state_extraction', playerText: request.playerText,
					system, prompt, output: result.text }),
			},
		});
	};
	let stateApplySucceeded = true;
	if (prior) parsedUpdate.dueEventFeedback = guardDueFeedback(dueEventCandidates,parsedUpdate.dueEventFeedback,narration);
	const syncFeedback = stateExtractionMode === 'sync' && (classifierLedger || gmWorldUpdate) && sourceFingerprint
		? { storyId: request.storyId, assistantEntryId, playerText: request.playerText, narration, sourceFingerprint, feedback: parsedUpdate.dueEventFeedback }
		: null;
	try {
		if (!oocMode) {
			const source:ApplyTurnUpdateInput = {
				...applySource, update: parsedUpdate.update, parseWarnings: parsedUpdate.warnings,
				...(prior && stateExtractionMode === 'deferred' ? {sceneDeferred:true} : {}),
				...(gmWorldUpdate ? { authoredByGm: true, locallyNamedCharacters: gmWorldUpdate.locallyNamedCharacters,
					sceneHints: [...(request.clientContext?.presentNpcIds ?? []), ...floorSpeakerIds, sceneFloor?.addresseeId ?? ''] } : {}),
			};
			applied = await recorder.time('turn.validation.apply_update', {
				parseWarnings: parsedUpdate.warnings.length,
			}, () => {
				if (!prior || !syncFeedback) return applyValidatedTurnUpdate(source);
				// The clock, feedback and operation receipt share the same
				// transaction. A failed reducer must not complete a due event.
				return applyValidatedTurnUpdate(source, {finalize:async transaction => {
					if (realDueEventCandidates.length) await applyDueEventFeedback({
						...syncFeedback, transaction, currentTurn: gmBrief.currentTurn, candidates: realDueEventCandidates,
					});
					if (cueCandidate && prompt.factionCueSelection) await applyFactionCueFeedback({
						...syncFeedback, transaction, cue: prompt.factionCueSelection,
					});
				}});
			});
		}
	} catch (error) {
		if (classifierLedger) await logClassifierApply('error', error);
		stateApplySucceeded = false;
		stateExtractionStatus = 'failed';
		stateExtractionError = error instanceof Error ? error.message : String(error);
		warnings.push(`Post-generation state update failed; narration was saved: ${stateExtractionError}`);
	}
	if (gmWorldUpdate && !stateApplySucceeded && !oocMode) {
		// The GameMaster's update could not be applied (the apply is one transaction, so none of it was). The turn is
		// still resolved, with no changes of its own, and the Classifier's extraction reads the saved narration instead.
		try {
			applied = await applyValidatedTurnUpdate({ ...applySource, ...(prior ? {sceneDeferred:true} : {}),
				update: worldStateUpdateSchema.parse({}), parseWarnings: [] });
			stateApplySucceeded = true;
			stateExtractionMode = 'deferred';
			warnings.push('State extraction was queued in place of the GameMaster\'s update.');
		} catch (error) {
			warnings.push(`The turn could not be resolved after the failed update: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	if (classifierLedger && stateApplySucceeded) {
		try {
			await logClassifierApply('success');
		} catch (logError) {
			warnings.push(`State extraction logging was unavailable; narration remains saved: ${logError instanceof Error ? logError.message : String(logError)}`);
		}
	}
	// The apply returns the update's own parse warnings again; each is listed once.
	warnings.push(...applied.warnings.filter(warning => !warnings.includes(warning)));
	const feedbackSource = !prior && stateApplySucceeded ? syncFeedback : null;
	if (feedbackSource && realDueEventCandidates.length) {
		try {
			await applyDueEventFeedback({ ...feedbackSource, currentTurn: gmBrief.currentTurn, candidates: realDueEventCandidates });
		} catch (error) {
			warnings.push(`Due event feedback failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (feedbackSource && cueCandidate && prompt.factionCueSelection) {
		try {
			await applyFactionCueFeedback({ ...feedbackSource, cue: prompt.factionCueSelection });
		} catch (error) {
			warnings.push(`Faction cue feedback failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (inlineMemoryAccepted && inlineMemoryEnvelope && stateApplySucceeded) {
		try {
			stateExtractionJobId = await recordCompletedInlineTurnMemory({
				...applySource, playerText: request.playerText, clientTurnId: request.clientTurnId,
				timelineTurn: gmBrief.currentTurn,
				changeCount: inlineMemoryEnvelope.changes.length, patchIds: applied.patchIds, eventIds: applied.eventIds,
			});
		} catch (error) {
			stateExtractionMode = 'deferred';
			warnings.push(`Inline memory receipt could not be saved; recovery extraction queued: ${error instanceof Error ? error.message : String(error)}`);
		}
	} else if (inlineMemoryAccepted && !stateApplySucceeded) {
		stateExtractionMode = 'deferred';
	}
	if (retireCurrentPlot) {
		try {
			const retired = await recorder.time('turn.plot_brain.retire', {
				currentTurn: gmBrief.currentTurn,
				serverVersion: turnVersion,
			}, () => retirePlotBrainFrame({
				storyId: request.storyId,
				currentTurn: gmBrief.currentTurn,
				serverVersion: turnVersion,
				reason: request.playerText,
			}));
			warnings.push(`Plot Director pressure retired through turn ${retired.quietUntilTurn}.`);
		} catch (error) {
			warnings.push(`Plot Director retirement failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// Read counts at publication time: later maintenance can add warnings.
	const receiptFields = () => ({
		observations: gmToolObservations, activeRecall, actorDecisions,
		situationSourceCount: prompt.contextRecords.filter(record => record.kind === 'requiredScene').length,
		locationAnchored: Boolean(ctxWithTimeline.sceneLocationId ?? ctxWithTimeline.story.currentLocationId),
		plotSourceCount: prompt.contextRecords.filter(record => ['threads', 'factionSheets', 'timelineEvents'].includes(record.kind)).length,
		contextReceipt, statePatchCount: applied.patchIds.length, eventCount: Math.max(0, applied.eventIds.length - 1),
		memoryNodeCount: applied.memoryNodeIds.length, stateExtractionMode, warningCount: warnings.length,
		floor: floorReceipt, situationalRules: specialists.situationalRulesReceipt ?? null,
	});
	// For deferred work the publish transaction decides the status.
	if (stateExtractionMode === 'deferred') {
		try {
			const published = await recorder.time('turn.state_extraction.enqueue', {
				timelineTurn: gmBrief.currentTurn,
				retrievedMemoryIds: retrieved.nodes.length,
			}, () => publishDeferredGmReceipt({
				transaction: (work) => db.transaction((tx) => work({
					// Release the held job; never requeue one that already ran (that would erase its apply receipt).
					enqueue: async () => await releaseTurnStateExtractionJob(request.storyId, assistantEntryId, tx) ?? enqueueTurnStateExtractionJob({
						keepExisting: true, storyId: request.storyId, playerEntryId, assistantEntryId,
						playerText: request.playerText, narration, clientTurnId: request.clientTurnId,
						serverVersion: turnVersion, ...deferredJob,
					}, tx),
					persist: async (receipt) => (await tx.update(storyEntries).set({
						metadata: { ...assistantEntryMetadata, generationTimings, gmTurnReceipt: receipt },
						updatedAt: nowIso(),
					}).where(and(
						eq(storyEntries.storyId, request.storyId),
						eq(storyEntries.id, assistantEntryId),
					)).returning({ id: storyEntries.id })).length === 1,
				})),
				buildReceipt: (jobId) => buildGmTurnReceipt({
					...receiptFields(), stateExtractionStatus: 'queued', stateExtractionJobId: jobId, stateExtractionError: null,
				}),
			}));
			publishedDeferredGmReceipt = published.receipt;
		} catch (error) {
			stateExtractionStatus = 'failed';
			stateExtractionError = error instanceof Error ? error.message : String(error);
			warnings.push(`State extraction enqueue failed: ${stateExtractionError}`);
		}
	}
	if (!oocMode && shouldQueueChapterSummaryWithoutState(stateExtractionMode, {
		eventIds: applied.eventIds.length,
		memoryNodeIds: applied.memoryNodeIds.length,
		patchIds: applied.patchIds.length,
	})) {
		try {
			const chapterJobId = await recorder.time('turn.chapter_summary.enqueue_without_state_changes', {
				stateExtractionMode,
			}, () => enqueueChapterSummaryJob({
				storyId: request.storyId,
				serverVersion: turnVersion,
				dedupeKey: `chapter-summary-${assistantEntryId}`,
				memorySettings,
			}));
			warnings.push(`Chapter checkpoint queued independently of state extraction: ${chapterJobId}`);
		} catch (error) {
			warnings.push(`Chapter checkpoint enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	let campaignVault: TurnResponse['campaignVault'] = null;
	if (!oocMode) {
		const promotionMetadata: Record<string, unknown> = {
			currentTurn: gmBrief.currentTurn, serverVersion: turnVersion,
			status: 'pending', ...contextCounts, promotedEvents: 0,
		};
		try {
			await recorder.time('turn.timeline.promote_due', promotionMetadata, async () => {
				try {
					const promotedEvents = await promoteDueTimelineEvents(request.storyId, gmBrief.currentTurn, { serverVersion: turnVersion });
					promotionMetadata.promotedEvents = promotedEvents.length;
					promotionMetadata.status = 'success';
					return promotedEvents;
				} catch (error) {
					promotionMetadata.status = 'error';
					promotionMetadata.error = error instanceof Error ? error.message : String(error);
					throw error;
				}
			});
		} catch (error) {
			warnings.push(`Timeline due-event promotion failed: ${error instanceof Error ? error.message : String(error)}`);
		}

		try {
			campaignVault = await recorder.time('turn.campaign_vault.append_evidence', {
				position,
				serverVersion: turnVersion,
				eventIds: applied.eventIds.length,
				statePatchIds: applied.patchIds.length,
				retrievedMemoryIds: retrieved.nodes.length,
			}, () => appendTurnEvidence({
				story: {
					id: request.storyId,
					title: request.storyId,
					serverVersion: turnVersion,
				},
				clientTurnId: request.clientTurnId,
				playerEntryId,
				assistantEntryId,
				position,
				playerText: request.playerText,
				narration,
				eventIds: applied.eventIds,
				statePatchIds: applied.patchIds,
				retrievedMemoryIds,
				memoryNodeIds: applied.memoryNodeIds,
				warnings,
				generationTimings,
				metadata: {
					engineCache: engineCacheDebug ?? null,
					wikiContextCitations: wikiContext?.citations ?? [],
				},
			}));
		} catch (error) {
			warnings.push(`Campaign vault evidence append failed: ${error instanceof Error ? error.message : String(error)}`);
		}

		try {
			await recorder.time('turn.plot_brain.refresh.enqueue', {
				serverVersion: turnVersion,
			}, () => enqueuePlotBrainJob({
				storyId: request.storyId,
				trigger: 'scheduled_refresh',
				scopeId: assistantEntryId,
			}));
		} catch (error) {
			warnings.push(`Plot Director refresh enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const gmTurnReceipt = publishedDeferredGmReceipt ?? buildGmTurnReceipt({
		...receiptFields(), stateExtractionStatus, stateExtractionJobId, stateExtractionError,
		modelTasks: [narrativeService.provenance, gmWorldUpdate && stateExtractionMode === 'sync' ? null : classifierService.provenance, actorDecisionProvenance],
		promptPreset: prepared.narrativePresetUse,
		effects: applied.effects.map(summarizeGameplayEffect),
	});
	// A synchronous cue verdict may already have replaced the initial selection receipt.
	// The final GM receipt merge must not restore its earlier "selected" status.
	const { factionCueReceipt: _initialFactionCueReceipt, ...assistantMetadataAfterCueFeedback } = assistantEntryMetadata;
	try {
		await recorder.time('turn.persistence.gm_receipt', {
			toolCount: gmTurnReceipt.tools.length,
			changeCount: gmTurnReceipt.changes.statePatches + gmTurnReceipt.changes.events + gmTurnReceipt.changes.memoryNodes,
		}, () => db.update(storyEntries).set({
			metadata: sql`${storyEntries.metadata} || ${JSON.stringify({ ...assistantMetadataAfterCueFeedback, generationTimings,
				...(inlineTurnMemoryEnabled ? { turnMemory: { version: 1, envelope: inlineMemoryEnvelope,
					accepted: inlineMemoryAccepted, error: inlineMemoryError } } : {}),
				...(!publishedDeferredGmReceipt ? { gmTurnReceipt } : {}) })}::jsonb`,
			updatedAt: nowIso(),
		}).where(and(eq(storyEntries.storyId, request.storyId), eq(storyEntries.id, assistantEntryId))));
	} catch (error) {
		warnings.push(`GM receipt persistence failed after narration was saved: ${error instanceof Error ? error.message : String(error)}`);
	}

	const [entries, syncChanges, projection] = await recorder.time('turn.final_response.readback', {
		localVersion: request.localVersion,
	}, () => Promise.all([
		db
			.select()
			.from(storyEntries)
			.where(eq(storyEntries.storyId, request.storyId))
			.orderBy(desc(storyEntries.position))
			.limit(2)
			.catch((error) => {
				warnings.push(`Turn entry readback failed after narration was saved: ${error instanceof Error ? error.message : String(error)}`);
				return [];
			}),
		getSyncChanges(request.storyId, request.localVersion).catch((error) => {
			warnings.push(`Turn sync readback failed after narration was saved: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		}),
		oocMode ? Promise.resolve(null) : getCampaignProjection(request.storyId, { entryLimit: 80 }).catch((error) => {
			warnings.push(`Campaign projection readback failed: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}),
	]));
	const maxVersion = syncChanges.reduce((max, change) => Math.max(max, change.version), turnVersion);
	recorder.record('turn.final_response.serialize', 0, {
		syncChanges: syncChanges.length,
		warnings: warnings.length,
		phaseCount: recorder.timings.length,
	});
	const preparedSummary = summarizePreparedTurnContext(prepared);
	const performance = buildTurnPerformanceSummary({
		turnId: request.clientTurnId,
		storyId: request.storyId,
		totalMs: monotonicNow() - turnStartedAt,
		model: narrativeGeneration.model ?? null,
		profile: narrativeProfile.providerType,
		stateExtractionMode,
		stablePromptHash: hashText(narrativeSystem),
		dynamicContextHash: hashText(narrativeSystemDynamic),
		recentMessageCount: prompt.messages.length,
		wikiChunkCount: wikiContext?.pageCount ?? 0,
		memoryItemCount: retrieved.nodes.length,
		preparedCacheHit: prepared.preparedCacheHit,
		prompt: {
			tokenEstimate: preparedSummary.prompt.tokenEstimate,
			totalChars: preparedSummary.prompt.totalChars,
			messageCount: preparedSummary.prompt.messageCount,
		},
		cache: engineCacheDebug,
		generationTimings,
		timings: recorder.timings,
	});
	logSlowTurn(performance);
	// This turn's memory jobs run now, in this process; the next turn waits for them.
	kickStoryJobs(request.storyId);

	return {
		narration,
		entries: entries.length === 2 ? entries.reverse() : [playerEntryValue, assistantEntryValue],
		playerEntryId,
		assistantEntryId,
		statePatchIds: applied.patchIds,
		eventIds: applied.eventIds,
		retrievedMemoryIds,
		memoryNodeIds: applied.memoryNodeIds,
		serverVersion: maxVersion,
		syncChanges,
		warnings,
		campaignVault,
		projection: projection ? {
			mode: projection.mode,
			entryLimit: 80,
			counts: projection.counts,
			cache: projection.cache ? {
				hitCount: projection.cache.hitCount,
				missCount: projection.cache.missCount,
				tokenEstimate: projection.cache.tokenEstimate,
			} : null,
		} : null,
		generationTimings,
		performance,
		contextReceipt,
		gmTurnReceipt,
	};
	} catch (error) {
		if (entriesCommitted) {
			try {
				const recovered = await recorder.time('turn.post_commit_recovery', {}, () => existingTurn(request.storyId, request.clientTurnId, request.localVersion));
				if (recovered) {
					try {
						await markTurnCommandApplied(request, nowIso());
					} catch (markError) {
						recorder.record('turn.post_commit_mark_applied_failed', 0, {
							error: markError instanceof Error ? markError.message : String(markError),
						});
					}
					return {
						...recovered,
						warnings: [
							...recovered.warnings,
							'Narration was saved, but some post-turn updates did not finish.',
						],
					};
				}
			} catch (recoveryError) {
				recorder.record('turn.post_commit_recovery_failed', 0, {
					error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
				});
			}
		}
		try {
			await recorder.time('turn.command.mark_failed', {}, () => markTurnCommandFailed(request, error));
		} catch (markError) {
			recorder.record('turn.command.mark_failed_error', 0, {
				error: markError instanceof Error ? markError.message : String(markError),
			});
		}
		throw error;
	}
}
export { withBudget } from './turnValues';

export { buildMemoryRetrievalQuery, shouldQueueChapterSummaryWithoutState, OOC_CONTROL_SYSTEM, STORY_DIRECTION_DIRECTIVE, narratorChangesInstruction, gmLedEligible, gmLedDueEventCandidates, rewriteFeedbackNote, playerInputLabel, type PreparedTurnPromptSummary, type PreparedTurnSummary, type PreparedTurnPreview, emptyGmTimelineBrief, effectiveTurnRequest, viewpointRecallScope, prepareTurnContext, prepareTurnRequest, previewTurnContext } from './turnContext';

export { resolveNarrationRoll, checkActorForTurn, resolveTurnCheck, buildResolvedRollNarration, playerSheetForTurn, actionCheckPlayerForTurn, ACTION_CHECK_UNAVAILABLE_NOTE, jevActionCheckActive, gmLedReactionsActive, gmLedFloorCast, decideTurnSceneFloor, actorDecisionCandidates, type ProcessTurnOptions, type GmWorldUpdate, decideTurnActorResponses, type NarrationSpecialists, decideNarrationSpecialists, renderNarrationSpecialistContext } from './turnDecisions';

export { unsettledStateNotice, isCompletePersistedTurnPair } from './turnRecovery';

export { buildCampaignContinuityCachePayload, buildProviderPromptCacheKey, NARRATOR_CACHE_TTL, narratorGenerationOptions, narrationGenerationOptions, narrationContextBudget, calculateDynamicContextBudget, applyPromptContextBudget } from './turnPromptCache';

export { buildStateExtractionResponseSchema, DEFAULT_STATE_EXTRACTION_SYSTEM, classifierGenerationMaxTokens, classifierRepairGeneration, type ParsedStateExtraction, parseStateExtractionResult, normalizeStateExtractionText, parseRepairedStateExtraction, salvageStateExtractionResult, buildStateExtractionRepairPrompt, shouldExtractDurableState } from './classifierExtraction';

export { isOutOfCharacterTurn, isStoryDirectionTurn } from './turnSignals';

export { type WikiPrefetchSignals, shouldPrefetchWikiContext, wikiContextMaxChars, buildSceneLoreQuery, buildAutomaticWikiQuery, loadServerWikiContextWithCache } from './wikiContext';

export { shouldRunGmExploration, shouldRunActiveRecallInvestigation, GM_EXPLORATION_COMMANDS, type GmExplorationCommand, type GmExplorationToolCall, type GmActivity, type GmToolObservation, type DeterministicGmToolPlanInput, buildDeterministicGmToolCalls, type GmExplorationPlan, parseGmExplorationPlan, chooseDeterministicEvidenceFollowUp, GM_RECALL_COMMANDS, agentJevEvidenceHash, reusableAgentJevDecision, hasMatchingAgentJevAttempt, parseActorDecisionProposal, boundedRecallArgs, normalizeGmToolArgs, gmToolActivityLabel, buildGmTurnReceipt, publishDeferredGmReceipt, compactWorldRecordsResult, compactWorldSearchResult, compactAffinityResult, runGmExplorationLoop, compactSceneCheck } from './gmExploration';

export { type TurnPerformanceSummary, type TurnContextReceipt, buildTurnContextReceipt, buildTurnPerformanceSummary, logSlowTurn, timingFromResult } from './turnDiagnostics';
