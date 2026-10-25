import type { AiHelperGenerateCommandResult } from '$lib/contracts/engine';
import type { TurnRequest } from '$lib/contracts/memory';
import { helperGenerateArgsSchema, modelTaskDefinition, serviceTierOption } from '$lib/contracts/modelTasks';
import { anthropicModelRules } from '$lib/services/ai/sdk/claudeModelRules';
import { generateServerTextWithMetrics } from '$lib/server/turn/provider';
import { generationAttemptResult, recordGenerationApiCalls } from './generationAccounting';
import { resolveServiceGeneration } from './llmSettings';

/**
 * ai.helper.generate: player suggestions and story setup assist, the two helpers the browser
 * used to call providers for with keys held on the device. The server resolves the task,
 * refuses it while disabled, and sends exactly one request with the task's own model,
 * parameters, key and saved prompt override; anything model-related from the browser is
 * rejected by the argument schema. Each provider attempt is recorded in api_call_logs.
 */

type ProviderProfile = NonNullable<TurnRequest['providerProfile']>;

export interface HelperGenerationDeps {
	resolve: typeof resolveServiceGeneration;
	generate: typeof generateServerTextWithMetrics;
	record: typeof recordGenerationApiCalls;
}

const HELPER_TIMEOUT_MS = 120_000;

const defaultDeps: HelperGenerationDeps = {
	resolve: resolveServiceGeneration,
	generate: generateServerTextWithMetrics,
	record: recordGenerationApiCalls,
};

/** Provider error bodies can echo the key; neither the browser nor api_call_logs may receive it. */
function scrubKey(text: string, key: string | undefined): string {
	const secret = key?.trim();
	return secret ? text.split(secret).join('***') : text;
}

/**
 * The temperature and output limit the transport actually sends, by the rules of
 * generateServerTextWithMetrics (turn/provider.ts): unset values default to 1 and 4096, and a
 * Claude model that rejects sampling, or thinks adaptively, gets no temperature at all.
 */
export function sentHelperParameters(profile: Pick<ProviderProfile, 'providerType'>, model: string,
	generation: { temperature?: number; maxTokens?: number; reasoningEffort?: string | null }): { temperature: number | null; maxTokens: number } {
	const maxTokens = generation.maxTokens ?? 4096;
	const temperature = generation.temperature ?? 1;
	if (profile.providerType !== 'anthropic' && profile.providerType !== 'anthropic-proxy') return { temperature, maxTokens };
	const effort = generation.reasoningEffort?.trim().toLowerCase();
	const thinking = Boolean(effort) && !['off', 'none'].includes(effort!);
	const rules = anthropicModelRules(model);
	if ((thinking && rules.adaptive) || !rules.sampling) return { temperature: null, maxTokens };
	return { temperature: thinking ? 1 : temperature, maxTokens };
}

export async function runHelperGeneration(raw: unknown, deps: HelperGenerationDeps = defaultDeps): Promise<AiHelperGenerateCommandResult> {
	const args = helperGenerateArgsSchema.parse(raw);
	const label = modelTaskDefinition(args.taskId)?.label ?? args.taskId;
	const resolved = await deps.resolve(args.taskId);
	if (!resolved.provenance?.enabled) throw new Error(`${label} is off in Settings → Models.`);
	const profile = resolved.profile;
	if (!profile) throw new Error(resolved.missingReason ?? `${label} has no model. Choose one in Settings → Models.`);
	const system = (resolved.systemPromptOverride?.trim() || args.system) + (args.instructions ? `\n\n${args.instructions}` : '');
	const { model, temperature, maxTokens, reasoningEffort } = resolved.generation;
	try {
		// One request: the task budget is 1, so no retries and no fallbacks. (A flex request the
		// flex pool refuses is resent once at standard by the transport; the refusal bills nothing.)
		const generated = await deps.generate({
			profile, model, temperature, maxTokens, reasoningEffort, ...serviceTierOption(resolved.generation),
			system, messages: args.messages, prompt: args.prompt, responseFormat: args.responseFormat,
			maxRetries: 0, timeoutMs: HELPER_TIMEOUT_MS,
			onAttempt: attempt => {
				// api_call_logs rows are readable from any browser, so the recorded error is scrubbed too.
				const recorded = attempt.error ? { ...attempt, error: scrubKey(attempt.error, profile.apiKey) } : attempt;
				return deps.record({ storyId: null, serviceId: args.taskId, operation: `helper.${args.taskId}`,
					profile, result: generationAttemptResult(recorded), status: recorded.status, error: recorded.error ?? undefined });
			},
		});
		return {
			text: generated.text,
			model: generated.model,
			providerType: profile.providerType,
			system,
			...sentHelperParameters(profile, generated.model, { temperature, maxTokens, reasoningEffort }),
			durationMs: generated.durationMs,
		};
	} catch (error) {
		// Provider error bodies reach the browser; never let them carry the server key.
		const message = error instanceof Error ? error.message : String(error);
		const scrubbed = scrubKey(message, profile.apiKey);
		if (scrubbed !== message) throw new Error(scrubbed);
		throw error;
	}
}
