import { z } from 'zod';
import { loreKinship, lorePredicates, loreSocial, symmetricRelationships } from '$lib/contracts/loreRelationships';
import type { agreements, entities, npcBeliefs, relationships, storyEntries, storyEvents } from '$lib/server/db/schema';
import { isCurrentAgreement } from '$lib/contracts/agreements';
import { isParallelPovEntry } from '$lib/services/ai/context/parallelPov';
import { characterAliases } from '$lib/utils/characterState';
import { asRecord, asStringArray } from '$lib/server/values';
import { isOocControlText } from '$lib/server/memory/ranking';
import { completedAction, hasReceipt, identityKey, partyReceipt, proposition, sourceSentence } from './integrityEvidence';
import { positionBounded, retiredTerms, visibleEntity, visibleMetadata, visibleSource, withRetractions } from './selection';

const id = z.string().min(1).max(256).regex(/^[^\s\[\]\x00-\x1f]+$/u);
const position = z.number().int().nonnegative();
const revision = z.number().int().positive();
export const narrationEvidence = z.object({
	kind: z.enum(['event', 'relationship', 'agreement', 'entry']),
	id, entryId: id, quote: z.string().min(1).max(1200).refine(value => value.trim().length > 0),
	/** UTF-16 offset in the unmodified narration, required for repeated quotes. */
	start: position.optional(),
}).strict();
// Author facts are decisions recorded at a library revision. They have no
// passage, are never fetched as transcript and cannot attest to an event.
const authorEvidence = z.strictObject({
	kind: z.literal('author'), id, entryId: z.literal(''),
	quote: z.string().max(480).regex(/^[^<>\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]*$/u),
	start: z.never().optional(),
});
const authorPredicates = new Set<string>([...loreKinship, ...loreSocial, 'heads']);
const link = z.object({
	id, storyId: id, sourceId: id, targetId: id,
	predicate: z.enum(lorePredicates),
	recordedRevision: revision,
	fromPosition: position, untilPosition: position.optional(),
	status: z.enum(['active', 'closed', 'revoked']),
	visibility: z.enum(['public', 'audience']),
	/** Availability and actual receipt are separate, even for a public record. */
	audienceIds: z.array(id).min(1).max(128),
	evidence: z.union([narrationEvidence, authorEvidence]),
	topics: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
	/** An approved, verbatim part of the agreement, not the entire agreement by default. */
	clause: z.string().min(1).max(1200).optional(),
}).strict();

function validLink(row: Omit<z.infer<typeof link>, 'storyId' | 'recordedRevision'>) {
	return row.sourceId !== row.targetId && (row.status !== 'closed' || row.untilPosition !== undefined)
		&& (row.untilPosition === undefined || row.fromPosition < row.untilPosition
			|| (row.status !== 'active' && row.fromPosition === row.untilPosition))
		&& (row.clause === undefined || row.evidence.kind === 'agreement')
		&& (row.evidence.kind !== 'author' || (row.evidence.id === row.id && authorPredicates.has(row.predicate)
			&& (row.predicate !== 'other' || row.evidence.quote.trim().length > 0)))
		&& !row.id.startsWith('db:');
}
export const reviewedLinkSchema = link.refine(validLink, 'Invalid endpoints, interval, ID or agreement clause');
export const reviewedLinkInputSchema = link.partial({ storyId: true, recordedRevision: true })
	.refine(validLink, 'Invalid endpoints, interval, ID or agreement clause');
export type ReviewedLink = z.infer<typeof reviewedLinkSchema>;
export type ReviewedLinkInput = z.infer<typeof reviewedLinkInputSchema>;

type Entity = Pick<typeof entities.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'type' | 'name' | 'visibility' | 'status'>
	& Partial<Pick<typeof entities.$inferSelect, 'state' | 'metadata' | 'sourceEntryIds' | 'sourcePatchIds' | 'sourceEventIds'>> & { aliases?: string[] };
