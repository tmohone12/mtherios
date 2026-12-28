import { isCurrentAgreement } from '$lib/contracts/agreements';
import { characterAliases } from '$lib/utils/characterState';
import { asRecord } from '../values';
import type { TurnContext } from '../turn/context';
import { effectiveHistoryEvent, effectiveHistoryFlags, excludedHistory, supersededSourceIds } from '../turn/continuityWindow';
import { proposition } from './integrityEvidence';
import type { ReviewedBinding } from './profiles';
import { exactMentions, normalize, retiredTerms, visibleEntity } from './selection';

const reasons = {
	retired_terms: 'Review this active agreement against its withdrawal language. Preserve its historical terms.',
	alias_collision: 'Check the owners before using this alias to identify a record.',
	wardrobe: 'Compare an outfit in appearance with the current presentation. Preserve the original description.',
	duplicate_fact: 'Check for repeated knowledge with the same holder and modality. Preserve the source references.',
	stale_goal: 'Review the goal against a recorded marriage. The original intent may still matter.',
	conflicting_rite: 'Check whether this open agreement and the recorded ceremony concern the same obligation.',
	uncertain_mapping: 'Verify the mapping against exactly one current, reviewed character in this campaign.',
};
export interface CharacterReview {
	kind: keyof typeof reasons;
	action: 'review';
	entityIds: string[];
	field: string;
	sources: string[];
	reason: string;
}

const visible = (value: unknown) => value === 'player_known' || value === 'public';
function openMetadata(meta: Record<string, unknown>): boolean {
	return !excludedHistory(meta) && !meta.sealed && !meta.hidden && !meta.private && !meta.superseded
		&& (meta.visibility == null || visible(meta.visibility))
		&& (!meta.originalMetadata || openMetadata(asRecord(meta.originalMetadata)));
}

function textRows(value: unknown, field: string) {
	if (typeof value === 'string') return [{ text: value, field }];
	if (!Array.isArray(value)) return [];
	return value.flatMap((text, i) => typeof text === 'string' && text.trim() ? [{ text, field: `${field}[${i}]` }] : []);
}

/** This runs on the supplied server snapshot. Issues identify fields to compare, never
 * contain prose, and are not patches. In particular no matching heuristic proves kinship. */
