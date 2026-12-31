import { selectPovThread } from '../turn/povThread';
import { continuesParallelPov, isParallelPovEntry } from '$lib/services/ai/context/parallelPov';
import { readCampaignState } from '$lib/contracts/campaignState';
import { readNpcAgency } from '$lib/contracts/npcAgency';
import { readCharacterConditions } from '$lib/contracts/gameplayEffects';
import { characterAliases } from '$lib/utils/characterState';
import { asRecord } from '../values';
import { authorizedHistory } from './history';
import { currentPresentation, resolveCampaignFacts } from './current';
import type { RetrievedMemoryPacket } from '$lib/contracts/memory';
import { countTokens } from '$lib/utils/tokens';
import { normalizeCharacterCard } from '../turn/characterContext';
import { sceneCandidates, type RouteInput } from './contextRouter';
import { headerPlace } from '../turn/sceneCast';
import type { TurnContext } from '../turn/context';
import { relationshipAudienceAllows, buildSceneGraph, reviewedLinkSchema, type SceneGraphInput, type ScenePath } from './graph';
import { registerDecisionCard } from './actorTools';
import { compileCharacterLibrary, resolveProfile, validateReviewedBinding } from './profiles';
import { exactMentions, focusScene, overlaps, relevantTerms, sceneAccessKey, sceneScope, topicsFor, visibleEntity, visibleSource, type Entity, type SceneRegistry } from './selection';
import type { FrozenRegistry } from './classifier';
import { sliceWellFormedText } from '../turn/wellFormedText';

export const SCENE_GM_RULES = [
	'For current facts use the scene and clock first, then state, accepted events, canon and finally summaries. Leave equally supported conflicts unresolved.',
	'Play the person in front of the player from their own experience, wants and obligations. A custom can be followed, bent or rejected.',
	'Weigh what each person did, what remains unpaid and what each could lose. Leave room for different readings. Show their choice in speech or action. Keep your reasoning private.',
	'Keep events separate from reports, suspicions and wishes. Each card belongs to its holder. A question leaves its premise open. Respect settled choices, let ordinary moments finish and leave the player’s next move to them.',
].join('\n');

export type LibraryDocument = { xml:string; bindings:readonly unknown[]; links:readonly unknown[] };
export function compileDocument(document: LibraryDocument, storyId: string, revision: number) {
	const library = compileCharacterLibrary(document.xml);
	const bindings = document.bindings.map(raw => validateReviewedBinding(library,raw));
	const links = document.links.map(value => reviewedLinkSchema.parse(value));
	if (new Set(bindings.map(b => b.entityId)).size !== bindings.length) throw new Error('Conflicting character bindings require review.');
	if (new Set(links.map(l => l.id)).size !== links.length) throw new Error('Duplicate reviewed link ID.');
	if (links.some(l => l.storyId !== storyId || l.recordedRevision > revision)) throw new Error('Link is outside this story revision.');
	return {library,bindings,links};
}
export type DocumentBuild = ReturnType<typeof compileDocument>;

function heritageField(row: ReturnType<typeof resolveProfile>['refs'][number]) {
	return row.kind === 'ancestry' ? 'Ancestry' : row.kind === 'bloodline' ? 'Bloodline'
		: row.role ? 'Culture (' + row.role + ')' : 'Culture';
}

// A reviewed identity can have no matching custom (or no cues at all). Keep
// the labels separate from the optional hints. Only the resolved public subset
// belongs here. A tentative name must never reveal a person's profile.
function heritageLine(library: DocumentBuild['library'], profile: ReturnType<typeof resolveProfile>) {
	const fields: string[] = [];
	const relevant = new Set(profile.cues.map(cue => cue.definitionId));
	const refs = profile.refs.filter(row => row.visibility !== 'holder_only' && row.ref);
	const cultures = refs.filter(row => row.kind === 'culture')
		.sort((left, right) => Number(relevant.has(right.ref!)) - Number(relevant.has(left.ref!)));
	for (const row of [
		...refs.filter(row => row.kind === 'ancestry'),
		...refs.filter(row => row.kind === 'bloodline'),
		...cultures.slice(0, 4),
	]) {
		const label = library.definitions.get(row.ref!)?.label;
		if (!label) continue;
		fields.push(heritageField(row) + ' ' + JSON.stringify(label.length > 72 ? sliceWellFormedText(label, 72) + '…' : label));
	}
	return fields.join(' · ');
}

