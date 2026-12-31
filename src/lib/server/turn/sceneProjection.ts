import { headerPlace, sameScenePlace } from './sceneCast';
import { isNarrativeTimelineEvent } from '$lib/server/events/timeline';
import { isOpenParallelPov, isParallelPovEntry, parallelPovHeading } from '$lib/services/ai/context/parallelPov';
import { povNamesMatch } from './povThread';
import { characterAliases } from '$lib/utils/characterState';
import { asRecord } from '$lib/server/values';
import type { TurnContext } from './context';
import type { SceneFloor } from './sceneFloor';
import { normalizeCharacterCard, renderCharacterPortrayal } from './characterContext';

const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

type PovContext = Pick<TurnContext, 'story' | 'scenePov' | 'entities' | 'recentEntries'>;

/** A retired command also retires the narration that answered it. */
export function isEligibleNarrativeSource(row: TurnContext['recentEntries'][number], retired: ReadonlySet<string>): boolean {
	return !retired.has(row.id) && !(row.parentId && retired.has(row.parentId))
		&& isNarrativeTimelineEvent({ status: 'committed', metadata: row.metadata });
}

/** Canonical identity and location for both modes. A short name competes with
 * every eligible exact match, including a character whose entire name is short. */
export function resolvePovScene({ story, scenePov, entities, recentEntries }: PovContext) {
	let name = scenePov?.character ?? '';
	if (isOpenParallelPov(scenePov)) {
		name = '';
		if (scenePov?.direction?.startsWith('continue the latest parallel POV')) {
			const headings: string[] = [];
			for (const row of [...recentEntries].reverse()) {
				if (row.type !== 'narration' || !isParallelPovEntry(row)) continue;
				const heading = parallelPovHeading(row.content);
				if (heading) headings.push(heading);
				const prior = asRecord(row.metadata?.parallelPov);
				if (typeof prior.character !== 'string') break;
				if (!isOpenParallelPov({ character: prior.character })) {
					// A heading can veto a stale identity but never grant actor access.
					const named = prior.character;
					if (headings.every(label => povNamesMatch(label, named) && povNamesMatch(label, headings[0]))) name = named;
					break;
				}
				if (typeof prior.direction !== 'string' || !prior.direction.startsWith('continue the latest parallel POV')) break;
			}
		}
	}
	const wanted = normalize(name);
	if (!wanted) return {};
	const eligible = entities.filter(row => row.status === 'active' && row.visibility !== 'secret'
		&& (!row.storyId || row.storyId === story.id) && !asRecord(row.metadata).mergedInto);
	const actors = eligible.filter(row => {
		if (row.type !== 'character') return false;
		const [first, second] = normalize(row.name).split(' ');
		return (second && first === wanted) || [row.id, row.name, ...characterAliases(row)].some(label => normalize(label) === wanted);
	});
	if (actors.length !== 1) return {};
	const actor = actors[0];
	const state = asRecord(actor.state);
	const reference = [state.currentLocationId, state.currentLocation, state.current_location]
		.find((value): value is string => typeof value === 'string' && !!value.trim());
	const locations = reference ? eligible.filter(row => row.type === 'location'
		&& (row.id === reference.trim() || normalize(row.name) === normalize(reference))) : [];
	return { actor, location: locations.length === 1 ? locations[0] : undefined };
}

export function projectPovScene(ctx: TurnContext, previous: TurnContext['recentEntries'][number] | undefined) {
	// Hand-built prompt contexts may be unresolved; a loaded null is a decision, not a retry.
	const { actor, location } = ctx.sceneActorId === undefined ? resolvePovScene(ctx) : {
		actor: ctx.entities.find(row => row.id === ctx.sceneActorId),
		location: ctx.sceneActorId ? ctx.entities.find(row => row.id === ctx.sceneLocationId) : undefined,
	};
	const legacyHeader = previous && /^\s*\[([^\]\r\n]+)\]/.exec(previous.content)?.[1];
	const priorPlace = previous && (headerPlace(previous.content) || legacyHeader?.split('|')[1]?.trim() || legacyHeader);
	const compatible = actor && previous && (!location || (priorPlace && sameScenePlace(priorPlace, location.name)));
	return { actor, location, entries: compatible && previous ? [previous] : [] };
}

/** A decided floor can select an actor outside the narrator's original card slots. */
export function projectFloorPortrayals(floor: SceneFloor | null,
	entities: TurnContext['entities'], carded: ReadonlySet<string>): Array<{ id: string; text: string }> {
	if (floor?.mode !== 'on' || floor.status !== 'decided') return [];
	const ids = new Set([floor.addresseeId, ...floor.actors.filter(actor => actor.role === 'answer' || actor.role === 'speak').map(actor => actor.id)]);
	return [...ids].flatMap(id => {
		if (!id || carded.has(id)) return [];
		const entity = entities.find(row => row.id === id);
		if (!entity || entity.type !== 'character' || entity.visibility === 'secret'
			|| ['deleted', 'inactive', 'archived', 'dead', 'deceased'].includes(entity.status)) return [];
		const metadata = asRecord(entity.metadata);
		const source = { ...asRecord(metadata.originalState), ...metadata };
		if (source.mergedInto || source.visibility === 'secret') return [];
		const text = renderCharacterPortrayal(normalizeCharacterCard({ entity }));
		return text ? [{ id, text }] : [];
	});
}
