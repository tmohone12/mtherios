import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
	loreAgreement, loreDirect, lorePredicates, loreKinship, loreSocial, symmetricRelationships, type LorePredicate, type LoreRelationshipChange,
	type LoreRelationshipFields, type LoreRelationshipLink, type LoreRelationshipView,
} from '$lib/contracts/loreRelationships';
import { EMPTY_SCENE_LIBRARY, reviewedDocument } from './documentWriter';
import { reviewedLinkInputSchema, type ReviewedLinkInput } from './graph';
import { narrationEvidence } from './graphRecords';
import { HeritageError } from './heritageXml';
import type { DocumentBuild } from './projection';

const id = z.string().min(1).max(256).regex(/^[^\s\[\]\x00-\x1f]+$/u);
const position = z.number().int().nonnegative().max(2147483647);
const sources = z.strictObject({
	expectedRevision: position, query: z.string().trim().max(160).optional(),
	entryId: id.optional(), before: position.optional(),
});
const edit = z.strictObject({
	action: z.literal('save'), id: id.optional(), sourceId: id, targetId: id, predicate: z.enum(lorePredicates),
	audienceIds: z.array(id).min(1).max(128), visibility: z.enum(['public', 'audience']),
	fromPosition: position, untilPosition: position.optional(),
	topics: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
	note: z.string().trim().max(480).optional(),
	evidence: narrationEvidence.extend({start: position}).optional(), clause: z.string().min(1).max(1200).optional(),
});
const save = z.strictObject({
	expectedRevision: position, change: z.discriminatedUnion('action', [
		edit, z.strictObject({ action: z.literal('close'), id, untilPosition: position }),
		z.strictObject({ action: z.literal('revoke'), id }),
	]),
});

export function parseRelationshipRequest(command: string, args: unknown) {
	if (command === 'lore.relationships.get' && z.strictObject({}).safeParse(args).success) return { type: 'get' as const };
	if (command === 'lore.relationships.sources') {
		const request = sources.safeParse(args);
		if (request.success) return { type: 'sources' as const, ...request.data };
	}
	if (command === 'lore.relationships.save') {
		const request = save.safeParse(args);
		if (request.success) return { type: 'save' as const, ...request.data };
	}
	throw new HeritageError('Check the relationship, people, dates and passage, then try again.');
}

const proofOnly = new Set<LorePredicate>([...loreAgreement, ...loreDirect]);
const direct = new Set<LorePredicate>(loreDirect);
const familyOrSocial = new Set<LorePredicate>([...loreSocial, ...loreKinship]);
function direction(row: LoreRelationshipFields) {
	const { predicate, sourceId, targetId } = row;
	if (predicate === 'child') return ['parent', targetId, sourceId];
	if (symmetricRelationships.has(predicate) && sourceId > targetId) return [predicate, targetId, sourceId];
	return [predicate, sourceId, targetId];
}

function duplicate(a: LoreRelationshipFields, b: LoreRelationshipFields) {
	if (Math.min(a.untilPosition ?? Infinity, b.untilPosition ?? Infinity) <= Math.max(a.fromPosition, b.fromPosition)) return false;
	const left = direction(a), right = direction(b);
	if (left[0] === 'parent' && right[0] === 'parent' && left[1] === right[2] && left[2] === right[1]) {
		throw new HeritageError('These dates would make each person the parent of the other. Check the direction of the link.');
	}
	if (!isDeepStrictEqual(left, right)) return false;
	// A second promise or question may have been made in another passage.
	if (direct.has(a.predicate)) return a.evidence?.entryId === b.evidence?.entryId
		&& a.evidence?.start === b.evidence?.start && a.evidence?.quote === b.evidence?.quote;
	if (a.predicate === 'other') return a.note === b.note;
	return true;
}

function validateEdit(change: LoreRelationshipFields, view: LoreRelationshipView, old?: LoreRelationshipLink) {
	const { sourceId, targetId, predicate, audienceIds, evidence, note, clause, fromPosition, untilPosition } = change;
	if (fromPosition > view.position || (untilPosition != null && (untilPosition <= fromPosition || untilPosition > view.position))) {
		throw new HeritageError('Choose a start in this story and an end after the start, up to the current position.');
	}
	const source = view.targets.find(target => target.id === sourceId);
	const target = view.targets.find(target => target.id === targetId);
	const people = new Set(view.people.map(person => person.id));
	if (!source || !target || sourceId === targetId || (familyOrSocial.has(predicate) || direct.has(predicate)
		? !people.has(sourceId) || !people.has(targetId)
		: predicate === 'heads' ? !people.has(sourceId) || target.type === 'agreement'
		: predicate === 'covers' ? source.type !== 'agreement' || target.type !== 'location'
		: source.type === 'agreement' || target.type !== 'agreement')) {
		throw new HeritageError('Choose two different entries of the right kind from this story.');
	}
	if (!audienceIds.length || audienceIds.some(id => !people.has(id)) || new Set(audienceIds).size !== audienceIds.length) {
		throw new HeritageError('Choose each person who knows once, from this story.');
	}
	if (proofOnly.has(predicate) && !evidence) throw new HeritageError('Choose a passage to establish this particular link.');
	if (evidence && note || clause && evidence?.kind !== 'agreement' || predicate === 'other' && !evidence && !note) {
		throw new HeritageError('Describe an author decision in the note or choose a source and an exact quote.');
	}
	if (old?.mode === 'reviewed' && (!evidence || old.evidence && (old.evidence.kind !== evidence.kind
		|| old.evidence.kind === 'relationship' && old.evidence.id !== evidence.id))) {
		throw new HeritageError('Keep the original source type. To replace the record itself, revoke this review first.');
	}
	for (const link of view.links) {
		if (link.id === old?.id || link.status === 'revoked' || link.issue) continue;
		if (duplicate(link, change)) throw new HeritageError('That relationship already exists for these dates. Edit its existing entry.');
	}
}

