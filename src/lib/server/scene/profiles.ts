import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readLibraryXml, type LibraryElement } from './profileXml';

const kinds = ['ancestry', 'bloodline', 'culture', 'language', 'religion', 'houseTradition', 'profile'] as const;
const id = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,159}$/u);
// Text is quoted data on a single line. Never let a label or note introduce packet markup.
const line = z.string().max(480).regex(/^[^<>\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+$/u).trim().min(1);
const position = z.number().int().nonnegative();
const period = {
	visibility: z.enum(['public', 'holder_only']).optional(),
	from: position.optional(), until: position.optional(),
};
const cueFields = { id, topics: z.array(id).min(1).max(24), text: line };
const cueSchema = z.strictObject(cueFields);
const refSchema = z.strictObject({
	kind: z.enum(kinds), ref: id.optional(), ...period,
	role: z.enum(['upbringing', 'household', 'adopted', 'private', 'public']).optional(),
	status: z.enum(['unknown', 'adherent', 'doubt', 'converted', 'participant', 'former']).optional(),
	observance: line.optional(), level: line.optional(),
});
const bindingFields = {
	entityId: id,
	refs: z.array(refSchema).max(64),
	personal: z.array(z.strictObject({ ...cueFields, ...period })).max(64).default([]),
	suppress: z.array(z.strictObject({ ref: id, cue: id })).max(64).default([]),
};
const reviewedSchema = z.strictObject({ ...bindingFields, reviewed: z.literal(true) });
const previewSchema = z.strictObject({ ...bindingFields, label: line.optional(), mode: z.enum(['preview', 'synthetic']) });
export type ReviewedBinding = z.infer<typeof reviewedSchema>;
export type PreviewBinding = z.infer<typeof previewSchema>;
type Ref = z.infer<typeof refSchema>;
type Interval = Pick<Ref, 'from' | 'until' | 'visibility'>;

export interface ProfileCue extends z.infer<typeof cueSchema> {
	definitionId: string;
	originId: string;
}
export interface ProfileDefinition {
	id: string;
	kind: Ref['kind'];
	label: string;
	extends?: string;
	ancestry?: string;
	bloodline?: string;
	cues: ProfileCue[];
	palettes: Array<{ field: string; options: string[] }>;
}
export interface CharacterLibrary {
	readonly hash: string;
	readonly mode: 'example' | 'library';
	readonly namespace: string;
	readonly definitions: ReadonlyMap<string, ProfileDefinition>;
	readonly examples: readonly PreviewBinding[];
}

function invalid(path: string, message: string): never {
	throw new Error(`${path}: ${message}`);
}
function read<T>(schema: z.ZodType<T>, raw: unknown, path: string): T {
	const result = schema.safeParse(raw);
	if (result.success) return result.data;
	const issue = result.error.issues[0];
	return invalid([path, ...issue.path].join('/'), issue.message);
}
function check(node: LibraryElement, attrs: string[], children: readonly string[] = [], hasText = false) {
	for (const key of Object.keys(node.attrs)) if (!attrs.includes(key)) invalid(node.path + '/@' + key, 'Unknown field');
	for (const child of node.children) if (!children.includes(child.tag)) invalid(child.path, 'Unknown element');
	if (!hasText && node.text.trim()) invalid(node.path, 'Unexpected text');
}
function reference(definitions: ReadonlyMap<string, ProfileDefinition>, ref: string, kind: string, path: string) {
	const definition = definitions.get(ref);
	if (!definition) return invalid(path, 'Missing definition ' + ref);
	if (definition.kind !== kind) invalid(path, `Expected ${kind} reference, found ${definition.kind} ${ref}`);
	return definition;
}
function cueData(node: LibraryElement) {
	return { id: node.attrs.id, topics: node.attrs.topics?.trim().split(/\s+/), text: node.text.trim().replace(/[ \n\t]+/g, ' ') };
}
function xmlScope(attrs: Record<string, string>) {
	const values: Record<string, string | number> = { ...attrs };
	for (const key of ['from', 'until']) {
		if (/^\d+$/.test(attrs[key])) values[key] = Number(attrs[key]);
	}
	return values;
}

function compileDefinitions(node: LibraryElement) {
	check(node, [], kinds);
	const definitions = new Map<string, ProfileDefinition>();
	const locations = new Map<string, LibraryElement>();
	for (const child of node.children) {
		const kind = read(refSchema.shape.kind, child.tag, child.path);
		check(child, ['id', 'label', 'extends'], kind === 'profile' ? ['ancestry', 'bloodline'] : kind === 'ancestry' ? ['cue', 'palette'] : ['cue']);
		const key = read(id, child.attrs.id, child.path + '/@id');
		if (definitions.has(key)) invalid(child.path, 'Duplicate definition ID');
		const label = read(line, child.attrs.label, child.path + '/@label');
		const row: ProfileDefinition = { id: key, kind, label, cues: [], palettes: [] };
		if (child.attrs.extends !== undefined) row.extends = read(id, child.attrs.extends, child.path + '/@extends');
		definitions.set(key, row);
		locations.set(key, child);
	}
	const depth = new Map<string, number>(), visiting = new Set<string>();
	let compiledEntries = 0;
	function visit(row: ProfileDefinition) {
		if (depth.has(row.id)) return;
		const node = locations.get(row.id)!;
		if (visiting.has(row.id)) invalid(node.path, 'Inheritance cycle');
		if (visiting.size >= 32) invalid(node.path, 'Excessive inheritance depth');
		visiting.add(row.id);
		let levels = 1;
		const cues = new Map<string, ProfileCue>(), palettes = new Map<string, ProfileDefinition['palettes'][number]>();
		if (row.extends) {
			const parent = reference(definitions, row.extends, row.kind, node.path + '/@extends');
			visit(parent);
			levels += depth.get(parent.id)!;
			if (levels > 32) invalid(node.path, 'Excessive inheritance depth');
			for (const cue of parent.cues) cues.set(cue.id, { ...cue, definitionId: row.id });
			for (const palette of parent.palettes) palettes.set(palette.field, palette);
			if (row.kind === 'profile') { row.ancestry = parent.ancestry; row.bloodline = parent.bloodline; }
		}
		const declared = new Set<string>();
		for (const child of node.children) {
			const key = child.tag + '/' + (child.attrs.id ?? child.attrs.field ?? '');
			if (declared.has(key)) invalid(child.path, 'Duplicate ' + child.tag);
			declared.add(key);
			if (child.tag === 'cue') {
				check(child, ['id', 'topics'], [], true);
				const cue = read(cueSchema, cueData(child), child.path);
				cues.set(cue.id, { ...cue, originId: row.id, definitionId: row.id });
			} else if (child.tag === 'palette') {
				check(child, ['field'], ['option']);
				const field = read(id, child.attrs.field, child.path + '/@field');
				const options = child.children.map(option => {
					check(option, [], [], true);
					return read(line, option.text, option.path);
				});
				if (!options.length) invalid(child.path, 'Empty palette');
				palettes.set(field, { field, options });
			} else if (child.tag === 'ancestry' || child.tag === 'bloodline') {
				check(child, ['ref']);
				row[child.tag] = reference(definitions, read(id, child.attrs.ref, child.path), child.tag, child.path).id;
			}
		}
		if (row.kind === 'profile' && (!row.ancestry || !row.bloodline)) invalid(node.path, 'Preset requires ancestry and bloodline');
		row.cues = [...cues.values()];
		row.palettes = [...palettes.values()];
		compiledEntries += cues.size + palettes.size;
		if (compiledEntries > 16_384) invalid(node.path, 'Too many inherited entries');
		visiting.delete(row.id);
		depth.set(row.id, levels);
	}
	for (const row of definitions.values()) visit(row);
	return definitions;
}

function checkInterval(value: Interval, path: string) {
	if ((value.until ?? Infinity) <= (value.from ?? 0)) invalid(path, 'Empty or reversed interval');
}
function overlaps(a: Interval, b: Interval) {
	return (a.from ?? 0) < (b.until ?? Infinity) && (b.from ?? 0) < (a.until ?? Infinity);
}

/** Resolve presets before saving. Later edits to the preset must not reassign an ancestry. */
function bind<T extends ReviewedBinding | PreviewBinding>(definitions: ReadonlyMap<string, ProfileDefinition>, data: T, path: string): T {
	const refs: Ref[] = [];
	for (const [index, row] of data.refs.entries()) {
		const at = `${path}/refs/${index}/${row.kind}`;
		checkInterval(row, at);
		if (row.kind !== 'language' && row.level !== undefined) invalid(at, 'Only language carries a level');
		if (row.kind !== 'religion' && (row.observance !== undefined || row.status !== undefined)) invalid(at, 'Unexpected religious fields');
		if (row.role && !(row.kind === 'culture' && ['upbringing', 'adopted', 'household'].includes(row.role)) &&
			!(row.kind === 'religion' && ['public', 'private'].includes(row.role))) invalid(at, 'Role does not match kind');
		if (row.kind === 'religion') {
			if (row.status === 'unknown' && (row.ref || row.observance)) invalid(at, 'Unknown affiliation cannot assert observance or faith');
			if (row.role === 'private' && row.visibility === 'public') invalid(at, 'Private adherence cannot be public');
			row.visibility ??= row.role === 'public' ? 'public' : 'holder_only';
		}
		if (!row.ref) {
			if (row.kind !== 'religion' || row.status !== 'unknown') invalid(at, 'Missing reference');
			refs.push(row);
			continue;
		}
		const def = reference(definitions, row.ref, row.kind, at);
		if (row.kind === 'profile') {
			refs.push({ ...row, kind: 'ancestry', ref: def.ancestry }, { ...row, kind: 'bloodline', ref: def.bloodline });
		} else refs.push(row);
	}
	if (refs.length > 64) invalid(path, 'Too many references after preset expansion');
	for (const [index, row] of refs.entries()) {
		for (const other of refs.slice(0, index)) {
			if (row.kind !== other.kind || !overlaps(row, other)) continue;
			const singular = row.kind === 'ancestry' || row.kind === 'bloodline';
			const sameRole = row.role === other.role && row.visibility === other.visibility;
			const unsettledFaith = row.kind === 'religion' && (!row.ref || !other.ref) && row.visibility === other.visibility;
			if (singular || unsettledFaith || (sameRole && row.ref === other.ref)) invalid(path, `Conflicting ${row.kind} mappings require review`);
		}
	}
	const seen = new Set<string>();
	for (const cue of data.personal) {
		checkInterval(cue, path + '/personal/' + cue.id);
		if (seen.has(cue.id)) invalid(path + '/personal/' + cue.id, 'Duplicate personal cue');
		seen.add(cue.id);
	}
	for (const { ref, cue } of data.suppress) {
		const key = ref + '/' + cue;
		if (seen.has(key) || !refs.some(r => r.ref === ref) || !definitions.get(ref)?.cues.some(c => c.id === cue)) {
			invalid(path + '/suppress/' + key, 'Duplicate or unbound suppression');
		}
		seen.add(key);
	}
	return { ...data, refs };
}

function examples(node: LibraryElement, definitions: ReadonlyMap<string, ProfileDefinition>) {
	check(node, [], ['character']);
	const seen = new Set<string>();
	return node.children.map(person => {
		check(person, ['entityId', 'mode', 'label'], [...kinds, 'personal', 'suppress']);
		if (seen.has(person.attrs.entityId)) invalid(person.path, 'Duplicate example');
		seen.add(person.attrs.entityId);
		const refs = [], personal = [], suppress = [];
		for (const row of person.children) {
			if (row.tag === 'personal') {
				check(row, ['id', 'topics', ...Object.keys(period)], [], true);
				personal.push({ ...xmlScope(row.attrs), ...cueData(row) });
			} else if (row.tag === 'suppress') {
				check(row, ['ref', 'cue']);
				suppress.push(row.attrs);
			} else {
				check(row, Object.keys(refSchema.shape).filter(key => key !== 'kind'));
				refs.push({ kind: row.tag, ...xmlScope(row.attrs) });
			}
		}
		return bind(definitions, read(previewSchema, { ...person.attrs, refs, personal, suppress }, person.path), person.path);
	});
}

function freeze<T>(value: T): T {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

// Only validated vocabulary is shared by content digest. No campaign mappings, viewers,
// or turn selections enter this cache. The caller commits a revision only after validation.
const cache = new Map<string, CharacterLibrary>();
export function compileCharacterLibrary(xml: string, filename = 'Character-Definitions.xml'): CharacterLibrary {
	if (typeof xml !== 'string' || xml.length > 1_048_576 || /[\ud800-\udfff]/u.test(xml)) invalid(filename, 'Oversized or invalid XML');
	const hash = createHash('sha256').update(xml).digest('hex');
	const previous = cache.get(hash);
	if (previous) return previous;
	const root = readLibraryXml(xml, filename);
	if (root.tag !== 'characterLibrary') invalid(root.path, 'Expected characterLibrary');
	check(root, ['version', 'namespace', 'mode'], ['definitions', 'examples']);
	const namespace = read(id, root.attrs.namespace, root.path + '/@namespace');
	if (root.attrs.version !== '1') invalid(root.path, 'Expected version 1');
	if (root.attrs.mode !== undefined && !['example', 'library'].includes(root.attrs.mode)) invalid(root.path, 'Unknown library mode');
	const defs = root.children.filter(child => child.tag === 'definitions');
	const samples = root.children.filter(child => child.tag === 'examples');
	if (defs.length !== 1 || samples.length > 1) invalid(root.path, 'Expected one definitions and at most one examples block');
	const index = compileDefinitions(defs[0]);
	// Lore can remove the final unused definition without erasing old revisions.
	if (!index.size && root.attrs.mode !== 'library') invalid(defs[0].path, 'No definitions');
	const previews = samples.length ? examples(samples[0], index) : [];
	for (const definition of index.values()) freeze(definition);
	// Do not expose a mutable Map shared across callers, even via forEach.
	const definitions: ReadonlyMap<string, ProfileDefinition> = Object.freeze({
		size: index.size, get: index.get.bind(index), has: index.has.bind(index),
		keys: index.keys.bind(index), values: index.values.bind(index), entries: index.entries.bind(index),
		[Symbol.iterator]: index[Symbol.iterator].bind(index),
		forEach(fn: Parameters<typeof definitions.forEach>[0], self?: unknown) {
			for (const [key, row] of index) fn.call(self, row, key, definitions);
		},
	});
	const mode = root.attrs.mode === 'library' ? 'library' : 'example';
	const result: CharacterLibrary = Object.freeze({ hash, mode, namespace, definitions, examples: freeze(previews) });
	if (cache.size >= 8) cache.delete(cache.keys().next().value!);
	cache.set(hash, result);
	return result;
}

export function validateReviewedBinding(library: CharacterLibrary, raw: unknown): ReviewedBinding {
	const data = read(reviewedSchema, raw, 'binding');
	return bind(library.definitions, data, 'binding/' + data.entityId);
}

export interface ProfileQuery {
	/** Viewer, not the subject. Pass the empty string for public context. */
	actorId: string;
	position: number;
	topics: string | readonly string[];
}
function select(library: CharacterLibrary, binding: ReviewedBinding | PreviewBinding, query: ProfileQuery) {
	const at = read(position, query.position, 'profile position');
	const allowed = (r: Interval) => (r.from ?? 0) <= at && at < (r.until ?? Infinity)
		&& (r.visibility !== 'holder_only' || query.actorId === binding.entityId);
	const refs = binding.refs.filter(allowed);
	const words = new Set((typeof query.topics === 'string' ? query.topics : query.topics.join(' ')).toLowerCase()
		.match(/[\p{L}\p{N}]+(?:[_.:-][\p{L}\p{N}]+)*/gu));
	const ranked = new Map<string, { cue: ProfileCue; score: number; key: string }>();
	function offer(cue: ProfileCue, personal = false) {
		const hits = new Set([cue.id, ...cue.topics].map(topic => topic.toLowerCase()).filter(topic => words.has(topic))).size;
		if (!hits) return;
		const key = cue.definitionId + '/' + cue.id;
		ranked.set(key, { key, cue, score: hits + (personal ? 25 : 0) });
	}
	for (const ref of refs) {
		if (!ref.ref) continue;
		for (const cue of library.definitions.get(ref.ref)!.cues) {
			if (!binding.suppress.some(s => s.ref === ref.ref && s.cue === cue.id)) offer(cue);
		}
	}
	for (const { id, text, topics } of binding.personal.filter(allowed)) {
		offer({ id, text, topics, definitionId: '@personal', originId: binding.entityId }, true);
	}
	const cues = [...ranked.values()].sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1)).slice(0, 2).map(item => item.cue);
	return { entityId: binding.entityId, refs, cues };
}

export function resolveProfile(library: CharacterLibrary, binding: ReviewedBinding, query: ProfileQuery) {
	return select(library, validateReviewedBinding(library, binding), query);
}

/** Separate from production selection: XML fixtures never satisfy reviewedSchema. */
export function resolvePreviewProfile(library: CharacterLibrary, example: PreviewBinding, query: ProfileQuery) {
	if (!library.examples.includes(example)) invalid('preview', 'Example belongs to another library revision');
	return select(library, example, query);
}
