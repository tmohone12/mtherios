import { readCampaignState } from '$lib/contracts/campaignState';
import { readCampaignMeters, readCharacterConditions, readCharacterSheet, readItemHolding } from '$lib/contracts/gameplayEffects';
import { readNpcAgency } from '$lib/contracts/npcAgency';
import { characterAliases } from '$lib/utils/characterState';
import { normalizeCharacterCard } from '../turn/characterContext';
import { exactMentions, normalize, overlaps, relevantTerms, topicsFor, visibleEntity, visibleSource, type Entity, type SceneFocus, type SceneRegistry } from './selection';
import type { DueEventCandidate } from '../events/dueEventFeedback';

export type FrozenRegistry = SceneRegistry & { focus: SceneFocus; campaignMetadata: unknown; due?:DueEventCandidate[] };
export type ClassifierPrior = ReturnType<typeof selectClassifierPrior>;
const compact = (value: unknown) => typeof value === 'string' ? value.trim().slice(0,220) || undefined : undefined;

function priorActor(row: Entity, topics: string[], focus: SceneFocus, includeState: boolean) {
	const {state, metadata, name, id, status} = row;
	const identity = {aliases:characterAliases(row).slice(0,12), isProtagonist:id===focus.playerId};
	if (!includeState) return {id,name,status,state:{...identity, conditions:undefined,playerSheet:undefined,knownFacts:undefined}};
	const card = normalizeCharacterCard({entity:row});
	const sheet = readCharacterSheet(state, metadata);
	const known = [...new Set([...card.knowledge.knownFacts, ...card.knowledge.memories.filter(m => m.kind === 'knows').map(m => m.text)])]
		.reverse().filter(text => overlaps(text, topics)).slice(0,4).map(text => text.slice(0,360));
	return { id, name, status, state:{
		...identity,
		present: state.present ?? state.isPresent, currentLocation: compact(state.currentLocation ?? state.currentLocationId),
		currentAction: compact(state.currentAction), presentation: compact(card.identity.presentation),
		...readNpcAgency(state,metadata),
		...(known.length ? {knownFacts: known} : {}),
		conditions:readCharacterConditions(state).map(({id,name,severity}) => ({id,name,severity})),
		...(sheet ? {playerSheet:{hitPoints:sheet.hitPoints, resources:sheet.resources}} : {}),
	} };
}

/** Select after the last continuation, but only against rows captured before generation.
 * Neither the model's notes nor its proposed changes can select or populate prior facts. */
export function selectClassifierPrior(registry: FrozenRegistry, playerText: string, narration: string) {
	const {focus} = registry;
	const visible = registry.entities.filter(e => visibleEntity(e,focus.storyId,focus.revision,focus));
	const people = visible.filter(row => row.type === 'character');
	const text = [narration, playerText].join('\n');
	const topics = topicsFor(text);
	const mentioned = exactMentions(people, narration);
	const cutaway = focus.cutaway || !!focus.povId;
	const participants = cutaway ? [focus.povId] : [focus.playerId,...focus.addressed];
	const named = mentioned.matches.map(row => row.id);
	const actorIds = [...new Set([...participants, ...named, ...exactMentions(people,playerText).matches.map(row => row.id)].filter(Boolean))];
	const byId = new Map(people.map(row => [row.id,row]));
	const actors = actorIds.flatMap(id => id && byId.get(id) || []).slice(0, 16);
	// Mentioning somebody in a direction or a cutaway is no grant to read
	// their inventory, wounds, location, plans or private recollections.
	const selected = new Set(actors.filter(row => !focus.tentative.includes(row.id)
		&& (participants.includes(row.id) || !cutaway && named.includes(row.id))).map(row => row.id));
	const characters = actors.map(row => priorActor(row,topics,focus,selected.has(row.id)));
	const places = visible.filter(row => row.type === 'location');
	const where = exactMentions(places, narration);
	const locations = [...new Set([focus.locationId, ...where.matches.map(row => row.id)])].flatMap(id => {
		const row = places.find(e => e.id === id);
		return row ? [{id:row.id, name:row.name}] : [];
	}).slice(0,8);
	const items = exactMentions(visible.filter(row => row.type === 'item'), text).matches.flatMap(row => {
		const state = readItemHolding(row.state, focus.playerId);
		return (state.ownerId ? !selected.has(state.ownerId) : cutaway) ? [] : [{id:row.id,name:row.name,state}];
	}).slice(0,16);
	const visibleIds = new Set(visible.map(row => row.id));
	const factions = registry.factions.filter(row => visibleSource(row,focus)
		&& (!row.entityId || visibleIds.has(row.entityId)) && row.metadata?.visibility !== 'secret'
		&& (' ' + normalize(narration) + ' ').includes(' ' + normalize(row.name) + ' '))
		.slice(0,8).map(({id,name}) => ({id,name}));
	const agreements = relevantTerms(registry.agreements,focus,text,actors.filter(a=>selected.has(a.id))).map(({id,parties,category,terms,status,secrecy}) =>
		({id,parties,category,terms,status,secrecy}));
	const campaignState = readCampaignState(registry.campaignMetadata)
		.filter(f => f.sourcePosition <= focus.position && overlaps(f.key + ' ' + f.statement,topics))
		.sort((a,b) => b.sourcePosition - a.sourcePosition || a.key.localeCompare(b.key)).slice(0,8);
	const meters = readCampaignMeters(registry.campaignMetadata).filter(m => m.visible && overlaps(m.name,topics));
	return { storyId:focus.storyId, revision:focus.revision, playerEntityId:focus.playerId, currentLocationId:focus.locationId,
		characters, agreements, factions, locations, items, campaignMetadata: { campaignState, meters },
		ambiguous: where.ambiguous + mentioned.ambiguous + focus.ambiguous + focus.tentative.length };
}

export function renderPriorCharacters(prior: ClassifierPrior) {
	return [
		'People before this turn (revision ' + prior.revision + '). Reuse exact IDs. A mention does not imply presence. Never restate a prior fact.',
		prior.ambiguous ? 'Some names are unresolved. Do not add aliases or resolve ambiguous names from proximity.' : '',
		JSON.stringify(prior.characters.map(({id,name,status,state}) => {
			const {conditions:_conditions,playerSheet:_sheet,isProtagonist,aliases,...current} = state;
			return {entityId:id,name,...(isProtagonist ? {player:true}:{}), ...(aliases.length ? {aliases}:{}), status, ...current};
		})),
	].filter(Boolean).join('\n');
}
