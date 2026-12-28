import type { DefinitionKind, HeritageCharacter, HeritageCue, SharedDefinition, SharedDefinitionChange } from './heritage';

export const PERSONAL_STALE = 'The story changed. Reload personal lore before saving.';
export const personalKinds = ['ancestry', 'bloodline', 'culture', 'language', 'houseTradition'] as const;
export const extraKinds = ['language', 'houseTradition'] as const;
export type ExtraKind = typeof extraKinds[number];
export type PersonalKind = typeof personalKinds[number];
export const personalLabels: Record<DefinitionKind, string> = {
	ancestry: 'Race', bloodline: 'Bloodline', culture: 'Culture', language: 'Language', houseTradition: 'House tradition', religion: 'Religion',
};

export type PersonalPeriod = { from?: number; until?: number; visibility?: 'holder_only' | 'public' };
export type PersonalRef = PersonalPeriod & {
	kind: PersonalKind;
	ref: string;
	role?: 'upbringing' | 'household' | 'adopted';
	level?: string;
};
export type PersonalNote = Omit<HeritageCue, 'originId'> & PersonalPeriod;
export type PersonalSuppression = { ref: string; cue: string };
export type PersonalDetails = {
	refs: PersonalRef[];
	personal: PersonalNote[];
	suppress: PersonalSuppression[];
};
export type PersonalCharacter = Pick<HeritageCharacter, 'id' | 'name' | 'role' | 'isPlayer'>;
export type PersonalView = {
	enabled: boolean;
	revision: number;
	position: number;
	characters: PersonalCharacter[];
	definitions: SharedDefinition[];
	character: (PersonalCharacter & PersonalDetails & { religions: string[] }) | null;
};
export type PersonalChange = SharedDefinitionChange<ExtraKind> | ({ action: 'character' } & PersonalDetails);
export type PersonalPreview = {
	labels: string[];
	notes: { source: string; text: string }[];
};

export function periodError(row: PersonalPeriod): string {
	if ([row.from, row.until].some(value => value != null && (!Number.isSafeInteger(value) || value < 0))) {
		return 'Enter whole story positions starting at zero.';
	}
	return (row.from ?? 0) >= (row.until ?? Infinity) ? 'The end position must be later than the start.' : '';
}

export function personalError(details: PersonalDetails): string {
	if (details.refs.length > 64 || details.personal.length > 64 || details.suppress.length > 64) return 'Too many details. Remove an entry first.';
	for (const [index, row] of details.refs.entries()) {
		if (!row.ref) return 'Choose an option for each entry or remove the empty row.';
		const error = periodError(row);
		if (error) return error;
		for (const other of details.refs.slice(0, index)) {
			if (other.kind !== row.kind || (row.from ?? 0) >= (other.until ?? Infinity) || (other.from ?? 0) >= (row.until ?? Infinity)) continue;
			if (row.kind === 'ancestry' || row.kind === 'bloodline') return personalLabels[row.kind] + ' dates overlap. End one before the next begins.';
			if (row.ref === other.ref && row.role === other.role && (row.visibility ?? 'public') === (other.visibility ?? 'public')) {
				return 'There are overlapping entries for the same ' + personalLabels[row.kind].toLowerCase() + '.';
			}
		}
	}
	for (const note of details.personal) {
		const error = periodError(note);
		if (error) return error;
		if (!note.text.trim() || !note.topics.length) return 'Add a topic and a description for each personal note.';
		if (note.topics.length > 24 || note.topics.some(t => !/^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,159}$/u.test(t))) return 'Use up to 24 short topic words.';
		if (/[<>]/u.test(note.text)) return 'Remove angle brackets from personal notes.';
	}
	return '';
}