const profileTopics = {
	ancestry: 'ancestry ancestors heritage origin descent race',
	bloodline: 'bloodline lineage descent parentage heritage',
	culture: 'culture upbringing heritage customs etiquette',
	religion: 'faith religion god gods priest shrine temple worship prayer pray sacred conversion devotion ritual belief',
	language: 'language tongue speak speaks speaking translation translate interpreter understand fluency dialect',
	houseTradition: 'house tradition lineage custom family heritage',
};

/** Public affiliation is independent of personal conviction. A rite establishes
 * participation only. Other optional records need a relevant subject or note. */
function personalLines(library: DocumentBuild['library'], profile: ReturnType<typeof resolveProfile>, topics: string[]) {
	const quoted = (value: string, max = 72) => JSON.stringify(value.length > max ? sliceWellFormedText(value,max) + '…' : value);
	const selected = new Set(profile.cues.map(row => row.definitionId));
	const candidates: Array<{ score: number; line: string }> = [];
	for (const row of profile.refs) {
		if (row.kind === 'profile') continue;
		const hidden = row.visibility === 'holder_only';
		// Public heritage already has a dedicated line. Private labels must
		// pass both the holder check in resolveProfile and topic selection.
		const heritage = row.kind === 'ancestry' || row.kind === 'bloodline' || row.kind === 'culture';
		if (heritage && !hidden) continue;
		const label = row.ref && library.definitions.get(row.ref)?.label;
		const words = label ? topicsFor(label) : [];
		const named = words.length > 0 && words.every(word => topics.includes(word));
		const score = row.ref && selected.has(row.ref) ? 3 : named ? 2 : overlaps(profileTopics[row.kind],topics) ? 1 : 0;
		if (!score && (row.kind !== 'religion' || hidden || !label)) continue;
		const name = label ? quoted(label) : '';
		const privacy = hidden ? 'Private to this character · ' : '';
		if (heritage && name) {
			candidates.push({score, line: privacy + heritageField(row) + ' ' + name});
		} else if (row.kind === 'religion') {
			const status = row.status === 'participant' ? 'participation only' : row.status === 'former' ? 'former affiliation'
				: row.status ?? 'belief unspecified';
			const practice = row.observance ? ' · Practice ' + quoted(row.observance, 150) : '';
			candidates.push({score, line: privacy + (hidden ? 'Religion' : 'Public religion') + ' (' + status + ')' + (name ? ' ' + name : '') + practice});
		} else if (name) {
			const field = row.kind === 'language' ? 'Language ' : 'House tradition ';
			candidates.push({score, line: privacy + field + name + (row.level ? ' · Level ' + quoted(row.level) : '')});
		}
	}
	return candidates.sort((a,b) => b.score - a.score).slice(0,4).map(row => row.line);
}

export interface SceneView {
	focus: FrozenRegistry['focus'];
	cards: Array<{ id:string; text:string; player?: { heritage:string; dynamic:string }; reason:string; paths:ScenePath[]; excluded:Record<string,number> }>;
}
export type SceneInput = {
	ctx:TurnContext; action:string; position:number; document?: DocumentBuild;
	privateSourceIds?: readonly string[];
	routedIds?: readonly string[];
	onCandidates?: (input: RouteInput) => void;
	registry?:SceneRegistry; entries?:TurnContext['recentEntries']; events?:TurnContext['events'];
	relationships?:SceneGraphInput['relationships'];
};

export function graphInput(input:SceneInput): SceneGraphInput {
	const {ctx, registry = ctx} = input;
	return {
		storyId:ctx.story.id, revision:ctx.story.serverVersion, turn:ctx.story.currentTurn, position:input.position,
		branchId:ctx.sceneCheckpoint?.branchId, retractedSourceIds:ctx.retractedSourceIds,
		entities:registry.entities, entries:input.entries ?? ctx.recentEntries,
		relationships:input.relationships ?? ctx.relationships, events:input.events ?? ctx.events,
		agreements:registry.agreements, beliefs:ctx.beliefs, links:input.document?.links,
	};
}

