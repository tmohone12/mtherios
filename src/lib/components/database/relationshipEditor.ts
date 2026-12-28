import { loreAgreement, loreDirect, loreKinship, lorePredicates, loreSocial } from '$lib/contracts/loreRelationships';
import type {
	LorePredicate, LoreRelationshipChange, LoreRelationshipEvidence, LoreRelationshipFields, LoreRelationshipLink,
	LoreRelationshipReference, LoreRelationshipReview, LoreRelationshipTarget, LoreRelationshipView,
} from '$lib/contracts/loreRelationships';

export const relationshipTypes: Record<LorePredicate, [string, string]> = {
	spouse: ['Spouse', 'is married to'],
	sibling: ['Sibling', 'is a sibling of'],
	parent: ['Parent', 'is a parent of'],
	child: ['Child', 'is a child of'],
	partner: ['Partner', 'is a partner of'],
	friend: ['Friend', 'is a friend of'],
	ally: ['Ally', 'is an ally of'],
	rival: ['Rival', 'is a rival of'],
	enemy: ['Enemy', 'is an enemy of'],
	mentor: ['Mentor', 'mentors'],
	guardian: ['Guardian', 'is a guardian of'],
	other: ['Other', 'is connected to'],
	heads: ['Leader', 'leads'],
	party: ['Party to an agreement', 'is a party to'],
	beneficiary: ['Beneficiary', 'benefits from'],
	covers: ['Covered location', 'covers'],
	asked: ['Question', 'asked a question of'],
	promised: ['Promise', 'made a promise to'],
	boundary: ['Boundary', 'set a boundary with'],
	cost: ['Cost', 'bore a cost involving'],
	action: ['Action', 'acted toward'],
	claim: ['Claim', 'made a claim about'],
};

export const relationshipGroups: { name: string; types: readonly LorePredicate[] }[] = [
	{ name: 'Family', types: loreKinship },
	{ name: 'Personal', types: loreSocial },
	{ name: 'Leadership and agreements', types: ['heads', ...loreAgreement] },
	{ name: 'Shared history', types: loreDirect },
];

export type RelationshipDraft = {
	sourceId: string;
	targetId: string;
	predicate: LorePredicate | '';
	audienceIds: string[];
	visibility: 'public' | 'audience';
	fromPosition?: number;
	untilPosition?: number;
	topics: string;
	note: string;
	mode: 'author' | 'reviewed';
	proof?: { evidence: LoreRelationshipEvidence; clause?: string; position?: number };
};

export type RelationshipSeed = { link?: LoreRelationshipLink; review?: LoreRelationshipReview; focusId?: string };
export type RelationshipNames = Map<string, string>;

export function namesFor(view: LoreRelationshipView): RelationshipNames {
	const people = new Map(view.people.map(person => [person.id, person]));
	const named = view.targets.map(target => {
		const actor = people.get(target.id);
		const detail = actor ? actor.isPlayer ? 'Player' : actor.role : target.type.replaceAll('-', ' ');
		return { id: target.id, name: [target.name, detail].filter(Boolean).join(' · ') };
	});
	const counts = new Map<string, number>();
	const positions = new Map<string, number>();
	for (const item of named) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
	return new Map(named.map(({id, name}) => {
		const nth = (positions.get(name) ?? 0) + 1;
		positions.set(name, nth);
		return [id, counts.get(name)! > 1 ? name + ' (' + nth + ')' : name];
	}));
}

/** Use the shorter, natural name in a sentence unless the name is ambiguous. */
export function displayNames(view: LoreRelationshipView, choices: RelationshipNames): RelationshipNames {
	const counts = new Map<string, number>();
	for (const {name} of view.targets) counts.set(name, (counts.get(name) ?? 0) + 1);
	return new Map(view.targets.map(row => [row.id, counts.get(row.name) === 1 ? row.name : choices.get(row.id)!]));
}

export function relationshipTitle(names: RelationshipNames, row: Pick<LoreRelationshipFields, 'sourceId' | 'targetId' | 'predicate'>) {
	return [names.get(row.sourceId) ?? 'Unavailable', relationshipTypes[row.predicate][1], names.get(row.targetId) ?? 'Unavailable'].join(' ');
}

export function audienceNames(names: RelationshipNames, audienceIds: string[]) {
	return audienceIds.map(id => names.get(id) ?? 'Unavailable').join(', ');
}

export function proofRequired(key: RelationshipDraft['predicate']) {
	return [...loreAgreement, ...loreDirect].some(value => value === key);
}

