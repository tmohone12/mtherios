/**
 * `world.character.placement.reconcile`: repairs character records whose location id and location text
 * drifted apart before writes settled them together (contracts/characterPlacement).
 *
 * A dry run by default. It reads every character with the shared rule and reports, per character, the
 * recorded id and text, the id the rule arrives at, and why. With `apply: true` it writes only the repairs
 * the rule is sure of, each through the revision-checked record path, in one transaction. A record whose id
 * the text can neither confirm nor replace is left as it is and listed for review. Running it again after an
 * apply finds nothing to change.
 */
import { and, asc, eq } from 'drizzle-orm';
import { playerCharacterId, playerPlacementState, readPlacementState, resolveCharacterPlacement, type PlacementIndex, type PlacementReason } from '$lib/contracts/characterPlacement';
import { engineCharacterPlacementReconcileArgsSchema } from '$lib/contracts/engine';
import { getDb } from '$lib/server/db/client';
import { entities, stories } from '$lib/server/db/schema';
import { loadPlacementIndex } from './characterPlacement';
import { patchWorldRecord } from './worldRecords';

type State = Record<string, unknown>;
type CharacterRow = { id: string; name: string; status?: string | null; state?: unknown; metadata?: unknown; serverVersion: number };

export type PlacementReconcileRow = {
	characterId: string;
	name: string;
	status: string | null;
	isPlayer: boolean;
	currentId: string | null;
	currentName: string | null;
	currentText: string | null;
	/** The id the record should hold. Equal to currentId when nothing is proposed. */
	proposedId: string | null;
	proposedName: string | null;
	/** repair: applied with `apply`. review: left alone, a person must decide. none: nothing to do. */
	action: 'repair' | 'review' | 'none';
	code: PlacementReason;
	reason: string;
	/** The state keys an apply writes, or null. */
	patch: State | null;
	serverVersion: number;
};

function asRecord(value: unknown): State {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as State : {};
}

/**
 * One row per character: what is recorded, what the shared rule arrives at, and whether that is a safe repair.
 * `playerEntityId` is the story's settings.playerEntityId; the player is the one record playerCharacterId returns,
 * so with several marked records and none named, nobody is moved to the story's location.
 */
export function planPlacementReconcile(characters: readonly CharacterRow[], index: PlacementIndex, storyLocationId: string | null, playerEntityId?: unknown): PlacementReconcileRow[] {
	const nameOf = (id: string | null) => id ? index.byId.get(id)?.name ?? null : null;
	const playerId = playerCharacterId(characters, playerEntityId);
	return characters.map(character => {
		const state = asRecord(character.state);
		const isPlayer = character.id === playerId;
		const recorded = readPlacementState(state);
		const placement = resolveCharacterPlacement(state, index, { isPlayer, storyLocationId });
		const quoted = recorded.text ? `"${recorded.text}"` : 'no text';
		const recordedPlace = recorded.id ? nameOf(recorded.id) ? `${nameOf(recorded.id)} (${recorded.id})` : `${recorded.id}, which is not a location record` : 'no id';
		let action: PlacementReconcileRow['action'] = 'none';
		let proposedId = recorded.id;
		let patch: State | null = null;
		let reason: string;
		switch (placement.reason) {
			case 'player-current-location': {
				const next = playerPlacementState(state, placement.locationId!, index);
				proposedId = placement.locationId;
				if (next === state) { reason = `The player character is recorded at the story's current location, ${nameOf(proposedId)}.`; break; }
				action = 'repair';
				patch = { ...(next.currentLocation !== state.currentLocation ? { currentLocation: next.currentLocation } : {}), currentLocationId: proposedId };
				reason = `The player character stands at the story's current location, ${nameOf(proposedId)}; the record has ${quoted} and ${recordedPlace}.`;
				break;
			}
			case 'text-resolved':
				action = 'repair';
				proposedId = placement.locationId;
				patch = { currentLocationId: proposedId };
				reason = `The text ${quoted} names the location record ${nameOf(proposedId)} (${proposedId}); the record has ${recordedPlace}.`;
				break;
			case 'id-and-text-agree':
				reason = `The text ${quoted} and the id agree on ${nameOf(recorded.id)}.`;
				break;
			case 'id-only':
				reason = `There is no text; the id names ${nameOf(recorded.id)}.`;
				break;
			case 'id-named-in-text':
				reason = `The text ${quoted} describes a spot at ${nameOf(recorded.id)}, the place the id names.`;
				break;
			case 'text-ambiguous':
				action = 'review';
				reason = `The text ${quoted} names more than one location record (${placement.ambiguousIds.join(', ')}); the record has ${recordedPlace}. Left as it is.`;
				break;
			case 'text-unresolved':
				if (recorded.id && !placement.recordedIdValid) {
					action = 'repair'; proposedId = null; patch = { currentLocationId: null };
					reason = `The id ${recorded.id} is not a location record and the text ${quoted} names none; the id is cleared.`;
				} else if (recorded.id) {
					action = 'review';
					reason = `The text ${quoted} names no location record and does not name ${nameOf(recorded.id)}, the place the id points at. The id may be stale or the text may describe a spot there. Left as it is; the map lists this character as whereabouts unknown.`;
				} else {
					reason = `The text ${quoted} names no location record and there is no id. Nothing to repair.`;
				}
				break;
			default:
				if (recorded.id) {
					action = 'repair'; proposedId = null; patch = { currentLocationId: null };
					reason = `The id ${recorded.id} is not a location record and there is no text; the id is cleared.`;
				} else {
					reason = 'No place is recorded.';
				}
		}
		return {
			characterId: character.id, name: character.name, status: character.status ?? null, isPlayer,
			currentId: recorded.id, currentName: nameOf(recorded.id), currentText: recorded.text,
			proposedId, proposedName: nameOf(proposedId), action, code: placement.reason, reason, patch, serverVersion: character.serverVersion,
		};
	});
}

