import type { TurnContext } from '../turn/context';
import type { PreparedTurnContext } from '../turn/turnContext';
import { countTokens } from '$lib/utils/tokens';
import { normalize, overlaps, sceneAccessKey, topicsFor, visibleEntity, type Entity } from './selection';
import { historyAvailable } from './history';
import { sliceWellFormedText } from '../turn/wellFormedText';

type ScopedScene = Pick<TurnContext, 'sceneEvidence' | 'entities'>;
type SceneCard = NonNullable<ScopedScene['sceneEvidence']>['cards'][number];
// A joint address can call for several independent Decisions. Keep the
// holder's view out of the serialized scene, keyed to the exact request card.
// A copied or expired card can only fall back to the shared view.
const decisionCards = new WeakMap<SceneCard, SceneCard>();
export function registerDecisionCard(shared: SceneCard, individual: SceneCard) {
	if (shared.id === individual.id) decisionCards.set(shared, individual);
}
type Option = { id: string; description: string };
const unavailable = { status: 'unavailable', reason: 'No verified record in this scene scope.' } as const;

/** The public catalog and the private actor view have different audiences. Never
 * rank a state blob and redact afterwards: its very presence changes search. */
function inScope(ctx: ScopedScene, row: Entity) {
	const focus = ctx.sceneEvidence?.focus;
	return !!focus && visibleEntity(row, focus.storyId, focus.revision, focus);
}

export function sceneFloorActors(ctx: ScopedScene) {
	const scope = ctx.sceneEvidence;
	if (!scope || scope.focus.cutaway || scope.focus.povId || (scope.focus.disengaged && !scope.focus.addressed.length)) return [];
	return scope.cards.flatMap(card => {
		if (card.id === scope.focus.playerId || scope.focus.tentative.includes(card.id) ||
			!['addressed', 'current exchange'].includes(card.reason)) return [];
		const entity = ctx.entities.find(e => e.id === card.id && e.type === 'character' && inScope(ctx, e));
		return entity ? [{ id: entity.id, name: entity.name }] : [];
	});
}

/** The exact same evidence is hashed by the planner and the reaction step. Do
 * not add an unverified transcript, a second actor's card or diagnostic counts. */
export function sceneActorDecisionView(ctx: ScopedScene, actorId: string) {
	const scope = ctx.sceneEvidence;
	const shared = scope?.cards.find(c => c.id === actorId);
	if (!scope || !shared || !sceneFloorActors(ctx).some(actor => actor.id === actorId)) {
		return { data: {}, sourceIds: [] as string[], unresolved: [unavailable.reason] };
	}
	const card = decisionCards.get(shared) ?? shared;
	const { storyId, revision, position } = scope.focus;
	const sources = card.paths.flatMap(path => path.edges.flatMap(edge =>
		edge.evidence.kind === 'author' ? [edge.evidence.id] : [edge.evidence.id, edge.evidence.entryId]));
	const questions = scope.focus.open.filter(q => q.speakerId === actorId).map(q => q.entryId);
	return { data: { actorId, storyId, revision, position, card: card.text },
		sourceIds: [...new Set([actorId, ...sources, ...questions])], unresolved: [] as string[] };
}

// A GM has seen multiple cards. A proposed option, including its ID, is an
// untrusted channel into a different actor's request. Require factual vocabulary
// to come from this actor and use server ordinals for the IDs on the wire.
const choiceWords = new Set((
	'a an the to of or and but if as in on at from about for with without by now here this that these those it its ' +
	'who which why what how when where whether do does did would should will may might can could is are be has have ' +
	'i me you your he she they him her them his their s npc player action choice response immediate respond react ' +
	'choose accept decline refuse agree object oppose offer answer reply speak say ask question explain give tell ' +
	'request demand deny confirm reveal acknowledge avoid deflect change subject return leave stay wait defer ' +
	'delay decide keep remain silent silence act move approach withdraw protect defend fight flee help follow ' +
	'yes no not first more time directly openly quietly privately clarify clarification details again instead'
).split(' '));

export function scopedJevChoice(card: string, question: string, options: readonly Option[]) {
	const allowed = new Set(normalize(card).split(' '));
	const grounded = (text: string) => normalize(text).split(' ').every(word => choiceWords.has(word) || allowed.has(word));
	if (!card || !grounded(question) || !options.every(option => grounded(option.description))
		|| new Set(options.map(option => normalize(option.description))).size !== options.length) return null;
	return options.map((option, index) => ({ id: 'action_' + (index + 1), description: option.description }));
}

/** No private asides or GM/player interactions. Only topics already grounded
 * in this person's view may be relayed to an actor-specific Decisions call. */
export function sceneActionTopics(card: string, playerText: string) {
	const words = new Set(normalize(card).split(' '));
	const matches = topicsFor(playerText).filter(word => words.has(word));
	return matches.length ? 'Topics in the current exchange: ' + matches.join(', ') : 'Current exchange';
}

function publicRecord(entity: Entity) {
	const role = entity.state?.rank ?? entity.state?.profession ?? entity.state?.office;
	// Free-form biography, state, aliases, thoughts, goals and metadata can
	// contain private claims even on an otherwise public record.
	return { id: entity.id, name: entity.name, type: entity.type, revision: entity.serverVersion,
		...(typeof role === 'string' && role.length <= 120 ? { role } : {}) };
}