export function endpointAllowed(key: RelationshipDraft['predicate'], side: 'sourceId' | 'targetId', row: LoreRelationshipTarget) {
	const from = side === 'sourceId';
	if (key === 'party' || key === 'beneficiary') return from ? row.type !== 'agreement' : row.type === 'agreement';
	if (key === 'covers') return row.type === (from ? 'agreement' : 'location');
	if (key === 'heads' && !from) return row.type !== 'agreement';
	return row.type === 'character';
}

export function draftFor(view: LoreRelationshipView, {link, review, focusId}: RelationshipSeed): RelationshipDraft {
	const predicate = link?.predicate ?? lorePredicates.find(key => review?.label === key) ?? '';
	return {
		sourceId: link?.sourceId ?? review?.sourceId ?? focusId ?? '',
		targetId: link?.targetId ?? review?.targetId ?? '',
		predicate,
		audienceIds: [...(link?.audienceIds ?? [])],
		visibility: link?.visibility ?? 'audience',
		fromPosition: link?.fromPosition ?? view.position,
		untilPosition: link?.untilPosition,
		topics: link?.topics?.join(', ') ?? '',
		note: link?.note ?? '',
		mode: link?.mode ?? (review?.entryIds.length || proofRequired(predicate) ? 'reviewed' : 'author'),
		proof: link?.evidence && !link.issue ? { evidence: {...link.evidence}, clause: link.clause } : undefined,
	};
}

/** Exact quotes and selected recipients cannot follow changed identities by accident. */
export function changeEndpoints(
	draft: RelationshipDraft,
	patch: Partial<Pick<RelationshipDraft, 'sourceId' | 'targetId' | 'predicate'>>,
	targets: LoreRelationshipTarget[],
): RelationshipDraft {
	const next = { ...draft, ...patch };
	for (const side of ['sourceId', 'targetId'] as const) {
		if (!targets.some(row => row.id === next[side] && endpointAllowed(next.predicate, side, row))) next[side] = '';
	}
	if (next.sourceId === next.targetId) next.targetId = '';
	if (next.sourceId !== draft.sourceId || next.targetId !== draft.targetId) next.audienceIds = [];
	if (proofRequired(next.predicate)) next.mode = 'reviewed';
	if (next.sourceId !== draft.sourceId || next.targetId !== draft.targetId || next.predicate !== draft.predicate) next.proof = undefined;
	return next;
}

export function acceptsReference(ref: LoreRelationshipReference, draft: RelationshipDraft, original?: LoreRelationshipEvidence) {
	if (original && (original.kind !== ref.kind || (original.kind === 'relationship' && original.id !== ref.id))) return false;
	return !!draft.predicate && ref.predicates.includes(draft.predicate)
		&& (!ref.sourceIds || ref.sourceIds.includes(draft.sourceId))
		&& (!ref.targetIds || ref.targetIds.includes(draft.targetId));
}

