export const RELATIONSHIPS_STALE = 'The story changed. Reload relationships before saving.';

/** The author chooses exact identities and named recipients. No raw library or private beliefs here. */
export const loreKinship = ['spouse', 'sibling', 'parent', 'child'] as const;
export const loreSocial = ['partner', 'friend', 'ally', 'rival', 'enemy', 'mentor', 'guardian', 'other'] as const;
export const loreDirect = ['asked', 'promised', 'boundary', 'cost', 'action', 'claim'] as const;
export const loreAgreement = ['party', 'beneficiary', 'covers'] as const;
export const lorePredicates = [...loreKinship, ...loreSocial, 'heads', ...loreAgreement, ...loreDirect] as const;
export type LorePredicate = typeof lorePredicates[number];
export const symmetricRelationships: ReadonlySet<LorePredicate> =
	new Set<LorePredicate>(['spouse', 'sibling', 'partner', 'friend', 'ally', 'rival', 'enemy']);

export interface LoreRelationshipEvidence {
	kind: 'event' | 'relationship' | 'agreement' | 'entry';
	id: string;
	entryId: string;
	quote: string;
	start: number;
}
export interface LoreRelationshipFields {
	sourceId: string;
	targetId: string;
	predicate: LorePredicate;
	audienceIds: string[];
	visibility: 'public' | 'audience';
	fromPosition: number;
	untilPosition?: number;
	topics?: string[];
	/** Details of an author decision. Evidence-backed links use the original quote instead. */
	note?: string;
	evidence?: LoreRelationshipEvidence;
	clause?: string;
}
export type LoreRelationshipChange =
	| ({ action: 'save'; id?: string } & LoreRelationshipFields)
	| { action: 'revoke'; id: string }
	| { action: 'close'; id: string; untilPosition: number };

export interface LoreRelationshipLink extends LoreRelationshipFields {
	id: string;
	mode: 'author' | 'reviewed';
	origin?: 'record';
	status: 'active' | 'closed' | 'revoked';
	recordedRevision: number;
	/** No valid projection. The original quote is withheld when its source has gone away. */
	issue?: string;
}
export interface LoreRelationshipPerson { id: string; name: string; role?: string; isPlayer: boolean }
export interface LoreRelationshipTarget { id: string; name: string; type: string }
export interface LoreRelationshipDerived {
	sourceId: string;
	targetId: string;
	label: string;
	viaId: string;
	linkIds: string[];
	audienceIds: string[];
}
export interface LoreRelationshipReview {
	id: string;
	sourceId: string;
	targetId: string;
	label: string;
	reason: string;
	/** A typed or legacy canonical relationship may be cited via a linked narration. */
	entryIds: string[];
}
export interface LoreRelationshipView {
	enabled: boolean;
	revision: number;
	position: number;
	people: LoreRelationshipPerson[];
	/** All eligible endpoints, including characters and agreements. */
	targets: LoreRelationshipTarget[];
	links: LoreRelationshipLink[];
	derived: LoreRelationshipDerived[];
	review: LoreRelationshipReview[];
}
/** Each reference is one legal evidence choice for this narration. */
export interface LoreRelationshipReference {
	kind: LoreRelationshipEvidence['kind'];
	id: string;
	label: string;
	predicates: LorePredicate[];
	sourceIds?: string[];
	targetIds?: string[];
	clauseText?: string;
}
export interface LoreRelationshipSources {
	revision: number;
	entries: Array<{
		id: string;
		position: number;
		content: string;
		references: LoreRelationshipReference[];
	}>;
	nextBefore?: number;
}
