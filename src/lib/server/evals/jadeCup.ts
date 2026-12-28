// Synthetic reconstruction of the feast. No campaign exports or provider traffic.
import { readFileSync } from 'node:fs';
import type { TurnContext } from '../turn/context';
import type { DueEventCandidate } from '../events/dueEventFeedback';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';

export const disclosure = 'Aureon tells Aruaria and Mhea that two glass candles work.';
export const candle = 'two glass candles work';
export const question = 'I ask Aruaria quietly what she thinks of the two glass candles.';
export const prose = disclosure + ' Khiara IV notices Aruaria turn. Vaeraerion guards the stairs. Mhea asks, “Have you been watching Leng Ma?”';
export const voyage: DueEventCandidate = { id: 'event_timeline_3410774d583669cdb19b2e44a14479d5', title: 'Voyage to Asshai',
	body: 'Leave for Asshai when the ship is ready.', status: 'due', scheduledTurn: 356, serverVersion: 29 };
export const minimal = { update: {}, dueEventFeedback: [{ id: voyage.id, outcome: 'deferred', evidenceSpan: '' }] };
export const repeatClaim = { ...minimal, update: { timeline_events: [{ type: 'reveal', status: 'committed', title: 'Candle disclosure',
	description: disclosure, actor_claims: [{ kind: 'shared', text: candle, evidence: disclosure, known_by: ['Aruaria', 'Mhea'] }] }] } };
export const queries = {
	private: 'I ask Aruaria in private, “What would a second wedding on Marahai mean to you?”',
	public: 'Before the court I turn to Mhea. “You asked about the glass candles. What are you asking me to account for?”',
	quiet: 'I tell Aruaria quietly, “It was my own eye.” I wait.',
};

