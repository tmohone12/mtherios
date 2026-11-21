import { and, asc, desc, eq, isNull, or } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import {
	agreements, arcs, chapters, entities, entityAliases, facts, factions, npcBeliefs, relationships, sagas, stories, storyEntries, storyEvents, storyThreads,
} from '$lib/server/db/schema';
import { runStoryShell, type ShellFileSystem, type ShellResult } from './storyShell';

/**
 * The story as a read-only file tree for the story shell. Each top-level directory is one table
 * projection, loaded only when a command touches it. Paths carry the useful sort key (transcript
 * position, chapter number, event turn) so ls and grep output read in story order.
 */

const README = `# Story records (read-only)

/story.md            premise, clock, current location, campaign state
/transcript/         one file per entry: NNNNNN-player.md / NNNNNN-gm.md (NNNNNN = transcript position)
/chapters/           chapter summaries with their per-turn accounts and position ranges
/arcs/ /sagas/       longer summaries
/characters/ /locations/ /items/ /world/<type>/   world records (state as JSON, aliases)
/factions/           factions: goals, allies, enemies, members, resources
/events/             story events: TTTTT-title.md (TTTTT = turn it happened or is scheduled)
/threads/<status>/   plot threads
/beliefs/            what each NPC believes (may be false)
/relationships/      relationships from each actor
/agreements/ /facts/ promises, deals and recorded facts

Every record states its visibility. Anything not player_known (secret, gm_only, hidden) is GM knowledge:
never narrate it as known to the player or an NPC without scene evidence. Beliefs are the believer's view, not canon.
Examples: grep -i -n "dragonstone" /transcript | tail -20 ; ls /chapters ; grep -l "Aurion" /events | head ;
sed -n '1,40p' /chapters/042-*.md ; grep -c "" /transcript/* | wc -l
`;

const ROOTS = ['README.md', 'story.md', 'transcript', 'chapters', 'arcs', 'sagas', 'characters', 'locations', 'items', 'world',
	'factions', 'events', 'threads', 'beliefs', 'relationships', 'agreements', 'facts'] as const;
const ENTITY_DIRS: Record<string, string> = { character: 'characters', location: 'locations', item: 'items' };

const pad = (value: number, width: number) => String(Math.max(0, Math.trunc(value))).padStart(width, '0');
export function shellSlug(value: string, max = 60): string {
	return value.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '') || 'untitled';
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const bullets = (title: string, values: unknown[]) => values.length
	? [`## ${title}`, ...values.map(value => `- ${typeof value === 'string' ? value : JSON.stringify(value)}`), ''] : [];
const json = (value: unknown) => JSON.stringify(value ?? null, null, 2);

/** Adds a file, appending a short id when two records would share a path. */
function put(files: Map<string, string>, path: string, id: string, text: string) {
	let key = path;
	if (files.has(key)) key = path.replace(/\.md$/, `-${shellSlug(id, 12)}.md`);
	files.set(key, text.endsWith('\n') ? text : `${text}\n`);
}

export interface StoryShellScope { storyId: string; branchId?: string | null }