function actorLines(actor:Entity, focus:SceneView['focus'], married:Set<string>, people:Entity[], tentative:boolean,
	latest?:TurnContext['recentEntries'][number]) {
	const card = normalizeCharacterCard({entity:actor});
	const agency = readNpcAgency(actor.state,actor.metadata);
	const present = currentPresentation(actor,people,latest);
	const line = (key:string, value:unknown, max=180) => {
		if (typeof value !== 'string' || !value.trim()) return '';
		const text = value.replace(/\s+/gu,' ').trim();
		return key + ' ' + (text.length > max ? sliceWellFormedText(text,max) + '…' : text);
	};
	const body = [
		actor.name + ' [' + actor.id + '@' + actor.serverVersion + ']' + (tentative ? ' (possible addressee only, spelling unconfirmed)' : ''),
		line('Role',actor.state.rank ?? actor.state.profession ?? actor.state.office),
		!tentative && ['public','player_known'].includes(actor.visibility) ? line('Identity',card.identity.description,360) : '',
		present.status === 'resolved' ? line(present.row.tier==='scene' ? 'Now ['+present.row.source+']' : 'Now',present.row.value)
			: present.status === 'unresolved' ? 'Presentation unresolved' : '',
		line('Posture',actor.state.posture),
		line('Condition',readCharacterConditions(actor.state).map(c=>c.name).join(', ')),
		line('Acting',actor.state.currentAction),
		line('Voice',card.voice.guidance || card.voice.examples[0],240),
		line('Disposition',card.personality.summary || card.personality.descriptors.join(', ')),
	];
	if (tentative) return body.filter(Boolean);
	// Dated roles outrank a static matchmaking plan. Withhold a possible conflict
	// rather than rewriting the authored goal or guessing it was abandoned.
	const relevant = (goal:string) => {
		if (!/\b(matchmak\w*|arrange a match|prospective (?:bride|groom)|seek a spouse)\b/i.test(goal)) return true;
		const named = exactMentions(people,goal);
		return !named.ambiguous && !(named.matches.length ? named.matches : [actor]).some(row => married.has(row.id));
	};
	const drives = [...new Set([agency.currentGoal,...card.personality.motives,...card.personality.goals])]
		.filter((goal):goal is string=>!!goal && relevant(goal));
	const related = [...card.knowledge.knownFacts, ...card.knowledge.memories.map(m => m.kind + ' — ' + m.text)]
		.reverse().map(text => ({text,score:overlaps(text,focus.topics)})).filter(item => item.score > 0)
		.sort((a,b) => b.score - a.score);
	return [...body, line('Wants',drives.slice(0,2).join(' / ')),
		line('Plan',agency.currentPlan && relevant(agency.currentPlan) ? agency.currentPlan : ''),
		line('Constraint',agency.constraint),
		line('Opportunity',agency.nextOpportunity && relevant(agency.nextOpportunity) ? agency.nextOpportunity : ''),
		...[...new Set(related.map(item => item.text))].slice(0,3).map(text => line('Remembers',text,280)),
		...focus.open.filter(q => q.speakerId === actor.id).slice(-2).map(q => line('Open [' + q.entryId + ']',q.text,320)),
	].filter(Boolean);
}

function relationshipAudience(focus:SceneView['focus'], hasOthers:boolean) {
	if (focus.unresolvedAudience || focus.ambiguous || focus.tentative.length) return [];
	if (focus.cutaway) return focus.povId ? [focus.povId] : [];
	if (focus.addressed.length) return focus.addressed;
	return !hasOthers && !focus.explicitAddress && !focus.mentioned?.length && focus.playerId ? [focus.playerId] : [];
}

