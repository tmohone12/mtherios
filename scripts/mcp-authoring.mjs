// First-class local author tools. The engine owns every read and write.
// Keep the input JSON Schemas and stdio validation on the same definitions.
import { z } from 'zod';

const required = max => z.string().trim().min(1).max(max);
const id = required(256);
// Many tool clients validate schema patterns without Unicode property classes.
const ref = required(160).refine(value => /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(value), 'Use a single valid identifier.');
const text = required(480).regex(/^[^<>]+$/u);
const position = z.number().int().min(0).max(2147483647);
const storyId = id.refine(value => value !== '__app__', 'Use a concrete storyId from list_databases.');
const story = { storyId };
const revision = { storyId, expectedRevision: position.describe('Use the latest story revision. Reload on conflict.') };
const character = { ...revision, entityId: ref };
const paging = { offset: position.optional(), limit: z.number().int().min(1).max(100).optional() };
const query = z.string().trim().max(160).optional();
const type = z.enum(['character', 'location', 'item', 'faction', 'concept', 'event']);
const visibility = z.enum(['public', 'player_known', 'secret']);
const names = z.array(required(500)).max(32).optional();
const entry = { type, name: required(500), description: z.string().max(12000).optional(), aliases: names, visibility: visibility.optional() };
const seedEntity = z.strictObject({
	...entry, id: id.optional().describe('Temporary seed key for relationships, remapped on creation.'),
	secrets: z.array(required(12000)).max(64).optional(), tags: names, state: z.record(z.string(), z.unknown()).optional(),
});
const firstStory = z.strictObject({
	title: required(500), description: z.string().optional(), genre: z.string().optional(),
	mode: z.enum(['adventure', 'creative-writing']).optional(), openingScene: z.string().optional(),
	timelineMode: z.enum(['overlay', 'shared', 'fork']).optional(),
});
const seed = z.strictObject({
	version: z.literal(1),
	shelf: z.strictObject({ name: required(500), description: z.string().optional(), genre: z.string().optional(), tags: names }),
	story: firstStory,
	protagonist: seedEntity.extend({ type: z.literal('character') }).optional(),
	entities: z.array(seedEntity).max(500).optional(),
	relationships: z.array(z.strictObject({
		source: required(500), target: required(500), type: required(160).optional(), label: z.string().optional(),
		strength: z.number().min(0).max(1).optional(), visibility: visibility.optional(),
	})).max(1000).optional(),
	threads: z.array(z.strictObject({
		description: required(12000), significance: z.enum(['minor', 'moderate', 'major']).optional(),
	})).max(200).optional(),
	rawSources: z.array(z.strictObject({
		id, title: required(500), sourceType: required(160), content: z.string().max(1048576),
	})).max(32).optional(),
});
const draftSeed = seed.partial({ story: true });
const source = z.strictObject({
	sourceType: z.enum(['markdown_seed', 'mtherios_seed_json', 'sillytavern_lorebook', 'pasted_notes']),
	content: z.string().min(1).max(1048576), fileName: required(500).optional(),
});
const kind = z.enum(['ancestry', 'bloodline', 'culture', 'religion', 'language', 'houseTradition']);
const cue = z.strictObject({ id: ref, topics: z.array(ref).min(1).max(24), text });
const role = z.enum(['upbringing', 'household', 'adopted']);
const period = { from: position.optional(), until: position.optional(), visibility: z.enum(['public', 'holder_only']).optional() };
const affiliation = z.strictObject({
	...period, ref: ref.optional(), visibility: z.enum(['public', 'holder_only']),
	role: z.enum(['public', 'private']).optional(), observance: text.optional(),
	status: z.enum(['adherent', 'doubt', 'converted', 'participant', 'former', 'unknown']).optional(),
});
const personal = {
	refs: z.array(z.strictObject({
		...period, kind: z.enum(['ancestry', 'bloodline', 'culture', 'language', 'houseTradition']),
		ref, role: role.optional().describe('Culture only.'), level: text.optional().describe('Language only.'),
	})).max(64).optional(),
	personal: z.array(cue.extend(period)).max(64).optional(),
	suppress: z.array(z.strictObject({ ref, cue: ref })).max(64).optional(),
};
const profile = {
	...story, ...paging, query, entityId: ref.optional().describe('Select one character by exact entity id.'),
	definitionId: ref.optional().describe('Read one definition and its cues. Offset and limit then page its cues.'),
};
const library = { xml: z.string().min(1).max(1048576).optional(), sample: z.literal(true).optional() };
const relationship = {
	id: id.optional(), sourceId: id, targetId: id,
	predicate: z.enum(['spouse', 'sibling', 'parent', 'child', 'partner', 'friend', 'ally', 'rival', 'enemy', 'mentor',
		'guardian', 'other', 'heads', 'party', 'beneficiary', 'covers', 'asked', 'promised', 'boundary', 'cost', 'action', 'claim']),
	audienceIds: z.array(id).min(1).max(128).describe('Distinct character ids who know this, even for a public link.'),
	visibility: z.enum(['public', 'audience']), fromPosition: position, untilPosition: position.optional(),
	topics: z.array(required(80)).max(24).optional(), note: z.string().trim().max(480).optional(),
	evidence: z.strictObject({
		kind: z.enum(['entry', 'event', 'agreement', 'relationship']), id, entryId: id,
		quote: z.string().min(1).max(1200), start: position.describe('Exact UTF-16 offset within the original narration.'),
	}).optional(), clause: required(1200).optional(),
};
const locationFact = z.strictObject({
	id: id.optional(), title: required(240), statement: required(12000),
	category: z.enum(['identity', 'geography', 'governance', 'law', 'access', 'custom', 'economy', 'religion', 'history']),
	scope: z.enum(['self', 'descendants']), origin: z.enum(['foundation', 'campaign']),
	salience: z.enum(['core', 'situational']), exceptionToFactIds: z.array(id).max(20).optional(),
	validFromTurn: position.optional(), validToTurn: position.nullable().optional(),
});

