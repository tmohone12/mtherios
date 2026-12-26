import { createSettledCheckStream, stripSettledCheckRequests, type SettledPlayerCheck } from './actionCheck';
import { serviceTierOption } from '$lib/contracts/modelTasks';
import { generationAttemptResult } from '$lib/server/engine/generationAccounting';
import { resolveServiceGeneration } from '$lib/server/engine/llmSettings';
import type { TimingRecorder } from '$lib/server/performance/timing';
import { countTokens } from '$lib/utils/tokens';
import { DURABLE_STATE_SIGNAL_PATTERN, GAMEPLAY_SIGNAL_PATTERN } from './classifierExtraction';
import { buildTurnDebugSnapshot } from './debugSnapshot';
import { isJevModel, verifyJevTurnMemory } from './jev';
import { createNarratorChangesStream, NARRATOR_CHANGES_CONTINUATION_INSTRUCTION, splitNarratorChanges, type NarratorChanges } from './narratorChanges';
import { promptRequestSummary, requestSourceSpansFromMappings } from './promptReceipt';
import { generateServerTextWithMetrics, getProviderCapabilities } from './provider';
import { renderSituationalRulesBlock } from './situationalRules';
import { assertAuthoredContextFresh, type PreparedTurnContext } from './turnContext';
import { resolveTurnCheck, buildResolvedRollNarration, type ProcessTurnOptions, type NarrationSpecialists } from './turnDecisions';
import { generationErrorResult, timingFromResult, hitMaxOutputLimit, logGenerationCall } from './turnDiagnostics';
import { createTurnMemoryStream, parseTurnMemoryEnvelope, type TurnMemoryEnvelope } from './turnMemoryEnvelope';
import { NARRATOR_CACHE_TTL, narrationGenerationOptions, narrationContextBudget, truncateTailToTokenBudget, applyPromptContextBudget } from './turnPromptCache';
import { hashText, type GenerationTiming } from './turnValues';

type SourceSpans = NonNullable<Parameters<typeof promptRequestSummary>[5]>;
interface NarrationInput {
	prepared: PreparedTurnContext;
	request: PreparedTurnContext['request'];
	options: Pick<ProcessTurnOptions, 'generateNarration' | 'onNarrationChunk' | 'signal'>;
	specialists: Pick<NarrationSpecialists, 'situationalRules' | 'gmToolObservations' | 'actionCheckUnavailable'>;
	settledPlayerCheck: SettledPlayerCheck | null;
	assistantEntryId: string;
	narrativeSystemDynamic: string;
	effectiveNarrativePrompt: string;
	narrativeDebugPrompt: string;
	gmObservationText: string;
	inlineTurnMemoryEnabled: boolean;
	narratorChangesAsked: boolean;
	gmLed: boolean;
	narrationToolTokens: number;
	requiredDueRecords: PreparedTurnContext['narrativeContextRecords'];
	stableSourceSpans: SourceSpans;
	requestSourceSpans: SourceSpans;
	contextAfterDialogue: boolean;
	warnings: string[];
	generationTimings: GenerationTiming[];
	recorder: TimingRecorder;
}

interface NarrationOutcome {
	narration: string;
	secretWireHash: string | undefined;
	rollContinued: boolean;
	narratorChanges: NarratorChanges | null;
	inlineMemoryEnvelope: TurnMemoryEnvelope | null;
	inlineMemoryAccepted: boolean;
	inlineMemoryError: string | null;
}

