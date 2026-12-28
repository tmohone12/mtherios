import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { DefinitionKind, HeritageCue, HeritageKind, HeritagePreview, HeritageView, SharedDefinition, SharedDefinitionChange } from '$lib/contracts/heritage';
import { readLibraryXml, type LibraryElement } from './profileXml';
import { compileCharacterLibrary, type CharacterLibrary, type ProfileDefinition, type ReviewedBinding } from './profiles';

/** Only deliberate user-facing messages cross the narrow author gateway. */
export class HeritageError extends Error {}

export const definitionIdSchema = z.string().min(1).max(160).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u);
export const definitionTextSchema = z.string().trim().min(1).max(480).regex(/^[^<>\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+$/u);
export const definitionCueSchema = z.strictObject({
	id: definitionIdSchema,
	topics: z.array(definitionIdSchema).min(1).max(24),
	text: z.string().transform(value => value.replace(/[ \t\r\n]+/g, ' ')).pipe(definitionTextSchema),
});

const heritageKinds = ['ancestry', 'bloodline', 'culture'] as const;
export function isHeritageKind(kind: string): kind is HeritageKind {
	return heritageKinds.some(item => item === kind);
}

type Edit = Extract<SharedDefinitionChange, { action: 'definition' }>;
type Source = { library: CharacterLibrary; source: string; bindings: ReviewedBinding[] };

function publicCue({ id, text, topics, originId }: ProfileDefinition['cues'][number]): HeritageCue {
	return { id, text, topics, originId };
}

/** Select only the requested vocabulary. A caller supplies the references that
 * can be marked as in use in that specific author view. */
export function definitionList<K extends DefinitionKind>(library: CharacterLibrary | undefined, kinds: readonly K[],
	assigned: ReadonlySet<string> = new Set()): SharedDefinition<K>[] {
	const definitions: SharedDefinition<K>[] = [];
	const used = new Set(assigned);
	for (const row of library?.definitions.values() ?? []) {
		if (row.extends) used.add(row.extends);
		if (row.ancestry) used.add(row.ancestry);
		if (row.bloodline) used.add(row.bloodline);
	}
	for (const row of library?.definitions.values() ?? []) {
		const kind = kinds.find(item => item === row.kind);
		if (kind) definitions.push({ id: row.id, kind, label: row.label, ...(row.extends ? { extends: row.extends } : {}),
			cues: row.cues.map(publicCue), inUse: used.has(row.id) });
	}
	return definitions;
}

/** This is a vocabulary projection, never a serialization of the compiled library. */
export function vocabulary(library?: CharacterLibrary, assigned: ReadonlySet<string> = new Set()) {
	const definitions = definitionList(library, heritageKinds, assigned);
	const presets: HeritageView['presets'] = [];
	const otherLabels: NonNullable<HeritagePreview['otherLabels']> = [];
	for (const { id, kind, label, ancestry, bloodline } of library?.definitions.values() ?? []) {
		if (isHeritageKind(kind)) continue;
		if (kind === 'profile') {
			presets.push({ id, label, ancestry: ancestry!, bloodline: bloodline! });
		} else otherLabels.push({ kind, label });
	}
	return { definitions, presets, otherLabels };
}

function readImport(xml: string) {
	try {
		const library = compileCharacterLibrary(xml);
		if (!library.definitions.size) throw new HeritageError('The file contains no definitions to import.');
		return library;
	} catch (error) {
		if (error instanceof HeritageError) throw error;
		// A rejected sample may include private example names and personal cues.
		throw new HeritageError('Check the character library for invalid XML, duplicate names, missing references or circular inheritance.');
	}
}

export function previewHeritage(xml: string): HeritagePreview {
	const library = readImport(xml);
	const { definitions, presets, otherLabels } = vocabulary(library);
	return { definitions, presets, otherLabels, otherDefinitions: otherLabels.length, excludedExamples: library.examples.length };
}

function definitionsNode(xml: string): LibraryElement {
	return readLibraryXml(xml, 'Character-Definitions.xml').children.find(node => node.tag === 'definitions')!;
}

function escaped(text: string) {
	return text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function newLibrary(namespace: string, definitions: string) {
	return `<characterLibrary version="1" namespace="${escaped(namespace)}" mode="library">\n${definitions}\n</characterLibrary>`;
}

function replaceNode(xml: string, node: LibraryElement, replacement: string) {
	return xml.slice(0, node.start) + replacement + xml.slice(node.end);
}

function append(xml: string, target: LibraryElement, content: string) {
	if (target.end === target.contentStart) return replaceNode(xml, target, `<definitions>${content}</definitions>`);
	return xml.slice(0, target.contentEnd) + content + xml.slice(target.contentEnd);
}

const nameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

function labelTaken(library: CharacterLibrary | undefined, kind: string, label: string, except?: string) {
	const key = nameKey(label);
	return [...library?.definitions.values() ?? []].some(row => row.id !== except && row.kind === kind && nameKey(row.label) === key);
}

/** Copy only validated definition elements. Never copy a preview or convert an example binding. */
export function importHeritage(previous: Source | undefined, xml: string): string {
	const incoming = readImport(xml);
	const incomingNode = definitionsNode(xml);
	const additions: string[] = [];
	const names = new Set<string>();
	for (const node of incomingNode.children) {
		const row = incoming.definitions.get(node.attrs.id)!;
		const existing = previous?.library.definitions.get(row.id);
		if (existing) {
			if (!isDeepStrictEqual(existing, row)) {
				throw new HeritageError(`“${row.label}” has the same ID as an existing definition with different content. Nothing was imported.`);
			}
			continue;
		}
		const key = row.kind + '/' + nameKey(row.label);
		if (names.has(key) || labelTaken(previous?.library, row.kind, row.label)) {
			throw new HeritageError(`A definition named “${row.label}” already exists in this category. Nothing was imported.`);
		}
		names.add(key);
		additions.push(xml.slice(node.start, node.end));
	}
	if (!previous) return newLibrary(incoming.namespace, xml.slice(incomingNode.start, incomingNode.end));
	if (!additions.length) return previous.source;
	return append(previous.source, definitionsNode(previous.source), additions.join('\n'));
}

function writeCue(cue: HeritageCue) {
	return `<cue id="${escaped(cue.id)}" topics="${cue.topics.map(escaped).join(' ')}">${escaped(cue.text)}</cue>`;
}

/** Keep comments, palettes, raw siblings and untouched cue spelling. Offsets
 * come from the same strict parser that accepts or rejects the library. */
function writeDefinition(change: Edit, id: string, previous?: Source, node?: LibraryElement) {
	const parent = change.extends ? ` extends="${escaped(change.extends)}"` : '';
	const opening = `<${change.kind} id="${escaped(id)}" label="${escaped(change.label)}"${parent}`;
	const cues = change.cues.map(writeCue);
	let body = '';
	if (previous && node) {
		const original = previous.library.definitions.get(id)!;
		const own = original.cues.filter(cue => cue.originId === id).map(({ id, topics, text }) => ({ id, topics, text }));
		const sameHeader = original.label === change.label && original.extends === change.extends;
		if (sameHeader && isDeepStrictEqual(own, change.cues)) return previous.source.slice(node.start, node.end);
		const prior = new Map(own.map(cue => [cue.id, cue]));
		const remaining = new Map(change.cues.map(cue => [cue.id, cue]));
		let cursor = node.contentStart;
		for (const child of node.children) {
			if (child.tag !== 'cue') continue;
			body += previous.source.slice(cursor, child.start);
			const cue = remaining.get(child.attrs.id);
			if (cue) {
				body += isDeepStrictEqual(prior.get(cue.id), cue)
					? previous.source.slice(child.start, child.end) : writeCue(cue);
				remaining.delete(cue.id);
			}
			cursor = child.end;
		}
		body += previous.source.slice(cursor, node.contentEnd) + [...remaining.values()].map(writeCue).join('');
	} else body = cues.join('');
	return body ? `${opening}>${body}</${change.kind}>` : opening + '/>';
}

export function editHeritage(previous: Source | undefined, change: SharedDefinitionChange<HeritageKind>) {
	return editSharedDefinition(previous, change, heritageKinds);
}

/** Per-command categories are fixed server side, including for removals. */
export function editSharedDefinition<K extends DefinitionKind>(previous: Source | undefined, change: SharedDefinitionChange<K>, kinds: readonly K[]) {
	const target = change.id ? previous?.library.definitions.get(change.id) : undefined;
	if (change.action === 'definition' && !kinds.includes(change.kind)) throw new HeritageError('Choose a supported category.');
	if (change.id && (!target || !kinds.some(kind => kind === target.kind))) throw new HeritageError('Choose an existing definition in this category.');
	const container = previous && definitionsNode(previous.source);
	const node = container?.children.find(child => child.attrs.id === change.id);
	if (change.action === 'remove') {
		if (!node || !previous) throw new HeritageError('The definition no longer exists. Reload and try again.');
		const current = definitionList(previous.library, kinds).find(row => row.id === change.id);
		if (current?.inUse || previous.bindings.some(binding => binding.refs.some(row => row.ref === change.id))) {
			throw new HeritageError('This definition is in use. Remove references to it before deleting it.');
		}
		return replaceNode(previous.source, node, '');
	}
	if (target && target.kind !== change.kind) throw new HeritageError('A definition cannot change categories.');
	if (labelTaken(previous?.library, change.kind, change.label, change.id)) throw new HeritageError('That name is already used in this category.');
	if (change.extends && previous?.library.definitions.get(change.extends)?.kind !== change.kind) {
		throw new HeritageError('Choose a parent from the same category.');
	}
	if (new Set(change.cues.map(cue => cue.id)).size !== change.cues.length) {
		throw new HeritageError('Each cue needs a distinct identifier in this definition.');
	}
	const id = change.id ?? change.kind + '.' + randomUUID();
	const row = writeDefinition(change, id, previous, node);
	if (!previous || !container) return newLibrary('story', `<definitions>${row}</definitions>`);
	return node ? replaceNode(previous.source, node, row) : append(previous.source, container, row);
}
