import { createHash } from 'node:crypto';
import { memoryQueryTokens } from '../memory/ranking';
import { extractSceneExchanges } from '../memory/sceneExchanges';
import { sourceSentences } from './integrityEvidence';
import { isNarrativeTimelineEvent } from '../events/timeline';
import type { TurnContext } from '../turn/context';
import { characterAliases } from '$lib/utils/characterState';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import { isParallelPovEntry } from '$lib/services/ai/context/parallelPov';
import { effectiveHistoryFlags, supersededSourceIds } from '../turn/continuityWindow';
import { isCurrentAgreement } from '$lib/contracts/agreements';

export const sceneEvidenceEnabled = () => process.env.MYTHENGINE_SCENE_EVIDENCE === '1';
export type Entity = TurnContext['entities'][number];
export type Agreement = TurnContext['agreements'][number];
export type SceneRegistry = Pick<TurnContext, 'entities' | 'agreements' | 'factions'>;
export type SceneScope = {
	storyId: string; revision: number; position?: number; turn?: number;
	branchId?: string | null; povId?: string | null; retractedSourceIds?: readonly string[];
};
export type SceneFocus = SceneScope & {
	position: number; locationId: string | null;
	playerId: string | null; povId: string | null; addressed: string[]; topics: string[];
	open: Array<{ speakerId: string; entryId: string; text: string }>;
	tentative: string[]; ambiguous: number; explicitAddress?: boolean; mentioned?: string[]; disengaged?: boolean; cutaway?: boolean;
	/** A joint address or witness extends beyond the people we could identify. */
	unresolvedAudience?: boolean;
};

export const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** A rewind or a correction can change access independently of content. */
export function sceneAccessKey(focus:SceneFocus) {
	return createHash('sha256').update(JSON.stringify([focus.storyId,focus.revision,focus.position,focus.turn,
		focus.branchId,focus.locationId,focus.povId,!!focus.cutaway,focus.playerId,focus.addressed,focus.tentative,
		!!focus.unresolvedAudience, !!focus.ambiguous, [...focus.retractedSourceIds ?? []].sort()])).digest('hex');
}
export function topicsFor(query: string) {
	const tokens = memoryQueryTokens(query, 64);
	const set = new Set(tokens);
	for (const token of tokens) {
		if (token.length > 4 && token.endsWith('s')) set.add(token.slice(0, -1));
		if (/^(marry|married|marriage|wedding|spouse|husband|wife)$/.test(token)) set.add('marriage');
		if (/^(rite|rites|ritual|ceremony)$/.test(token)) set.add('ritual');
	}
	return [...set];
}
export function overlaps(text: string, topics: readonly string[]) {
	const words = new Set(normalize(text).split(' '));
	return topics.reduce((total, topic) => total + Number(words.has(topic)), 0);
}

type ScopeOptions = Partial<SceneScope>;
type Source = {
	id: string; storyId: string; serverVersion: number; metadata?: Record<string,unknown> | null;
	branchId?: string | null; parentId?: string | null; position?: number; type?: string; content?: string;
	visibility?: string; secrecy?: string; createdTurn?: number; occurredTurn?: number | null;
	sourceEntryIds?: readonly string[]; sourceEventIds?: readonly string[]; sourcePatchIds?: readonly string[];
	evidenceEventIds?: readonly string[];
};
const branchMatches = (branch: unknown, scope: ScopeOptions) => branch == null || branch === 'main' || branch === scope.branchId;
const disclosed = (visibility: unknown, secrecy: unknown) =>
	(visibility == null || visibility === 'public' || visibility === 'player_known')
	&& (secrecy == null || secrecy === 'known' || secrecy === 'public' || secrecy === 'player_known');
const positionBounds = [['fromPosition', 'untilPosition'], ['validFromPosition', 'validToPosition'],
	['effectiveFromPosition','effectiveToPosition']] as const;

