import { postEngineCommand } from '$lib/services/backendMemory';
import { saltLanternBundle } from './saltLantern';

/** Adds the sample story and returns its id. Reading it does not need a narrator. */
export async function openSampleStory(): Promise<string> {
	const result = await postEngineCommand('__app__', 'database.importWorldBundle', {
		bundle: saltLanternBundle,
		options: { preserveIds: false, replaceExisting: false, syncWiki: false },
	}) as { storyId: string; projectId: string };
	// Build the readable pages only. A full import sync can start paid background work.
	void postEngineCommand(result.storyId, 'wiki.storyVault.materialize', { clean: false, index: false }).catch(() => {});
	return result.storyId;
}