export function storyShellFileSystem(scope: StoryShellScope): ShellFileSystem {
	const db = getDb();
	const { storyId } = scope;
	let names: Promise<Map<string, string>> | null = null;
	const entityNames = () => names ??= db.select({ id: entities.id, name: entities.name }).from(entities).where(eq(entities.storyId, storyId))
		.then(rows => new Map(rows.map(row => [row.id, row.name])));
	const named = async (ids: unknown[]) => { const map = await entityNames(); return ids.map(id => map.get(String(id)) ?? String(id)); };

	const loaders: Record<(typeof ROOTS)[number], () => Promise<Map<string, string>>> = {
		'README.md': async () => new Map([['/README.md', README]]),
		'story.md': async () => {
			const [story] = await db.select().from(stories).where(eq(stories.id, storyId)).limit(1);
			if (!story) return new Map();
			const location = story.currentLocationId ? (await entityNames()).get(story.currentLocationId) ?? story.currentLocationId : null;
			return new Map([['/story.md', [`# ${story.title}`, `id: ${story.id}`, `genre: ${story.genre ?? ''}`, `current turn: ${story.currentTurn}`,
				`current world time: ${story.currentWorldTime ?? ''}`, `current location: ${location ?? ''}${story.currentLocationId ? ` (${story.currentLocationId})` : ''}`, '',
				'## Premise / opening history', story.description ?? '', '', '## Campaign state', json(record(story.metadata).campaignState ?? null), ''].join('\n')]]);
		},
		transcript: async () => {
			const branch = scope.branchId ?? null;
			const rows = await db.select({ id: storyEntries.id, type: storyEntries.type, content: storyEntries.content, position: storyEntries.position, metadata: storyEntries.metadata })
				.from(storyEntries).where(and(eq(storyEntries.storyId, storyId), branch ? or(isNull(storyEntries.branchId), eq(storyEntries.branchId, branch)) : isNull(storyEntries.branchId)))
				.orderBy(asc(storyEntries.position));
			const files = new Map<string, string>();
			for (const row of rows) {
				const meta = record(row.metadata);
				const label = row.type === 'user_action' ? 'player' : row.type === 'narration' ? 'gm' : shellSlug(row.type, 20);
				const mode = [meta.actionType, meta.narrativeMode].filter(value => typeof value === 'string' && value && value !== 'do' && value !== 'normal').join(', ');
				put(files, `/transcript/${pad(row.position, 6)}-${label}.md`, row.id, `# ${label} · position ${row.position} · entry ${row.id}${mode ? ` · ${mode}` : ''}\n\n${row.content}`);
			}
			return files;
		},
		chapters: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(chapters).where(eq(chapters.storyId, storyId)).orderBy(asc(chapters.number))) {
				const meta = record(row.metadata);
				const accounts = list(meta.sourceAccounts).map(value => { const account = record(value); return `${account.sourceId ?? ''}: ${account.summary ?? ''}`; });
				put(files, `/chapters/${pad(row.number, 3)}-${shellSlug(row.title ?? 'chapter')}.md`, row.id, [
					`# Chapter ${row.number}: ${row.title ?? ''}`, `id: ${row.id}`, `positions: ${meta.startPosition ?? '?'}-${meta.endPosition ?? '?'}`, '',
					'## Summary', row.sceneOutcome, '',
					...bullets('Irreversible changes', row.irreversibleChanges), ...bullets('NPC knowledge changes', row.npcKnowledgeChanges),
					...bullets('Promises, debts, oaths', row.promisesDebtsOaths), ...bullets('Discovered clues', row.discoveredClues),
					...bullets('Relationship changes', row.relationshipChanges), ...bullets('Faction changes', row.factionChanges),
					...bullets('Open threads', row.openThreads), ...bullets('Turn accounts (sourceId: account)', accounts),
				].join('\n'));
			}
			return files;
		},
		arcs: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(arcs).where(eq(arcs.storyId, storyId)).orderBy(asc(arcs.number)))
				put(files, `/arcs/${pad(row.number, 2)}-${shellSlug(row.title)}.md`, row.id, [`# Arc ${row.number}: ${row.title}`, `id: ${row.id}`, `chapters: ${row.chapterIds.length}`, '', row.summary].join('\n'));
			return files;
		},
		sagas: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(sagas).where(eq(sagas.storyId, storyId)).orderBy(asc(sagas.number)))
				put(files, `/sagas/${pad(row.number, 2)}-${shellSlug(row.title)}.md`, row.id, [`# Saga ${row.number}: ${row.title}`, `id: ${row.id}`, `arcs: ${row.arcIds.length}`, `tone: ${row.overallTone}`, '',
					row.summary, '', ...bullets('Key faction shifts', row.keyFactionShifts), ...bullets('Major power changes', row.majorPowerChanges), ...bullets('Lingering threads', row.lingeringThreads)].join('\n'));
			return files;
		},
		characters: () => entityFiles(entity => entity === 'character'),
		locations: () => entityFiles(entity => entity === 'location'),
		items: () => entityFiles(entity => entity === 'item'),
		world: () => entityFiles(entity => !(entity in ENTITY_DIRS)),
		factions: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(factions).where(eq(factions.storyId, storyId)).orderBy(asc(factions.name)))
				put(files, `/factions/${shellSlug(row.name)}.md`, row.id, [`# ${row.name}`, `id: ${row.id}`, `pressure: ${row.pressure}`, '',
					...bullets('Goals', row.goals), ...bullets('Allies', row.allies), ...bullets('Enemies', row.enemies),
					...bullets('Members', await named(row.memberEntityIds)), ...bullets('Territory', await named(row.territoryIds)),
					'## Resources', json(row.resources)].join('\n'));
			return files;
		},
		events: async () => {
			const files = new Map<string, string>();
			const rows = await db.select().from(storyEvents).where(eq(storyEvents.storyId, storyId)).orderBy(asc(storyEvents.createdAt));
			for (const row of rows) {
				const turn = row.occurredTurn ?? row.scheduledTurn ?? row.createdTurn;
				put(files, `/events/${pad(turn, 5)}-${shellSlug(row.title)}.md`, row.id, [`# ${row.title}`, `id: ${row.id}`, `type: ${row.type}`, `status: ${row.status}`,
					`visibility: ${row.visibility}`, `turn: ${turn}${row.scheduledTurn !== null && row.occurredTurn === null ? ' (scheduled)' : ''}`, `world time: ${row.worldTime ?? ''}`,
					`actors: ${(await named(row.actorEntityIds)).join(', ')}`, `targets: ${(await named(row.targetEntityIds)).join(', ')}`,
					`locations: ${(await named([row.locationId, ...row.locationIds].filter(Boolean))).join(', ')}`, `source entries: ${row.sourceEntryIds.join(', ')}`, '', row.body].join('\n'));
			}
			return files;
		},
		threads: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(storyThreads).where(eq(storyThreads.storyId, storyId)))
				put(files, `/threads/${shellSlug(row.status, 20)}/${shellSlug(row.description, 50)}.md`, row.id, [`# Thread ${row.id}`, `status: ${row.status}`, `significance: ${row.significance}`,
					`actors: ${(await named(row.relatedEntityIds)).join(', ')}`, ...(row.closureReason ? [`closed: ${row.closureReason}`] : []), '', row.description].join('\n'));
			return files;
		},
		beliefs: async () => {
			const byBeliever = new Map<string, string[]>();
			const nameOf = await entityNames();
			for (const row of await db.select().from(npcBeliefs).where(eq(npcBeliefs.storyId, storyId)).orderBy(asc(npcBeliefs.believerEntityId))) {
				const lines = byBeliever.get(row.believerEntityId) ?? [];
				lines.push(`- (${row.visibility}, confidence ${row.confidence})${row.subjectEntityId ? ` about ${nameOf.get(row.subjectEntityId) ?? row.subjectEntityId}` : ''}: ${row.belief} [${row.id}]`);
				byBeliever.set(row.believerEntityId, lines);
			}
			const files = new Map<string, string>();
			for (const [believer, lines] of byBeliever) put(files, `/beliefs/${shellSlug(nameOf.get(believer) ?? believer)}.md`, believer,
				[`# Beliefs of ${nameOf.get(believer) ?? believer} (${believer})`, 'Beliefs may be false; each belongs to this actor only.', '', ...lines].join('\n'));
			return files;
		},
		relationships: async () => {
			const bySource = new Map<string, string[]>();
			const nameOf = await entityNames();
			for (const row of await db.select().from(relationships).where(eq(relationships.storyId, storyId))) {
				const lines = bySource.get(row.sourceEntityId) ?? [];
				lines.push(`- ${row.type}${row.label ? ` (${row.label})` : ''} ${row.bidirectional ? '<->' : '->'} ${nameOf.get(row.targetEntityId) ?? row.targetEntityId}, strength ${row.strength} [${row.id}]`);
				bySource.set(row.sourceEntityId, lines);
			}
			const files = new Map<string, string>();
			for (const [source, lines] of bySource) put(files, `/relationships/${shellSlug(nameOf.get(source) ?? source)}.md`, source,
				[`# Relationships of ${nameOf.get(source) ?? source} (${source})`, '', ...lines].join('\n'));
			return files;
		},
		agreements: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(agreements).where(eq(agreements.storyId, storyId)))
				put(files, `/agreements/${shellSlug(row.status, 20)}-${shellSlug(row.terms, 50)}.md`, row.id, [`# Agreement ${row.id}`, `category: ${row.category}`, `status: ${row.status}`,
					`secrecy: ${row.secrecy}`, `parties: ${(await named(row.parties)).join(', ')}`, '', row.terms, '', ...bullets('Consequences', row.consequences)].join('\n'));
			return files;
		},
		facts: async () => {
			const files = new Map<string, string>();
			for (const row of await db.select().from(facts).where(eq(facts.storyId, storyId)))
				put(files, `/facts/${shellSlug(row.title)}.md`, row.id, [`# ${row.title}`, `id: ${row.id}`, `type: ${row.type}`, `status: ${row.status}`, `visibility: ${row.visibility}`,
					`confidence: ${row.confidence}`, `subject: ${row.subjectEntityId ? (await named([row.subjectEntityId]))[0] : ''}`, '', row.statement].join('\n'));
			return files;
		},
	};

	let entityRows: Promise<{ rows: Array<typeof entities.$inferSelect>; aliases: Map<string, string[]> }> | null = null;
	async function entityFiles(include: (type: string) => boolean): Promise<Map<string, string>> {
		entityRows ??= Promise.all([
			db.select().from(entities).where(eq(entities.storyId, storyId)).orderBy(asc(entities.name)),
			db.select({ entityId: entityAliases.entityId, alias: entityAliases.alias }).from(entityAliases).where(eq(entityAliases.storyId, storyId)),
		]).then(([rows, aliasRows]) => {
			const aliases = new Map<string, string[]>();
			for (const row of aliasRows) aliases.set(row.entityId, [...(aliases.get(row.entityId) ?? []), row.alias]);
			return { rows, aliases };
		});
		const { rows, aliases } = await entityRows;
		const files = new Map<string, string>();
		for (const row of rows.filter(entity => include(entity.type))) {
			const dir = ENTITY_DIRS[row.type] ?? `world/${shellSlug(row.type, 30)}`;
			put(files, `/${dir}/${shellSlug(row.name)}.md`, row.id, [`# ${row.name}`, `id: ${row.id}`, `type: ${row.type}`, `status: ${row.status}`, `visibility: ${row.visibility}`,
				`aliases: ${(aliases.get(row.id) ?? []).join(', ')}`, '', '## Description', row.description ?? '', '', '## State', json(row.state)].join('\n'));
		}
		return files;
	}

	return { roots: ROOTS, load: root => (loaders[root as (typeof ROOTS)[number]] ?? (async () => new Map()))() };
}

/** One shell command over a story, on the branch its latest entry is on unless one is named. */
export async function runStoryShellCommand(storyId: string, command: string, branchId?: string | null): Promise<ShellResult & { command: string }> {
	let branch = branchId;
	if (branch === undefined) {
		const [latest] = await getDb().select({ branchId: storyEntries.branchId }).from(storyEntries).where(eq(storyEntries.storyId, storyId)).orderBy(desc(storyEntries.position)).limit(1);
		branch = latest?.branchId ?? null;
	}
	return { command, ...(await runStoryShell(storyShellFileSystem({ storyId, branchId: branch }), command)) };
}