export function projectScene(input:SceneInput) {
	const {ctx, action, registry = ctx, document} = input;
	const scope = sceneScope({...ctx,events:input.events ?? ctx.events},input.position);
	const approved = document?.links ?? [];
	const restrictedEntries = new Set(approved.filter(link=>link.evidence.kind !== 'author'
		&& (link.visibility==='audience' || link.status==='revoked')).map(link=>link.evidence.entryId));
	const privateIds = new Set([...input.privateSourceIds ?? [],
		...[...ctx.events,...input.events ?? [],...ctx.beliefs].filter(e=>e.storyId===scope.storyId && !visibleSource(e,scope))
			.flatMap(e=>e.sourceEntryIds)]);
	const exposed = registry.entities.filter(e => visibleEntity(e,scope.storyId,scope.revision,scope));
	const people = exposed.filter(e=>e.type==='character');
	const pairs = new Map<string,string>();
	const unavailable = new Set<string>();
	const possible = new Map([...(ctx.sceneSourceRows ?? []), ...input.entries ?? [], ...ctx.recentEntries].map(e=>[e.id,e]));
	for (const row of possible.values()) {
		if (row.type==='narration' && row.parentId) {
			pairs.set(row.id,row.parentId);
			pairs.set(row.parentId,row.id);
		}
		if (visibleSource(row,scope)) continue;
		if (scope.povId && isParallelPovEntry(row)) {
			const {parallelPov,actionType,narrativeMode,...rest} = row.metadata ?? {};
			const label = asRecord(parallelPov).character;
			const owners = typeof label==='string' ? people.filter(person=>[person.id,person.name,...characterAliases(person)]
				.some(name=>name.trim().toLowerCase()===label.trim().toLowerCase())) : [];
			if (owners.length===1 && owners[0].id===scope.povId && actionType!=='ooc' && narrativeMode!=='ooc'
				&& visibleSource({...row,content:'',metadata:rest},scope)) continue;
		}
		unavailable.add(row.id);
	}
	// A sealed answer can be reconstructed from the question, or vice versa.
	// Check both before selecting the speaker, not only while rendering.
	const permits = (id:string, excluded:Set<string>) => !excluded.has(id) && !excluded.has(pairs.get(id) ?? '');
	const publicHistory = ctx.recentEntries.filter(row=>permits(row.id,unavailable) && permits(row.id,privateIds)
		&& (ctx.scenePov ? row.type==='narration' && isParallelPovEntry(row) : !isParallelPovEntry(row)));
	const sharedHistory = publicHistory.filter(e=>permits(e.id,restrictedEntries));
	const focus = focusScene({...ctx,retractedSourceIds:scope.retractedSourceIds,recentEntries:sharedHistory},action,registry,input.position);
	const byId = new Map(exposed.map(row => [row.id, row]));
	const locations = exposed.filter(row=>row.type==='location');
	// No header continues the scene; null marks a boundary. Resolve aliases before comparing names.
	const compatiblePlace = (row:TurnContext['recentEntries'][number]) => {
		const header = headerPlace(row.content) || /^\s*\[([^\]\r\n]+)\]/.exec(row.content)?.[1];
		if (!header) return undefined;
		// Exact registry matches outrank the shared scene reader's fuzzy
		// comparison. Two halls may differ only in the final city name.
		const place = exactMentions(locations,header);
		if (place.ambiguous || place.matches.length > 1) return null;
		const match = place.matches[0];
		if (!match) return `name:${header.trim().toLowerCase()}`;
		return focus.locationId && match.id !== focus.locationId ? null : `id:${match.id}`;
	};
	const latest = (rows:TurnContext['recentEntries']) => {
		const previous = rows.findLast(row=>row.type==='narration' && row.metadata?.actionType!=='ooc');
		return !ctx.timeSkip && previous && compatiblePlace(previous) !== null ? previous : undefined;
	};
	const recentScene = () => {
		const rows: TurnContext['recentEntries'] = [];
		let place: string | undefined;
		for (let i = sharedHistory.length - 1; i >= 0 && rows.length < 3; i--) {
			const row = sharedHistory[i];
			if (row.type !== 'narration' || row.metadata?.actionType === 'ooc') continue;
			const key = compatiblePlace(row);
			if (key === null || (key && place && key !== place)) break;
			place ??= key;
			rows.unshift(row);
		}
		return rows;
	};
	// A restricted exchange cannot nominate a bystander who then unlocks it.
	const candidates = exactMentions(people.filter(e => e.id !== focus.playerId), latest(sharedHistory)?.content ?? '').matches;
	const route = !ctx.timeSkip && !ctx.scenePov ? sceneCandidates(focus, action, people, locations, recentScene()) : undefined;
	if (route) input.onCandidates?.(route);
	// A routing hint is not an address or permission to see a holder's private evidence.
	const routed = route?.actors.filter(actor=>!input.routedIds || input.routedIds.includes(actor.id)).map(actor=>actor.id);
	const focal = focus.addressed.length ? focus.addressed : focus.tentative.length ? focus.tentative
		: routed ?? (focus.disengaged || focus.explicitAddress || focus.ambiguous || focus.mentioned?.length ? []
		: candidates.filter(row => row.state.present === true || row.state.isPresent === true).map(row => row.id));
	const audience = relationshipAudience(focus, !!focal.length);
	const graph = buildSceneGraph(graphInput({...input,entries:(input.entries ?? ctx.recentEntries).filter(e=>permits(e.id,unavailable))}));
	const activeLinks = new Set(graph.links.filter(l=>l.fromPosition<=focus.position
		&& (l.untilPosition==null || l.untilPosition>focus.position)).map(l=>l.id));
	const reviewedAccess = (entryId:string) => !restrictedEntries.has(entryId)
		|| audience.length > 0 && approved.filter(l=>l.evidence.entryId===entryId)
			.every(link=>activeLinks.has(link.id) && audience.every(id=>link.audienceIds.includes(id)));
	const allowed = (id:string) => permits(id,unavailable) && permits(id,privateIds)
		&& reviewedAccess(id) && reviewedAccess(pairs.get(id) ?? '');
	const permittedHistory = publicHistory.filter(row=>allowed(row.id));
	const thread = ctx.scenePov && (!ctx.timeSkip || (ctx.timeSkip.byParallelPov && !ctx.timeSkip.jobId))
		? selectPovThread(ctx.recentEntries, ctx.scenePov) : [];
	const prior = thread.at(-1);
	// Never substitute an older named scene for a missing or withheld continuation.
	const last = latest(continuesParallelPov(ctx.scenePov) ? permittedHistory.filter(row => row.id === prior?.id) : permittedHistory);
	const history = focus.cutaway ? (last ? [last] : []) : permittedHistory;
	const targets = exactMentions(exposed,action).matches.map(row => row.id);
	const cards:SceneView['cards'] = [];
	for (const id of new Set([...focal, ...(!ctx.scenePov && focus.playerId ? [focus.playerId] : [])])) {
		const actor = byId.get(id);
		if (!actor) continue;
		const pc = actor.id === focus.playerId;
		const tentative = focus.tentative.includes(id);
		const binding = document?.bindings.find(b => b.entityId === id);
		// Select the public profile before ranking any hints in a shared
		// exchange. An incidental bystander and a second card in the same
		// request must not expose their own private beliefs or exceptions.
		const individual = audience.length === 1 && audience[0] === id;
		const profile = !tentative && binding && document ? resolveProfile(document.library,binding,{
			actorId:individual ? id : '',position:focus.position,topics:focus.topics,
		}) : undefined;
		const heritage = profile && document ? heritageLine(document.library, pc ? {...profile, cues:[]} : profile) : '';
		const hints = (profile?.cues ?? []).map(cue => {
			const hidden = cue.definitionId === '@personal'
				? binding?.personal.some(item => item.id === cue.id && item.visibility === 'holder_only')
				: !profile?.refs.some(item => item.ref === cue.definitionId && item.visibility !== 'holder_only');
			return (hidden ? 'Private to this character · ' : '') + 'Optional [' + cue.definitionId + '/' + cue.id + ' ← ' + cue.originId + '] ' + cue.text;
		});
		const reason = pc ? 'player' : tentative ? 'candidate' : focus.addressed.includes(id) ? 'addressed' : 'current exchange';
		// Apply the audience before ranking and before suppressing stale goals.
		// A private fact must not crowd out a shared proof or silence a goal.
		const makeCard = (relationshipAudienceIds:readonly string[]) => {
			const {paths:found,excluded} = graph.query({ actorId:id,seedId:id,position:focus.position,topics:focus.topics,relationshipAudienceIds,
				targetIds:targets.filter(t => t !== id), limit:tentative ? 0 : 5, maxChars:pc ? 700 : 1000 });
			const paths = pc ? found.filter(path=>path.edges.every(edge=>edge.evidence.kind === 'author'
				|| allowed(edge.evidence.entryId))) : found;
			const married = new Set(graph.links.filter(link => link.predicate==='spouse' && link.audienceIds.includes(id)
				&& relationshipAudienceAllows(link,relationshipAudienceIds) && activeLinks.has(link.id))
				.flatMap(link=>[link.sourceId,link.targetId]));
			const lines = pc ? [] : actorLines(actor,focus,married,people,tentative,last);
			if (heritage && !pc) lines.push(heritage);
			if (profile && document) lines.push(...personalLines(document.library,profile,focus.topics));
			const header = 'Only ' + actor.name + ' · ' + reason;
			const evidence = [...lines, ...paths.map(p=>p.text), ...hints];
			if (pc && heritage) {
				// Keep the full actor card; only the narrator splits off cached identity.
				const text = [header, heritage, ...evidence].join('\n');
				const dynamic = evidence.length ? [header, ...evidence].join('\n') : '';
				return {id,text,reason,paths,excluded,player:{heritage,dynamic}};
			}
			if (pc && !evidence.length) return;
			const text = [header, ...evidence].join('\n');
			return {id,text,reason,paths,excluded};
		};
		const card = makeCard(audience);
		if (!card) continue;
		cards.push(card);
		if (!pc && audience.length > 1 && audience.includes(id)) {
			const decision = makeCard([id]);
			if (decision) registerDecisionCard(card,decision);
		}
	}
	const ids = new Set(cards.map(c => c.id));
	const actors = exposed.filter(row => ids.has(row.id));
	const sources = new Map((input.entries ?? ctx.recentEntries).filter(e=>visibleSource(e,focus) && allowed(e.id)).map(e => [e.id,e]));
	const verifiedState = resolveCampaignFacts(readCampaignState(ctx.story.metadata).filter(f => {
		const source = sources.get(f.sourceEntryId);
		return !ctx.scenePov && source && source.storyId === focus.storyId && source.type === 'narration'
			&& source.position === f.sourcePosition && !isParallelPovEntry(source)
			&& source.metadata?.actionType !== 'ooc' && source.content.includes(f.evidence);
	}));
	const campaignState = verifiedState.filter(f => overlaps(f.key + ' ' + f.statement,focus.topics));
	// Once reviewed, a term can reach a card only through its approved clause.
	// A stale or inaccessible annotation must not fall back to the whole record.
	const reviewed = new Set(approved.filter(link=>link.evidence.kind==='agreement').map(link=>link.evidence.id));
	const unreviewed = registry.agreements.filter(a=>!reviewed.has(a.id) && visibleSource(a,focus) && a.sourceEntryIds.every(allowed));
	const agreements = !ctx.scenePov ? relevantTerms(unreviewed,focus,action,actors) : [];
	const clauses = registry.agreements.flatMap(row=>{
		if (!reviewed.has(row.id) || !visibleSource(row,focus)) return [];
		const matching = graph.links.filter(link=>link.evidence.kind==='agreement' && link.evidence.id===row.id
			&& link.fromPosition<=focus.position && (link.untilPosition==null || link.untilPosition>focus.position)
			&& relationshipAudienceAllows(link,audience));
		return matching.length ? [{...row,terms:[...new Set(matching.map(l=>l.text))].join(' ')}] : [];
	});
	const factions = registry.factions.filter(row=>visibleSource(row,focus) && (!row.entityId || byId.has(row.entityId)));
	const factionIds = new Set(factions.map(row=>row.id));
	// Keep unregistered viewpoints in the narrator thread, never the actor graph.
	// Every saved cutaway creates a player-known transition. Its POV marker
	// hides it from primary play, but must not seal its own narration.
	const sealed = new Set(input.privateSourceIds);
	if (prior) for (const event of [...ctx.events,...input.events ?? [],...ctx.beliefs]) {
		if (event.storyId !== scope.storyId || visibleSource(event,scope)) continue;
		if ('type' in event && event.type === 'scene_transition' && event.visibility === 'player_known'
			&& event.status === 'committed' && event.metadata?.narrativeMode === 'parallel_pov') {
			const { narrativeMode, ...metadata } = event.metadata;
			if (visibleSource({...event,metadata},scope)) continue;
		}
		for (const id of event.sourceEntryIds) sealed.add(id);
	}
	const safeCutaway = (row: TurnContext['recentEntries'][number]) => {
		const { parallelPov, actionType, narrativeMode, ...rest } = row.metadata ?? {};
		return isParallelPovEntry(row) && actionType !== 'ooc' && narrativeMode !== 'ooc'
			&& !sealed.has(row.id) && !restrictedEntries.has(row.id)
			&& visibleSource({...row, content:'', metadata:rest},scope);
	};
	const safePair = (row: TurnContext['recentEntries'][number]) => {
		const parent = row.parentId ? possible.get(row.parentId) : undefined;
		return parent?.type === 'user_action' && safeCutaway(row) && safeCutaway(parent);
	};
	const povContinuation = prior && safePair(prior) && (continuesParallelPov(ctx.scenePov) || !ctx.sceneActorId)
		? { id: prior.id, content: prior.content } : undefined;
	const povEarlier = povContinuation && !ctx.sceneActorId && !continuesParallelPov(ctx.scenePov)
		? thread.slice(0, -1).filter(safePair).map(({id,content}) => ({id,content})) : undefined;
	const sceneEvidence:SceneView = {focus,cards};
	const metadata = {...ctx.story.metadata,campaignState};
	const entities = ctx.entities.filter(row => byId.has(row.id));
	const selected = new Set(entities.map(row => row.id));
	for (const actor of actors) if (!selected.has(actor.id)) entities.push(actor);
	const brief = ctx.gmBrief;
	// Do not put a hidden link back via a history summary, generic edge, or
	// anonymous NPC-event digest. Scoped graph paths carry their own sources.
	const scoped:TurnContext = {...ctx,sceneEvidence,povContinuation,povEarlier,story:{...ctx.story,metadata},entities,recentEntries:history,sceneSourceRows:undefined,
		povEvidence:[],povReferences:ctx.povReferences?.filter(r=>byId.has(r.id)),
		retractedSourceIds:[...focus.retractedSourceIds ?? []],
		sceneCheckpoint:ctx.sceneCheckpoint?.sourceEntryIds.every(id=>history.some(e=>e.id===id)) ? ctx.sceneCheckpoint : null,
		factions, factionMemberships:ctx.factionMemberships.filter(r=>factionIds.has(r.factionId) && visibleSource(r,focus)),
		factionResources:ctx.factionResources.filter(r=>factionIds.has(r.factionId) && visibleSource(r,focus)),
		factionGoals:ctx.factionGoals.filter(r=>factionIds.has(r.factionId) && visibleSource(r,focus)),
		factionProjects:ctx.factionProjects.filter(r=>factionIds.has(r.factionId) && visibleSource(r,focus)),
		relationships:[], linkedNames:[], agreements, chapters:[],arcs:[],sagas:[],
		events:ctx.events.filter(row => row.visibility === 'public' && visibleSource(row,focus)
			&& row.sourceEntryIds.every(id=>sources.has(id))
			&& row.serverVersion <= focus.revision && row.status === 'committed'
			&& row.locationId === focus.locationId && !!focus.locationId && row.occurredTurn === ctx.story.currentTurn),
		gmBrief: brief ? {...brief, recentEvents:[],scheduledEvents:[],npcEvents:[]} : null,
		// A belief is delivered through the holder's verified graph card only.
		beliefs:[],
		threads:ctx.threads.filter(t => !ctx.scenePov && t.relatedEntityIds.some(id => ids.has(id)) && visibleSource(t,focus)
			&& overlaps(t.description,focus.topics) && t.sourceEntryIds.length && t.sourceEntryIds.every(id => sources.has(id))),
	};
	const due = (ctx.gmBrief?.dueEvents ?? []).flatMap(candidate=>{
		const row = input.events?.find(e=>e.id===candidate.id);
		return row && row.title===candidate.title && row.body===candidate.body && visibleSource(row,focus)
			? [{id:row.id,title:row.title,body:row.body,status:row.status,serverVersion:row.serverVersion,scheduledTurn:row.scheduledTurn}] : [];
	});
	const frozen:FrozenRegistry = {focus, entities:registry.entities, agreements:[...unreviewed,...clauses],
		factions, campaignMetadata:{...metadata,campaignState:verifiedState}, due};
	const holder = focus.cutaway ? focus.povId : focus.addressed[0] ?? focus.playerId;
	const archive = holder ? authorizedHistory({...ctx,entities:registry.entities,events:input.events ?? ctx.events,
		recentEntries:[...sources.values()]},graph,focus,holder) : [];
	return {ctx:scoped, view:sceneEvidence, registry:frozen, graph, archive};
}