const registry = new Map();
function tool(key, description, shape, handler, { read = false, additive = false } = {}) {
	const name = 'mtherios_' + key;
	const schema = z.strictObject(shape);
	const { $schema, ...inputSchema } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
	const annotations = { readOnlyHint: read, destructiveHint: !read && !additive, openWorldHint: false };
	registry.set(name, { schema, handler, tool: { name, description, inputSchema, annotations } });
}
const read = { read: true };
const additive = { additive: true };

tool('preview_world_seed', 'Validate a world without saving. Supply seed or source. Pasted notes are source-only. Review ready, warnings and seedDraft before creating a story.',
	{ seed: draftSeed.optional(), source: source.optional() }, previewWorld, read);
tool('create_world_from_seed', 'Create a NEW project and game from a reviewed seed. Relationships use exact seed ids or unique names. Never replaces a game. Read get_lore_entries for saved ids.',
	{ seed }, createWorld, additive);
tool('get_lore_entries', 'Find active visible canonical ids by name, alias or id. Returns story revision for edits. Use get_lore_entry to inspect an entry.',
	{ ...story, type: type.optional(), query, ...paging, includeSecrets: z.boolean().optional().describe('Explicit author lookup including secret entries. Defaults to false.') },
	(run, args) => run('lore.entries.get', args), read);
tool('get_lore_entry', 'Read one canonical entry by exact entity id, including its description, visibility and recordVersion for updates.',
	{ ...story, entityId: id }, async (run, { entityId }) => {
		const { record } = await run('world.record.get', { type: 'entities', recordId: entityId, sourceView: 'links' });
		return entryDetails(record);
	}, read);
tool('update_lore_entry', 'Revise the description or visibility of one entry. Supply its recordVersion from get_lore_entry, not the story revision. Omitted fields survive.',
	{ ...story, entityId: id, recordVersion: position, description: z.string().max(12000).optional(),
		visibility: visibility.optional(), reason: required(2000).optional() }, async (run, { entityId, recordVersion, reason, ...updates }) => {
		requireEdit(updates, ['description', 'visibility']);
		// The legacy record endpoint accepts aliases. Resolve the exact author scope first.
		await run('lore.entries.get', { limit: 1 });
		const saved = await run('world.record.patch', { type: 'entities', recordId: entityId, expectedVersion: recordVersion,
			updates, reason: reason ?? 'Revise lore entry through MCP.' });
		return { revision: saved.serverVersion, patchId: saved.patchId, entry: entryDetails(saved.record) };
	});
