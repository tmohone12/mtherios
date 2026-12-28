import type { CampaignStateFact } from '$lib/contracts/campaignState';
import type { TurnContext } from '../turn/context';
import { completedAction, proposition, sourceSentences } from './integrityEvidence';
import { exactMentions, type Entity } from './selection';

// Input rows have already passed time, branch, correction and audience checks.
// Never let a withheld row settle a tie or even make a tie visible.
const priority = { scene: 0, state: 1, timeline: 2, canon: 3, summary: 4 };
type Evidence = { tier: keyof typeof priority; value: string; source: string; position: number };
export function resolveCurrent<T extends Evidence>(candidates: T[]) {
	const rows = candidates.filter(row => row.value.trim()).sort((a,b) =>
		priority[a.tier] - priority[b.tier] || b.position - a.position || a.source.localeCompare(b.source));
	const first = rows[0];
	if (!first) return {status:'absent'} as const;
	const tied = rows.filter(row => row.tier === first.tier && row.position === first.position);
	if (tied.some(row => proposition(row.value) !== proposition(first.value))) return {status:'unresolved'} as const;
	return {status:'resolved', row:first} as const;
}

export function resolveCampaignFacts(facts: CampaignStateFact[]) {
	const groups = new Map<string, CampaignStateFact[]>();
	for (const fact of facts) {
		const group = groups.get(fact.key) ?? [];
		group.push(fact);
		groups.set(fact.key,group);
	}
	return [...groups.values()].flatMap(group => {
		const result = resolveCurrent(group.map(fact => ({
			tier:'state' as const, value:fact.kind + ' ' + fact.statement, position:fact.sourcePosition, source:fact.sourceEntryId, fact,
		})));
		return result.status === 'resolved' ? [result.row.fact] : [];
	});
}

type Entry = TurnContext['recentEntries'][number];

/** Recognize only a direct present-tense description of this individual. No
 * appearance-to-inventory conversion, no updates, no template defaults. */
export function currentPresentation(actor:Entity, people:Entity[], latest?:Entry) {
	const rows:Evidence[] = [];
	const add = (tier:Evidence['tier'], value:unknown, source:string, position=0) => {
		if (typeof value === 'string' && value.trim()) rows.push({tier,value,source,position});
	};
	// An explicit clear overrides old metadata just as a new value does.
	if (Object.hasOwn(actor.state,'presentation')) add('state',actor.state.presentation,actor.id);
	else add('canon',actor.metadata.presentation,actor.id);
	if (latest) for (const sentence of sourceSentences(latest.content)) {
		const match = /^([^,.:!?“”"'[\]\n]{1,80}?)\s+(?:wears|is wearing|is dressed in)\s+([^.!?\n]{1,180})[.!]?$/iu.exec(sentence);
		if (!match || !completedAction(latest.content,sentence) || /\b(?:not|no longer|nothing|yesterday|once|usually|always|sometimes|or)\b/i.test(sentence)) continue;
		const named = exactMentions(people,match[1]);
		if (!named.ambiguous && named.matches.length === 1 && named.matches[0].id === actor.id
			&& [actor.id,actor.name,...(Array.isArray(actor.state.aliases) ? actor.state.aliases : [])]
				.some(label => typeof label === 'string' && label.toLowerCase() === match[1].toLowerCase())) {
			add('scene',match[2],latest.id,latest.position);
		}
	}
	return resolveCurrent(rows);
}