export function positionBounded(meta: Source['metadata'], depth = 0): boolean {
	return !!meta && depth <= 8 && (positionBounds.some(([start,end]) => meta[start] != null || meta[end] != null)
		|| positionBounded(meta.originalMetadata as Source['metadata'], depth + 1));
}

// A malformed bound or a missing clock cannot establish an effective interval.
function within(at: number | undefined, from: unknown, until: unknown) {
	if (from == null && until == null) return true;
	const bound = (value: unknown) => typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value)
		? Number(value) : NaN;
	const start = from == null ? 0 : bound(from);
	const end = until == null ? Number.MAX_SAFE_INTEGER : bound(until);
	return at != null && Number.isSafeInteger(at) && Number.isSafeInteger(start) && Number.isSafeInteger(end)
		&& start >= 0 && start <= at && at < end;
}

/** Corrections can retire a record without disclosing their own contents.
 * Apply the clock and branch to both the imported and outer metadata. */
function metadataInScope(meta: Source['metadata'], scope: ScopeOptions, disclosure: boolean, depth = 0): boolean {
	if (meta == null) return true;
	if (depth > 8 || typeof meta !== 'object' || Array.isArray(meta) || meta.revoked || meta.mergedInto
		|| !branchMatches(meta.branchId, scope) || !branchMatches(meta.branch_id, scope)
		|| !positionBounds.every(([from,until]) => within(scope.position, meta[from], meta[until]))
		|| !within(scope.turn, meta.validFromTurn, meta.validToTurn)
		|| !within(scope.turn, meta.effectiveFromTurn, meta.effectiveToTurn)
		|| !effectiveHistoryFlags({ ...meta, branchId: null, branch_id: null, originalMetadata: null }, scope.turn ?? 0)) return false;
	if (disclosure && (meta.hidden || meta.sealed || meta.private || meta.secret || meta.audienceIds != null
		|| meta.audience_ids != null || meta.povCharacter || meta.povCharacterId || meta.viewpointId || meta.parallelPov
		|| isParallelPovEntry({ metadata: meta }) || !disclosed(meta.visibility, meta.secrecy))) return false;
	return meta.originalMetadata == null || metadataInScope(meta.originalMetadata as Source['metadata'], scope, disclosure, depth + 1);
}

export function visibleMetadata(meta: Source['metadata'], scope: ScopeOptions = {}) {
	return metadataInScope(meta, scope, true);
}

function currentSource(row: Source, scope: SceneScope) {
	const retired = scope.retractedSourceIds;
	const removed = (id: string) => retired?.includes(id);
	return row.storyId === scope.storyId && row.serverVersion <= scope.revision && branchMatches(row.branchId, scope)
		&& (row.position == null || scope.position == null || row.position <= scope.position)
		&& (scope.turn == null || Math.max(row.createdTurn ?? 0, row.occurredTurn ?? 0) <= scope.turn)
		&& (!retired?.length || (!removed(row.id) && !(row.parentId && removed(row.parentId))
			&& !row.sourceEntryIds?.some(removed) && !row.sourceEventIds?.some(removed)
			&& !row.sourcePatchIds?.some(removed) && !row.evidenceEventIds?.some(removed)));
}

export function visibleSource(row: Source, scope: SceneScope) {
	return currentSource(row, scope) && disclosed(row.visibility, row.secrecy)
		&& visibleMetadata(row.metadata, scope) && !isParallelPovEntry(row);
}

export function visibleEntity(row: Source & { status: string; visibility: string }, storyId: string, revision: number, scope: ScopeOptions = {}) {
	return row.status === 'active' && !!row.visibility && visibleSource(row, { ...scope, storyId, revision });
}

export function withRetractions<T extends SceneScope>(scope: T, events: readonly (Source & {type: string; status: string})[]) {
	const corrections = events.filter(row => row.type === 'correction' && row.status === 'committed'
		&& isNarrativeTimelineEvent(row) && currentSource(row, scope) && metadataInScope(row.metadata, scope, false));
	const retired = new Set([...scope.retractedSourceIds ?? [], ...supersededSourceIds(corrections)]);
	return { ...scope, retractedSourceIds: [...retired] };
}