tool('create_lore_entries', 'Add up to 25 entries atomically to an existing story. Rejects name or alias conflicts. Protagonist is only for the first player character. Use update_lore_entry for edits.',
	{ ...revision, entries: z.array(z.strictObject({ ...entry, protagonist: z.boolean().optional() })).min(1).max(25) },
	(run, args) => run('lore.entries.create', args), additive);

tool('get_heritage', 'Read races (ancestry), bloodlines, cultures, presets and character assignments. Use definitionId to inspect cues, entityId for a single character.',
	profile, profileReader('heritage'), read);
tool('get_religion', 'Read faith definitions and roster. Only an explicit entityId requests private affiliations and observances.',
	profile, profileReader('religion'), read);
tool('get_personal_lore', 'Read languages, house traditions and the roster. Supply entityId for the selected character’s dated references, private notes and exceptions.',
	profile, profileReader('personal'), read);
tool('save_lore_definition', 'Create a shared definition or supply its id to edit. Race is ancestry. On edits, omit cues or extends to preserve. [] clears own cues and null detaches a parent.',
	{ ...revision, kind, id: ref.optional(), label: text, extends: ref.nullable().optional(), cues: z.array(cue).max(4096).optional() }, saveDefinition);
tool('remove_lore_definition', 'Remove one unused definition by kind and id. References and inherited definitions are protected.',
	{ ...revision, kind, id: ref }, removeDefinition);
tool('preview_lore_import', 'Inspect Character-Definitions XML or the bundled sample without saving. Send exactly one of xml or sample=true. Examples never become assignments.',
	{ ...story, ...library, ...paging }, previewLibrary, read);
tool('import_lore_definitions', 'Merge the reviewed XML definitions or bundled sample into this story. Conflicting ids or names abort. Never imports example characters.',
	{ ...revision, ...library }, importLibrary, additive);
tool('set_character_heritage', 'Assign public race, bloodline and cultures by definition id. Omit untouched fields. null clears a single choice, [] clears cultures. Use personal lore for dated or protected entries.',
	{ ...character, ancestry: ref.nullable().optional(), bloodline: ref.nullable().optional(),
		cultures: z.array(z.strictObject({ ref, role: role.nullable().optional() })).max(64).optional() }, setHeritage);
tool('set_character_religion', 'Replace this character’s affiliations. Use holder_only for private faith, status unknown without ref for uncertainty, or [] to clear. Dates are story positions.',
	{ ...character, affiliations: z.array(affiliation).max(64) }, setReligion);
tool('set_personal_lore', 'Update one character. Omitted lists survive. Supplied lists replace, [] clears. refs includes heritage, languages and house traditions. suppress pairs a definition ref with a cue id.',
	{ ...character, ...personal }, (run, args) => personalChange(run, args, false));
tool('preview_personal_lore', 'Resolve saved or proposed lore at a position and topics without saving or calling a model. Defaults to public. Select holder explicitly for the character’s own view.',
	{ ...character, ...personal, view: z.enum(['public', 'holder']).optional(), position: position.optional(), topics: z.string().max(500).optional() },
	(run, args) => personalChange(run, args, true), read);

tool('get_relationships', 'List valid people and targets, authored and reviewed links, derived kin and unresolved records. Dates use story positions. Filter by endpoint entityId or linkId.',
	{ ...story, ...paging, entityId: id.optional(), linkId: id.optional(), status: z.enum(['active', 'closed', 'revoked']).optional() },
	getRelationships, read);
tool('get_relationship_sources', 'Find eligible narration and references for a reviewed link. Use nextBefore to page. Quote a permitted exact passage and retain its offset.',
	{ ...revision, query, entryId: id.optional(), before: position.optional() }, (run, args) => run('lore.relationships.sources', args), read);
tool('save_relationship', 'Create a link or replace one by id. Use note for a declared relationship, evidence for an observed one. Direct acts and agreements require an eligible passage. No invented citations.',
	{ ...revision, ...relationship }, (run, args) => changeLink(run, { action: 'save', ...args }));
tool('end_relationship', 'Close a link at untilPosition to preserve its history or revoke an incorrect review. Does not erase narration.',
	{ ...revision, id, action: z.enum(['close', 'revoke']), untilPosition: position.optional() }, changeLink);
tool('get_location_lore', 'Read a place, its ancestry, inherited and local facts and children. Use cursor for more children. Historical lookups use turn numbers.',
	{ ...story, locationId: id, atTurn: position.optional(), cursor: z.string().regex(/^\d+$/).optional() }, getLocation, read);
