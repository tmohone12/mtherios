import { createSettledCheckStream, stripSettledCheckRequests, type SettledPlayerCheck } from './actionCheck';
import { generationAttemptResult } from '$lib/server/engine/generationAccounting';
import type { TimingRecorder } from '$lib/server/performance/timing';
import { buildTurnDebugSnapshot } from './debugSnapshot';
import { generateServerTextWithMetrics } from './provider';
import { assertAuthoredContextFresh, type PreparedTurnContext } from './turnContext';
import { type ProcessTurnOptions, type NarrationSpecialists } from './turnDecisions';
import { generationErrorResult, timingFromResult, hitMaxOutputLimit, logGenerationCall } from './turnDiagnostics';
import { narrationGenerationOptions } from './turnPromptCache';
import { hashText, type GenerationTiming } from './turnValues';

interface NarrationInput {
	prepared: PreparedTurnContext;
	request: PreparedTurnContext['request'];
	options: Pick<ProcessTurnOptions, 'generateNarration' | 'onNarrationChunk' | 'signal'>;
	specialists: Pick<NarrationSpecialists, 'gmToolObservations' | 'actionCheckUnavailable'>;
	settledPlayerCheck: SettledPlayerCheck | null;
	narrativeSystemDynamic: string;
	effectiveNarrativePrompt: string;
	narrativeDebugPrompt: string;
	gmObservationText: string;
	gmLed: boolean;
	warnings: string[];
	generationTimings: GenerationTiming[];
	recorder: TimingRecorder;
}

interface NarrationOutcome {
	narration: string;
	secretWireHash: string | undefined;
}

/** Generate one passage. Gameplay must already include every resolved roll. */
export async function narrateTurn(input: NarrationInput): Promise<NarrationOutcome> {
	const { prepared, request, options, specialists, settledPlayerCheck, narrativeSystemDynamic,
		effectiveNarrativePrompt, narrativeDebugPrompt, gmObservationText, gmLed, warnings, generationTimings, recorder } = input;
	const { retrieved, wikiContext, prompt, narrativeProfile, narrativeGeneration, narrativeSystem,
		narrativePromptCacheKey, promptSectionTrace, contextCounts, engineCacheDebug } = prepared;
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
	const narrativeOutputLimit = ['anthropic', 'anthropic-proxy'].includes(narrativeProfile.providerType)
		? narrativeGeneration.maxTokens : undefined;
	try {
		await assertAuthoredContextFresh(prepared);
		const checkStream = suppressCheckRequests && options.onNarrationChunk ? createSettledCheckStream(options.onNarrationChunk, stripCheckCards) : null;
		const result = await (options.generateNarration ?? generateServerTextWithMetrics)({
			...narrationGenerationOptions(prepared, { systemDynamic: narrativeSystemDynamic, prompt: effectiveNarrativePrompt }),
			onAttempt: attempt => logGenerationCall({ storyId: request.storyId, clientTurnId: request.clientTurnId, serviceId: 'narrative',
				operation: 'turn.narration', profile: narrativeProfile, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined }),
			onTextDelta: checkStream ? chunk => checkStream.push(chunk) : options.onNarrationChunk,
			signal: options.signal,
		});
		if (checkStream) await checkStream.finish();
		secretWireHash = result.secretNoteHash;
		narration = (suppressCheckRequests ? stripSettledCheckRequests(result.text, stripCheckCards) : result.text).trim();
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

		// Continuing here would pair a new passage with the pre-roll world update.
		if (gmLed && stripSettledCheckRequests(narration) !== narration) {
			throw new Error('Unresolved check in GameMaster narration. Resolve rolls in the GM run before submitting the final passage and update.');
		}
	} catch (error) {
		const failedResult = generationErrorResult(error);
		if (failedResult) {
			generationTimings.push(timingFromResult('turn.narration', 'narrative', failedResult, 'error'));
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
				operation: 'turn.narration',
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
	return { narration, secretWireHash };
}