/** Lookups are verified directly against the revision's canonical rows. The
 * lookup is for the GM only. A search hit establishes no actor's awareness. */
export function sceneGmLookup(ctx: ScopedScene, command: string, args: Record<string, unknown>) {
	const focus = ctx.sceneEvidence?.focus;
	if (!focus || focus.cutaway || focus.povId) return unavailable;
	if (command === 'world.search') {
		const query = typeof args.query === 'string' ? args.query.slice(0, 300) : '';
		const terms = topicsFor(query);
		const results = ctx.entities.filter(row => inScope(ctx, row)).map(publicRecord).flatMap(record => {
			const exact = normalize(query) === normalize(record.name) || query === record.id;
			const score = exact ? 100 : overlaps(record.name + ' ' + (record.role ?? ''), terms);
			return score ? [{ recordType: 'entity', recordId: record.id, title: record.name, score }] : [];
		}).sort((a, b) => b.score - a.score || a.recordId.localeCompare(b.recordId));
		return { storyId: focus.storyId, resultCount: results.length, results: results.slice(0, 8) };
	}
	const actor = command === 'world.actor.brief';
	if (!actor && (command !== 'world.record.get' || (args.recordType && args.recordType !== 'entity'))) return unavailable;
	const id = actor ? args.actorId : args.recordId;
	const entity = ctx.entities.find(row => row.id === id && inScope(ctx, row) && (!actor || row.type === 'character'));
	return entity ? { scope: 'GM only', record: publicRecord(entity) } : unavailable;
}

/** These are the actor's verified, current claim spans, never a raw transcript
 * or a global search filtered after ranking. Only the GM can follow a hit.
 * A parallel POV receives the bounded personal text with no other record IDs. */
export function sceneClaimLookup(ctx: ScopedScene, scope: PreparedTurnContext['sceneRecallClaims'],
	command: string, args: Record<string, unknown>, viewpointId?: string) {
	const scene = ctx.sceneEvidence;
	const focus = scene?.focus;
	if (!scope || !scene || !focus || (focus.cutaway && !focus.povId) || (focus.povId ?? undefined) !== viewpointId
		|| scope.storyId !== focus.storyId || scope.revision !== focus.revision || scope.position !== focus.position
		|| scope.access !== sceneAccessKey(focus)) return unavailable;
	const actor = scope.actorId;
	if (actor !== (focus.povId ?? focus.addressed[0] ?? focus.playerId) || focus.tentative.includes(actor)
		|| !ctx.entities.some(row => row.id === actor && row.type === 'character' && inScope(ctx, row))
		|| (actor !== focus.playerId && !scene.cards.some(card => card.id === actor))) return unavailable;
	const history = viewpointId ? [] : scope.history?.filter(row => historyAvailable(row,focus,actor)) ?? [];
	const retired = new Set(focus.retractedSourceIds);
	const claims = scope.claims.filter(claim => !retired.has(claim.entryId) && !retired.has(claim.id));
	if (command === 'world.record.get' && !viewpointId) {
		if (typeof args.recordId !== 'string' || Object.keys(args).some(key => key !== 'recordType' && key !== 'recordId')) return unavailable;
		if (args.recordType === 'history') {
			const row = history.find(hit => hit.id === args.recordId);
			return row ? { scope:'Only this actor', actorId:actor, record:{id:row.id,chapter:row.chapterNumber,
				entryId:row.entryId,position:row.sourcePosition,text:row.text} } : unavailable;
		}
		if (args.recordType !== 'claim') return unavailable;
		const record = claims.find(claim => claim.id === args.recordId);
		return record ? { scope: 'Only this actor', actorId: actor, record: {id: record.id, entryId: record.entryId, text: record.text} } : unavailable;
	}
	if (command !== 'memory.retrieve' || typeof args.query !== 'string' || Object.keys(args).length !== 1) return unavailable;
	const query = args.query.slice(0, 300);
	const chapter = !viewpointId && /\bchapter\s+(\d+)\b/i.exec(query);
	const terms = topicsFor(chapter ? query.replace(chapter[0], '') : query);
	const hits = [
		...(chapter ? [] : claims.map(claim => ({claim, recordType:'claim', score:overlaps(claim.text, terms)}))),
		...history.flatMap(claim => {
			if (chapter && claim.chapterNumber !== Number(chapter[1])) return [];
			return [{claim, recordType:'history', score:chapter && !terms.length ? 1 : overlaps(claim.text, terms)}];
		}),
	].filter(hit => hit.score > 0).sort((a,b) => b.score - a.score || a.claim.id.localeCompare(b.claim.id));
	const seen = new Set<string>();
	const selected = [];
	for (const hit of hits) {
		const key = JSON.stringify([hit.claim.entryId,hit.claim.text]);
		if (seen.has(key)) continue;
		seen.add(key);
		selected.push(hit);
		if (selected.length === 5) break;
	}
	if (viewpointId) {
		let packet = '';
		for (const { claim } of selected) {
			const next = [packet, claim.text].filter(Boolean).join('\n');
			if (countTokens(next) <= 700) packet = next;
		}
		return { packet };
	}
	return { scope: 'Only this actor', actorId: actor, results: selected.map(({claim, recordType}) =>
		({recordType, recordId: claim.id, snippet: sliceWellFormedText(claim.text, 120)})) };
}