function topicChange(view: LoreRelationshipView, value: string, id?: string) {
	// Imported records can contain multi-word topics with commas. Preserve them
	// verbatim unless this field was changed. Sending [] is an explicit clear.
	if (id && value === (view.links.find(link => link.id === id)?.topics?.join(', ') ?? '')) return undefined;
	return [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
}

export function relationshipError(view: LoreRelationshipView, draft: RelationshipDraft, id?: string) {
	const { sourceId, targetId, predicate, audienceIds, fromPosition, untilPosition, mode, proof } = draft;
	if (!predicate) return 'Choose a relationship.';
	if (sourceId === targetId && sourceId) return 'Choose two different entries.';
	if (!view.targets.some(row => row.id === sourceId && endpointAllowed(predicate, 'sourceId', row))
		|| !view.targets.some(row => row.id === targetId && endpointAllowed(predicate, 'targetId', row))) {
		return 'Choose both sides of the relationship.';
	}
	if (!audienceIds.length) return 'Choose at least one person who knows about this relationship.';
	if (audienceIds.length > 128) return 'Choose up to 128 people.';
	if (audienceIds.some(id => !view.people.some(person => person.id === id))) return 'Remove unavailable recipients before saving.';
	if (fromPosition == null || !Number.isSafeInteger(fromPosition) || fromPosition < 0 || fromPosition > view.position) {
		return 'Choose a start from 0 to ' + view.position + '.';
	}
	if (untilPosition != null && (!Number.isSafeInteger(untilPosition) || untilPosition <= fromPosition || untilPosition > view.position)) {
		return 'Choose an end after the start and no later than the current position.';
	}
	if (mode === 'reviewed' || proofRequired(predicate)) {
		if (!proof || mode !== 'reviewed') return 'Choose the exact passage supporting this relationship.';
		if (proof.position != null && proof.position > fromPosition) return 'Use a start at or after the selected passage.';
	} else {
		if (predicate === 'other' && !draft.note.trim()) return 'Describe this relationship in the note.';
		if (draft.note.trim().length > 480 || /[<>]/.test(draft.note)) return 'Use up to 480 characters without angle brackets.';
	}
	const topics = topicChange(view, draft.topics, id);
	if (topics && (topics.length > 24 || topics.some(value => value.length > 80))) return 'Use up to 24 topics of 80 characters each.';
	return '';
}

export function saveRelationship(view: LoreRelationshipView, draft: RelationshipDraft, id?: string): LoreRelationshipChange {
	const error = relationshipError(view, draft, id);
	if (error || !draft.predicate || draft.fromPosition == null) throw new Error(error);
	const note = draft.note.trim();
	const topics = topicChange(view, draft.topics, id);
	return {
		action: 'save', ...(id ? {id} : {}), predicate: draft.predicate, sourceId: draft.sourceId, targetId: draft.targetId,
		audienceIds: [...draft.audienceIds], visibility: draft.visibility, fromPosition: draft.fromPosition,
		...(draft.untilPosition == null ? {} : {untilPosition: draft.untilPosition}),
		...(topics && (id || topics.length) ? {topics} : {}),
		...(draft.mode === 'reviewed' && draft.proof
			? {evidence: {...draft.proof.evidence}, ...(draft.proof.clause ? {clause: draft.proof.clause} : {})}
			: note ? {note} : {}),
	};
}

/** Browsers replace CRLF/CR with LF. Return the exact text and original UTF-16 offsets for review. */
export function quoteMatches(content: string, value: string) {
	const needle = value.replace(/\r\n?/g, '\n');
	if (!needle.trim() || needle.length > 1200) return [];
	const text = content.replace(/\r\n?/g, '\n');
	const matches: Array<{offset: number; start: number; quote: string}> = [];
	const extra: number[] = [];
	if (content.includes('\r\n')) {
		for (let i = 0, shift = 0; i <= text.length; i++) {
			extra.push(shift);
			if (text[i] === '\n' && content.startsWith('\r\n', i + shift)) shift++;
		}
	}
	for (let offset = text.indexOf(needle); offset !== -1; offset = text.indexOf(needle, offset + 1)) {
		const start = offset + (extra[offset] ?? 0);
		const end = offset + needle.length + (extra[offset + needle.length] ?? 0);
		if (end - start <= 1200) matches.push({offset, start, quote: content.slice(start, end)});
	}
	return matches;
}

export function sameRelationshipView(a: LoreRelationshipView, b: LoreRelationshipView) {
	return JSON.stringify({...a, revision: 0, position: 0}) === JSON.stringify({...b, revision: 0, position: 0});
}

export function relationshipLists(view: LoreRelationshipView, names: RelationshipNames, focus: string, query: string) {
	const text = query.trim().toLowerCase();
	const included = (row: {sourceId: string; targetId: string}) => !focus || row.sourceId === focus || row.targetId === focus;
	const hit = (row: {sourceId: string; targetId: string}, labels: Array<string | undefined>) => !text
		|| [names.get(row.sourceId), names.get(row.targetId), ...labels].some(word => word?.toLowerCase().includes(text));
	const current: LoreRelationshipLink[] = [];
	const past: LoreRelationshipLink[] = [];
	const issues: LoreRelationshipLink[] = [];
	for (const row of view.links) {
		if (!included(row) || !hit(row, [relationshipTypes[row.predicate][0], row.note, ...(row.topics ?? [])])) continue;
		if (row.status !== 'active' || (row.untilPosition != null && row.untilPosition <= view.position)) past.push(row);
		else if (row.issue) issues.push(row);
		else current.push(row);
	}
	const newest = (a: LoreRelationshipLink, b: LoreRelationshipLink) => b.recordedRevision - a.recordedRevision;
	return {
		current: current.sort(newest), past: past.sort(newest), issues: issues.sort(newest),
		derived: view.derived.filter(row => included(row) && hit(row, [row.label, names.get(row.viaId)])),
		review: view.review.filter(row => included(row) && hit(row, [row.label])),
	};
}
