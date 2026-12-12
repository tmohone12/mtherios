/**
 * Server side of the shared placement rule (contracts/characterPlacement): loads a story's places and
 * settles a character's `currentLocation` / `currentLocationId` inside the write that touches them.
 * Every path that saves character state calls settlePlacementForWrite, so a new place written as text
 * can no longer leave the id pointing at the previous one.
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
	isLivePlace,
	placementIndex,
	placementWriteTouches,
	playerCharacterId,
	playerPlacementState,
	settleCharacterPlacement,
	type PlacementIndex,
	type PlacementWrite,
} from '$lib/contracts/characterPlacement';
import type { getDb } from '$lib/server/db/client';
import { entities, entityAliases, stories } from '$lib/server/db/schema';

type PlacementReader = Pick<ReturnType<typeof getDb>, 'select'>;
type PlacementWriter = Pick<ReturnType<typeof getDb>, 'select' | 'update'>;
type State = Record<string, unknown>;

function asRecord(value: unknown): State {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as State : {};
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

/** Every live location record of the story (isLivePlace) with its aliases (state.aliases and the alias table). */
export async function loadPlacementIndex(db: PlacementReader, storyId: string): Promise<PlacementIndex> {
	const rows = (await db.select({ id: entities.id, type: entities.type, name: entities.name, status: entities.status, state: entities.state, metadata: entities.metadata })
		.from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'location'))).limit(5000))
		.filter(row => row.type === 'location' && isLivePlace(row));
	if (!rows.length) return placementIndex([]);
	const ids = new Set(rows.map(row => row.id));
	// Only the places' aliases: the table also holds every character, faction and item alias of the story.
	const aliasRows = await db.select({ entityId: entityAliases.entityId, alias: entityAliases.alias })
		.from(entityAliases).where(and(eq(entityAliases.storyId, storyId), inArray(entityAliases.entityId, [...ids]))).limit(50000);
	const aliases = new Map<string, string[]>();
	for (const row of aliasRows) {
		if (ids.has(row.entityId) && typeof row.alias === 'string') aliases.set(row.entityId, [...(aliases.get(row.entityId) ?? []), row.alias]);
	}
	return placementIndex(rows.map(row => ({ id: row.id, name: row.name, aliases: [...stringList(asRecord(row.state).aliases), ...(aliases.get(row.id) ?? [])] })));
}

/**
 * The character state to store. `previous` is the stored state, `next` the state about to replace it.
 * The story's locations are read only when the write touches the place; pass `index` to reuse one read.
 */
export async function settlePlacementForWrite<T extends State>(db: PlacementReader, storyId: string, previous: unknown, next: T, options: {
	written?: PlacementWrite;
	index?: () => Promise<PlacementIndex>;
} = {}): Promise<T> {
	if (!placementWriteTouches(previous, next, options.written)) return next;
	const index = await (options.index ? options.index() : loadPlacementIndex(db, storyId));
	return settleCharacterPlacement(previous, next, index, options.written);
}

/**
 * The player character stands where the story is: after the story's current location changes, write that
 * place onto the one player record (playerCharacterId: the record the story names, else the only live record
 * with a player marker; with none or several, nobody moves). Returns the ids it changed. Pass
 * `playerEntityId` (the story's settings.playerEntityId, or null) to save the read of the story row.
 */
export async function movePlayerToStoryLocation(db: PlacementWriter, input: {
	storyId: string; locationId: string | null | undefined; serverVersion: number; now: string; index?: PlacementIndex; playerEntityId?: unknown;
}): Promise<string[]> {
	if (!input.locationId) return [];
	const index = input.index ?? await loadPlacementIndex(db, input.storyId);
	if (!index.byId.has(input.locationId)) return [];
	const configuredId = input.playerEntityId !== undefined ? input.playerEntityId
		: asRecord((await db.select({ id: stories.id, settings: stories.settings }).from(stories).where(eq(stories.id, input.storyId)).limit(1))[0]?.settings).playerEntityId;
	// The named player is read alone. Every character is read only when the story names nobody usable.
	const named = typeof configuredId === 'string' && configuredId
		? (await db.select().from(entities).where(and(eq(entities.storyId, input.storyId), eq(entities.id, configuredId))).limit(1))
			.filter(row => row.id === configuredId && row.type === 'character')
		: [];
	const isNamed = named.length > 0 && playerCharacterId(named, configuredId) === configuredId;
	const characters = isNamed ? named
		: (await db.select().from(entities).where(and(eq(entities.storyId, input.storyId), eq(entities.type, 'character'))).limit(5000)).filter(row => row.type === 'character');
	const playerId = isNamed ? named[0].id : playerCharacterId(characters, configuredId);
	const moved: string[] = [];
	for (const row of characters) {
		if (row.id !== playerId) continue;
		const state = asRecord(row.state);
		const next = playerPlacementState(state, input.locationId, index);
		if (next === state) continue;
		await db.update(entities).set({ state: next, serverVersion: input.serverVersion, updatedAt: input.now })
			.where(and(eq(entities.storyId, input.storyId), eq(entities.id, row.id)));
		moved.push(row.id);
	}
	return moved;
}
