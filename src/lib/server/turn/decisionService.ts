import { resolveServiceGeneration } from '$lib/server/engine/llmSettings';
import { isJevModel } from './jev';
import type { ServerGenerationOptions } from './provider';

export interface DecisionService { profile: ServerGenerationOptions['profile']; model: string }

/** The Decisions role, when it is on and set to a supported decision model. */
export async function resolveDecisionService(): Promise<DecisionService | null> {
	const service = await resolveServiceGeneration('actorDecision');
	const model = service.generation.model;
	return service.setting?.enabled && service.profile && model && isJevModel(model) ? { profile: service.profile, model } : null;
}
