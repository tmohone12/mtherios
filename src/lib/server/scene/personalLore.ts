import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { statusLabels } from '$lib/contracts/religion';
import { extraKinds, personalError, personalKinds, personalLabels,
	type PersonalCharacter, type PersonalDetails, type PersonalPreview, type PersonalRef, type PersonalView } from '$lib/contracts/personalLore';
import { EMPTY_SCENE_LIBRARY } from './documentWriter';
import { definitionCueSchema as cue, definitionIdSchema as id, definitionTextSchema as text,
	definitionList, editSharedDefinition, HeritageError } from './heritageXml';
import { compileCharacterLibrary, resolveProfile, validateReviewedBinding, type ReviewedBinding } from './profiles';
import type { DocumentBuild } from './projection';

type Prior = (DocumentBuild & { source: string }) | undefined;
const position = z.number().int().nonnegative();
const period = { from: position.optional(), until: position.optional(), visibility: z.enum(['public', 'holder_only']).optional() };
const reference = z.strictObject({
	kind: z.enum(personalKinds), ref: id, role: z.enum(['upbringing', 'household', 'adopted']).optional(),
	level: text.optional(), ...period,
});
const personal = z.strictObject({
	action: z.literal('character'), refs: z.array(reference).max(64),
	personal: z.array(cue.extend(period)).max(64),
	suppress: z.array(z.strictObject({ ref: id, cue: id })).max(64),
});
const query = z.strictObject({ entityId: id.optional() });
const save = query.extend({
	expectedRevision: position,
	change: z.union([personal, z.strictObject({
		action: z.literal('definition'), kind: z.enum(extraKinds), label: text, id: id.optional(),
		extends: id.optional(), cues: z.array(cue).max(4096),
	}), z.strictObject({ action: z.literal('remove'), id })]),
});
const inspect = z.strictObject({
	entityId: id, expectedRevision: position, change: personal, position,
	view: z.enum(['public', 'holder']), topics: z.string().max(500),
});

export function parsePersonalRequest(command: string, args: unknown) {
	if (command === 'lore.personal.get') {
		const result = query.safeParse(args);
		if (result.success) return { type: 'get' as const, ...result.data };
	}
	if (command === 'lore.personal.save') {
		const result = save.safeParse(args);
		if (result.success) return { type: 'save' as const, ...result.data };
	}
	if (command === 'lore.personal.inspect') {
		const result = inspect.safeParse(args);
		if (result.success) return { type: 'inspect' as const, ...result.data };
	}
	throw new HeritageError('Check the selected character, story positions, names and topics.');
}

function personalRefs(binding?: ReviewedBinding): PersonalRef[] {
	return (binding?.refs ?? []).flatMap(row => {
		const kind = personalKinds.find(value => value === row.kind);
		if (!kind || !row.ref) return [];
		const { ref, role, level, visibility, from, until } = row;
		const result: PersonalRef = { kind, ref };
		if (role === 'adopted' || role === 'household' || role === 'upbringing') result.role = role;
		if (level) result.level = level;
		if (visibility) result.visibility = visibility;
		if (from !== undefined) result.from = from;
		if (until !== undefined) result.until = until;
		return [result];
	});
}

/** A private author screen reads one selected profile. The rest of the roster
 * consists only of visible picker labels. Belief details stay in Religion. */
export function personalView(revision: number, people: PersonalCharacter[], document: DocumentBuild | undefined,
	position: number, entityId?: string): PersonalView {
	const person = entityId ? people.find(row => row.id === entityId) : people.find(row => row.isPlayer) ?? people[0];
	if (entityId && !person) throw new HeritageError('This character is unavailable in the current story.');
	const binding = document?.bindings.find(row => row.entityId === person?.id);
	const religions = [...new Set((binding?.refs ?? []).flatMap(row => row.kind === 'religion' && row.ref ? [row.ref] : []))];
	const character = person ? { ...person, refs: personalRefs(binding), personal: binding?.personal ?? [],
		suppress: binding?.suppress ?? [], religions } : null;
	const assigned = new Set((binding?.refs ?? []).flatMap(row => row.ref ? [row.ref] : []));
	const definitions = definitionList(document?.library, [...personalKinds, 'religion'] as const, assigned)
		.filter(row => row.kind !== 'religion' || religions.includes(row.id));
	return { enabled: true, revision, position, characters: people, definitions, character };
}

function changedBinding(previous: Prior, people: PersonalCharacter[], entityId: string | undefined, details: PersonalDetails) {
	if (!entityId || !people.some(row => row.id === entityId)) throw new HeritageError('Choose a character in this story.');
	const issue = personalError(details);
	if (issue) throw new HeritageError(issue);
	const old = previous?.bindings.find(row => row.entityId === entityId);
	const refs = isDeepStrictEqual(personalRefs(old), details.refs) ? old?.refs ?? []
		: [...(old?.refs ?? []).filter(row => row.kind === 'religion'), ...details.refs];
	const library = previous?.library ?? compileCharacterLibrary(EMPTY_SCENE_LIBRARY);
	try {
		const binding = validateReviewedBinding(library, {
			entityId, reviewed: true, refs, personal: details.personal, suppress: details.suppress,
		});
		return { old, binding, library };
	} catch {
		throw new HeritageError('Check the dates, selected traditions and the notes you excluded. Each must belong to this character.');
	}
}

export function applyPersonalChange(previous: Prior, people: PersonalCharacter[], request: z.infer<typeof save>) {
	const { change, entityId } = request;
	if (entityId && !people.some(row => row.id === entityId)) throw new HeritageError('Choose a character in this story.');
	if (change.action !== 'character') {
		const xml = editSharedDefinition(previous, change, extraKinds);
		if (xml === previous?.source) return;
		return { xml };
	}
	const { old, binding } = changedBinding(previous, people, entityId, change);
	const empty = !binding.refs.length && !binding.personal.length;
	if (isDeepStrictEqual(old, binding) || (!old && empty)) return;
	const prior = previous?.bindings ?? [];
	const bindings = empty ? prior.filter(row => row !== old) : old
		? prior.map(row => row === old ? binding : row) : [...prior, binding];
	if (bindings.length > 10_000) throw new HeritageError('This library has reached the character limit.');
	return { xml: previous?.source ?? EMPTY_SCENE_LIBRARY, bindings };
}

/** Preview the exact same resolver used for narration, without saving or calling a model. */
export function inspectPersonal(previous: Prior, people: PersonalCharacter[], request: z.infer<typeof inspect>): PersonalPreview {
	const { binding, library } = changedBinding(previous, people, request.entityId, request.change);
	const result = resolveProfile(library, binding, {
		position: request.position, actorId: request.view === 'holder' ? request.entityId : '', topics: request.topics,
	});
	return {
		labels: result.refs.flatMap(row => {
			if (row.kind === 'profile') return [];
			const label = row.ref ? library.definitions.get(row.ref)?.label : undefined;
			const audience = row.visibility === 'holder_only' ? 'Character only' : 'Public';
			const role = row.kind === 'culture' && row.role ? row.role[0].toUpperCase() + row.role.slice(1) : '';
			return [[personalLabels[row.kind], label, role, audience, row.status && statusLabels[row.status],
				row.level, row.observance].filter(Boolean).join(' · ')];
		}),
		notes: result.cues.map(row => ({
			source: row.definitionId === '@personal' ? 'Personal note' : library.definitions.get(row.definitionId)?.label ?? 'Shared note',
			text: row.text,
		})),
	};
}