/** Generate the passage and account for both requests. The caller owns cancellation before save. */
export async function narrateTurn(input: NarrationInput): Promise<NarrationOutcome> {
	const { prepared, request, options, specialists, settledPlayerCheck, assistantEntryId, narrativeSystemDynamic,
		effectiveNarrativePrompt, narrativeDebugPrompt, gmObservationText, inlineTurnMemoryEnabled,
		narratorChangesAsked, gmLed, narrationToolTokens, requiredDueRecords, stableSourceSpans,
		requestSourceSpans, contextAfterDialogue, warnings, generationTimings, recorder } = input;
	const { oocMode, playerEntryId, retrieved, wikiContext, prompt, narrativeProfile, narrativeGeneration,
		narrativeSystem, narrativeSystemCacheBoundary, narrativeSystemCacheBoundaries, narrativeContextSource,
		narrativeContextRecords, narrativePromptCacheKey, promptSectionTrace, contextCounts, engineCacheDebug,
		contextReceipt, ctxWithTimeline } = prepared;
	const { gmToolObservations } = specialists;
	const stripCheckCards = settledPlayerCheck?.source === 'routine';
	const suppressCheckRequests = Boolean(settledPlayerCheck || (gmLed && specialists.actionCheckUnavailable));
	const narrativeDebugBase = {
		kind: 'narration' as const,
		playerText: request.playerText,
		system: narrativeSystem,
		messages: prompt.messages,
		prompt: gmObservationText ? `${narrativeDebugPrompt}\n\n${gmObservationText}` : narrativeDebugPrompt,
		promptSectionTrace,
		retrievedMemory: retrieved,
		wikiContext,
		contextCounts,
		engineCache: engineCacheDebug,
	};

	let narration = '';
	let secretWireHash: string | undefined;
	// The passage was continued after a check: an update the GameMaster recorded before the roll covers half the turn.
	let rollContinued = false;
	let inlineMemoryEnvelope: TurnMemoryEnvelope | null = null;
	let inlineMemoryAccepted = false;
	let inlineMemoryError: string | null = null;
	let narratorChanges: NarratorChanges | null = null;
	let narrationOperation = 'turn.narration';
	const narrativeOutputLimit = ['anthropic', 'anthropic-proxy'].includes(narrativeProfile.providerType)
		? narrativeGeneration.maxTokens : undefined;
	try {
		await assertAuthoredContextFresh(prepared);
		const checkStream = suppressCheckRequests && options.onNarrationChunk ? createSettledCheckStream(options.onNarrationChunk, stripCheckCards) : null;
		const visibleStream = options.onNarrationChunk
			? createNarratorChangesStream(checkStream ? chunk => checkStream.push(chunk) : options.onNarrationChunk) : null;
		const memoryStream = visibleStream ? createTurnMemoryStream(chunk => visibleStream.push(chunk)) : null;
		const result = await (options.generateNarration ?? generateServerTextWithMetrics)({
			...narrationGenerationOptions(prepared, { systemDynamic: narrativeSystemDynamic, prompt: effectiveNarrativePrompt }),
			onAttempt: attempt => logGenerationCall({ storyId: request.storyId, clientTurnId: request.clientTurnId, serviceId: 'narrative',
				operation: 'turn.narration', profile: narrativeProfile, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined }),
			onTextDelta: memoryStream ? chunk => memoryStream.push(chunk) : options.onNarrationChunk,
			signal: options.signal,
		});
		if (memoryStream) await memoryStream.finish();
		if (visibleStream) await visibleStream.finish();
		if (checkStream) await checkStream.finish();
		secretWireHash = result.secretNoteHash;
		const memoryOutput = parseTurnMemoryEnvelope(result.text);
		const declaredChanges = splitNarratorChanges(memoryOutput.error === 'missing_footer' ? result.text : memoryOutput.narration);
		narration = suppressCheckRequests ? stripSettledCheckRequests(declaredChanges.narration, stripCheckCards).trim() : declaredChanges.narration;
		if (narratorChangesAsked) narratorChanges = { status: declaredChanges.status, changes: declaredChanges.changes };
		inlineMemoryEnvelope = inlineTurnMemoryEnabled ? memoryOutput.envelope : null;
		inlineMemoryError = inlineTurnMemoryEnabled ? memoryOutput.error : null;
		if (inlineMemoryEnvelope) {
			if (inlineMemoryEnvelope.changes.length === 0) {
				// The GM footer carries no gameplay effects, so a possible consequence goes to the Classifier.
				inlineMemoryAccepted = !DURABLE_STATE_SIGNAL_PATTERN.test(`${request.playerText}\n${narration}`)
					&& !GAMEPLAY_SIGNAL_PATTERN.test(`${request.playerText}\n${narration}`);
				if (!inlineMemoryAccepted) inlineMemoryError = 'possible_durable_change_missing_from_footer';
			}
			else {
				try {
					const decisionService = await resolveServiceGeneration('actorDecision');
					if (decisionService.setting?.enabled && decisionService.profile && isJevModel(decisionService.generation.model)) {
						inlineMemoryAccepted = await verifyJevTurnMemory({
							profile: decisionService.profile, model: decisionService.generation.model!, narration,
							storyId: request.storyId, operation: 'turn.memory_inline.jev_verify',
							envelope: inlineMemoryEnvelope, sourceIds: [playerEntryId, assistantEntryId], signal: options.signal,
						});
					}
				} catch (error) {
					inlineMemoryError = error instanceof Error ? error.message : String(error);
				}
			}
		}
		const maxOutputLimitHit = hitMaxOutputLimit(result, narrativeOutputLimit);
		if (maxOutputLimitHit) {
			warnings.push('The provider ended narration at its output limit. The complete returned text was retained; the story may need continuation.');
		}
		generationTimings.push(timingFromResult('turn.narration', 'narrative', result, 'success'));
		recorder.record('turn.llm.narration', result.durationMs, {
			serviceId: 'narrative',
			model: result.model,
			status: 'success',
			finishReason: result.finishReason ?? null,
			promptChars: result.promptChars,
			responseChars: result.responseChars,
			timeToFirstTokenMs: result.timeToFirstTokenMs ?? null,
			requestTokens: result.usage.requestTokens,
			responseTokens: result.usage.responseTokens,
			totalTokens: result.usage.totalTokens,
			cachedInputTokens: result.usage.cachedInputTokens,
			cacheWriteTokens: result.usage.cacheWriteTokens,
			reasoningTokens: result.usage.reasoningTokens,
			maxOutputTokens: narrativeOutputLimit ?? null,
			maxOutputLimitHit,
			retryCount: result.retryCount ?? 0,
		});
		try {
			await logGenerationCall({
				storyId: request.storyId,
				clientTurnId: request.clientTurnId,
				serviceId: 'narrative',
				operation: 'turn.narration',
				profile: narrativeProfile,
				result,
				status: 'success',
				metadata: {
					wikiContextPageCount: wikiContext?.pageCount ?? 0,
					wikiContextSeedCount: wikiContext?.seedCount ?? 0,
					retrievedMemoryIds: retrieved.nodes.map((node) => node.id),
					promptCacheKeyHash: hashText(narrativePromptCacheKey),
					gmToolCallCount: gmToolObservations.length,
					gmToolCommands: gmToolObservations.map((observation) => observation.command),
					finishReason: result.finishReason ?? null,
					maxOutputLimitHit,
					cachedInputTokens: result.usage.cachedInputTokens,
					cacheWriteTokens: result.usage.cacheWriteTokens,
					reasoningTokens: result.usage.reasoningTokens,
					debugSnapshot: buildTurnDebugSnapshot({
						...narrativeDebugBase,
						output: narration,
					}),
				},
			});
		} catch (logError) {
			warnings.push(`Narration logging was unavailable; narration will still be saved: ${logError instanceof Error ? logError.message : String(logError)}`);
		}

		// Legacy inline requests belong only to turns without upstream check authority.
		const roll = oocMode || suppressCheckRequests ? null : await resolveTurnCheck(narration, { ctx: ctxWithTimeline, playerText: request.playerText, storyId: request.storyId, signal: options.signal,
			...(gmLed ? { resolveService: async () => null } : {}) });
		if (roll) await continueRoll(roll);
	} catch (error) {
		const failedResult = generationErrorResult(error);
		if (failedResult) {
			generationTimings.push(timingFromResult(narrationOperation, 'narrative', failedResult, 'error'));
			recorder.record('turn.llm.narration', failedResult.durationMs, {
				serviceId: 'narrative',
				model: failedResult.model,
				status: 'error',
				promptChars: failedResult.promptChars,
				responseChars: failedResult.responseChars ?? null,
				requestTokens: failedResult.usage?.requestTokens ?? null,
				responseTokens: failedResult.usage?.responseTokens ?? null,
				totalTokens: failedResult.usage?.totalTokens ?? null,
				maxOutputTokens: narrativeOutputLimit ?? null,
				retryCount: failedResult.retryCount ?? 0,
				statusCode: failedResult.statusCode ?? null,
			});
			await logGenerationCall({
				storyId: request.storyId,
				clientTurnId: request.clientTurnId,
				serviceId: 'narrative',
				operation: narrationOperation,
				profile: narrativeProfile,
				result: failedResult,
				status: 'error',
				error,
				metadata: {
					statusCode: failedResult.statusCode ?? null,
					retrievedMemoryIds: retrieved.nodes.map((node) => node.id),
					debugSnapshot: buildTurnDebugSnapshot(narrativeDebugBase),
				},
			});
		}
		throw error;
	}
	return { narration, secretWireHash, rollContinued, narratorChanges, inlineMemoryEnvelope, inlineMemoryAccepted, inlineMemoryError };

	async function continueRoll(roll: NonNullable<Awaited<ReturnType<typeof resolveTurnCheck>>>) {
		rollContinued = true;
		inlineMemoryAccepted = false;
		inlineMemoryError = 'roll_continuation_requires_final_source';
		narrationOperation = 'turn.narration.roll_continuation';
		narration = buildResolvedRollNarration(roll);
		const continuationMessages = [...prompt.messages, { role: 'assistant' as const,
			content: truncateTailToTokenBudget(roll.preText, Math.min(2_000, Math.floor(getProviderCapabilities(narrativeProfile, narrativeGeneration.model).maxContextTokens / 6))) }];
		// The rules for this moment still apply to the prose after the roll.
		const continuationPrompt = [`${roll.rollSummary}\n\nContinue immediately after the result. Do not repeat the turn header or include another check or roll marker.`,
			renderSituationalRulesBlock(specialists.situationalRules),
			narratorChangesAsked ? NARRATOR_CHANGES_CONTINUATION_INSTRUCTION : ''].filter(Boolean).join('\n\n');
		const continuationCapacity = getProviderCapabilities(narrativeProfile, narrativeGeneration.model).maxContextTokens;
		const continuationFixed = countTokens([narrativeSystem, ...continuationMessages.map(message => message.content), continuationPrompt].join('\n\n'));
		const continuationBudget = narrationContextBudget({ capacityTokens: continuationCapacity, maxTokens: narrativeGeneration.maxTokens,
			fixedTokens: continuationFixed, toolTokens: narrationToolTokens });
		if (continuationBudget === 0) throw new Error('Roll continuation has no remaining context capacity for required scene evidence.');
		const continuationRebudget = countTokens(narrativeSystemDynamic) > continuationBudget
			? applyPromptContextBudget(narrativeContextSource, continuationBudget, undefined,
				narrativeContextRecords.filter(record => ['timelineEvents', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)),
				[...narrativeContextRecords.filter(record => ['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind)), ...requiredDueRecords]) : null;
		if (continuationRebudget) {
			contextReceipt.truncated ||= continuationRebudget.truncated;
			const omitted = narrativeContextRecords.filter(record => (['playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs', 'contentPinned', 'contentPartial'].includes(record.kind) || requiredDueRecords.includes(record))
				&& !continuationRebudget.mappings.some(mapping => mapping.sourceStart <= record.start && mapping.sourceEnd >= record.end));
			if (omitted.length) throw new Error(`Roll continuation cannot fit required scene evidence: ${omitted.map(record => `${record.kind}:${record.id}`).join(', ')}`);
		}
		const continuationDynamic = continuationRebudget?.value ?? narrativeSystemDynamic;
		const continuationSourceSpans = continuationRebudget
			? [...stableSourceSpans, ...requestSourceSpansFromMappings(narrativeContextRecords.filter(record =>
				['contentPinned', 'contentPartial', 'playerCorrections', 'requiredPlayer', 'requiredScene', 'requiredActors', 'requiredBeliefs'].includes(record.kind)), continuationRebudget.mappings)]
			: requestSourceSpans;
		contextReceipt.selection?.requests?.push(promptRequestSummary('roll_continuation', narrativeSystem, continuationDynamic, continuationMessages, continuationPrompt, continuationSourceSpans, contextAfterDialogue));
		try {
			await assertAuthoredContextFresh(prepared);
			const continuationStream = options.onNarrationChunk
				? createNarratorChangesStream(options.onNarrationChunk) : null;
			// Keep the system cache boundaries and TTL, but not the initial request's cache key or attempt callback.
			const continuation = await (options.generateNarration ?? generateServerTextWithMetrics)({
				profile: narrativeProfile,
				model: narrativeGeneration.model,
				temperature: narrativeGeneration.temperature,
				maxTokens: narrativeGeneration.maxTokens,
				providerOutputLimit: true,
				reasoningEffort: narrativeGeneration.reasoningEffort,
				...serviceTierOption(narrativeGeneration),
				system: narrativeSystem,
				systemCacheBoundary: narrativeSystemCacheBoundary ?? undefined,
				systemCacheBoundaries: narrativeSystemCacheBoundaries,
				...(prepared.narrativeSystemHistory ? { systemHistory: prepared.narrativeSystemHistory } : {}),
				systemDynamic: continuationDynamic,
				contextAfterDialogue,
				cacheTtl: NARRATOR_CACHE_TTL,
				messages: continuationMessages,
				prompt: continuationPrompt,
				onTextDelta: continuationStream ? chunk => continuationStream.push(chunk) : undefined,
				signal: options.signal,
			});
			if (continuationStream) await continuationStream.finish();
			// The list written before the roll described half a turn; the one after it covers the whole.
			const continuedChanges = splitNarratorChanges(continuation.text);
			if (narratorChangesAsked) narratorChanges = { status: continuedChanges.status, changes: continuedChanges.changes };
			generationTimings.push(timingFromResult(narrationOperation, 'narrative', continuation, 'success'));
			recorder.record('turn.llm.narration_roll_continuation', continuation.durationMs, {
				serviceId: 'narrative',
				model: continuation.model,
				status: 'success',
			});
			narration = buildResolvedRollNarration(roll, continuedChanges.narration);
			try {
				await logGenerationCall({
					storyId: request.storyId,
					clientTurnId: request.clientTurnId,
					serviceId: 'narrative',
					operation: narrationOperation,
					profile: narrativeProfile,
					result: continuation,
					status: 'success',
					metadata: roll.metadata,
				});
			} catch (logError) {
				warnings.push(`Roll continuation logging was unavailable: ${logError instanceof Error ? logError.message : String(logError)}`);
			}
		} catch (continuationError) {
			const failedContinuation = generationErrorResult(continuationError);
			if (failedContinuation) {
				generationTimings.push(timingFromResult(narrationOperation, 'narrative', failedContinuation, 'error'));
				recorder.record('turn.llm.narration_roll_continuation', failedContinuation.durationMs, {
					serviceId: 'narrative',
					model: failedContinuation.model,
					status: 'error',
					statusCode: failedContinuation.statusCode ?? null,
				});
				try {
					await logGenerationCall({
						storyId: request.storyId,
						clientTurnId: request.clientTurnId,
						serviceId: 'narrative',
						operation: narrationOperation,
						profile: narrativeProfile,
						result: failedContinuation,
						status: 'error',
						error: continuationError,
						metadata: { ...roll.metadata, recovered: true },
					});
				} catch (logError) {
					warnings.push(`Roll continuation failure logging was unavailable: ${logError instanceof Error ? logError.message : String(logError)}`);
				}
			}
			warnings.push(`Roll continuation failed; saved the completed pre-roll narration and dice result: ${continuationError instanceof Error ? continuationError.message : String(continuationError)}`);
		}
	}
}
