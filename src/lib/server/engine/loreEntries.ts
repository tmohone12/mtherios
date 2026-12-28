import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { isPlayerCharacterRecord } from '$lib/contracts/gameplayEffects';
import { loreEntriesCreate, loreEntriesQuery } from '$lib/contracts/loreEntries';
import { getDb } from '../db/client';
import { entities, entityAliases, stories } from '../db/schema';
import { HeritageError } from '../scene/heritageXml';
import { nameKey } from './generatedNames';
import { createWorldRecord } from './worldRecords';

const recordKinds = {
	character: 'characters', location: 'locations', item: 'items', concept: 'concepts',
	faction: 'entities', event: 'entities',
} as const;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
type Entry = z.infer<typeof loreEntriesCreate>['entries'][number];

/** Compare both the full spelling and the database's lookup form. Keep names
 * outside the Latin alphabet distinct when the lookup form is empty. */
export function checkNewLoreNames(entries: Entry[], occupied: string[]) {
	const keys = (name: string) => [
		nameKey(name),
		name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
	].filter(Boolean);
	const taken = new Set(occupied.flatMap(keys));
	for (const [index, entry] of entries.entries()) {
		for (const name of [entry.name, ...entry.aliases]) {
			const spellings = keys(name);
			if (!spellings.length || spellings.some(key => taken.has(key))) {
				throw new HeritageError('Entry ' + (index + 1) + ' needs a distinct name and aliases. Nothing was created.');
			}
			for (const key of spellings) taken.add(key);
		}
	}
}

async function listEntries(tx: Tx, storyId: string, args: z.infer<typeof loreEntriesQuery>) {
	const { type, query, offset, limit } = args;
	// Return a picker, never a dump of states, GM metadata, or source passages.
	const rows = await tx.execute(sql`
		select e.id, e.type, e.name, e.visibility, e.server_version as "recordVersion",
			(select f.id from factions f where f.story_id=e.story_id and f.entity_id=e.id and e.type='faction'
				order by f.id limit 1) as "factionId"
		from entities e where e.story_id=${storyId} and e.status='active'
			and coalesce(e.metadata->>'mergedInto','')=''
			${args.includeSecrets ? sql`` : sql`and e.visibility in ('public','player_known')
				and coalesce(e.metadata->>'visibility','') <> 'secret'
				and coalesce(e.metadata->'originalMetadata'->>'visibility','') <> 'secret'
				and not (e.metadata @> '{"hidden":true}' or e.metadata @> '{"private":true}'
					or e.metadata @> '{"secret":true}' or e.metadata @> '{"sealed":true}')`}
			${type ? sql`and e.type=${type}` : sql``}
			${query ? sql`and (strpos(lower(e.name), lower(${query})) > 0 or e.id=${query} or exists (
				select 1 from entity_aliases a where a.story_id=e.story_id and a.entity_id=e.id
				and strpos(lower(a.alias), lower(${query})) > 0))` : sql``}
		order by e.name, e.id limit ${limit + 1} offset ${offset}
	`);
	return { entries: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

async function createEntry(tx: Tx, storyId: string, entry: Entry) {
	const { type, name, visibility, description, protagonist, aliases } = entry;
	const kind = recordKinds[type];
	const row = await createWorldRecord(storyId, kind, {
		name, visibility, ...(description ? { description } : {}),
		...(kind === 'entities' ? { type } : {}),
		...(protagonist ? { state: { isProtagonist: true } } : {}),
	}, tx, 'Create canonical lore entry.');
	const entityId = String(row.id);
	if (aliases.length) {
		await tx.insert(entityAliases).values(aliases.map(alias => ({
			id: 'alias_' + randomUUID(), storyId, entityId, alias,
			normalizedAlias: sql`trim(regexp_replace(lower(${alias}), '[^a-z0-9]+', ' ', 'g'))`,
			serverVersion: Number(row.server_version),
		})));
	}
	// A faction has both a lore identity and a separate simulation record.
	const faction = type === 'faction'
		? await createWorldRecord(storyId, 'factions', { name, entityId }, tx, 'Link faction to its lore entry.') : null;
	return { id: entityId, type, name, visibility, recordVersion: Number(row.server_version), factionId: faction?.id ?? null };
}

export async function runLoreEntries(storyId: string, command: 'lore.entries.get' | 'lore.entries.create', args: unknown) {
	const request = command === 'lore.entries.get' ? loreEntriesQuery.safeParse(args) : loreEntriesCreate.safeParse(args);
	if (!request.success) throw new HeritageError('Check the lore entries, page size and expected story revision.');
	const data = request.data;
	return getDb().transaction(async tx => {
		const [story] = await tx.select({ revision: stories.serverVersion, projectId: stories.shelfId, turn: stories.currentTurn,
			settings: stories.settings }).from(stories).where(eq(stories.id, storyId)).for('entries' in data ? 'update' : 'share');
		if (!story || storyId === '__app__') throw new HeritageError('Choose an existing story.');
		const { revision, projectId, turn } = story;
		if (!('entries' in data)) return { storyId, projectId, revision, turn, ...await listEntries(tx, storyId, data) };
		if (revision !== data.expectedRevision) throw new HeritageError('The story changed. Reload the lore entries before creating more.');
		const occupied = await tx.execute(sql`select name from entities where story_id=${storyId}
			union all select alias from entity_aliases where story_id=${storyId}
			union all select name from factions where story_id=${storyId}`);
		checkNewLoreNames(data.entries, occupied.map(row => String(row.name)));
		const players = data.entries.filter(entry => entry.protagonist);
		if (players.length) {
			const characters = await tx.select({ state: entities.state, metadata: entities.metadata }).from(entities)
				.where(sql`story_id=${storyId} and type='character' and status='active'`);
			if (players.length !== 1 || players[0].type !== 'character' || players[0].visibility === 'secret'
				|| story.settings?.playerEntityId || characters.some(isPlayerCharacterRecord)) {
				throw new HeritageError('Only one visible character can be the protagonist. Check the existing player first.');
			}
		}
		const entries = [];
		for (const entry of data.entries) entries.push(await createEntry(tx, storyId, entry));
		const [saved] = await tx.select({ revision: stories.serverVersion }).from(stories).where(eq(stories.id, storyId));
		return { storyId, projectId, revision: saved.revision, turn, entries };
	});
}
