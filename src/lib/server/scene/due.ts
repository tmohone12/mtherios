import type { GmTimelineBrief, GmTimelineBriefEvent } from '$lib/contracts/memory';
import { isCurrentAgreement } from '$lib/contracts/agreements';
import { isParallelPovEntry } from '$lib/services/ai/context/parallelPov';
import { isFactionCueCandidate, supportedDueEventFeedback, type DueEventCandidate, type DueEventFeedback } from '../events/dueEventFeedback';
import { isNarrativeTimelineEvent, isPlayerNpcBackgroundEvent, selectDueTimelineEvents } from '../events/timeline';
import { WORLD_CLOCK_BRANCH, type WorldClockState } from '../events/worldClock';
import { isOocControlText, memoryQueryTokens } from '../memory/ranking';
import type { TurnContext } from '../turn/context';
import { assertedSentence, completedAction } from './integrityEvidence';
import { normalize, retiredTerms, sceneScope, visibleEntity, visibleSource } from './selection';

type Event = TurnContext['events'][number];
type Clock = Pick<WorldClockState, 'storyId' | 'branch' | 'minutes'> & Partial<Pick<WorldClockState, 'label'>>;
const prospective = /\b(?:soon|later|upcoming|pending|scheduled|expects?|expected|anticipates?|intended|vow(?:s|ed)?|agrees?|agreed|when|until|provided|about to|going to|ready to|prepar(?:es?|ed|ing) to|next|forthcoming)\b/i;
const delay = /\b(?:in|within|after)\s+(?:[\w-]+\s+){0,3}(?:minutes?|hours?|days?|nights?|weeks?|months?|years?|moons?|seasons?|fortnights?)\b/i;
const indirect = /\b(?:according to|in (?:a |the )?(?:vision|memory|story|dream)|dreamed|foresees?|envisions?|supposedly|hearsay)\b/i;

// A voyage has a direction. Matching a port and a verb independently would
// also match leaving that port, or leaving a map of it on the table.
function destination(text: string) {
	const route = /\b(?:leaves?|left|depart(?:s|ed)?|sail(?:s|ed)?|sets? sail|sets? out|heads?|headed)\s+(?:for|to|towards?)\s+([^,.!?;\n]+)/i.exec(text);
	return route && normalize(route[1].split(/\s+(?:at|on|in|by|with|during|under|via|and|before|after|when|once|if|until)\s+/i, 1)[0]);
}

/** Only count the main event, never a qualifying clause ("when the ship is
 * ready"). A direct quote of a prerequisite does not complete the event. */
function matchesEvent(candidate: DueEventCandidate, span: string, sentence: string) {
	const terms = (text: string) => new Set(memoryQueryTokens(text.replace(/\bleft for\b/gi, 'leave for'))
		.map(word => word.length > 4 ? word.replace(/s$/, '') : word));
	const main = candidate.body.split(/\b(?:when|unless|once|provided|after|before|while|until|if)\b/i, 1)[0];
	const port = destination(main);
	if (port && (port !== destination(span) || port !== destination(sentence))) return false;
	const body = terms(main);
	const title = terms(candidate.title);
	const source = terms(span);
	const hits = [...body].filter(word => source.has(word));
	const titleHits = [...title].filter(word => source.has(word));
	return titleHits.length > 0 && hits.length >= Math.min(body.size, 3) && new Set([...hits, ...titleHits]).size >= 2;
}

/** The ordinary exact-span and quoted-speech checks still run. The scoped
 * path also rejects unrelated passages, unresolved alternatives and clashes
 * between verdicts. Only the existing receipt transaction can commit a row. */
export function guardDueFeedback(candidates: readonly DueEventCandidate[], feedback: readonly DueEventFeedback[], narration: string): DueEventFeedback[] {
	const eligible = new Map(candidates.filter(row => ['scheduled', 'due'].includes(row.status)).map(row => [row.id, row]));
	const supported = new Map(supportedDueEventFeedback([...eligible.values()], [...feedback], narration).map(row => [row.id, row]));
	return [...eligible].map(([id, candidate]): DueEventFeedback => {
		const uncertain: DueEventFeedback = { id, outcome: 'uncertain', evidenceSpan: '' };
		const answer = supported.get(id);
		if (!answer || feedback.filter(row => row.id === id).length !== 1) return uncertain;
		const { outcome, evidenceSpan } = answer;
		if (outcome === 'deferred' || outcome === 'uncertain') return { id, outcome, evidenceSpan: '' };
		if (outcome === 'signal') return { id, outcome, evidenceSpan };
		if (isFactionCueCandidate(id)) return uncertain;
		const sentence = completedAction(narration, evidenceSpan);
		if (!sentence || prospective.test(sentence) || delay.test(sentence) || indirect.test(sentence)
			|| !matchesEvent(candidate, evidenceSpan, sentence)) return uncertain;
		return { id, outcome, evidenceSpan };
	});
}

/** The queue still owns promotion and completion. A brief is only an ID shortlist:
 * check it against the same world snapshot as the turn, never a fresh lookup
 * after generation. No new candidate can be created by this filter. */
