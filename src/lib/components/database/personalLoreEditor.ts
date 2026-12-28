import type { PersonalDetails, PersonalNote, PersonalRef, PersonalView } from '$lib/contracts/personalLore';

export type PersonalDraft = {
	refs: PersonalRef[];
	notes: Array<Omit<PersonalNote, 'topics'> & { topics: string }>;
	suppress: PersonalDetails['suppress'];
};

export function personalDraft(person: PersonalView['character']): PersonalDraft {
	return {
		refs: person?.refs.map(row => ({ ...row })) ?? [],
		notes: person?.personal.map(note => ({ ...note, topics: note.topics.join(', ') })) ?? [],
		suppress: person?.suppress.map(row => ({ ...row })) ?? [],
	};
}

export function activeDefinitions(draft: PersonalDraft, religiousRefs: string[]) {
	return new Set([...draft.refs.map(row => row.ref), ...religiousRefs]);
}

export function editPersonal(draft: PersonalDraft, religiousRefs: string[]): PersonalDetails {
	const assigned = activeDefinitions(draft, religiousRefs);
	return {
		refs: draft.refs.map(({ level, ...row }) => ({ ...row, ...(level?.trim() ? { level: level.trim() } : {}) })),
		personal: draft.notes.map(({ topics, text, ...note }) => ({
			...note, text: text.trim(), topics: topics.split(/[\s,]+/u).filter(Boolean),
		})),
		// An exception is bound to its exact definition. Keep it if another role
		// still uses that definition. Never transfer it to the new selection.
		suppress: draft.suppress.filter(row => assigned.has(row.ref)),
	};
}

export function setNoteEnabled(draft: PersonalDraft, ref: string, cue: string, enabled: boolean) {
	const index = draft.suppress.findIndex(row => row.ref === ref && row.cue === cue);
	if (enabled && index !== -1) draft.suppress.splice(index, 1);
	if (!enabled && index === -1) draft.suppress.push({ ref, cue });
}