type Entry = Pick<typeof storyEntries.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'content' | 'position' | 'type'>
	& Partial<Pick<typeof storyEntries.$inferSelect, 'metadata' | 'parentId' | 'branchId'>>;
type Relationship = Pick<typeof relationships.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'type' | 'sourceEntityId'
	| 'targetEntityId' | 'metadata' | 'sourceEntryIds'> & Partial<Pick<typeof relationships.$inferSelect, 'sourcePatchIds' | 'sourceEventIds' | 'label'>>;
type Event = Pick<typeof storyEvents.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'type' | 'status' | 'visibility' | 'metadata'
	| 'sourceEntryIds' | 'actorEntityIds' | 'targetEntityIds'> & Partial<Pick<typeof storyEvents.$inferSelect, 'createdTurn' | 'occurredTurn' | 'sourcePatchIds'>>;
type Agreement = Pick<typeof agreements.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'parties' | 'terms' | 'status'
	| 'sourceEntryIds' | 'secrecy'> & Partial<Pick<typeof agreements.$inferSelect, 'sourcePatchIds' | 'sourceEventIds'>>;
type Belief = Pick<typeof npcBeliefs.$inferSelect, 'id' | 'storyId' | 'serverVersion' | 'believerEntityId' | 'belief'
	| 'visibility' | 'sourceEntryIds'> & Partial<Pick<typeof npcBeliefs.$inferSelect, 'sourcePatchIds' | 'sourceEventIds'>>;

/** One snapshot. Rows, including source text, are never fetched lazily during a walk. */
export interface SceneGraphInput {
	storyId: string;
	revision: number;
	turn?: number;
	position?: number;
	branchId?: string | null;
	retractedSourceIds?: readonly string[];
	entities: readonly Entity[];
	entries: readonly Entry[];
	relationships?: readonly Relationship[];
	events?: readonly Event[];
	agreements?: readonly Agreement[];
	beliefs?: readonly Belief[];
	links?: readonly ReviewedLink[];
}

export interface GraphReview {
	id: string;
	reason: 'untyped' | 'ambiguous' | 'missing_source' | 'stale' | 'invalid' | 'unverified_audience';
}

/** Only these receipts are returned to the caller of an actor-scoped query. */
export interface ScenePathEdge {
	id: string;
	sourceId: string;
	targetId: string;
	predicate: ReviewedLink['predicate'] | 'belief';
	recordedRevision: number;
	fromPosition: number;
	evidence: { kind: ReviewedLink['evidence']['kind'] | 'belief'; id: string; entryId: string; start: number; end: number };
}

/** Server-only rebuild data. A receipt, a specific audience and its safe text are kept together. */
export interface SceneLink extends ScenePathEdge {
	storyId: string;
	status: ReviewedLink['status'];
	untilPosition?: number;
	visibility: ReviewedLink['visibility'];
	audienceIds: string[];
	topics: string[];
	text: string;
}

const canonicalPredicate = new Map<string, ReviewedLink['predicate']>([
	['spouse', 'spouse'], ['sibling', 'sibling'], ['parent', 'parent'], ['child', 'child'], ['leader-of', 'heads'],
]);

/** Explicit review can attach a social label to a sourced record. The old
 * "related-to" text by itself still establishes no family or social bond. */
export function recordPredicates(type: string): ReviewedLink['predicate'][] {
	const typed = canonicalPredicate.get(type);
	if (typed) return [typed];
	if (type === 'related-to') return [...loreKinship, ...loreSocial];
	if (type === 'allied-with') return ['ally'];
	if (type === 'enemy-of') return ['enemy'];
	return loreSocial.filter(kind => kind === type);
}

/** Existing extractor claims carry an audience per claim, never for the event body. */
function claims(row: Event) {
	const values = row.metadata?.actorClaims;
	return Array.isArray(values) && values.length <= 3 ? values.map(asRecord) : [];
}

/** Most snapshots need only their adjacency index. An imported canonical
 * source may itself have dates independent of the reviewed edge interval.
 * Retain frozen inputs only then, for reads at other historical positions. */