export function scopeDueEvents(ctx: TurnContext, brief: GmTimelineBrief, clock?: Clock | null, position?: number): GmTimelineBrief {
	const { id: storyId, currentTurn, currentWorldTime, serverVersion } = ctx.story;
	const result: GmTimelineBrief = { storyId, currentTurn, currentWorldTime,
		dueEvents: [], scheduledEvents: [], recentEvents: [], npcEvents: [] };
	if (ctx.scenePov || brief.storyId !== storyId || brief.currentTurn !== currentTurn || brief.currentWorldTime !== currentWorldTime) return result;

	const scope = sceneScope(ctx, position ?? ctx.recentEntries.reduce((last, row) =>
		row.storyId === storyId && row.serverVersion <= serverVersion ? Math.max(last, row.position) : last, 0));
	const entries = new Map(ctx.recentEntries.filter(row => visibleSource(row, scope)
		&& !isParallelPovEntry(row) && !isOocControlText(row.content)).map(row => [row.id, row]));
	const entities = new Set(ctx.entities.filter(row => visibleEntity(row, storyId, serverVersion, scope)).map(row => row.id));
	const factions = new Set(ctx.factions.filter(row => visibleSource(row, scope)
		&& (!row.entityId || entities.has(row.entityId))).map(row => row.id));
	const playerId = ctx.story.settings?.playerEntityId;
	const available = new Map(ctx.events.filter(row => visibleSource(row, scope) && isNarrativeTimelineEvent(row)
		&& !isPlayerNpcBackgroundEvent(row, typeof playerId === 'string' ? playerId : undefined)
		&& row.sourceEntryIds.every(id => entries.has(id))
		&& [...row.actorEntityIds, ...row.targetEntityIds, ...row.locationIds].every(id => entities.has(id))
		&& (!row.locationId || entities.has(row.locationId)) && row.factionIds.every(id => factions.has(id))).map(row => [row.id, row]));
	const commitments = new Set(ctx.agreements.filter(row => visibleSource(row, scope) && isCurrentAgreement(row)
		&& !retiredTerms(row.terms) && row.sourceEntryIds.every(id => entries.has(id))).map(row => row.id));

	function pending(row: Event): boolean {
		if (row.occurredTurn != null || row.id.startsWith('plot_event_') || row.metadata.plotBrain) return false;
		const { agreementId, prerequisiteEventIds, dueWorldMinutes } = row.metadata;
		if (agreementId != null && (typeof agreementId !== 'string' || !commitments.has(agreementId))) return false;
		// Optional authored dependencies must refer to committed events. A plan,
		// the pending event itself and a missing source cannot satisfy one.
		if (prerequisiteEventIds != null && (!Array.isArray(prerequisiteEventIds)
			|| !prerequisiteEventIds.every(id => typeof id === 'string' && available.get(id)?.status === 'committed'))) return false;
		if (Object.hasOwn(row.metadata, 'dueWorldMinutes')) {
			if (row.scheduledTurn !== null || !clock || clock.storyId !== storyId || clock.branch !== WORLD_CLOCK_BRANCH
				|| (clock.label !== undefined && clock.label !== currentWorldTime)
				|| !Number.isSafeInteger(clock.minutes) || typeof dueWorldMinutes !== 'number'
				|| !Number.isSafeInteger(dueWorldMinutes) || dueWorldMinutes < 0 || dueWorldMinutes > clock.minutes) return false;
		}
		if (row.type === 'betrayal' && row.metadata.sourceType === 'turn_timeline_event') {
			// Older classifier output can have converted an incentive into a plan.
			if (!row.sourceEntryIds.some(id => {
				const entry = entries.get(id);
				const sentence = entry?.type === 'narration' && assertedSentence(entry.content, row.body);
				return sentence && /\b(?:will|shall|intend(?:s|ed)? to|plan(?:s|ned)? to|vow(?:s|ed)? to)\b/i.test(sentence);
			})) return false;
		}
		return true;
	}

	const due = new Set(selectDueTimelineEvents([...available.values()], currentTurn)
		.filter(row => row.scheduledTurn === null || row.scheduledTurn <= currentTurn).map(row => row.id));
	const sent = new Set<string>();
	function retain(candidate: GmTimelineBriefEvent, phase: 'due' | 'scheduled' | 'committed') {
		const row = available.get(candidate.id);
		if (!row || sent.has(row.id) || candidate.status !== phase || candidate.title !== row.title || candidate.body !== row.body
			|| candidate.type !== row.type || candidate.visibility !== row.visibility || candidate.worldTime !== row.worldTime
			|| candidate.turnsUntilDue !== (row.scheduledTurn === null ? null : row.scheduledTurn - currentTurn)) return [];
		if (phase === 'due' ? !due.has(row.id) : row.status !== phase) return [];
		if (phase === 'scheduled' && (row.scheduledTurn == null || row.scheduledTurn <= currentTurn)) return [];
		if (phase !== 'committed' && !pending(row)) return [];
		sent.add(row.id);
		return [{ ...candidate, npcEntityIds: candidate.npcEntityIds.filter(id => entities.has(id)),
			locationIds: [...new Set([...row.locationIds, ...(row.locationId ? [row.locationId] : [])])], factionIds: [...row.factionIds] }];
	}
	result.dueEvents = brief.dueEvents.flatMap(row => retain(row, 'due'));
	result.scheduledEvents = brief.scheduledEvents.flatMap(row => retain(row, 'scheduled'));
	result.recentEvents = brief.recentEvents.flatMap(row => retain(row, 'committed'));
	// A legacy NPC digest can come from a text match, which does not prove receipt.
	return result;
}