export function sceneScope(ctx: TurnContext, position: number) {
	return withRetractions({ storyId: ctx.story.id, revision: ctx.story.serverVersion, turn: ctx.story.currentTurn,
		position, branchId: ctx.sceneCheckpoint?.branchId, povId: ctx.scenePov ? ctx.sceneActorId ?? null : null,
		retractedSourceIds: ctx.retractedSourceIds }, ctx.events);
}

export function exactMentions(rows: Entity[], text: string) {
	const sentence = ' ' + normalize(text) + ' ';
	const candidates = rows.flatMap(row => {
		const labels = [...new Set([row.id, row.name, ...characterAliases(row)].map(normalize).filter(Boolean))];
		return labels.flatMap(label => {
			const index = sentence.indexOf(' ' + label + ' ');
			return index < 0 ? [] : [{ row, label, index }];
		});
	}).sort((a,b) => a.index - b.index || b.label.length - a.label.length || a.row.id.localeCompare(b.row.id));
	const unique = new Map<string, Entity>();
	const ambiguous = new Set<string>();
	let end = -1;
	for (const hit of candidates) {
		if (hit.index < end) continue;
		end = hit.index + hit.label.length;
		const others = candidates.some(other => other.label === hit.label && other.row.id !== hit.row.id);
		if (others) ambiguous.add(hit.label);
		else unique.set(hit.row.id, hit.row);
	}
	return { matches: [...unique.values()], ambiguous: ambiguous.size };
}

// A possible spelling in a conversation is never an identity or a new alias.
function oneEdit(left: string, right: string) {
	if (Math.min(left.length, right.length) < 5 || Math.abs(left.length - right.length) > 1) return false;
	if (left.length < right.length) return oneEdit(right, left);
	let i = 0;
	while (i < right.length && left[i] === right[i]) i++;
	return left !== right && left.slice(i + 1) === right.slice(i + Number(left.length === right.length));
}

/** Use the same topic boundaries as the ordinary dialogue router. In a
 * directed request, an embedded question or a report starts the topic,
 * not a second invitation to speak. Preserve joint and repeated addresses. */
