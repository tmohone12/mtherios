import type { HeritageCharacter, SharedDefinition, SharedDefinitionChange } from './heritage';
import { periodError } from './personalLore';

export const RELIGION_STALE = 'The story changed. Reload religions before saving.';
export const religionStatuses = ['adherent', 'doubt', 'converted', 'participant', 'former', 'unknown'] as const;
export const statusLabels = {
	adherent: 'Adherent',
	doubt: 'Doubt',
	converted: 'Converted',
	participant: 'Participation only',
	former: 'Former affiliation',
	unknown: 'Unknown',
} as const;

export type ReligionAffiliation = {
	ref?: string;
	role?: 'public' | 'private';
	status?: typeof religionStatuses[number];
	visibility: 'public' | 'holder_only';
	observance?: string;
	from?: number;
	until?: number;
};
type Person = Pick<HeritageCharacter, 'id' | 'name' | 'role' | 'isPlayer'>;
export type ReligionCharacter = Person & {
	affiliations: ReligionAffiliation[];
	/** The personal editor owns exceptions. Removing their last reference needs a separate decision. */
	protectedRefs: string[];
};
export type ReligionView = {
	enabled: boolean;
	revision: number;
	position: number;
	definitions: SharedDefinition<'religion'>[];
	characters: Person[];
	character: ReligionCharacter | null;
};
export type ReligionChange =
	| SharedDefinitionChange<'religion'>
	| { action: 'character'; entityId: string; affiliations: ReligionAffiliation[] };

// Earlier imports may omit role. Authoring the equivalent explicit role
// must not create a second, contradictory record for the same interval.
function effectiveRole(row: ReligionAffiliation) {
	return row.role ?? (row.visibility === 'public' ? 'public' : 'private');
}

export function religionError(rows: ReligionAffiliation[], protectedRefs: string[]): string {
	if (rows.length > 64) return 'Remove a record before adding another.';
	for (const [index, row] of rows.entries()) {
		if (row.status === 'unknown') {
			if (row.ref || row.observance) return 'An unknown affiliation cannot specify a religion or practice.';
		} else if (!row.ref) return 'Choose a religion or set the status to Unknown.';
		if (row.visibility === 'public' && row.role === 'private') return 'A private belief must stay with the character.';
		if (row.observance && /[<>]/u.test(row.observance)) return 'Remove angle brackets from the practice or belief.';
		const error = periodError(row);
		if (error) return error;
		for (const other of rows.slice(0, index)) {
			if (other.visibility !== row.visibility || (row.from ?? 0) >= (other.until ?? Infinity)
				|| (other.from ?? 0) >= (row.until ?? Infinity)) continue;
			if (!row.ref || !other.ref) return 'An unknown affiliation overlaps another record with the same visibility.';
			if (other.ref === row.ref && effectiveRole(other) === effectiveRole(row)) {
				return 'This religion has overlapping records with the same visibility. End one before the next begins.';
			}
		}
	}
	if (protectedRefs.some(ref => !rows.some(row => row.ref === ref))) {
		return 'This religion has personal exceptions. Remove those exceptions before removing its last record.';
	}
	return '';
}
