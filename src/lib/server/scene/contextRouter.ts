import { sceneEvidenceExcerpt } from '$lib/utils/sceneEvidence';
import { currentSceneRun, detectSceneCast } from '../turn/sceneCast';
import type { TurnContext } from '../turn/context';
import type { Entity, SceneFocus } from './selection';

export interface RouteInput {
	action: string;
	narration: string;
	actors: Array<{ id: string; name: string }>;
}

// Derive membership from committed public narration, so rewinds don't leave a parallel roster behind.
export function sceneCandidates(focus: SceneFocus, action: string, people: Entity[], locations: Entity[],
	history: TurnContext['recentEntries']): RouteInput | undefined {
	if (focus.explicitAddress || focus.cutaway || focus.disengaged || focus.ambiguous || focus.tentative.length || focus.addressed.length
		|| focus.unresolvedAudience || focus.mentioned?.length || !/\b(her|him|them|both|everyone|they|she|he|my (?:dragon|horse|mount|sister|brother|father|mother|wife|husband|companion|guard|captain)|the (?:captain|guard|rider|woman|man|dragon|horse|mount))\b/i.test(action)) return;
	const run = currentSceneRun(history, 3);
	if (!run.narrations.length) return;
	const locationNames = new Map(locations.map(row=>[row.id,row.name]));
	const characters = people.filter(row=>row.id!==focus.playerId);
	const cast = detectSceneCast({characters,locationNames,scenePlace:run.place || locationNames.get(focus.locationId ?? '') || '',
		sceneTexts:run.narrations.map(row=>row.content),sceneStartedAt:run.startedAt});
	const actors = characters.filter(row=>cast.named.has(row.id) && row.state.present !== false && row.state.isPresent !== false
		&& (!focus.locationId || !row.state.currentLocationId || row.state.currentLocationId === focus.locationId))
		.map(({id,name})=>({id,name}));
	if (actors.length) return {action,actors,narration:sceneEvidenceExcerpt(run.narrations[0].content,2400)};
}