type Stored = DocumentBuild & { source: string };
/** Only one link changes. Stale unrelated citations can be reviewed separately
 * and a hidden or absent ID never turns an edit into a new relationship. */
export function editRelationship(storyId: string, view: LoreRelationshipView, previous: Stored | undefined, change: LoreRelationshipChange) {
	const old = change.id ? view.links.find(row => row.id === change.id) : undefined;
	if (change.id && (!old || old.status === 'revoked' || (old.status === 'closed' && change.action !== 'revoke'))) {
		throw new HeritageError('That relationship is no longer editable. Reload relationships.');
	}
	const rows = previous?.links ?? [];
	const prior = old && rows.find(row => row.id === old.id);
	if (old && !prior && old.origin !== 'record') throw new HeritageError('Reload relationships before making this change.');
	const id = prior?.id ?? 'link_' + randomUUID();
	let draft: ReviewedLinkInput;
	if (change.action === 'save') {
		validateEdit(change, view, old);
		const { action, note, evidence, ...fields } = change;
		draft = { ...(prior?.topics ? { topics: prior.topics } : {}), ...fields, id, status: fields.untilPosition == null ? 'active' : 'closed',
			evidence: evidence ?? { kind: 'author', id, entryId: '', quote: note ?? '' } };
		// The view fills in unique quote offsets and empty topic lists. Saving
		// those defaults must not re-date an existing approval.
		if (!prior?.topics && !draft.topics?.length) delete draft.topics;
		if (prior && evidence && isDeepStrictEqual(old?.evidence, evidence)) draft.evidence = prior.evidence;
		if (prior && isDeepStrictEqual([...prior.audienceIds].sort(), [...draft.audienceIds].sort())) {
			draft.audienceIds = prior.audienceIds;
		}
	} else {
		if (!old) throw new HeritageError('Choose an existing relationship.');
		if (change.action === 'close' && (change.untilPosition < old.fromPosition || change.untilPosition > view.position)) {
			throw new HeritageError('Choose an end between the start and the current position.');
		}
		if (prior) {
			const { recordedRevision, ...rest } = prior;
			draft = rest;
		} else {
			if (!old.evidence) throw new HeritageError('The underlying record is no longer available.');
			const { sourceId, targetId, predicate, audienceIds, visibility, fromPosition, evidence } = old;
			draft = { id, sourceId, targetId, predicate, audienceIds, visibility, fromPosition, evidence, status: 'active' };
		}
		if (change.action === 'revoke') draft.status = 'revoked';
		else { draft.status = 'closed'; draft.untilPosition = change.untilPosition; }
	}
	const parsed = reviewedLinkInputSchema.safeParse(draft);
	if (!parsed.success) throw new HeritageError('Check the source and dates. Use a single line of plain text in the note.');
	const links = prior ? rows.map(row => row.id === id ? parsed.data : row) : [...rows, parsed.data];
	if (links.length > 20_000) throw new HeritageError('This story has reached its limit for reviewed relationships.');
	const xml = previous?.source ?? EMPTY_SCENE_LIBRARY;
	const document = reviewedDocument({ expectedRevision: view.revision, links }, storyId, previous, xml);
	const link = document.links.find(row => row.id === id)!;
	// The graph can already prove an unannotated canonical relationship.
	// Opening and saving it unchanged must not create a second authority.
	const sameRecord = old?.origin === 'record' && draft.status === old.status && !draft.topics?.length
		&& draft.sourceId === old.sourceId && draft.targetId === old.targetId && draft.predicate === old.predicate
		&& draft.visibility === old.visibility && draft.fromPosition === old.fromPosition && draft.untilPosition === old.untilPosition
		&& isDeepStrictEqual(draft.evidence, old.evidence)
		&& isDeepStrictEqual([...draft.audienceIds].sort(), [...old.audienceIds].sort());
	return { document, link, xml, changed: !sameRecord && !isDeepStrictEqual(link, prior) };
}
