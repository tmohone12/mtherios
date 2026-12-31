import { narrateTurn } from './turnNarration';
import { persistTurnEntries } from './turnPersistence';
import { selectClassifierPrior } from '../scene/classifier';
import { explainScene } from '../scene/projection';
import { guardDueFeedback } from '../scene/due';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { applyDueEventFeedback, applyFactionCueFeedback, factionCueCandidate, dueEventFeedbackSchema, type DueEventCandidate } from '$lib/server/events/dueEventFeedback';
import { getDb } from '$lib/server/db/client';
import { storyEntries, storyEvents } from '$lib/server/db/schema';
import type { TurnResponse } from '$lib/contracts/memory';
import { getSyncChanges } from '$lib/server/memory/canonical';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { summarizeGameplayEffect } from '$lib/contracts/gameplayEffects';
import { floorAdherence } from './sceneFloor';
import { verifyPostNarration } from './postNarrationVerification';
import { applyWorldVerification, buildWorldVerificationCandidates } from './gmVerification';
import { buildConversationCandidates, conversationChoiceMetadata } from '$lib/server/memory/sceneCheckpoint';
import { checkCompactEvidence } from './gmLed';
import { assertPovContinuation, continuesParallelPov, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';
import { promoteDueTimelineEvents } from '$lib/server/events/timeline';
import { saveContextCarry } from './contextCarryStore';
import { preparedNarratorRules, selectProtagonistEntity } from './promptPacket';
import { getProviderCapabilities } from './provider';
import { applyValidatedTurnUpdate, turnUpdateOperationCount, type ApplyTurnUpdateInput } from './patchValidator';
import { narrationHasSceneHeader } from './sceneHeader';
import { playerRequestsPlotRetirement } from '$lib/server/plotBrain/lifecycle';
import { retirePlotBrainFrame } from '$lib/server/plotBrain/reconciler';
import { appendTurnEvidence } from '$lib/server/engine/campaignVault';
import { getCampaignProjection } from '$lib/server/engine/projections';
import { enqueueChapterSummaryJob, enqueueStoryVaultSyncJob, shouldQueueTurnStoryVaultSync, enqueuePlotBrainJob, enqueueTurnProjectionJobs, turnStateSourceFingerprint } from '$lib/server/jobs/outbox';
import { kickStoryJobs } from '$lib/server/jobs/turnJobs';
import { createTimingRecorder } from '$lib/server/performance/timing';
import { countTokens } from '$lib/utils/tokens';
import { settledDecisionsCheck, withActionCheckMarker } from './actionCheck';
import { applyWikiSpanAccounting, buildContextSelection, promptRequestSummary, requestSourceSpansFromMappings, type RetainedRange } from './promptReceipt';
import { type ModelTaskProvenance } from '$lib/contracts/modelTasks';
import { nowIso, monotonicNow, hashText, type GenerationTiming, throwIfAborted } from './turnValues';
import { type ProcessTurnOptions, decideNarrationSpecialists, renderFloorPortrayalContext, renderNarrationSpecialistContext } from './turnDecisions';
import { shouldQueueChapterSummaryWithoutState, gmLedEligible, summarizePreparedTurnContext, effectiveTurnRequest, prepareTurnContext } from './turnContext';
import { narrationContextBudget, applyPromptContextBudget } from './turnPromptCache';
import { isStoryDirectionTurn } from './turnSignals';
import { buildGmTurnReceipt, formatGmToolObservations } from './gmExploration';
import { buildTurnPerformanceSummary, logSlowTurn } from './turnDiagnostics';
import { existingTurn, reserveTurnCommand, markTurnCommandApplied, markTurnCommandFailed, assertPersistedGmTurnComplete } from './turnRecovery';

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
		// A cached primary turn is only success when its GM state update committed.
		if (gmLedEligible(request)) assertPersistedGmTurnComplete(existing.entries);
		recorder.record('turn.response_cached', 0, { serverVersion: existing.serverVersion });
		return existing;
	}
	// Replays above are read-only. A new primary passage and its update must come from the same GM run.
	let gmWorldUpdate: ProcessTurnOptions['gmWorldUpdate'] = null;
	if (gmLedEligible(request)) {
		if (options.gmLed !== true || !options.generateNarration) {
			throw new Error('Route gameplay through the GM-led agent run with its final narration and update_world block.');
		}
		if (!options.gmWorldUpdate) {
			throw new Error('Missing or invalid GameMaster update_world block. Use {} for no changes.');
		}
		const update = worldStateUpdateSchema.strict().parse(options.gmWorldUpdate.update);
		const dueEventFeedback = dueEventFeedbackSchema.array().parse(options.gmWorldUpdate.dueEventFeedback);
		gmWorldUpdate = { ...options.gmWorldUpdate, update, dueEventFeedback, operationCount: turnUpdateOperationCount(update) };
	}

	const reservedAt = nowIso();
	const reserved = await recorder.time('turn.command.reserve', {}, () => reserveTurnCommand(request, reservedAt));
	if (!reserved) {
		const existingAfterReserve = await recorder.time('turn.idempotency_check_after_reserve_conflict', {}, () => existingTurn(request.storyId, request.clientTurnId, request.localVersion));
		if (existingAfterReserve) {
			if (gmLedEligible(request)) assertPersistedGmTurnComplete(existingAfterReserve.entries);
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
	const gmLed = Boolean(gmWorldUpdate);
	const generationTimings: GenerationTiming[] = [];
	// A Pi run decided these before its investigation; reusing them keeps its draft's prompt and this one identical.
	const priorSpecialists = options.narrationSpecialists && !options.suppressAutomaticActorDecisions
		&& options.narrationSpecialists.contextFingerprint === prepared.authoredContext.fingerprint
		&& options.narrationSpecialists.playerText === request.playerText ? options.narrationSpecialists : null;
	const specialists = await decideNarrationSpecialists({ request, prepared, options, recorder, prior: priorSpecialists });
	warnings.push(...specialists.warnings);
	generationTimings.push(...specialists.generationTimings);
	const { gmToolObservations, activeRecall, actorDecisions, secretLeaks } = specialists;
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
	const effectiveNarrativePrompt = [narrativePrompt, narrativeSpecialistContext].filter(Boolean).join('\n\n');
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
	const primarySystem = options.gmRequest?.system ?? narrativeSystem;
	const stableOffset = stableContextSent ? primarySystem.lastIndexOf(stableContextSent) : -1;
	const stableSourceSpans = stableOffset < 0 ? [] : prompt.stableContextRecords.map(record => ({
		kind: record.kind, id: record.id, section: 'system' as const,
		start: stableOffset + record.start, end: stableOffset + record.end,
	}));
	const requestSourceSpans = [...stableSourceSpans, ...requestSourceSpansFromMappings(narrativeContextRecords.filter(record =>
		['contentPinned', 'contentPartial', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'wikiBlocks'].includes(record.kind)), finalRetainedMappings)];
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
		const primaryRequest = promptRequestSummary('primary', primarySystem, options.gmRequest?.dynamic ?? narrativeSystemDynamic,
			prompt.messages, options.gmRequest?.action ?? effectiveNarrativePrompt, requestSourceSpans, contextAfterDialogue);
		contextReceipt.selection.sections = primaryRequest.sections;
		contextReceipt.selection.requests = [primaryRequest];
		applyWikiSpanAccounting(contextReceipt, primaryRequest.sourceSpans ?? []);
		const closing = options.gmRequest?.closing;
		if (closing) contextReceipt.selection.requests.push(promptRequestSummary('update_continuation', primarySystem,
			options.gmRequest!.dynamic, closing.messages, closing.prompt, requestSourceSpans, contextAfterDialogue));
		contextReceipt.included.totalChars = primaryRequest.totalChars;
		contextReceipt.included.totalTokens = primaryRequest.totalTokens;
	}
	let { narration, secretWireHash } = await narrateTurn({
		prepared, request, options, specialists, settledPlayerCheck, narrativeSystemDynamic,
		effectiveNarrativePrompt, narrativeDebugPrompt, gmObservationText, gmLed, warnings, generationTimings, recorder,
	});

	if (!narration.trim()) {
		throw new Error('Terminal narrative generation returned an empty response. No backend turn was persisted.');
	}
	if (continuesParallelPov(parallelPov)) {
		assertPovContinuation(ctxWithTimeline.povContinuation?.content, narration);
	}
	// A disconnected stream must not turn a completed provider response into a
	// new canonical turn after the caller has explicitly cancelled the request.
	throwIfAborted(options.signal);
	const gmInput = options.readGmInput?.();
	if (gmInput && contextReceipt.budgets.continuity) {
		contextReceipt.budgets.continuity = { ...contextReceipt.budgets.continuity, wire: gmInput };
	}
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
	if (gmWorldUpdate && prompt.continuity) {
		const checked = checkCompactEvidence(gmWorldUpdate.update, narration);
		if (checked.warnings.length) gmWorldUpdate = {
			...gmWorldUpdate, update: checked.update, operationCount: turnUpdateOperationCount(checked.update),
			warnings: [...gmWorldUpdate.warnings, ...checked.warnings],
		};
	}
	const effectiveActionType = oocMode ? 'ooc' : (request.actionType ?? 'do');
	// Verify the final prose before adding the mechanical action marker.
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
	const stateExtractionMode = gmWorldUpdate ? 'sync' : 'none';

	const floorReceipt = sceneFloor ? { ...sceneFloor, adherence: floorAdherence(sceneFloor, narration, request.playerText) } : null;
	if (settledPlayerCheck?.source === 'decisions') narration = withActionCheckMarker(narration, settledPlayerCheck.check, narrationHasSceneHeader(narration));
	const secretsReceipt = verificationEligible && secretLeaks && (secretLeaks.surfacing.length || secretLeaks.askIncrements.length) ? {
		triggered: secretLeaks.surfacing.length, asked: secretLeaks.askIncrements.length,
		verified: verification.revealedFactIds.length,
	} : null;
	const retrievedMemoryIds = retrieved.nodes.map(node => node.id);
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
		stateExtraction: { mode: stateExtractionMode, ...(gmWorldUpdate ? { source: 'gm_update' } : {}) },
		...conversationChoiceMetadata(conversation, verification.choices),
		...(gmWorldUpdate ? { gmLed: { updateDeclared: true, operations: gmWorldUpdate.operationCount,
			...(checkedWorld?.disagreements.length ? { verification: { mode, disagreements: checkedWorld.disagreements } } : {}),
			// The GM update commits in the same transaction as this entry; a failed apply rolls both back.
			used: true, lost: gmWorldUpdate.warnings.slice(0, 12) } } : {}),
		...(gmWorldUpdate?.summaries.length ? { narratorChanges: { status: 'declared', changes: gmWorldUpdate.summaries.slice(0, 12) } } : {}),
		...(factionCueReceipt ? { factionCueReceipt } : {}),
		...(dueEventCandidates.length ? { dueEventCandidates, dueEventSourceFingerprint: sourceFingerprint } : {}),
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
	const parsedUpdate = gmWorldUpdate ?? { update: worldStateUpdateSchema.parse({}), warnings: [] };
	let stateExtractionError: string | null = null;
	let stateExtractionStatus: 'skipped' | 'succeeded' | 'failed' = gmWorldUpdate ? 'succeeded' : 'skipped';
	let stateApplySucceeded = true;
	let applied: Awaited<ReturnType<typeof applyValidatedTurnUpdate>> = {
		eventIds: [],
		patchIds: [],
		memoryNodeIds: [],
		warnings: [],
		effects: [],
	};
	const applySourceBase = {
		...(prior ? {sceneEvidence:true} : {}),
		storyId: request.storyId, playerEntryId, assistantEntryId, narration,
		retrievedMemoryIds, memorySettings,
	};
	const syncFeedback = gmWorldUpdate && sourceFingerprint
		? { storyId: request.storyId, assistantEntryId, playerText: request.playerText, narration, sourceFingerprint,
			feedback: prior ? guardDueFeedback(dueEventCandidates, gmWorldUpdate.dueEventFeedback, narration) : gmWorldUpdate.dueEventFeedback }
		: null;
	const persistedTurn = await persistTurnEntries({
		...(prior && view ? {scenePacket:{prior,selection:view.cards.map(c => explainScene(view,c.id))}} : {}),
		db, recorder, request, effectiveActionType, oocMode, parallelPov, playerEntryId, assistantEntryId,
		createdAt, narration, assistantEntryMetadata, factionPresentationUpdate,
		assertCanCommit: tx => assertAgentRunCanCommit(tx, request.storyId, options.agentRunId, options.signal, options.agentRunLeaseOwner),
		...(gmWorldUpdate ? {
			insideTransaction: (tx, info) => applyGmTurnInTransaction(tx, info.turnVersion),
		} : {}),
		secrets: secretsReceipt && secretLeaks ? {
			receipt: secretsReceipt, evaluation: secretLeaks, currentTurn: ctxWithTimeline.story.currentTurn,
			verifiedFactIds: verification.revealedFactIds,
		} : null,
	});
	/**
	 * GM-led state changes commit in the narration transaction. A failure rolls back the
	 * narration entries too; a cached turn therefore never exists without its update.
	 */
	async function applyGmTurnInTransaction(transaction: Parameters<Parameters<typeof db.transaction>[0]>[0], turnVersion: number) {
		const source: ApplyTurnUpdateInput = {
			...applySourceBase, serverVersion: turnVersion, update: parsedUpdate.update, parseWarnings: parsedUpdate.warnings,
			authoredByGm: true, locallyNamedCharacters: gmWorldUpdate?.locallyNamedCharacters,
			sceneHints: [...(request.clientContext?.presentNpcIds ?? []), ...floorSpeakerIds, sceneFloor?.addresseeId ?? ''],
		};
		applied = await recorder.time('turn.validation.apply_update', {
			parseWarnings: parsedUpdate.warnings.length,
		}, () => applyValidatedTurnUpdate(source, {
			transaction,
			enqueueProjectionJobs: false,
			...(syncFeedback ? { finalize: async transaction => {
				if (realDueEventCandidates.length) await applyDueEventFeedback({
					...syncFeedback, transaction, currentTurn: gmBrief.currentTurn, candidates: realDueEventCandidates,
				});
				if (cueCandidate && prompt.factionCueSelection) await applyFactionCueFeedback({
					...syncFeedback, transaction, cue: prompt.factionCueSelection,
				});
			} } : {}),
		}));
		// Commit the outbox rows with their source; workers run only after commit.
		const chapterDedupeKey = `chapter-summary-${assistantEntryId}`;
		if (applied.eventIds.length || applied.memoryNodeIds.length || applied.patchIds.length) {
			await enqueueTurnProjectionJobs({
				storyId: request.storyId, eventIds: applied.eventIds, memoryNodeIds: applied.memoryNodeIds,
				patchIds: applied.patchIds, serverVersion: turnVersion, chapterDedupeKey, memorySettings,
			}, transaction);
		} else {
			if (shouldQueueTurnStoryVaultSync(turnVersion)) {
				await enqueueStoryVaultSyncJob({ storyId: request.storyId, serverVersion: turnVersion, reason: 'narration' }, transaction);
			}
			await enqueueChapterSummaryJob({
				storyId: request.storyId, serverVersion: turnVersion, dedupeKey: chapterDedupeKey, memorySettings,
			}, transaction);
		}
	}
	const { position, turnVersion, playerEntryValue, assistantEntryValue } = persistedTurn;
	entriesCommitted = true;
	if (persistedTurn.secretUpdateFailed) warnings.push('Some secret updates could not be recorded.');
	// What this turn's request sent of the reference pages, kept so later requests replay it with this message.
	saveContextCarry(request.storyId, playerEntryId, prepared.prompt.contextCarry);

	warnings.push(...parsedUpdate.warnings);
	if (!gmWorldUpdate && !oocMode) {
		const source:ApplyTurnUpdateInput = {
			...applySourceBase, serverVersion: turnVersion, update: parsedUpdate.update, parseWarnings: parsedUpdate.warnings,
		};
		try {
			applied = await recorder.time('turn.validation.apply_update', {
				parseWarnings: parsedUpdate.warnings.length,
			}, () => applyValidatedTurnUpdate(source));
		} catch (error) {
			stateApplySucceeded = false;
			stateExtractionStatus = 'failed';
			stateExtractionError = error instanceof Error ? error.message : String(error);
			warnings.push(`Post-generation state update failed; narration was saved: ${stateExtractionError}`);
		}
	}

	// The apply returns the update's own parse warnings again; each is listed once.
	warnings.push(...applied.warnings.filter(warning => !warnings.includes(warning)));
	const feedbackSource = !gmWorldUpdate && !prior && stateApplySucceeded ? syncFeedback : null;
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
	if (!gmWorldUpdate && !oocMode && shouldQueueChapterSummaryWithoutState({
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
	const gmTurnReceipt = buildGmTurnReceipt({
		observations: gmToolObservations, activeRecall, actorDecisions,
		situationSourceCount: prompt.contextRecords.filter(record => record.kind === 'requiredScene').length,
		locationAnchored: Boolean(ctxWithTimeline.sceneLocationId ?? ctxWithTimeline.story.currentLocationId),
		plotSourceCount: prompt.contextRecords.filter(record => ['threads', 'factionSheets', 'timelineEvents'].includes(record.kind)).length,
		contextReceipt, statePatchCount: applied.patchIds.length, eventCount: Math.max(0, applied.eventIds.length - 1),
		memoryNodeCount: applied.memoryNodeIds.length, stateExtractionMode, warningCount: warnings.length,
		floor: floorReceipt, situationalRules: specialists.situationalRulesReceipt ?? null,
		stateExtractionStatus, stateExtractionError,
		modelTasks: [narrativeService.provenance, actorDecisionProvenance],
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
			metadata: sql`${storyEntries.metadata} || ${JSON.stringify({ ...assistantMetadataAfterCueFeedback,
				...(assistantEntryMetadata.gmLed ? { gmLed: { ...assistantEntryMetadata.gmLed, used: stateApplySucceeded } } : {}),
				generationTimings, gmTurnReceipt })}::jsonb`,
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

export { buildMemoryRetrievalQuery, shouldQueueChapterSummaryWithoutState, OOC_CONTROL_SYSTEM, STORY_DIRECTION_DIRECTIVE, gmLedEligible, gmLedDueEventCandidates, rewriteFeedbackNote, playerInputLabel, type PreparedTurnPromptSummary, type PreparedTurnSummary, type PreparedTurnPreview, emptyGmTimelineBrief, effectiveTurnRequest, viewpointRecallScope, prepareTurnContext, prepareTurnRequest, previewTurnContext } from './turnContext';

export { resolveNarrationRoll, checkActorForTurn, resolveTurnCheck, buildResolvedRollNarration, playerSheetForTurn, actionCheckPlayerForTurn, ACTION_CHECK_UNAVAILABLE_NOTE, jevActionCheckActive, gmLedReactionsActive, gmLedFloorCast, decideTurnSceneFloor, actorDecisionCandidates, type ProcessTurnOptions, type GmWorldUpdate, decideTurnActorResponses, type NarrationSpecialists, decideNarrationSpecialists, renderNarrationSpecialistContext } from './turnDecisions';

export { unsettledStateNotice, isCompletePersistedTurnPair } from './turnRecovery';

export { buildCampaignContinuityCachePayload, buildProviderPromptCacheKey, NARRATOR_CACHE_TTL, narratorGenerationOptions, narrationGenerationOptions, narrationContextBudget, calculateDynamicContextBudget, applyPromptContextBudget } from './turnPromptCache';

export { isOutOfCharacterTurn, isStoryDirectionTurn } from './turnSignals';

export { type WikiPrefetchSignals, shouldPrefetchWikiContext, wikiContextMaxChars, buildSceneLoreQuery, loadServerWikiContextWithCache } from './wikiContext';

export { shouldRunGmExploration, shouldRunActiveRecallInvestigation, GM_EXPLORATION_COMMANDS, type GmExplorationCommand, type GmExplorationToolCall, type GmActivity, type GmToolObservation, type DeterministicGmToolPlanInput, buildDeterministicGmToolCalls, type GmExplorationPlan, parseGmExplorationPlan, chooseDeterministicEvidenceFollowUp, GM_RECALL_COMMANDS, agentJevEvidenceHash, reusableAgentJevDecision, hasMatchingAgentJevAttempt, parseActorDecisionProposal, boundedRecallArgs, normalizeGmToolArgs, gmToolActivityLabel, buildGmTurnReceipt, compactWorldRecordsResult, compactWorldSearchResult, compactAffinityResult, runGmExplorationLoop, compactSceneCheck } from './gmExploration';

export { type TurnPerformanceSummary, type TurnContextReceipt, buildTurnContextReceipt, buildTurnPerformanceSummary, logSlowTurn, timingFromResult } from './turnDiagnostics';