export function datedSources(input: SceneGraphInput) {
	if (!input.entities.some(row => positionBounded(row.metadata))
		&& !input.entries.some(row => positionBounded(row.metadata))
		&& !input.relationships?.some(row => positionBounded(row.metadata))
		&& !input.events?.some(row => positionBounded(row.metadata) || claims(row).some(claim => positionBounded(claim)))) return;
	return structuredClone({ ...input, entities: input.entities.map(row => ({
		...row, state: { gender: row.state?.gender }, aliases: characterAliases(row),
	})) });
}

/** Only fetch entries that can substantiate a typed edge or audience-scoped claim. */
export function sceneGraphSourceEntryIds(input: Omit<SceneGraphInput, 'entries'>): string[] {
	const ids = new Set<string>();
	const local = (row: { storyId: string; serverVersion: number }) => row.storyId === input.storyId && row.serverVersion <= input.revision;
	for (const row of input.links ?? []) {
		if (row.storyId === input.storyId && row.recordedRevision <= input.revision && row.status !== 'revoked'
			&& row.evidence.kind !== 'author') ids.add(row.evidence.entryId);
	}
	for (const row of input.relationships ?? []) {
		if (local(row) && canonicalPredicate.has(row.type) && row.metadata.knowledgeEvidence) row.sourceEntryIds.forEach(id => ids.add(id));
	}
	for (const row of input.events ?? []) {
		if (!local(row) || row.status !== 'committed') continue;
		for (const claim of claims(row)) {
			for (const id of asStringArray(claim.sourceEntryIds)) if (row.sourceEntryIds.includes(id)) ids.add(id);
		}
	}
	for (const row of input.beliefs ?? []) if (local(row)) row.sourceEntryIds.forEach(id => ids.add(id));
	return [...ids].sort();
}

const visible = (value: unknown) => value === 'public' || value === 'player_known';
const kin = new Set<string>(loreKinship);
const social = new Set<string>(loreSocial);

/** A typed legacy row still needs an assertion about these two people.
 * Replace unambiguous names with fixed tokens before checking word order.
 * Unsupported constructions stay available for explicit review. */
