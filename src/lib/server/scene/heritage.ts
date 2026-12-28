import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import type { HeritageChange, HeritageCharacter, HeritageImportSource, HeritageKind, HeritageView } from '$lib/contracts/heritage';
import { editHeritage, HeritageError, importHeritage, isHeritageKind, vocabulary } from './heritageXml';
import type { ReviewedBinding } from './profiles';
import type { DocumentBuild } from './projection';
import { visibleEntity, type Entity, type SceneScope } from './selection';

const id = z.string().min(1).max(160).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u);
const text = z.string().trim().min(1).max(480).regex(/^[^<>\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+$/u);
const cueText = z.string().transform(value => value.replace(/[ \t\r\n]+/g, ' ')).pipe(text);
const kinds = ['ancestry', 'bloodline', 'culture'] as const;
const upload = z.strictObject({ xml: z.string().min(1).max(1_048_576) });
const sample = z.strictObject({ sample: z.literal(true) });
const importAction = { action: z.literal('import') };
const saveRequest = z.strictObject({
	expectedRevision: z.number().int().nonnegative(),
	change: z.union([
		z.strictObject({
			action: z.literal('character'), entityId: id, ancestry: id.nullable(), bloodline: id.nullable(),
			cultures: z.array(z.strictObject({
				ref: id, role: z.enum(['upbringing', 'household', 'adopted']).nullable(),
			})).max(64),
		}),
		z.strictObject({
			action: z.literal('definition'), id: id.optional(), kind: z.enum(kinds), label: text, extends: id.optional(),
			cues: z.array(z.strictObject({ id, topics: z.array(id).min(1).max(24), text: cueText })).max(4096),
		}),
		z.strictObject({ action: z.literal('remove'), id }),
		upload.extend(importAction), sample.extend(importAction),
	]),
});

async function sourceXml(source: HeritageImportSource) {
	if ('xml' in source) return source.xml;
	try {
		// The caller selects this one bundled sample, never a path.
		return await readFile('evals/scene/Character-Definitions.xml', 'utf8');
	} catch {
		throw new HeritageError('The sample library is unavailable here. Choose a character library file instead.');
	}
}

type Edit = Exclude<HeritageChange, { action: 'import' }> | { action: 'import'; xml: string };
type Request = { type: 'get' } | { type: 'preview'; xml: string } | { type: 'save'; expectedRevision: number; change: Edit };

export async function parseHeritageRequest(command: string, args: unknown): Promise<Request> {
	if (command === 'lore.heritage.get' && z.strictObject({}).safeParse(args).success) return { type: 'get' };
	if (command === 'lore.heritage.preview') {
		const result = z.union([upload, sample]).safeParse(args);
		if (result.success) return { type: 'preview', xml: await sourceXml(result.data) };
	}
	if (command === 'lore.heritage.save') {
		const result = saveRequest.safeParse(args);
		if (result.success) {
			const { change, expectedRevision } = result.data;
			return { type: 'save', expectedRevision, change: change.action === 'import'
				? { action: 'import', xml: await sourceXml(change) } : change };
		}
	}
	throw new HeritageError('Check the selected character, names, cue topics and file size, then try again.');
}

type Person = Pick<HeritageCharacter, 'id' | 'name' | 'role' | 'isPlayer'>;

export function heritagePeople(rows: Entity[], scope: SceneScope, playerId: unknown): Person[] {
	const people = rows.filter(row => row.type === 'character' && visibleEntity(row, scope.storyId, scope.revision, scope));
	const player = people.find(row => row.id === playerId) ?? people.find(isPlayerCharacterRecord);
	return people.map(row => {
		const role = row.state.rank ?? row.state.profession ?? row.state.office;
		return { id: row.id, name: row.name, isPlayer: row === player,
			...(typeof role === 'string' && role.trim() ? { role: role.trim() } : {}) };
	});
}

function publicCharacter(person: Person, binding?: ReviewedBinding): HeritageCharacter {
	const inherited = new Set(binding?.suppress.map(row => row.ref));
	const locked = new Set<HeritageKind>();
	const result: HeritageCharacter = { ...person, ancestry: null, bloodline: null, cultures: [], locked: [] };
	for (const row of binding?.refs ?? []) {
		if (!isHeritageKind(row.kind) || !row.ref) continue;
		if (row.visibility === 'holder_only' || row.from != null || row.until != null) {
			locked.add(row.kind);
			continue;
		}
		if (inherited.has(row.ref)) locked.add(row.kind);
		if (row.kind === 'culture') {
			const role = row.role === 'upbringing' || row.role === 'household' || row.role === 'adopted' ? row.role : null;
			result.cultures.push({ ref: row.ref, role });
		} else result[row.kind] = row.ref;
	}
	result.locked = [...locked];
	return result;
}

export function heritageView(revision: number, people: Person[], document?: DocumentBuild): HeritageView {
	const bindings = new Map(document?.bindings.map(row => [row.entityId, row]));
	const characters = people.map(person => publicCharacter(person, bindings.get(person.id)));
	// A protected reference cannot mark a particular vocabulary item in the
	// catalog. Deletion still checks every binding in the original document.
	const assigned = new Set<string>();
	for (const person of characters) {
		if (person.ancestry) assigned.add(person.ancestry);
		if (person.bloodline) assigned.add(person.bloodline);
		for (const culture of person.cultures) assigned.add(culture.ref);
	}
	const { definitions, presets } = vocabulary(document?.library, assigned);
	return { enabled: true, revision, definitions, presets, characters };
}

function changeBindings(previous: DocumentBuild | undefined, people: Person[], change: Extract<Edit, { action: 'character' }>) {
	const person = people.find(actor => actor.id === change.entityId);
	if (!person) throw new HeritageError('This character is unavailable. Reload the current story.');
	const bindings = previous?.bindings ?? [];
	const old = bindings.find(row => row.entityId === person.id);
	const before = publicCharacter(person, old);
	const edits = new Set<HeritageKind>();
	for (const kind of kinds) {
		const field = kind === 'culture' ? 'cultures' : kind;
		if (isDeepStrictEqual(change[field], before[field])) continue;
		if (before.locked.includes(kind)) throw new HeritageError('This field has protected settings. Leave it unchanged.');
		edits.add(kind);
	}
	if (!edits.size) return bindings;
	const refs: ReviewedBinding['refs'] = (old?.refs ?? []).filter(row => !isHeritageKind(row.kind) || !edits.has(row.kind));
	function check(ref: string, kind: HeritageKind) {
		if (previous?.library.definitions.get(ref)?.kind !== kind) throw new HeritageError('Choose a definition from the matching category in this story.');
	}
	for (const kind of ['ancestry', 'bloodline'] as const) {
		const ref = change[kind];
		if (edits.has(kind) && ref) {
			check(ref, kind);
			refs.push({ kind, ref });
		}
	}
	if (edits.has('culture')) {
		const seen = new Set<string>();
		for (const { ref, role } of change.cultures) {
			check(ref, 'culture');
			const key = ref + '/' + (role ?? '');
			if (seen.has(key)) throw new HeritageError('Choose each culture and influence only once.');
			seen.add(key);
			refs.push({ kind: 'culture', ref, ...(role ? { role } : {}) });
		}
	}
	if (refs.length > 64) throw new HeritageError('This character has too many references. Remove an influence before adding another.');
	const updated: ReviewedBinding = { entityId: person.id, reviewed: true, personal: [], suppress: [], ...old, refs };
	if (!refs.length && !updated.personal.length) return bindings.filter(row => row !== old);
	return old ? bindings.map(row => row === old ? updated : row) : [...bindings, updated];
}

/** Narrow deltas only. The caller revalidates the complete merged document inside
 * the same transaction that checked the story revision and exact roster. */
export function applyHeritageChange(previous: (DocumentBuild & { source: string }) | undefined, people: Person[], change: Edit) {
	if (change.action === 'character') {
		const bindings = changeBindings(previous, people, change);
		if (!previous || bindings === previous.bindings) return;
		if (bindings.length > 10_000) throw new HeritageError('This library has reached the character limit.');
		return { xml: previous.source, bindings };
	}
	const xml = change.action === 'import' ? importHeritage(previous, change.xml) : editHeritage(previous, change);
	if (xml === previous?.source) return;
	if (xml.length > 1_048_576) throw new HeritageError('The combined library is too large. Import a smaller set of definitions.');
	return { xml };
}
