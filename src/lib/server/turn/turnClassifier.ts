import { serviceTierOption } from '$lib/contracts/modelTasks';
import { generationAttemptResult } from '$lib/server/engine/generationAccounting';
import type { DueEventCandidate } from '$lib/server/events/dueEventFeedback';
import type { TimingRecorder } from '$lib/server/performance/timing';
import { buildStateExtractionResponseSchema, DEFAULT_STATE_EXTRACTION_SYSTEM, classifierRepairRequest,
	parseStateExtractionResult, parseRepairedStateExtraction, type ParsedStateExtraction } from './classifierExtraction';
import { extractionInputs } from './extractionInputs';
import { buildTurnDebugSnapshot } from './debugSnapshot';
import { buildStateExtractionPrompt } from './promptPacket';
import type { ClassifierPrior } from '../scene/classifier';
import { generateServerTextWithMetrics, type ServerGenerationResult } from './provider';
import type { PreparedTurnContext } from './turnContext';
import { generationErrorResult, timingFromResult, logGenerationCall } from './turnDiagnostics';
import type { GenerationTiming, ProviderProfile, ResolvedGenerationService } from './turnValues';

interface ImmediateClassifierInput {
	scenePrior?: ClassifierPrior;
	request: Pick<PreparedTurnContext['request'], 'storyId' | 'clientTurnId' | 'playerText'>;
	narration: string;
	campaignMetadata: PreparedTurnContext['ctxWithTimeline']['story']['metadata'];
	dueEventCandidates: DueEventCandidate[];
	narratorChanges?: string[];
	profile: ProviderProfile;
	generation: ResolvedGenerationService['generation'] & { temperature: number; maxTokens: number };
	systemPromptOverride?: string | null;
	logMetadata: {
		configuredServiceId: 'classifier'; effectiveServiceId: string | null; legacyNarrativeFallback: false;
		maxOutputTokens: number; responseFormat: 'json_schema' | 'json_object' | 'unavailable'; responseSchemaName: 'mtherios_state_patch';
	};
	signal?: AbortSignal;
	recorder: TimingRecorder;
	generationTimings: GenerationTiming[];
	warnings: string[];
}

export interface ClassifierExtractionLedger {
	result: ServerGenerationResult;
	operation: 'turn.state_extraction' | 'turn.state_extraction.repair';
	system: string;
	prompt: string;
}

type Outcome = { status: 'succeeded'; parsed: ParsedStateExtraction; ledger: ClassifierExtractionLedger }
	| { status: 'failed'; error: string };