function assertsRelation(predicate: ReviewedLink['predicate'], quote: string, from: string[], to: string[]) {
	let clause = ' ' + identityKey(quote).replace(/'s\b/g, " 's") + ' ';
	for (const [labels, marker] of [[from, '@A'], [to, '@B']] as const) {
		const match = labels.sort((a,b) => b.length - a.length).find(name => clause.includes(' ' + name + ' '));
		if (!match) return false;
		clause = clause.replace(' ' + match + ' ', ' ' + marker + ' ');
	}
	if (clause.indexOf('@B') < clause.indexOf('@A')) {
		clause = clause.replace(/@[AB]/g, token => token === '@A' ? '@B' : '@A');
		if (predicate === 'parent') predicate = 'child';
		else if (predicate === 'child') predicate = 'parent';
		else if (predicate === 'heads') return false;
	}
	switch (predicate) {
		case 'spouse': return /@A (?:(?:weds?|marries|married|is married to|is (?:the )?(?:wife|husband|spouse) of) @B|and @B (?:are married|are spouses|wed)|is @B 's (?:wife|husband|spouse)) /.test(clause);
		case 'sibling': return /@A (?:and @B are (?:sisters|brothers|siblings)|is (?:the )?(?:sister|brother|sibling) of @B|is @B 's (?:sister|brother|sibling)) /.test(clause);
		case 'parent': return /@A is (?:(?:the )?(?:mother|father|parent) of @B|@B 's (?:mother|father|parent)) /.test(clause);
		case 'child': return /@A is (?:(?:the )?(?:son|daughter|child) of @B|@B 's (?:son|daughter|child)) /.test(clause);
		case 'heads': return /@A (?:heads|leads|is (?:the )?(?:head|leader) of) @B /.test(clause);
		default: return false;
	}
}

function witnessedRelation(quote: string, endpoints: string[]) {
	const text = ' ' + identityKey(quote) + ' ';
	const starts = endpoints.map(name => text.indexOf(' ' + name + ' ')).filter(at => at >= 0);
	const before = text.slice(0, Math.min(...starts)).trim();
	// Watching another activity before a marriage is not watching that marriage.
	return /\b(?:watches|watch|watched|sees?|saw|witness(?:es|ed)?|hears?|heard|learns?|learned|knows?|knew)(?: as| that)?$/.test(before);
}

/** Exact prose comparison, with no punctuation folding or whitespace repair. */
function exactStart(value: string, quote: string, offset?: number): number | undefined {
	if (!quote.trim()) return;
	if (offset !== undefined) return value.startsWith(quote, offset) ? offset : undefined;
	const match = value.indexOf(quote);
	return match !== -1 && value.indexOf(quote, match + 1) === -1 ? match : undefined;
}

/** Count before hiding any participants. A witness or an unnamed third actor
 * makes the endpoints ambiguous even if only two people are visible. */
export function marriagePair(record: Event) {
	const pair = [...new Set([...record.actorEntityIds, ...record.targetEntityIds])];
	return record.type === 'marriage' && pair.length === 2 ? pair : undefined;
}

const references = (row: Entity) => [row.name, ...characterAliases(row)].map(identityKey).filter(Boolean);

/** Resolve a stored party ID first. A display name or alias is sufficient
 * only when it denotes a single entity in this scene's registry. */
export function relationshipIdentities(actors: Iterable<Entity>) {
	const ids = new Set<string>();
	const names = new Map<string, string | null>();
	for (const actor of actors) {
		ids.add(actor.id);
		for (const name of references(actor)) {
			if (!names.has(name)) names.set(name, actor.id);
			else if (names.get(name) !== actor.id) names.set(name, null);
		}
	}
	const identify = (name: string) => names.get(identityKey(name)) ?? undefined;
	const resolveParty = (party: string) => ids.has(party) ? party : identify(party);
	return { ids, names, identify, resolveParty };
}

function canProject(row: ReviewedLink, from: Entity | undefined, to: Entity | undefined,
	events: Map<string, Event>, relations: Map<string, Relationship>, agreements: Map<string, Agreement>,
	resolveParty: (text: string) => string | undefined): boolean {
	const { evidence: proof, predicate } = row;
	if ((kin.has(predicate) || social.has(predicate)) && (from?.type !== 'character' || to?.type !== 'character')) return false;
	if (proof.kind === 'agreement') {
		const record = agreements.get(proof.id);
		if (!record || !record.sourceEntryIds.includes(proof.entryId) || record.serverVersion > row.recordedRevision
			|| (row.status !== 'closed' && (!isCurrentAgreement(record) || retiredTerms(record.terms) || retiredTerms(row.clause ?? proof.quote)))
			|| !['public', 'known', 'player_known'].includes(record.secrecy)
			|| (row.clause && !record.terms.includes(row.clause))) return false;
		if (predicate === 'covers') return record.id === row.sourceId && to?.type === 'location';
		if (record.id !== row.targetId || !from) return false;
		if (predicate === 'beneficiary') return true;
		return predicate === 'party' && record.parties.some(party => resolveParty(party) === from.id);
	}
	if (!from || !to || ['covers', 'party', 'beneficiary'].includes(predicate)) return false;
	if (proof.kind === 'relationship') {
		const record = relations.get(proof.id);
		if (!record || record.serverVersion > row.recordedRevision || !record.sourceEntryIds.includes(proof.entryId)) return false;
		const direct = record.sourceEntityId === row.sourceId && record.targetEntityId === row.targetId;
		const reverse = symmetricRelationships.has(predicate)
			&& record.sourceEntityId === row.targetId && record.targetEntityId === row.sourceId;
		return (direct || reverse) && recordPredicates(record.type).includes(predicate);
	}
	if (proof.kind === 'event') {
		const record = events.get(proof.id);
		if (!record || record.serverVersion > row.recordedRevision || !record.sourceEntryIds.includes(proof.entryId)
			|| !visible(record.visibility)) return false;
		if (kin.has(predicate)) {
			const pair = marriagePair(record);
			return predicate === 'spouse' && !!pair && pair.includes(from.id) && pair.includes(to.id);
		}
		return record.actorEntityIds.includes(from.id) && record.targetEntityIds.includes(to.id);
	}
	// A reviewed speech act can quote a narration directly. A marriage needs
	// a completed event or a typed relationship, never a mention or a plan.
	return proof.id === proof.entryId && !kin.has(predicate);
}

/** Compile against the authoritative rows, again on every rebuild. The reviewed
 * mapping is an interpretation of a source, not a second way to keep it alive. */
export function compileSceneLinks(input: SceneGraphInput) {
	const { storyId, revision, turn, branchId, retractedSourceIds } = input;
	const position = input.position ?? input.entries.reduce((last, row) => row.storyId === storyId && row.serverVersion <= revision
		? Math.max(last, row.position) : last, 0);
	const scope = withRetractions({ storyId, revision, turn, branchId, position, retractedSourceIds }, input.events ?? []);
	const retired = new Set(scope.retractedSourceIds);
	const review: GraphReview[] = [];
	const links: SceneLink[] = [];
	const issue = (id: string, reason: GraphReview['reason']) => review.push({ id, reason });
	const current = (row: Parameters<typeof visibleSource>[0]) => visibleSource(row, scope);
	// A secret event or belief is never a public source. The sole exception is
	// an exact claim delivered to its named holder, checked below. Keep the
	// original visibility on the indexed row for reviewed link checks.
	const holderSource = (row: Event | Belief) => row.visibility === 'secret'
		? current({ ...row, visibility: undefined }) : current(row);
	const index = <T extends { id: string }>(rows: readonly T[] = []) => new Map(rows.map(row => [row.id, row]));
	const actors = index(input.entities.filter(row => visibleEntity(row, storyId, revision, scope)));
	const relations = index(input.relationships?.filter(current));
	const events = index(input.events?.filter(row => row.status === 'committed' && holderSource(row)));
	const agreements = index(input.agreements?.filter(current));
	const entries = index(input.entries.filter(row => row.type === 'narration' && current(row)
		&& !isParallelPovEntry(row) && !isOocControlText(row.content)));

	const { names, identify, resolveParty } = relationshipIdentities(actors.values());
	const named = (quote: string, actorId: string) => {
		const actor = actors.get(actorId);
		const words = ' ' + identityKey(quote) + ' ';
		return actor && references(actor).some(name => names.get(name) === actorId && words.includes(' ' + name + ' '));
	};
	const reviewed = new Set<string>();
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	const rows = (input.links ?? []).filter(row => row.storyId === input.storyId && row.recordedRevision <= input.revision);
	for (const row of rows) {
		if (seen.has(row.id)) duplicates.add(row.id);
		seen.add(row.id);
	}
	for (const raw of rows) {
		const parsed = reviewedLinkSchema.safeParse(raw);
		if (!parsed.success) { issue(raw.id, 'invalid'); continue; }
		const row = parsed.data;
		const proof = row.evidence;
		// A revoked or closed annotation must not be resurrected by the automatic
		// projection of the same underlying relationship.
		if (proof.kind === 'relationship') reviewed.add(proof.id);
		if (duplicates.has(row.id)) { issue(row.id, 'ambiguous'); continue; }
		if (row.status === 'revoked' || retired.has(row.id)) continue;
		if (proof.kind === 'author') {
			const from = actors.get(row.sourceId), to = actors.get(row.targetId);
			if (from?.type !== 'character' || !to || (row.predicate !== 'heads' && to.type !== 'character')) {
				issue(row.id, 'invalid'); continue;
			}
			if (row.audienceIds.some(id => actors.get(id)?.type !== 'character')) { issue(row.id, 'unverified_audience'); continue; }
			links.push({ ...row, audienceIds: [...new Set(row.audienceIds)].sort(), topics: [...new Set(row.topics)].sort(),
				text: proof.quote, evidence: { kind: 'author', id: row.id, entryId: '', start: 0, end: 0 } });
			continue;
		}
		const entry = entries.get(proof.entryId);
		if (!entry || retired.has(proof.id)) { issue(row.id, 'missing_source'); continue; }
		const start = exactStart(entry.content, proof.quote, proof.start);
		if (start === undefined || entry.position > row.fromPosition || entry.serverVersion > row.recordedRevision
			|| !canProject(row, actors.get(row.sourceId), actors.get(row.targetId), events, relations, agreements, resolveParty)) {
			issue(row.id, 'stale'); continue;
		}
		if (row.audienceIds.some(id => !actors.has(id))) { issue(row.id, 'unverified_audience'); continue; }
		const contested = proof.kind === 'agreement' && agreements.get(proof.id)?.status === 'contested';
		links.push({ ...row, audienceIds: [...new Set(row.audienceIds)].sort(), topics: [...new Set(row.topics)].sort(),
			text: (contested ? 'Contested — ' : '') + (row.clause ?? proof.quote),
			evidence: { kind: proof.kind, id: proof.id, entryId: entry.id, start, end: start + proof.quote.length } });
	}

	// Preserve only explicitly typed, sourced edges. In particular a legacy
	// 'related-to' label containing 'wife' is not a completed wedding.
	for (const row of relations.values()) {
		if (reviewed.has(row.id)) continue;
		const predicate = canonicalPredicate.get(row.type);
		if (!predicate) { if (row.type === 'related-to') issue(row.id, 'untyped'); continue; }
		const quote = row.metadata.knowledgeEvidence;
		const from = actors.get(row.sourceEntityId), to = actors.get(row.targetEntityId);
		if (!from || !to || from.id === to.id || typeof quote !== 'string' || !quote.trim() || quote.length > 1200
			|| (kin.has(predicate) && (from.type !== 'character' || to.type !== 'character'))) { issue(row.id, 'missing_source'); continue; }
		const matches = row.sourceEntryIds.flatMap(id => {
			const entry = entries.get(id);
			const start = entry && exactStart(entry.content, quote);
			return entry && start !== undefined && entry.serverVersion <= row.serverVersion ? [{ entry, start }] : [];
		});
		if (matches.length !== 1) { issue(row.id, matches.length ? 'ambiguous' : 'missing_source'); continue; }
		const { entry, start } = matches[0];
		const labels = (actor: Entity) => references(actor).filter(name => identify(name) === actor.id);
		const fromLabels = labels(from), toLabels = labels(to);
		if (!completedAction(entry.content, quote) || !assertsRelation(predicate, quote, fromLabels, toLabels)) {
			issue(row.id, 'missing_source'); continue;
		}
		const directWitness = witnessedRelation(quote, [...fromLabels, ...toLabels]);
		const audienceIds = asStringArray(row.metadata.knownBy).filter(holder => named(quote, holder)
			&& (holder === from.id || holder === to.id || directWitness && hasReceipt({
				prose: entry.content, evidence: quote, text: quote, holder, kind: 'witnessed', identify,
			})));
		if (!audienceIds.length) { issue(row.id, 'unverified_audience'); continue; }
		links.push({ id: 'db:relation:' + row.id, storyId: row.storyId, sourceId: from.id, targetId: to.id,
			predicate, recordedRevision: row.serverVersion, fromPosition: entry.position, status: 'active',
			visibility: 'audience', audienceIds: [...new Set(audienceIds)].sort(), topics: [], text: '',
			evidence: { kind: 'relationship', id: row.id, entryId: entry.id, start, end: start + quote.length } });
	}

	// Do not expose an event's title, body, full evidence span, other claims,
	// participants or audience to a knower of just one clause.
	for (const row of events.values()) {
		if (!visible(row.visibility) && row.visibility !== 'secret') continue;
		for (const claim of claims(row)) {
			if (!visibleMetadata(claim, scope)) continue;
			const text = claim.text;
			const quote = claim.evidence ?? (row.type === 'agreement' ? text : null);
			const sourceIds = asStringArray(claim.sourceEntryIds);
			const entry = sourceIds.length === 1 && row.sourceEntryIds.includes(sourceIds[0]) ? entries.get(sourceIds[0]) : undefined;
			const kind = claim.kind;
			if (!entry || entry.serverVersion > row.serverVersion || typeof text !== 'string' || !text.trim() || text.length > 360
				|| typeof quote !== 'string' || quote.length > 1200 || (kind !== 'learned' && kind !== 'shared' && kind !== 'witnessed')) continue;
			const outer = exactStart(entry.content, quote);
			const inner = exactStart(quote, text);
			const audience = asStringArray(claim.knownBy);
			if (outer === undefined || inner === undefined || audience.length > 4) continue;
			const start = outer + inner;
			for (const holder of new Set(audience)) {
				// Legacy claims may predate the named-receipt validator. An actor
				// somewhere in a quotation may have merely watched another listener.
				if (!named(quote, holder) || !(row.type === 'agreement' && partyReceipt(quote, holder, identify)
					|| hasReceipt({ prose: entry.content, evidence: quote, text, holder, kind, identify }))) {
					issue(row.id, 'unverified_audience'); continue;
				}
				links.push({ id: ['db:claim', row.id, holder, start, text.length].join(':'), storyId: row.storyId, sourceId: holder,
					targetId: row.id, predicate: 'claim', fromPosition: entry.position, recordedRevision: row.serverVersion,
					status: 'active', visibility: 'audience', audienceIds: [holder], topics: [], text,
					evidence: { kind: 'event', id: row.id, entryId: entry.id, start, end: start + text.length } });
			}
		}
	}
	for (const row of index(input.beliefs?.filter(holderSource)).values()) {
		if (!actors.has(row.believerEntityId) || (!visible(row.visibility) && row.visibility !== 'secret')
			|| row.belief.length > 360 || row.sourceEntryIds.length !== 1) continue;
		const entry = entries.get(row.sourceEntryIds[0]);
		const start = entry && exactStart(entry.content, row.belief);
		if (!entry || start === undefined || entry.serverVersion > row.serverVersion) continue;
		const evidence = sourceSentence(entry.content, row.belief);
		const holder = row.believerEntityId;
		if (!evidence) { issue(row.id, 'missing_source'); continue; }
		const personal = evidence.match(/^(.{1,100}?)\s+(?:believes?|believed|thinks?|thought|suspects?|suspected)\s+(?:that\s+)?(.+)$/i);
		const attributed = personal && identify(personal[1]) === holder && !evidence.includes('?')
			&& [proposition(evidence), proposition(personal[2])].includes(proposition(row.belief));
		if (!attributed && !hasReceipt({ prose: entry.content, evidence, text: row.belief, holder, kind: 'learned', identify })) {
			issue(row.id, 'unverified_audience'); continue;
		}
		links.push({ id: 'db:belief:' + row.id, storyId: row.storyId, sourceId: row.believerEntityId, targetId: row.id,
			predicate: 'belief', fromPosition: entry.position, recordedRevision: row.serverVersion,
			status: 'active', visibility: 'audience', audienceIds: [row.believerEntityId], topics: [], text: row.belief,
			evidence: { kind: 'belief', id: row.id, entryId: entry.id, start, end: start + row.belief.length } });
	}
	const nodes = new Map([...actors].map(([id, row]) => [id, { name: row.name, gender: row.state?.gender }]));
	return {
		nodes,
		links: [...new Map(links.map(row => [row.id, row])).values()].sort((a, b) => a.id.localeCompare(b.id)),
		review: review.sort((a, b) => a.id.localeCompare(b.id) || a.reason.localeCompare(b.reason)),
	};
}
