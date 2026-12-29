import { sql } from 'drizzle-orm';
import { modelTaskDefinition } from '$lib/contracts/modelTasks';
import { getDb } from '$lib/server/db/client';
import { resolveServiceGeneration } from './llmSettings';

type ResolvedService = Awaited<ReturnType<typeof resolveServiceGeneration>>;
/** A task resolved onto the GameMaster's profile and model. */
export type GmLedTaskGeneration = ResolvedService & { profile: NonNullable<ResolvedService['profile']> };

/** Old saved switches do not change the pipeline. Do not resolve a missing story. */
export async function storyIsGmLed(storyId: string): Promise<boolean> {
	const [row] = await getDb().execute(sql`select 1 from stories s join shelves p on p.id = s.shelf_id where s.id = ${storyId}`);
	return Boolean(row);
}

/**
 * In a GM-led story the GameMaster's model keeps the story's books as well as running its turns: it writes
 * the chapters, arcs and sagas and does the chapter's character refresh. This returns the task resolved onto
 * the GameMaster's profile, model and reasoning effort; the task keeps its own temperature, and the larger
 * of the two output allowances (a model that reasons spends part of it on reasoning).
 *
 * Null when the story is not GM-led, the task is switched off, or the GameMaster has no usable profile. The
 * task's own configured model stays the caller's backup, so a GameMaster outage does not stop history. A
 * settings read that fails returns null too: the task's own model then writes, as it did before GM-led turns.
 */
export async function gmLedTaskGeneration(storyId: string, taskId: string): Promise<GmLedTaskGeneration | null> {
	try {
		if (!await storyIsGmLed(storyId)) return null;
		const [task, gameMaster] = await Promise.all([resolveServiceGeneration(taskId), resolveServiceGeneration('narrative')]);
		if (!gameMaster.profile || task.provenance?.enabled === false) return null;
		const defaults = modelTaskDefinition(taskId)?.parameterDefaults ?? {};
		const maxTokens = Math.max(defaults.maxTokens ?? 0, gameMaster.generation.maxTokens ?? 0);
		return {
			...task, profile: gameMaster.profile, missingReason: null, fallbacks: [],
			generation: { ...gameMaster.generation, temperature: defaults.temperature ?? 0.3, ...(maxTokens ? { maxTokens } : {}) },
		};
	} catch (error) {
		console.warn(`[gm-led] could not read whether ${storyId} is GM-led; ${taskId} keeps its own model:`, error);
		return null;
	}
}
