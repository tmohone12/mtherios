import type { DefinitionKind, HeritageChange, HeritageCharacter, HeritageCue, HeritageView, SharedDefinition, SharedDefinitionChange } from '$lib/contracts/heritage';

export const kinds = [
	{ kind: 'ancestry', singular: 'Race', plural: 'Races' },
	{ kind: 'bloodline', singular: 'Bloodline', plural: 'Bloodlines' },
	{ kind: 'culture', singular: 'Culture', plural: 'Cultures' },
] as const;

export const cultureRoles = [
	{ value: 'upbringing', label: 'Upbringing' },
	{ value: 'household', label: 'Household' },
	{ value: 'adopted', label: 'Adopted' },
] as const;
export type CharacterEdit = Extract<HeritageChange, { action: 'character' }>;
export type DefinitionEdit<K extends DefinitionKind = DefinitionKind> = Extract<SharedDefinitionChange<K>, { action: 'definition' }>;
export type DraftCue = { id: string; topics: string; text: string };
export type DefinitionDraft = { label: string; parent: string; cues: DraftCue[] };

export function characterEdit(person: HeritageCharacter): CharacterEdit {
	return {
		action: 'character', entityId: person.id, ancestry: person.ancestry, bloodline: person.bloodline,
		cultures: person.cultures.map(({ref, role}) => ({ref, role})),
	};
}

export function assignmentError(draft: CharacterEdit): string {
	if (draft.cultures.some(row => !row.ref)) return 'Choose a culture for each influence or remove the empty row.';
	if (new Set(draft.cultures.map(c => c.ref + '/' + c.role)).size !== draft.cultures.length) {
		return 'Each culture needs a different role if you list it more than once.';
	}
	return '';
}

export function assignmentSummary(view: HeritageView, id: string): string {
	const person = view.characters.find(item => item.id === id);
	if (!person) return 'No public assignment available';
	const label = (ref: string | null) => view.definitions.find(def => def.id === ref)?.label;
	return [
		person.ancestry && label(person.ancestry),
		person.bloodline && label(person.bloodline),
		...person.cultures.map(c => label(c.ref) + (c.role ? ' (' + c.role + ')' : '')),
	].filter(Boolean).join(' · ') || (person.locked.length ? 'Protected assignment' : 'Unassigned');
}

export function characterOptions(view: { characters: Pick<HeritageCharacter, 'id' | 'name' | 'isPlayer' | 'role'>[] }) {
	const names = new Map<string, number>();
	const people = view.characters.map(person => {
		const name = [person.name, person.isPlayer ? 'Player' : person.role].filter(Boolean).join(' · ');
		names.set(name, (names.get(name) ?? 0) + 1);
		return {id: person.id, name};
	});
	return people.map(row => ({id: row.id, name: names.get(row.name)! > 1 ? row.name + ' · ' + row.id : row.name}));
}

export function newCue(cue?: HeritageCue): DraftCue {
	return {id: cue?.id ?? 'cue_' + crypto.randomUUID(), topics: cue?.topics.join(', ') ?? '', text: cue?.text ?? ''};
}

export function definitionDraft(row?: SharedDefinition): DefinitionDraft {
	return {
		label: row?.label ?? '',
		parent: row?.extends ?? '',
		cues: row?.cues.filter(cue => !cue.originId || cue.originId === row.id).map(newCue) ?? [],
	};
}

// Moving a definition below one of its descendants would create a cycle.
export function parentOptions(definitions: SharedDefinition[], kind: DefinitionKind, current?: string) {
	const excluded = new Set<string>();
	if (current) {
		excluded.add(current);
		for (let before = 0; before !== excluded.size;) {
			before = excluded.size;
			for (const row of definitions) if (row.extends && excluded.has(row.extends)) excluded.add(row.id);
		}
	}
	return definitions.filter(row => row.kind === kind && !excluded.has(row.id));
}

export function definitionEdit<K extends DefinitionKind>(draft: DefinitionDraft, kind: K, id?: string): DefinitionEdit<K> {
	const cues = draft.cues.map(cue => ({
		id: cue.id, text: cue.text.trim(),
		topics: Array.from(new Set(cue.topics.split(/[\s,]+/u).filter(Boolean))),
	}));
	return {
		action: 'definition', ...(id && {id}), kind, label: draft.label.trim(),
		...(draft.parent && {extends: draft.parent}), cues,
	};
}

export function definitionError(change: DefinitionEdit, definitions: SharedDefinition[]): string {
	const clean = (s: string) => s.trim().normalize('NFKC').toLowerCase();
	if (!change.label) return 'Enter a name.';
	if (definitions.some(row => row.kind === change.kind && row.id !== change.id && clean(row.label) === clean(change.label))) {
		return 'This name is already in use. Edit the existing entry or choose a different name.';
	}
	if ([change.label, ...change.cues.map(cue => cue.text)].some(value => /[<>]/u.test(value))) {
		return 'Remove angle brackets from the name and notes.';
	}
	for (const cue of change.cues) {
		if (!cue.text || !cue.topics.length) return 'Give each note a topic and a description, or remove it.';
		if (cue.topics.length > 24 || cue.topics.some(topic => !/^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,159}$/u.test(topic))) {
			return 'Use up to 24 short topic words, separated by commas or spaces.';
		}
	}
	return '';
}