/** Only immediate extraction. The deferred worker owns its own retries and source checks. */
export async function runImmediateClassifierExtraction(input: ImmediateClassifierInput): Promise<Outcome> {
	const { request, narration, scenePrior, dueEventCandidates, narratorChanges, profile, generation,
		logMetadata, recorder, generationTimings, warnings } = input;
	const { storyId, clientTurnId, playerText } = request;
	// Preparation errors must reach the caller's post-commit recovery, not the provider failure path.
	const responseSchema = buildStateExtractionResponseSchema(Boolean(scenePrior));
	const campaignMetadata = scenePrior?.campaignMetadata ?? input.campaignMetadata;
	const { characters, agreements, locations, factions, items } = await extractionInputs(storyId, playerText, narration, scenePrior);
	let system = input.systemPromptOverride?.trim() || DEFAULT_STATE_EXTRACTION_SYSTEM;
	let prompt = buildStateExtractionPrompt(playerText, narration, responseSchema.schema, characters, agreements,
		locations, factions, campaignMetadata, dueEventCandidates, items, narratorChanges, scenePrior);
	let operation: ClassifierExtractionLedger['operation'] = 'turn.state_extraction';
	let result: ServerGenerationResult | null = null;
	const identity = { storyId, clientTurnId, serviceId: 'classifier' as const, profile };
	const onAttempt: NonNullable<Parameters<typeof generateServerTextWithMetrics>[0]['onAttempt']> = attempt =>
		logGenerationCall({ ...identity, operation, result: generationAttemptResult(attempt), status: attempt.status, error: attempt.error ?? undefined });
	const limits = { maxOutputTokens: generation.maxTokens, responseFormat: logMetadata.responseFormat, responseSchemaName: 'mtherios_state_patch' };
	try {
		let answer = await generateServerTextWithMetrics({
			profile, onAttempt, model: generation.model, temperature: generation.temperature,
			maxTokens: generation.maxTokens, reasoningEffort: generation.reasoningEffort ?? 'off',
			...serviceTierOption(generation), system, prompt, responseSchema, signal: input.signal,
		});
		result = answer;
		generationTimings.push(timingFromResult('turn.state_extraction', 'classifier', answer, 'success'));
		recorder.record('turn.llm.state_extraction', answer.durationMs, {
			serviceId: 'classifier', model: answer.model, status: 'success', promptChars: answer.promptChars,
			responseChars: answer.responseChars, requestTokens: answer.usage.requestTokens,
			responseTokens: answer.usage.responseTokens, totalTokens: answer.usage.totalTokens,
			...limits, retryCount: answer.retryCount ?? 0,
		});
		let parsed: ParsedStateExtraction;
		try {
			parsed = recorder.timeSync('turn.validation.parse_update', {}, () => parseStateExtractionResult(answer.text,scenePrior ? {dueEventCandidates,narration}:undefined));
		} catch (validationError) {
			await logGenerationCall({ ...identity, operation, result: answer, status: 'error', error: validationError,
				metadata: { ...logMetadata, parseOutcome: 'error', applyOutcome: 'not_started', repairPlanned: true,
					debugSnapshot: buildTurnDebugSnapshot({ kind: 'state_extraction', playerText, system, prompt, output: answer.text }) } });
			result = null;
			operation = 'turn.state_extraction.repair';
			const repair = classifierRepairRequest(system, generation, answer, validationError, {
				dueEventCandidates, campaignMetadata, characters, agreements, locations, factions, items,
				narratorChanges, playerText, narration, scenePrior,
			});
			const initialExtractionText = answer.text;
			answer = await generateServerTextWithMetrics({
				profile, onAttempt, model: generation.model, ...repair, ...serviceTierOption(generation), responseSchema, signal: input.signal,
			});
			// Keep the prior snapshot until the repair actually returns.
			result = answer;
			prompt = repair.prompt;
			system = repair.system;
			generationTimings.push(timingFromResult('turn.state_extraction.repair', 'classifier', answer, 'success'));
			recorder.record('turn.llm.state_extraction.repair', answer.durationMs, {
				serviceId: 'classifier', model: answer.model, status: 'success', promptChars: answer.promptChars,
				responseChars: answer.responseChars, requestTokens: answer.usage.requestTokens,
				responseTokens: answer.usage.responseTokens, totalTokens: answer.usage.totalTokens, retryCount: answer.retryCount ?? 0,
			});
			parsed = recorder.timeSync('turn.validation.parse_repaired_update', {}, () => scenePrior
				? parseStateExtractionResult(answer.text,{dueEventCandidates,narration})
				: parseRepairedStateExtraction(answer.text, initialExtractionText));
			warnings.push('State extraction recovered with one compact repair pass.');
		}
		return { status: 'succeeded', parsed, ledger: { result: answer, operation, system, prompt } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failed = generationErrorResult(error);
		const loggedResult = result ?? failed;
		if (failed && !result) {
			generationTimings.push(timingFromResult('turn.state_extraction', 'classifier', failed, 'error'));
			recorder.record('turn.llm.state_extraction', failed.durationMs, {
				serviceId: 'classifier', model: failed.model, status: 'error', promptChars: failed.promptChars,
				responseChars: failed.responseChars ?? null, requestTokens: failed.usage?.requestTokens ?? null,
				responseTokens: failed.usage?.responseTokens ?? null, totalTokens: failed.usage?.totalTokens ?? null,
				...limits, retryCount: failed.retryCount ?? 0, statusCode: failed.statusCode ?? null,
			});
		}
		if (loggedResult) {
			await logGenerationCall({ ...identity, operation, result: loggedResult, status: 'error', error,
				metadata: { ...logMetadata, parseOutcome: result ? 'error' : 'not_started', applyOutcome: 'not_started',
					finishReason: result?.finishReason ?? null, reasoningTokens: result?.usage.reasoningTokens ?? null,
					statusCode: failed?.statusCode ?? null,
					debugSnapshot: buildTurnDebugSnapshot({ kind: 'state_extraction', playerText, system, prompt, output: result?.text }),
				},
			});
		}
		warnings.push(`State extraction failed: ${message}`);
		return { status: 'failed', error: message };
	}
}