export function auditCharacters(ctx: TurnContext, bindings: readonly ReviewedBinding[] = []) {
	const { id: storyId, serverVersion: revision, currentTurn: turn } = ctx.story;
	const issues: CharacterReview[] = [];
	function review(kind: CharacterReview['kind'], entityIds: string[], field: string, sources: string[]) {
		issues.push({ kind, action: 'review', field, entityIds: [...new Set(entityIds)].sort(),
			sources: [...new Set(sources)].sort(), reason: reasons[kind] });
	}
	const retired = new Set(ctx.retractedSourceIds);
	const current = (row: { id: string; storyId: string; serverVersion: number; sourceEntryIds: string[] }) =>
		row.storyId === storyId && row.serverVersion <= revision && !retired.has(row.id) && !row.sourceEntryIds.some(id => retired.has(id));
	const events = ctx.events.filter(event => current(event) && visible(event.visibility)
		&& openMetadata(event.metadata) && effectiveHistoryEvent(event, turn, true));
	for (const id of supersededSourceIds(events.filter(event => event.type === 'correction'))) retired.add(id);
	const rows = ctx.entities.filter(row => current(row) && visibleEntity(row, storyId, revision)
		&& !['archived', 'merged', 'retired'].includes(row.status) && openMetadata(row.metadata) && effectiveHistoryFlags(row.metadata, turn, true));
	const owners = new Map<string, Set<string>>();
	for (const row of rows) {
		for (const label of [row.name, ...characterAliases(row)].map(normalize).filter(Boolean)) {
			const ids = owners.get(label) ?? new Set<string>();
			ids.add(row.id);
			owners.set(label, ids);
		}
	}
	for (const ids of owners.values()) {
		if (ids.size > 1) review('alias_collision', [...ids], 'aliases', [...ids].map(id => 'entity:' + id));
	}
	const people = rows.filter(row => row.type === 'character');
	const peopleIds = new Set(people.map(row => row.id));
	const matches = new Map<string, number[]>();
	for (const [i, binding] of bindings.entries()) {
		if (!binding.reviewed || !peopleIds.has(binding.entityId)) {
			review('uncertain_mapping', [], 'bindings', ['binding:' + i]);
			continue;
		}
		const indexes = matches.get(binding.entityId) ?? [];
		indexes.push(i);
		matches.set(binding.entityId, indexes);
	}
	for (const [id, indexes] of matches) {
		if (indexes.length > 1) review('uncertain_mapping', [id], 'bindings', indexes.map(i => 'binding:' + i));
	}

	const married = new Map<string, string[]>();
	const terms = new Map(ctx.agreements.filter(a => current(a) && isCurrentAgreement(a)
		&& ['known', 'public', 'player_known'].includes(a.secrecy)).map(a => [a.id, a]));
	for (const row of terms.values()) if (retiredTerms(row.terms)) {
		review('retired_terms', [], 'status', ['agreement:' + row.id]);
		terms.delete(row.id);
	}
	for (const event of events) {
		if (!current(event) || event.type !== 'marriage' || !event.sourceEntryIds.length
			|| /\?|\b(?:promise[sd]?|propos\w+|betroth\w*|future|would|will|plan\w*|pending|never|not)\b/i.test(event.body)) continue;
		const pair = [...new Set([...event.actorEntityIds, ...event.targetEntityIds])];
		if (pair.length !== 2 || !pair.every(id => peopleIds.has(id))) continue;
		for (const id of pair) {
			const source = married.get(id) ?? [];
			source.push('event:' + event.id);
			married.set(id, source);
		}
		// The same people may deliberately plan several ceremonies. Only an explicit
		// agreement ID can tie a completed ceremony to an apparently pending one.
		const agreement = terms.get(String(event.metadata.agreementId ?? ''));
		if (agreement) review('conflicting_rite', pair, 'status', ['event:' + event.id, 'agreement:' + agreement.id]);
	}
	for (const row of people) {
		const state = row.state, meta = row.metadata;
		const handle = (field: string) => `entity:${row.id}#${field}`;
		const source = (key: string) => state[key] == null ? 'metadata.' + key : 'state.' + key;
		for (const { field, text } of textRows(state.appearance ?? meta.appearance, source('appearance'))) {
			if (/\b(?:wears?|wearing|dressed in|clad in|garbed in|gown|cloak|tunic|robes?|uniform|outfit)\b/i.test(text)) {
				review('wardrobe', [row.id], field, [handle(field)]);
			}
		}
		const memories = new Map<string, string[]>();
		function collect(value: unknown, field: string, kind: string) {
			for (const item of textRows(value, field)) {
				const text = proposition(item.text);
				if (!text) continue;
				const key = kind + '/' + text;
				const sources = memories.get(key) ?? [];
				sources.push(handle(item.field));
				memories.set(key, sources);
			}
		}
		collect(state.knownFacts ?? meta.knownFacts, source('knownFacts'), 'knows');
		const memory = ['eventMemory', 'npcEventMemory'].find(key => state[key] != null)
			?? ['eventMemory', 'npcEventMemory'].find(key => meta[key] != null);
		if (memory) {
			const data = asRecord(state[memory] ?? meta[memory]);
			for (const kind of ['knows', 'knew', 'saw', 'did']) collect(data[kind], source(memory) + '.' + kind, kind);
		}
		for (const sources of memories.values()) {
			if (sources.length > 1) review('duplicate_fact', [row.id], 'knowledge', sources);
		}
		if (!married.size) continue;
		for (const key of ['goals', 'goal', 'motivations']) {
			for (const { field, text } of textRows(state[key] ?? meta[key], source(key))) {
				if (!/\b(?:marry|betroth|matchmaking|unwed|unmarried|(?:arrange|secure|find|seek)\b.{0,40}\b(?:match|husband|wife|marriage|bride|groom))\b/i.test(text)) continue;
				const { matches, ambiguous } = exactMentions(people, text);
				if (ambiguous) continue;
				const targets = (matches.length ? matches : [row]).filter(target => married.has(target.id));
				if (targets.length) review('stale_goal', [row.id, ...targets.map(target => target.id)], field,
					[handle(field), ...targets.flatMap(target => married.get(target.id)!)]);
			}
		}
	}
	issues.sort((a, b) => a.kind.localeCompare(b.kind) || a.sources.join('|').localeCompare(b.sources.join('|')));
	return { dryRun: true as const, storyId, revision, issues };
}