tool('save_location_lore', 'Change containment or kind, or add or revise one dated fact on its owning location. Supply fact.id to revise. Omit unchanged fields. null detaches a parent or clears kind.',
	{ ...revision, locationId: id, parentLocationId: id.nullable().optional(),
		locationKind: z.enum(['region', 'city', 'district', 'site', 'building', 'room', 'wilderness', 'other']).nullable().optional(),
		fact: locationFact.optional(), reason: required(2000).optional() }, saveLocation);

// Every handler gets a story-bound command function. Arguments are explicitly
// mapped rather than forwarding a caller-provided command, path or options.
export const authoringTools = Array.from(registry.values(), row => row.tool);

export function isAuthoringTool(name) {
	return typeof name === 'string' && registry.has(name.replace(/^mythengine_/, 'mtherios_'));
}

export async function callAuthoringTool(name, args, requestJson) {
	const { schema, handler } = registry.get(name.replace(/^mythengine_/, 'mtherios_'));
	const { storyId = '__app__', ...input } = validate(schema, args);
	const run = async (command, args = {}) => {
		const reply = await requestJson('/api/engine/command', {
			method: 'POST', redirect: 'error', body: JSON.stringify({ storyId, command, args }),
			timeoutMs: command === 'database.seed.import' ? 180000 : 60000,
		});
		if (reply?.status !== 'succeeded' || !reply.result || reply.result.ok === false) {
			const reason = reply?.error ?? reply?.result?.error;
			// A driver error can contain SQL parameters, including private lore.
			throw new Error(typeof reason === 'string' && !/failed query|params:|postgres/i.test(reason)
				? reason.slice(0, 600) : 'The engine did not confirm ' + command + '. Read back the story before retrying.');
		}
		if (reply.result.enabled === false) throw new Error('Scene evidence is disabled. Enable it in MythEngine to use the profile and relationship tools.');
		return reply.result;
	};
	return handler(run, input);
}

function validate(schema, args) {
	const parsed = schema.safeParse(args);
	if (parsed.success) return parsed.data;
	const details = parsed.error.issues.slice(0, 3).map(issue => (issue.path.join('.') || 'arguments') + ' — ' + issue.message);
	throw new Error(details.join('\n'));
}

function entryDetails({ id, name, type, description, visibility, status, server_version }) {
	return { id, name, type, description, visibility, status, recordVersion: server_version };
}

function requireEdit(input, keys) {
	if (!keys.some(key => input[key] !== undefined)) throw new Error('Supply a change to ' + keys.join(', ') + '.');
}

function assertRevision(view, expected) {
	if (view.revision !== expected) throw new Error('The story changed. Read the current lore and review your edits before saving.');
}

function receipt(view, expectedRevision) {
	return { revision: view.revision, changed: view.revision !== expectedRevision };
}

function page(groups, { offset = 0, limit = 30 }) {
	const result = { counts: {}, nextOffset: null };
	for (const [name, rows] of Object.entries(groups)) {
		result[name] = rows.slice(offset, offset + limit);
		result.counts[name] = rows.length;
		if (rows.length > offset + limit) result.nextOffset = offset + limit;
	}
	return result;
}

function previewWorld(run, { seed, source }) {
	if (!!seed === !!source) throw new Error('Supply exactly one of seed or source.');
	// The server also accepts older, permissive seed documents. An agent
	// needs to know if it supplied an unsupported field before it is dropped.
	if (source?.sourceType === 'mtherios_seed_json') {
		let value;
		try { value = JSON.parse(source.content); } catch { throw new Error('The supplied seed is not valid JSON.'); }
		seed = validate(draftSeed, value);
	}
	return run('database.seed.preview', seed ? { sourceType: 'mtherios_seed_json', content: JSON.stringify(seed) } : source);
}

async function createWorld(run, { seed }) {
	const { storyId, projectId, serverVersion, counts, warnings } = await run('database.seed.import', {
		seed, options: { preserveIds: false, replaceExisting: false, syncWiki: false },
	});
	if (!storyId || storyId === '__app__') throw new Error('No saved story id returned. Check list_databases before retrying.');
	// The compiler bundle has pre-import ids and may contain secret notes.
	return { storyId, projectId, revision: serverVersion, counts, warnings, next: 'Use get_lore_entries with this storyId for canonical ids.' };
}