type Reader = Parameters<typeof loadPlacementIndex>[0];

async function readPlan(db: Reader, storyId: string) {
	const [story] = await db.select({ id: stories.id, currentLocationId: stories.currentLocationId, settings: stories.settings }).from(stories).where(eq(stories.id, storyId)).limit(1);
	if (!story) throw new Error(`Story not found: ${storyId}`);
	const index = await loadPlacementIndex(db, storyId);
	const characters = (await db.select().from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'character'))).orderBy(asc(entities.name)).limit(5000))
		.filter(row => row.type === 'character');
	return { storyLocationId: story.currentLocationId ?? null, plan: planPlacementReconcile(characters, index, story.currentLocationId ?? null, asRecord(story.settings).playerEntityId) };
}

function report(storyId: string, applied: boolean, storyLocationId: string | null, plan: PlacementReconcileRow[], changed: Array<PlacementReconcileRow & { patchId: string | null; storyVersion: number | null }>) {
	const count = (action: PlacementReconcileRow['action']) => plan.filter(row => row.action === action).length;
	return {
		storyId, applied, storyLocationId,
		counts: { characters: plan.length, repair: count('repair'), review: count('review'), none: count('none') },
		characters: plan,
		changed,
		leftAlone: plan.filter(row => row.action === 'review'),
	};
}

export async function reconcileCharacterPlacement(storyId: string, rawArgs: unknown) {
	const args = engineCharacterPlacementReconcileArgsSchema.parse(rawArgs ?? {});
	const db = getDb();
	if (!args.apply) {
		const { storyLocationId, plan } = await readPlan(db, storyId);
		return report(storyId, false, storyLocationId, plan, []);
	}
	return db.transaction(async tx => {
		const { storyLocationId, plan } = await readPlan(tx, storyId);
		const changed: Array<PlacementReconcileRow & { patchId: string | null; storyVersion: number | null }> = [];
		for (const row of plan) {
			if (row.action !== 'repair' || !row.patch) continue;
			const result = await patchWorldRecord(storyId, 'characters', row.characterId, {
				updates: { state: row.patch }, expectedVersion: row.serverVersion, reason: `Placement reconcile: ${row.reason}`,
			}, { role: 'client', id: 'placement-reconcile' }, tx);
			changed.push({ ...row, patchId: result.patchId ?? null, storyVersion: result.serverVersion ?? null });
		}
		// The report after an apply is read again from what is now stored, so it shows what is left.
		const after = await readPlan(tx, storyId);
		return report(storyId, true, storyLocationId, after.plan, changed);
	});
}