function addressText(action: string, others: Entity[]) {
	const targets: string[] = [];
	const participants: string[] = [];
	let explicit = false;
	let unresolvedAudience = false;
	let unknownTarget = false;
	const cue = /\b(?:ask|tell|question|press|address|greet|face|warn|thank|answer|inform|invite|call out to|speak to|talk to|turn to|reply to|say to|whisper to|nod to)\s+/i;
	const contact = /^(?:I\s+)?(?:reach (?:out )?to\s+)?(?:steady|support|catch|embrace|hug|help|comfort|touch|approach|shield|escort|guide)\s+(.+)$/i;
	const topic = /\b(?:about|regarding|concerning|that|whether|what|where|who|when|why|how|if|to|for)\b/i;
	const joint = /,\s*(?:(?:and(?: then)?|then)\s+)?|\s+(?:and(?: then)?|&|then|or|plus|as well as|along with)\s+/i;
	const labels = new Set(others.flatMap(row => [row.id, row.name, ...characterAliases(row)].map(normalize)).filter(Boolean));
	const knownName = (name: string) => labels.has(normalize(name));
	const vocative = (text: string) => {
		const parts = text.split(',');
		const first = parts[0].trim().split(joint);
		if (parts.length > 1 && knownName(first[0])) {
			// "A, B, why ...?" and "A and her sister, why ...?" Keep
			// the named speakers without inferring a relation or a spelling.
			for (const part of parts.slice(0,-1)) {
				if (topic.test(part)) break;
				for (const name of part.trim().split(joint)) {
					if (knownName(name)) targets.push(name);
					else unresolvedAudience = true;
				}
			}
		} else if (first.every(knownName)) targets.push(parts[0]);
		else if (parts.length > 1 && parts.at(-1)!.trim().split(joint).every(knownName)) targets.push(parts.at(-1)!);
	};
	// A request inside dialogue ("Tell the king ...") addresses the
	// listener, not the third party. Only retain a directly spoken name.
	const narrative = action.replace(/["“]([^"”]*)["”]/gu, (_, spoken: string) => {
		vocative(spoken);
		// Keep the sentence boundary so the action after a quote cannot
		// become the last member of the preceding recipient list.
		return /[.!?]\s*$/.test(spoken) ? '. ' : ' ';
	});
	for (const sentence of narrative.split(/[.!?;\r\n]+|\b(?:and then|then|and|but|instead|yet)\s+(?=I\b)/i)) {
		let line = sentence.trim();
		if (!line) continue;
		if (/^(?:I\s+)?(?:never|cannot|(?:do|did|will|would|can|could)\s+not|(?:don|didn|won|wouldn|can|couldn)['’]t)\b/i.test(line)) {
			explicit = true;
			continue;
		}
		// A direct action, like a nod, puts the recipient in focus without
		// requiring a spoken reply. Only match a named direct object of the
		// player's own action, never a reported, negated or observed action.
		const physical = contact.exec(line);
		if (physical) {
			// An unknown target must not fall back to a bystander's open question.
			explicit = true;
			// Only split coordinated objects and verbs after a direct player
			// action. In "I tell A to help B and ask C" only A is addressed.
			const parts = physical[1].split(joint, 9);
			const before = participants.length;
			let objects = 0;
			line = '';
			for (const [i,part] of parts.slice(0, 8).entries()) {
				if (i > 0 && cue.exec(part)?.index === 0) {
					line = parts.slice(i).join(' and ');
					break;
				}
				if (!part.trim()) continue;
				objects++;
				const object = normalize(i > 0 ? contact.exec(part)?.[1] ?? part : part);
				let name = '';
				for (const label of labels) {
					if (label.length > name.length && (object === label || object.startsWith(label + ' '))) name = label;
				}
				// A name prefix is insufficient for "A Velaryon", "A's cup"
				// or "A walks away". Require an object boundary after the name.
				const tail = object.slice(name.length).trim();
				if (name && (!tail || /^(?:as|before|while|when|by|at|in|on|with|from|for|to|near|against|gently|carefully)\b/.test(tail))) {
					participants.push(name);
				} else if (/^(?:her|him|them|you)$/.test(object)) {
					unknownTarget = true;
					participants.push(object);
				}
			}
			unresolvedAudience ||= parts.length > 8 || objects > 1 && participants.length - before < objects;
			if (!line) continue;
		}
		const verb = cue.exec(line);
		if (verb && !/\b(?:about|whether|if|to)\s*$/i.test(line.slice(0, verb.index))
			&& !exactMentions(others, line.slice(0, verb.index)).matches.length) {
			explicit = true;
			const request = line.slice(verb.index + verb[0].length).split(/["“”]/, 1)[0];
			const lead = request.split(topic, 1)[0];
			// Only split the recipient list. In "ask A about B and her faith"
			// the conjunction is part of the topic. A witness or an elliptical
			// follow-up ("about faith, then B") can still share the exchange.
			const parts = lead.split(joint, 5);
			unresolvedAudience ||= parts.length > 4 || /\s+(?:and|&|or|then)\s*$/i.test(lead)
				|| /\b(?:in front of|within earshot of|in the presence of)\s+\S/i.test(request)
				|| /,\s*(?:and\s+)?then\s+\S/i.test(request.slice(lead.length));
			// Accept "ask A, then B" and "ask A and B". A subsequent
			// subject in "tell A B has arrived" is not an addressee.
			const named = new Set<string>();
			for (const part of parts.slice(0, 4)) {
				if (!part.trim()) continue;
				const target = exactMentions(others, part);
				if (target.matches.length) {
					// "A and A's sister" has two recipients, even when
					// both fragments resolve to the same name.
					const id = target.matches[0].id;
					unresolvedAudience ||= named.has(id);
					named.add(id);
					targets.push(id);
				} else if (!target.ambiguous) {
					unknownTarget = true;
					targets.push(part);
				}
			}
			continue;
		}
		vocative(line);
	}
	// Spoken addressees own the reply and recall scope before physical participants.
	const text = [...targets,...participants].join(' ');
	// A solitary pronoun may resolve to the last question's speaker. No
	// such inference can account for the missing half of a joint address.
	unresolvedAudience ||= unknownTarget && targets.length + participants.length > 1;
	const disengaged = /\b(?:turn away|walk away|leave the room|change the subject|finish my meal|ignore (?:her|him|them|the question))\b/i.test(narrative);
	return { text, explicit: explicit || targets.length > 0, pronoun: /^(?:her|him|them|you)$/.test(normalize(text)), disengaged, unresolvedAudience };
}

export function focusScene(ctx: TurnContext, action: string, registry: SceneRegistry, position: number): SceneFocus {
	const scope = sceneScope(ctx, position);
	const {storyId, revision} = scope;
	const people = registry.entities.filter(e => e.type === 'character' && visibleEntity(e, storyId, revision, scope));
	const playerId = people.find(e => e.id === ctx.story.settings?.playerEntityId)?.id ?? people.find(isPlayerCharacterRecord)?.id ?? null;
	const povId = ctx.scenePov ? ctx.sceneActorId ?? null : null;
	const others = people.filter(e => e.id !== playerId && (!ctx.scenePov || e.id === povId));
	const { matches, ambiguous } = exactMentions(others, action);
	const route = addressText(action, others);
	const recipients = ctx.scenePov ? (povId && others.some(row => row.id === povId) ? [povId] : [])
		: exactMentions(others, route.text).matches.map(row => row.id);
	const addressed = recipients.slice(0, 3);
	const recent = ctx.recentEntries.filter(e => e.type === 'narration' && visibleSource(e, scope) && !isParallelPovEntry(e));
	const checkpoint = ctx.sceneCheckpoint;
	const compatible = !ctx.scenePov && !ctx.timeSkip && (!checkpoint || (checkpoint.storyId === storyId
		&& checkpoint.locationId === ctx.story.currentLocationId && (checkpoint.sceneAfter ?? null)===(ctx.sceneAfter ?? null)));
	const latest = recent.at(-1);
	// The checkpoint job can lag the last line. Use the same speech parser,
	// one attributed question at a time, until that exact entry is covered.
	const pending = compatible && latest && latest.position > (checkpoint?.sourceEnd ?? -1)
		? sourceSentences(latest.content).slice(-12).filter(line=>line.includes('?')).flatMap(content =>
			extractSceneExchanges([{...latest,content}],people.find(p=>p.id===playerId)?.name)) : [];
	const open = !compatible ? [] : [...checkpoint?.exchanges ?? [],...pending].flatMap(exchange => {
		if (exchange.status === 'answered' || exchange.resolution) return [];
		const q = exchange.question;
		const row = recent.find(e => e.id === q.sourceEntryId && e.position === q.position);
		if (!row || !q.speaker || !row.content.includes(q.text)) return [];
		if (q.addressee && normalize(q.addressee) !== 'player') {
			const receiver = exactMentions(people, q.addressee);
			if (receiver.ambiguous || receiver.matches.length !== 1 || receiver.matches[0].id !== playerId) return [];
		}
		const speaker = exactMentions(others, q.speaker);
		if (speaker.matches.length !== 1 || speaker.ambiguous) return [];
		return [{speakerId: speaker.matches[0].id, entryId: row.id, text:q.text}];
	}).slice(-4);
	const tentative: string[] = [];
	if (!ctx.scenePov && !ambiguous && !addressed.length && !ctx.timeSkip) {
		const scene = recent.at(-1)?.content ?? '';
		const tokens = normalize(route.explicit ? route.text : action).split(' ');
		const nearby = exactMentions(others, scene).matches;
		const guesses = (route.explicit || tokens.length === 1) ? nearby.filter(row =>
			tokens.some(word => oneEdit(word, normalize(row.name)))) : [];
		if (guesses.length === 1) tentative.push(guesses[0].id);
		if ((route.pronoun || !route.explicit && !matches.length) && !route.disengaged && !guesses.length
			&& open.length && tokens.length <= 12 && new Set(open.map(q => q.speakerId)).size === 1) {
			addressed.push(open.at(-1)!.speakerId);
		}
	}
	const inherited = normalize(action).split(' ').length <= 12
		? open.filter(q => addressed.includes(q.speakerId)).at(-1)?.text : '';
	return { ...scope, position, playerId, povId, locationId: ctx.scenePov ? ctx.sceneLocationId ?? null : ctx.story.currentLocationId,
		explicitAddress: route.explicit, mentioned: matches.map(row => row.id), disengaged: route.disengaged, cutaway: !!ctx.scenePov,
		...(route.unresolvedAudience || recipients.length > 3 ? {unresolvedAudience:true} : {}),
		addressed, topics: topicsFor([action, inherited].filter(Boolean).join(' ')), open, tentative, ambiguous };
}

/** Some legacy agreements kept an active status after an explicit withdrawal.
 * Distinguish that from a live charter describing the instrument it replaced. */
export function retiredTerms(text: string): boolean {
	const clauses = text.split(/[.;!\n]|\b(?:and|but|while|whereas)\b/i);
	const operative = clauses.some(clause => /\b(?:governs?|applies|covers?|grants?|owes?|exempts?|remains? in force|supersedes|replaces)\b/i.test(clause));
	return clauses.some(clause => {
		const status = /\b(?:abandoned|withdrawn|rejected|superseded|cancelled|canceled|annulled|revoked)\b/i.exec(clause);
		if (!status || clause.includes('?')) return false;
		const before = clause.slice(0, status.index);
		const after = clause.slice(status.index + status[0].length);
		if (/\b(?:not|never|if|unless|until|could|would|may|might|will|shall)\b[^,:]{0,40}$/i.test(before)) return false;
		// An adjective can describe an object covered by the grant, e.g. an abandoned port.
		if (/\b(?:an?|the)\s*$/i.test(before) && /^\s+\w/.test(after)
			&& !/\b(?:proposal|agreement|pact|treaty|charter|terms|plan|arrangement|promise|obligation|offer)\b/i.test(after)) return false;
		// "This charter superseded the old treaty" vs "This charter was superseded by ..."
		if (/^superseded$/i.test(status[0]) && /^\s+(?:the|an?|all|any|old|prior|previous|earlier|former)\b/i.test(after)) return false;
		if (operative && (/\b(?:old|previous|prior|earlier|former|original)\b/i.test(before)
			|| /^\s+(?:old|previous|prior|earlier|former|original)\b/i.test(after))) return false;
		return true;
	});
}

export function relevantTerms(rows: Agreement[], focus: SceneFocus, text: string, actors: Entity[], limit = 5) {
	const parties = new Set(actors.flatMap(row => [row.name, row.id, ...characterAliases(row)]).map(normalize));
	const topics = topicsFor(text).filter(word => !parties.has(word));
	return rows.flatMap(row => {
		if (!visibleSource(row, focus) || !isCurrentAgreement(row)) return [];
		if (retiredTerms(row.terms)) return [];
		const score = overlaps(row.terms, topics);
		if (!score && !text.includes(row.id)) return [];
		const involved = row.parties.some(p => parties.has(normalize(p)));
		return [{row, score: score + (involved ? 2 : 0)}];
	}).sort((a,b) => b.score - a.score || b.row.serverVersion - a.row.serverVersion || a.row.id.localeCompare(b.row.id))
		.slice(0,limit).map(({row}) => row);
}