export function feast(clean = false) {
	const storyId = 'fixture_feast';
	const revision = 33;
	const now = '2026-12-13T12:00:00Z';
	const base = { storyId, serverVersion: 20, createdAt: now, updatedAt: now, metadata: {}, sourceEntryIds: [], sourceEventIds: [], sourcePatchIds: [] };
	const entity = (id: string, type: string, name: string, state: Record<string, unknown>) => ({
		...base, id, name, type, state, status: 'active', visibility: 'player_known', description: '',
	});
	const character = (id: string, name: string, state: Record<string, unknown>) =>
		entity(id, 'character', name, { currentLocationId: 'hall_ma', present: true, ...state });
	const entry = (position: number, content: string) => ({
		...base, position, content, id: 'feast_' + position, type: position % 2 ? 'narration' : 'user_action',
		branchId: null, parentId: position % 2 ? 'feast_' + (position - 1) : null,
	});
	const siblings = 'Mhea and Aruaria are sisters.';
	const wedding = 'Aureon married Aruaria by jade cup.';
	const rite = 'Aureon and Aruaria promised a second wedding rite on Marahai.';
	const recentEntries = [
		entry(702, 'I look at the family scroll.'), entry(703, siblings),
		entry(704, 'I listen to the herald.'), entry(705, rite),
		entry(706, 'I lift the cup.'), entry(707, wedding),
		entry(708, 'I face the high table.'),
		entry(709, '[Hall of Ten Thousand Tigers, Leng Ma]\nAruaria in her crimson gown studies Aureon’s injured left eye. Mhea stands beside her. Khiara IV is on the dais.'),
	];
	const sisters = { gender: 'female', knownFacts: clean ? [] : [candle] };
	const entities = [
		character('aureon', 'Aureon', { relationship: 'self', isProtagonist: true, conditions: [{ id: 'eye', name: 'Injured left eye', severity: 'severe' }] }),
		character('aruaria', 'Aruaria', { ...sisters, speechStyle: 'Low, precise, lets a silence stand.', rank: 'Princess',
			background: 'Once proposed as a bride. Unwed when she first arrived.', appearance: 'Dark eyes. She wears a white silk dress with a dirk.',
			presentation: 'Crimson gown', knownFacts: [...sisters.knownFacts, 'I saw the injury to his left eye.'], goals: ['Understand what the injury cost.'] }),
		character('mhea', 'Mhea', { ...sisters, speechStyle: 'Formal at court, exact about dates.', rank: 'Heir to Leng',
			goals: ['Arrange a match for Aruaria.', 'Protect the privacy of the palace.'] }),
		character('guard', 'Vaeraerion', { present: false, currentLocationId: 'stairs' }),
		entity('hall_ma', 'location', 'Hall of Ten Thousand Tigers, Leng Ma', { current: true, aliases: ['Hall of Ten Thousand Tigers'] }),
		entity('hall_yi', 'location', 'Hall of Ten Thousand Tigers, Leng Yi', { aliases: ['Hall of Ten Thousand Tigers'] }),
		...Array.from({length:28},(_,index)=>entity('remote_place_'+index,'location','Leng outpost '+index,{})),
		...Array.from({length: 10}, (_, i) => character('remote_' + i, ['Jon Arryn', 'Khal Ogo'][i] ?? 'Envoy ' + i,
			{ present: false, currentLocationId: 'elsewhere', background: 'Letters describe the trade in the western marches. '.repeat(12) })),
		character('queen', 'Khiara IV', { present: false, aliases: ['Khiara'] }),
	];
	const agreement = (id: string, terms: string, parties: string[]) => ({
		...base, id, terms, parties, category: 'promise', status: 'active', secrecy: 'known', consequences: [],
	});
	const agreements = [
		{ ...agreement('fire', rite, ['Aureon', 'Aruaria']), sourceEntryIds: ['feast_705'] },
		agreement('consort', 'The land-consort arrangement only concerns tenure.', ['Mhea', 'Aureon']),
		...Array.from({ length: 16 }, (_, i) => agreement('unrelated_' + i, 'Settle timber duties at the far customs station ' + i, ['Merchant', 'Keeper'])),
	];
	const ctx: TurnContext = {
		story: { ...base, id: storyId, shelfId: 'test', serverVersion: revision, clientStoryId: null, mode: 'adventure', role: 'test', timelineMode: 'overlay',
			title: 'The feast', genre: 'fantasy', currentTurn: 356, currentWorldTime: 'Evening', currentLocationId: 'hall_ma', currentLocationSpot: null,
			headerPrompt: null, description: 'A royal wedding feast in Leng Ma.', settings: { playerEntityId: 'aureon' } },
		recentEntries, entities, agreements, sceneLocationId: 'hall_ma',
		relationships: [{ ...base, id: 'sisters', type: 'sibling', label: null, bidirectional: true, strength: 0.5, sourceEntityId: 'aruaria', targetEntityId: 'mhea', sourceEntryIds: ['feast_703'] }],
		events: [{ ...base, id: 'cup', status: 'committed', type: 'marriage', title: 'Jade cup', body: wedding, actorEntityIds: ['aureon'], targetEntityIds: ['aruaria'],
			locationId: 'hall_ma', locationIds: ['hall_ma'], factionIds: [], threadIds: [], visibility: 'player_known', createdTurn: 354, occurredTurn: 354,
			scheduledTurn: null, worldTime: 'Evening', memoryImpact: {}, sourceEntryIds: ['feast_707'] }],
		chapters: [], arcs: [], sagas: [],
		factions:Array.from({length:30},(_,index)=>({...base,id:'remote_faction_'+index,name:'Leng Guild '+index,entityId:null,
			goals:[],resources:{},memberEntityIds:[],territoryIds:[],allies:[],enemies:[],pressure:0})),
		factionMemberships: [], factionResources: [], factionGoals: [], factionProjects: [],
		threads: [], facts: [], patchProposals: [], continuityWarnings: [], beliefs: [], gmBrief: null,
	};
	const audience = { storyId, status: 'active', visibility: 'audience', audienceIds: ['aruaria', 'mhea', 'aureon'], recordedRevision: 31 };
	const library = {
		xml: readFileSync('evals/scene/Character-Definitions.xml', 'utf8'),
		bindings: ['aruaria','mhea'].map(entityId => ({ entityId, reviewed: true, refs: [
			{kind: 'ancestry', ref: 'anc.lengii'}, {kind: 'culture', ref: 'culture.leng_court', role: 'upbringing'}, {kind: 'religion', status: 'unknown'},
		] })),
		links: [
			{ ...audience, id: 'jade', sourceId: 'aureon', targetId: 'aruaria', predicate: 'spouse', fromPosition: 707,
				evidence: {kind: 'event', id: 'cup', entryId: 'feast_707', quote: wedding}, topics: ['wedding','marriage'] },
			{ ...audience, id: 'kin', sourceId: 'aruaria', targetId: 'mhea', predicate: 'sibling', fromPosition: 703,
				evidence: {kind: 'relationship', id: 'sisters', entryId: 'feast_703', quote: siblings}, topics: ['family','sister'] },
			{ ...audience, audienceIds: ['aureon','aruaria'], id: 'second', sourceId: 'aruaria', targetId: 'fire', predicate: 'party', fromPosition: 705,
				evidence: {kind: 'agreement', id: 'fire', entryId: 'feast_705', quote: rite}, topics: ['wedding','marahai','rite'] },
		],
	};
	const memory = (query = question): RetrievedMemoryPacket => ({ storyId, query, packet: '', nodes: [], tokenEstimate: 0, retrievalDebug: [], retrievalTrace: [] });
	return { ctx, library, memory };
}
