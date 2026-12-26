import { executeLegacyEngineCommand } from './routeCompatibility';
import { asRecord } from '$lib/server/values';

export function wikiCommandStoryId(input: unknown): string {
	const record = asRecord(input);
	const storyId = typeof record.storyId === 'string' ? record.storyId.trim() : '';
	return storyId || '__wiki__';
}

export async function executeWikiRouteCommand(command: string, input: unknown): Promise<unknown> {
	const args = asRecord(input);
	return await executeLegacyEngineCommand({
		storyId: wikiCommandStoryId(args),
		command,
		args,
	});
}