function definitionHeader({ id, kind, label, extends: parent, cues }) {
	return { id, kind, label, ...(parent && { extends: parent }), cueCount: cues.length };
}

function selected(view, entityId) {
	const row = view.character ?? view.characters?.find(person => person.id === entityId);
	if (row?.id !== entityId) throw new Error('Choose an available character in this story.');
	return row;
}

function profileReader(section) {
	return async (run, input) => {
		const { entityId, definitionId, query } = input;
		const view = await run('lore.' + section + '.get', section !== 'heritage' && entityId ? { entityId } : {});
		const result = { revision: view.revision, position: view.position };
		if (entityId) result.character = selected(view, entityId);
		// The UI defaults to the player. Neither their affiliations nor their
		// private use of shared definitions belongs in a catalog request.
		const definitions = view.definitions.filter(row => section !== 'personal' || entityId || row.kind !== 'religion');
		if (definitionId) {
			const row = definitions.find(row => row.id === definitionId);
			if (!row) throw new Error('Choose a definition in this section.');
			const own = ownCues(row);
			const inherited = row.cues.filter(cue => cue.originId && cue.originId !== row.id);
			return { ...result, definition: definitionHeader(row), ...page({ cues: own, inherited }, input) };
		}
		const matches = row => !query || [row.id, row.kind, row.name, row.label].some(value => value?.toLowerCase().includes(query.toLowerCase()));
		return { ...result, ...page({
			definitions: definitions.filter(matches).map(definitionHeader),
			...(entityId ? {} : { characters: view.characters.filter(matches) }),
			...(view.presets && { presets: view.presets.filter(matches) }),
		}, input) };
	};
}

function ownCues(row) {
	return row.cues.filter(cue => !cue.originId || cue.originId === row.id).map(({ id, topics, text }) => ({ id, topics, text }));
}

function definitionSection(kind) {
	if (kind === 'religion') return 'lore.religion';
	if (kind === 'language' || kind === 'houseTradition') return 'lore.personal';
	return 'lore.heritage';
}

async function readDefinition(run, { kind, id, expectedRevision }) {
	const current = await run(definitionSection(kind) + '.get');
	assertRevision(current, expectedRevision);
	const row = current.definitions.find(item => item.id === id && item.kind === kind);
	if (!row) throw new Error('Choose an existing definition with the matching kind and id.');
	return row;
}

async function saveDefinition(run, input) {
	const { kind, id, label, expectedRevision, cues } = input;
	const previous = id ? await readDefinition(run, input) : undefined;
	const parent = input.extends === undefined ? previous?.extends : input.extends;
	const change = { action: 'definition', kind, id, label, extends: parent ?? undefined, cues: cues ?? (previous ? ownCues(previous) : []) };
	const view = await run(definitionSection(kind) + '.save', { expectedRevision, change });
	const row = view.definitions.find(item => item.kind === kind && (id ? item.id === id : item.label === label));
	return { ...receipt(view, expectedRevision), definition: row ? definitionHeader(row) : undefined };
}

async function removeDefinition(run, input) {
	await readDefinition(run, input);
	const { expectedRevision, id, kind } = input;
	const view = await run(definitionSection(kind) + '.save', { expectedRevision, change: { action: 'remove', id } });
	return { ...receipt(view, expectedRevision), id, kind };
}

function librarySource({ xml, sample }) {
	if (!!xml === !!sample) throw new Error('Supply XML text or sample=true, never both.');
	return sample ? { sample } : { xml };
}

async function previewLibrary(run, input) {
	const view = await run('lore.heritage.preview', librarySource(input));
	return { excludedExamples: view.excludedExamples, ...page({
		definitions: view.definitions.map(definitionHeader), presets: view.presets, otherLabels: view.otherLabels ?? [],
	}, input) };
}

async function importLibrary(run, input) {
	const { expectedRevision } = input;
	const view = await run('lore.heritage.save', { expectedRevision, change: { action: 'import', ...librarySource(input) } });
	return { ...receipt(view, expectedRevision), totalHeritageDefinitions: view.definitions.length, totalPresets: view.presets.length };
}

