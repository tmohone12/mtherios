import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
	religionError, religionStatuses, type ReligionAffiliation, type ReligionChange, type ReligionView,
} from '$lib/contracts/religion';
import { EMPTY_SCENE_LIBRARY } from './documentWriter';
import type { heritagePeople } from './heritage';
import {
	definitionIdSchema as id, definitionTextSchema as text, definitionCueSchema,
	definitionList, editSharedDefinition, HeritageError,
} from './heritageXml';
import type { ReviewedBinding } from './profiles';
import type { DocumentBuild } from './projection';

const kinds = ['religion'] as const;
const position = z.number().int().nonnegative();
const affiliation = z.strictObject({
	ref: id.optional(), role: z.enum(['public','private']).optional(),
	visibility: z.enum(['public','holder_only']), status: z.enum(religionStatuses).optional(),
	observance: z.string().transform(value => value.replace(/[ \t\r\n]+/g, ' ')).pipe(text).optional(),
	from: position.optional(), until: position.optional(),
});
const query = z.strictObject({entityId: id.optional()});
const saveRequest = query.extend({
	expectedRevision: position,
	change: z.discriminatedUnion('action', [
		z.strictObject({action: z.literal('character'), entityId: id.optional(), affiliations: z.array(affiliation).max(64)}),
		z.strictObject({
			action: z.literal('definition'), id: id.optional(), kind: z.literal('religion'), label: text,
			extends: id.optional(), cues: z.array(definitionCueSchema).max(4096),
		}),
		z.strictObject({action: z.literal('remove'), id}),
	]),
});

type Request = {type: 'get'; entityId?: string} | {type: 'save'; expectedRevision: number; change: ReligionChange; entityId?: string};

export function parseReligionRequest(command: string, args: unknown): Request {
	if (command === 'lore.religion.get') {
		const result = query.safeParse(args);
		if (result.success) return {type:'get', ...result.data};
	}
	if (command === 'lore.religion.save') {
		const result = saveRequest.safeParse(args);
		if (result.success) {
			const {expectedRevision, entityId, change} = result.data;
			if (change.action !== 'character') return {type:'save', expectedRevision, entityId, change};
			const target = entityId ?? change.entityId;
			if (!target || (change.entityId && change.entityId !== target)) throw new HeritageError('Choose one character in this story.');
			return {type:'save', expectedRevision, entityId:target, change:{...change,entityId:target}};
		}
	}
	throw new HeritageError('Check the religion, notes and story positions, then try again.');
}

type People = ReturnType<typeof heritagePeople>;

function records(binding?: ReviewedBinding) {
	const affiliations: ReligionAffiliation[] = [];
	const refs = new Set<string>();
	for (const row of binding?.refs ?? []) {
		if (row.kind !== 'religion') continue;
		if (row.ref) refs.add(row.ref);
		affiliations.push({
			visibility: row.visibility ?? 'holder_only',
			...(row.role === 'public' || row.role === 'private' ? { role: row.role } : {}),
			...(row.ref && {ref:row.ref}), ...(row.status && {status:row.status}),
			...(row.observance && {observance:row.observance}),
			...(row.from != null && {from:row.from}), ...(row.until != null && {until:row.until}),
		});
	}
	const protectedRefs = [...new Set(binding?.suppress.filter(row => refs.has(row.ref)).map(row => row.ref))];
	return {affiliations, protectedRefs};
}

/** Only the selected author record can reveal beliefs. Keep picker labels and
 * library usage independent of other characters’ private assignments. */
export function religionView(revision: number, people: People, document: DocumentBuild | undefined, position: number, entityId?: string): ReligionView {
	const person = entityId ? people.find(row => row.id === entityId) : people.find(row => row.isPlayer) ?? people[0];
	if (entityId && !person) throw new HeritageError('This character is unavailable in the current story.');
	const binding = document?.bindings.find(row => row.entityId === person?.id);
	const character = person ? {...person, ...records(binding)} : null;
	const assigned = new Set<string>();
	for (const row of character?.affiliations ?? []) if (row.ref) assigned.add(row.ref);
	return {enabled:true, revision, position, characters:people, character, definitions:definitionList(document?.library, kinds, assigned)};
}

export function applyReligionChange(previous: (DocumentBuild & { source: string }) | undefined, people: People,
	change: ReligionChange): {xml: string; bindings?: ReviewedBinding[]} | undefined {
	if (change.action !== 'character') {
		const xml = editSharedDefinition(previous, change, kinds);
		if (xml === previous?.source) return;
		if (xml.length > 1_048_576) throw new HeritageError('The story library is too large. Try fewer notes.');
		return {xml};
	}
	const {entityId, affiliations} = change;
	if (!people.some(person => person.id === entityId)) throw new HeritageError('This character is unavailable. Reload the story.');
	const bindings = previous?.bindings ?? [];
	const old = bindings.find(row => row.entityId === entityId);
	const before = records(old);
	if (isDeepStrictEqual(before.affiliations, affiliations)) return;
	const problem = religionError(affiliations, before.protectedRefs);
	if (problem) throw new HeritageError(problem);
	const refs: ReviewedBinding['refs'] = (old?.refs ?? []).filter(row => row.kind !== 'religion');
	for (const row of affiliations) {
		if (row.ref && previous?.library.definitions.get(row.ref)?.kind !== 'religion') {
			throw new HeritageError('Choose a religion from this story.');
		}
		refs.push({...row, kind:'religion'});
	}
	if (refs.length > 64) throw new HeritageError('This character has too many references. Remove one before adding another.');
	const updated: ReviewedBinding = {entityId, reviewed:true, personal:[], suppress:[], ...old, refs};
	const next = !refs.length && !updated.personal.length ? bindings.filter(row => row !== old)
		: old ? bindings.map(row => row === old ? updated : row) : [...bindings, updated];
	if (next.length > 10_000) throw new HeritageError('This library has reached the character limit.');
	return {xml:previous?.source ?? EMPTY_SCENE_LIBRARY, bindings:next};
}