export function sceneRecallClaims(frame:ReturnType<typeof projectScene>) {
	const {focus} = frame.view;
	const actor = focus.cutaway ? focus.povId : focus.addressed[0] ?? focus.playerId;
	if (!actor) return undefined;
	const audience = relationshipAudience(focus,frame.view.cards.some(card=>card.id!==focus.playerId));
	const claims = frame.graph.links.filter(link => link.sourceId === actor
		&& relationshipAudienceAllows(link,audience)
		&& (link.predicate === 'claim' || link.predicate === 'belief') && link.fromPosition <= focus.position
		&& (link.untilPosition == null || link.untilPosition > focus.position) && link.audienceIds.includes(actor))
		.map(link => ({id:link.id, entryId:link.evidence.entryId, text:link.text}));
	return {actorId:actor,claims,access:sceneAccessKey(focus),...(frame.archive.length ? {history:frame.archive} : {}),
		storyId:focus.storyId,revision:focus.revision,position:focus.position};
}

/** Lexical/vector hits nominate claims. Require a second read of the committed
 * holder's exact quote before sending it. No titles, raw passages or hit scores. */
export function groundActorRecall(memory:RetrievedMemoryPacket, frame:ReturnType<typeof projectScene>):RetrievedMemoryPacket {
	const {focus} = frame.view;
	const scope = sceneRecallClaims(frame);
	const actor = scope?.actorId;
	const allowed = new Set(scope?.claims.map(c=>c.text));
	const nodes = memory.nodes.filter(node => node.storyId === focus.storyId && actor && node.entityIds.length === 1
		&& node.entityIds[0] === actor && node.content.split('\n').every(line => allowed.has(line))
		&& !frame.view.cards.find(c => c.id === actor)?.text.includes(node.content));
	const renderedItems = nodes.map(n => ({id:n.id,text:'Only ' + actor + ' [' + n.id + '] ' + n.content}));
	const packet = renderedItems.map(item => item.text).join('\n');
	return {...memory,packet,nodes,renderedItems,tokenEstimate:countTokens(packet),retrievalTrace:[],retrievalDebug:[]};
}

export function explainScene(view:SceneView, actorId:string) {
	const card = view.cards.find(c => c.id === actorId);
	return { actorId, position:view.focus.position, revision:view.focus.revision, reason:card?.reason ?? 'not selected',
		chars:card?.text.length ?? 0, pathBudgetChars:actorId===view.focus.playerId ? 700 : 1000,
		excluded:card?.excluded ?? {}, paths:card?.paths.map(p => ({
			reason:p.reason, predicate:p.predicate, sources:p.edges.map(e => ({linkId:e.id,...e.evidence})),
		})) ?? [] };
}