async function setHeritage(run, input) {
	requireEdit(input, ['ancestry', 'bloodline', 'cultures']);
	const { entityId, expectedRevision } = input;
	const current = await run('lore.heritage.get');
	assertRevision(current, expectedRevision);
	const row = selected(current, entityId);
	const change = {
		action: 'character', entityId,
		ancestry: input.ancestry === undefined ? row.ancestry : input.ancestry,
		bloodline: input.bloodline === undefined ? row.bloodline : input.bloodline,
		cultures: input.cultures?.map(({ ref, role }) => ({ ref, role: role ?? null })) ?? row.cultures,
	};
	const view = await run('lore.heritage.save', { expectedRevision, change });
	return { ...receipt(view, expectedRevision), character: selected(view, entityId) };
}

async function setReligion(run, { entityId, expectedRevision, affiliations }) {
	const view = await run('lore.religion.save', { expectedRevision, entityId, change: { action: 'character', entityId, affiliations } });
	return { ...receipt(view, expectedRevision), character: selected(view, entityId) };
}

async function personalChange(run, input, preview) {
	if (!preview) requireEdit(input, ['refs', 'personal', 'suppress']);
	const { expectedRevision, entityId, view = 'public', topics = '' } = input;
	const current = await run('lore.personal.get', { entityId });
	assertRevision(current, expectedRevision);
	const row = selected(current, entityId);
	const change = {
		action: 'character', refs: input.refs ?? row.refs, personal: input.personal ?? row.personal,
		suppress: input.suppress ?? row.suppress,
	};
	const args = { expectedRevision, entityId, change };
	if (preview) {
		const position = input.position ?? current.position;
		const result = await run('lore.personal.inspect', { ...args, position, view, topics });
		return { revision: current.revision, position, view, ...result };
	}
	const saved = await run('lore.personal.save', args);
	return { ...receipt(saved, expectedRevision), character: selected(saved, entityId) };
}

async function getRelationships(run, input) {
	const { entityId, linkId, status } = input;
	const view = await run('lore.relationships.get');
	const related = row => !entityId || row.sourceId === entityId || row.targetId === entityId;
	const links = view.links.filter(row => related(row) && (!linkId || row.id === linkId) && (!status || row.status === status));
	const groups = linkId ? { links } : { links, people: view.people, targets: view.targets,
		derived: view.derived.filter(related), review: view.review.filter(related) };
	return { revision: view.revision, position: view.position, ...page(groups, input) };
}

async function changeLink(run, { expectedRevision, ...change }) {
	if (change.action !== 'save' && (change.action === 'close') !== (change.untilPosition !== undefined)) {
		throw new Error('Supply untilPosition for close only.');
	}
	const view = await run('lore.relationships.save', { expectedRevision, change });
	// Reviewing an existing canonical record can assign it a new library id.
	const link = (change.id && view.links.find(row => row.id === change.id))
		|| view.links.find(row => row.recordedRevision === view.revision && row.origin !== 'record');
	return { ...receipt(view, expectedRevision), link };
}

async function getLocation(run, args) {
	const { storyVersion, currentTurn, context, children, nextCursor } = await run('world.location.get', args);
	const chain = context.chain.map(({ id, name, kind, description }) => ({ id, name, kind, description }));
	return { revision: storyVersion, currentTurn, ...context, chain, children, nextCursor };
}

async function saveLocation(run, { expectedRevision, fact, ...args }) {
	requireEdit({ ...args, fact }, ['parentLocationId', 'locationKind', 'fact']);
	const current = await run('lore.entries.get', { limit: 1 });
	assertRevision(current, expectedRevision);
	if (fact) {
		const { id, title, statement, validFromTurn, validToTurn, ...attributes } = fact;
		if (id && attributes.exceptionToFactIds === undefined) {
			const location = await run('world.location.get', { locationId: args.locationId });
			assertRevision({ revision: location.storyVersion }, expectedRevision);
			const own = location.ownFacts.find(row => row.id === id && row.status === 'active');
			if (!own) throw new Error('Choose an active fact on its owning location.');
			attributes.exceptionToFactIds = own.metadata?.locationLore?.exceptionToFactIds ?? [];
		}
		args.lore = { id, title, statement, validFromTurn, validToTurn, locationLore: { version: 1, ...attributes } };
	}
	const saved = await run('world.location.save', { ...args, expectedVersion: expectedRevision });
	return { ...saved, revision: saved.serverVersion, changed: saved.serverVersion !== expectedRevision };
}
