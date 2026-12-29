import { parseWorldTimeLabel } from '$lib/server/events/worldClock';
import { parseNarrationSceneAnchor } from './patchValidator';

/** The header's time as the clock would read it, or null when there is no usable time. */
function headerTime(text: string): string | null {
	const time = parseNarrationSceneAnchor(text)?.currentWorldTime ?? null;
	return time && parseWorldTimeLabel(time).precision !== 'unknown' ? time : null;
}

export function narrationHasSceneHeader(narration: string): boolean {
	return headerTime(narration) !== null;
}
