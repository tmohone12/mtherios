import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '$lib/server/db/client';
import { entities, factionGoals, factionMemberships, factionResources, factions, stories } from '$lib/server/db/schema';
import { MutationError } from '$lib/server/engine/mutationSafety';
import { patchWorldRecord } from '$lib/server/engine/worldRecords';
import { factionStandingTierSchema, readFactionStanding, shiftFactionStanding } from '$lib/contracts/factionStanding';
import { factionHoldingsSaveArgsSchema, holdingRowId, isLegacyScoreRow, readFactionHoldings, type FactionHoldingKind } from '$lib/contracts/factionHoldings';

const resourceKinds = ['military', 'wealth', 'influence', 'information', 'morale'] as const;
const factionIdSchema = z.object({ factionId: z.string().min(1).max(200) }).strict();
const addDetailSchema = z.discriminatedUnion('kind', [
	 z.object({ kind: z.literal('member'), factionId: z.string().min(1).max(200), expectedVersion: z.number().int().positive(), characterId: z.string().min(1).max(200) }).strict(),
	 z.object({ kind: z.literal('goal'), factionId: z.string().min(1).max(200), expectedVersion: z.number().int().positive(), goal: z.string().trim().min(1).max(500) }).strict(),
	 z.object({ kind: z.literal('resource'), factionId: z.string().min(1).max(200), expectedVersion: z.number().int().positive(), resource: z.enum(resourceKinds), amount: z.number().finite().min(0).max(100) }).strict(),
]);
const saveMembersSchema = z.object({
	factionId: z.string().min(1).max(200),
	expectedVersion: z.number().int().positive(),
	characterIds: z.array(z.string().min(1).max(200)).max(2000),
}).strict();
const saveLeaderSchema = z.object({
	factionId: z.string().min(1).max(200),
	expectedVersion: z.number().int().positive(),
	characterId: z.string().min(1).max(200).nullable(),
}).strict();
const saveStandingSchema = z.object({
	factionId: z.string().min(1).max(200),
	expectedVersion: z.number().int().positive(),
	tier: factionStandingTierSchema,
	reason: z.string().trim().min(1).max(400),
}).strict();

type DbOrTx = ReturnType<typeof getDb> | Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

async function rows(db: DbOrTx, storyId: string, factionId: string) {
	const [faction] = await db.select().from(factions).where(and(eq(factions.storyId, storyId), eq(factions.id, factionId))).limit(1);
	if (!faction) throw new MutationError('INVALID_REFERENCE', 'Faction not found in this game.');
	const [memberships, goals, resources] = await Promise.all([
		db.select().from(factionMemberships).where(and(eq(factionMemberships.storyId, storyId), eq(factionMemberships.factionId, factionId))),
		db.select().from(factionGoals).where(and(eq(factionGoals.storyId, storyId), eq(factionGoals.factionId, factionId))),
		db.select().from(factionResources).where(and(eq(factionResources.storyId, storyId), eq(factionResources.factionId, factionId))),
	]);
	return { faction, memberships, goals, resources };
}

/**
 * When an older leader save pointed the faction at a character, the faction's own record is the faction entity
 * with its name. Returns that id (or null when there is none), or undefined when the link is already right.
 */
async function ownFactionEntityId(db: DbOrTx, storyId: string, faction: { name: string; entityId: string | null }): Promise<string | null | undefined> {
	if (!faction.entityId) return undefined;
	const [linked] = await db.select({ type: entities.type }).from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, faction.entityId))).limit(1);
	if (linked?.type !== 'character') return undefined;
	const candidates = await db.select({ id: entities.id, name: entities.name }).from(entities)
		.where(and(eq(entities.storyId, storyId), eq(entities.type, 'faction')));
	const own = candidates.filter(row => row.name.trim().toLowerCase() === faction.name.trim().toLowerCase());
	return own.length === 1 ? own[0].id : null;
}

const HOLD_REASONS: Record<string, string> = {
	decision_authority_missing: 'No leader is named, so nobody decides for it.',
	decision_authority_ambiguous: 'More than one leader is named; it is unclear who decides.',
	decision_authority_invalid_owner: 'Its named decision-maker is not an active member.',
	decision_authority_invalid_delegation: 'A delegation of its leadership could not be verified.',
	decision_abstained: 'Its leader weighed the options and chose none.',
	no_grounded_options: 'Nothing it knows of calls for a move.',
	wait: 'Its leader chose to wait.',
	investigation_pending_no_discovery: 'It is looking into what it has heard.',
	'Decision model unavailable; hold.': 'No Decisions model is set up.',
};

/** What the background systems hold on a faction: pressure and its causes, its latest plan review, recent moves. */
async function readFactionActivity(storyId: string, faction: typeof factions.$inferSelect, leaderEntityId: string | null) {
	const db = getDb();
	const metadata = faction.metadata && typeof faction.metadata === 'object' && !Array.isArray(faction.metadata) ? faction.metadata as Record<string, unknown> : {};
	const [story] = await db.select({ metadata: stories.metadata, currentTurn: stories.currentTurn }).from(stories).where(eq(stories.id, storyId)).limit(1);
	const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
	const attempts = (Array.isArray(obj(obj(story?.metadata).factionWorkflow).attempts) ? obj(obj(story?.metadata).factionWorkflow).attempts as unknown[] : []).map(obj)
		.filter(attempt => attempt.factionId === faction.id);
	const latest = attempts.at(-1);
	const intended = attempts.findLast(attempt => attempt.status === 'intended');
	const [leader] = leaderEntityId ? await db.select({ state: entities.state }).from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, leaderEntityId))).limit(1) : [];
	const leaderState = obj(leader?.state);
	const playerLed = leaderState.isProtagonist === true || leaderState.relationship === 'self' || obj(leaderState.relationship).status === 'player_character';
	const reason = typeof latest?.reason === 'string' ? latest.reason : null;
	// A hold for want of a leader is stale once one is named; the next review will plan.
	const staleHold = Boolean(reason?.startsWith('decision_authority') && leaderEntityId && !playerLed);
	return {
		pressure: faction.pressure,
		// The events the pressure job matched to this faction, newest first: what has been happening to it.
		recentEvents: (Array.isArray(metadata.pressureReasons) ? metadata.pressureReasons : []).map(obj).slice(-6).reverse()
			.map(item => ({ title: String(item.title ?? ''), eventType: String(item.eventType ?? 'event') })).filter(item => item.title),
		plan: playerLed
			? { status: 'player' as const, text: 'You lead this faction; it moves when you do.', turn: null }
			: intended && (!latest || latest === intended)
				? { status: 'intended' as const, text: String(obj(intended.intention).action ?? ''), turn: typeof intended.turn === 'number' ? intended.turn : null }
				: latest && !staleHold
					? { status: 'waiting' as const, text: (reason && HOLD_REASONS[reason]) ?? (reason ? `Review held: ${reason}` : 'No plan chosen at its last review.'), turn: typeof latest.turn === 'number' ? latest.turn : null }
					: { status: 'none' as const, text: leaderEntityId ? 'Not reviewed yet. Factions with goals are reviewed a few at a time as the story advances.' : 'No leader is named, so nobody decides for it.', turn: null },
		currentTurn: story?.currentTurn ?? 0,
	};
}

/** The revision the faction saves check: the newest of the faction row and its member, goal and resource rows. */
export async function factionProfileVersion(storyId: string, factionId: string): Promise<number> {
	const { faction, memberships, goals, resources } = await rows(getDb(), storyId, factionId);
	return Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
}

export async function readFactionProfile(storyId: string, input: unknown) {
	const { factionId } = factionIdSchema.parse(input);
	const { faction, memberships, goals, resources } = await rows(getDb(), storyId, factionId);
	const memberIds = memberships.length
		? memberships.filter(row => row.status === 'active').flatMap(row => row.entityId ? [row.entityId] : [])
		: (Array.isArray(faction.memberEntityIds) ? faction.memberEntityIds : []);
	const uniqueMemberIds = [...new Set(memberIds)];
	const characters = uniqueMemberIds.length
		? await getDb().select({ id: entities.id, name: entities.name }).from(entities)
			.where(and(eq(entities.storyId, storyId), eq(entities.type, 'character'), inArray(entities.id, uniqueMemberIds)))
		: [];
	const names = new Map(characters.map(row => [row.id, row.name]));
	const leaderMembership = memberships.find(row => row.role === 'leader' && row.status === 'active');
	let leaderEntityId: string | null = null;
	let description = '';
	let status = 'active';
	const factionMetadata = faction.metadata && typeof faction.metadata === 'object' && !Array.isArray(faction.metadata) ? faction.metadata as Record<string, unknown> : {};
	if (faction.entityId) {
		const [entity] = await getDb().select({ id: entities.id, name: entities.name, type: entities.type, description: entities.description, status: entities.status })
			.from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, faction.entityId))).limit(1);
		// Older leader saves pointed entityId at the leader character; read it as the leader, not the faction's record.
		if (entity?.type === 'character') {
			leaderEntityId = entity.id;
			names.set(entity.id, entity.name);
		} else if (entity) {
			description = entity.description ?? '';
			status = entity.status;
		}
	}
	if (factionMetadata.historical === true) status = 'inactive';
	const savedLeaderId = typeof factionMetadata.leaderEntityId === 'string' ? factionMetadata.leaderEntityId : null;
	if (leaderMembership?.entityId) leaderEntityId = leaderMembership.entityId;
	else if (savedLeaderId) leaderEntityId = savedLeaderId;
	if (leaderEntityId && !names.has(leaderEntityId)) {
		const [entity] = await getDb().select({ id: entities.id, name: entities.name })
			.from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, leaderEntityId))).limit(1);
		if (entity) names.set(entity.id, entity.name);
	}
	const territoryRefs = Array.isArray(faction.territoryIds) ? faction.territoryIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())) : [];
	const territoryRows = territoryRefs.length
		? await getDb().select({ id: entities.id, name: entities.name }).from(entities).where(and(eq(entities.storyId, storyId), inArray(entities.id, territoryRefs)))
		: [];
	const territoryNames = new Map(territoryRows.map(row => [row.id, row.name]));
	// Allies and enemies are stored as faction ids, entity ids or plain names; show names.
	const relationRefs = [...(Array.isArray(faction.allies) ? faction.allies : []), ...(Array.isArray(faction.enemies) ? faction.enemies : [])]
		.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
	const [relatedFactions, relatedEntities] = relationRefs.length ? await Promise.all([
		getDb().select({ id: factions.id, name: factions.name }).from(factions).where(and(eq(factions.storyId, storyId), inArray(factions.id, relationRefs))),
		getDb().select({ id: entities.id, name: entities.name }).from(entities).where(and(eq(entities.storyId, storyId), inArray(entities.id, relationRefs))),
	]) : [[], []];
	const relationNameById = new Map([...relatedEntities, ...relatedFactions].map(row => [row.id, row.name]));
	const relationNames = (value: unknown) => Array.isArray(value)
		? [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => relationNameById.get(item) ?? item))]
		: [];
	const leader = leaderEntityId ? { id: leaderEntityId, name: names.get(leaderEntityId) ?? leaderEntityId } : null;
	const activeGoals = goals.length
		? goals.filter(row => ['active', 'in_progress'].includes(row.status)).map(row => row.goal)
		: (Array.isArray(faction.goals) ? faction.goals : []);
	const scores: Record<string, number> = {};
	for (const kind of resourceKinds) {
		const normalized = resources.filter(row => row.kind === kind && row.status !== 'retired');
		const value = normalized.length === 1 ? normalized[0].amount : (faction.resources as Record<string, unknown>)[kind];
		if (typeof value === 'number' && Number.isFinite(value)) scores[kind] = value;
	}
	const holdings = readFactionHoldings(resources);
	if (!Object.keys(holdings.legacyScores).length) holdings.legacyScores = scores;
	const activity = await readFactionActivity(storyId, faction, leaderEntityId);
	return {
		factionId, version: Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion)),
		name: faction.name, description, status,
		leader,
		members: uniqueMemberIds.map(id => ({ id, name: names.get(id) ?? id })),
		territories: territoryRefs.map(id => territoryNames.get(id) ?? id),
		allies: relationNames(faction.allies), enemies: relationNames(faction.enemies),
		goals: [...new Set(activeGoals)], resources: scores, holdings, activity,
		standing: readFactionStanding(faction.metadata),
	};
}

/** `world.faction.standing.save`: the author sets the faction's standing toward the player outright (revision-checked). */
export async function saveFactionStanding(storyId: string, input: unknown) {
	const request = saveStandingSchema.parse(input);
	await getDb().transaction(async tx => {
		const { faction, memberships, goals, resources } = await rows(tx, storyId, request.factionId);
		const version = Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
		if (version !== request.expectedVersion) throw new MutationError('REVISION_CONFLICT', 'This faction changed. Reload it before saving its standing.');
		const [story] = await tx.select({ currentTurn: stories.currentTurn }).from(stories).where(eq(stories.id, storyId)).limit(1);
		const metadata = faction.metadata && typeof faction.metadata === 'object' && !Array.isArray(faction.metadata) ? faction.metadata as Record<string, unknown> : {};
		const next = shiftFactionStanding(readFactionStanding(metadata), {
			tier: request.tier, reason: request.reason, turn: story?.currentTurn ?? 0, at: new Date().toISOString(), by: 'author',
		});
		if (!next) return;
		await patchWorldRecord(storyId, 'factions', faction.id, {
			expectedVersion: faction.serverVersion, updates: { metadata: { ...metadata, playerStanding: next } }, jsonMode: 'replace', reason: 'Manual faction standing edit.',
		}, undefined, tx);
	});
	return readFactionProfile(storyId, { factionId: request.factionId });
}

export async function addFactionDetail(storyId: string, input: unknown, saveReason?: string) {
	const request = addDetailSchema.parse(input);
	await getDb().transaction(async tx => {
		const { faction, memberships, goals, resources } = await rows(tx, storyId, request.factionId);
		const version = Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
		if (version !== request.expectedVersion) throw new MutationError('REVISION_CONFLICT', 'This faction changed. Reload it before adding a detail.');
		const reason = saveReason ?? 'Manual faction detail edit.';
		if (request.kind === 'member') {
			const [character] = await tx.select({ id: entities.id }).from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, request.characterId), eq(entities.type, 'character'))).limit(1);
			if (!character) throw new MutationError('INVALID_REFERENCE', 'Choose a character from this game.');
			const existing = memberships.find(row => row.entityId === request.characterId);
			if (existing?.status === 'active' || (!memberships.length && faction.memberEntityIds.includes(request.characterId))) return;
			if (existing) await patchWorldRecord(storyId, 'factionMemberships', existing.id, { expectedVersion: existing.serverVersion, updates: { status: 'active' }, reason }, undefined, tx);
			else if (memberships.length) {
				const id = `faction_member_${randomUUID()}`;
				await tx.insert(factionMemberships).values({ id, storyId, factionId: faction.id, entityId: request.characterId, status: 'draft' });
				await patchWorldRecord(storyId, 'factionMemberships', id, { expectedVersion: 1, updates: { status: 'active' }, reason }, undefined, tx);
			} else await patchWorldRecord(storyId, 'factions', faction.id, { expectedVersion: faction.serverVersion, updates: { memberEntityIds: [...new Set([...faction.memberEntityIds, request.characterId])] }, jsonMode: 'replace', reason }, undefined, tx);
		} else if (request.kind === 'goal') {
			if (goals.some(row => row.goal === request.goal && ['active', 'in_progress'].includes(row.status)) || (!goals.length && faction.goals.includes(request.goal))) return;
			if (goals.length) {
				const id = `faction_goal_${randomUUID()}`;
				await tx.insert(factionGoals).values({ id, storyId, factionId: faction.id, goal: request.goal, status: 'draft' });
				await patchWorldRecord(storyId, 'factionGoals', id, { expectedVersion: 1, updates: { status: 'active' }, reason }, undefined, tx);
			} else await patchWorldRecord(storyId, 'factions', faction.id, { expectedVersion: faction.serverVersion, updates: { goals: [...new Set([...faction.goals, request.goal])] }, jsonMode: 'replace', reason }, undefined, tx);
		} else {
			const matches = resources.filter(row => row.kind === request.resource);
			if (matches.length > 1) throw new MutationError('INVALID_FIELD', 'Several recorded resources use this kind. Edit those records individually in World Explorer.');
			if (matches[0]?.amount === request.amount && matches[0].status === 'available') return;
			if (matches[0]) await patchWorldRecord(storyId, 'factionResources', matches[0].id, { expectedVersion: matches[0].serverVersion, updates: { amount: request.amount, status: 'available' }, reason }, undefined, tx);
			else {
				const id = `faction_resource_${randomUUID()}`;
				await tx.insert(factionResources).values({ id, storyId, factionId: faction.id, kind: request.resource, name: `${request.resource[0].toUpperCase()}${request.resource.slice(1)} capacity`, status: 'draft' });
				await patchWorldRecord(storyId, 'factionResources', id, { expectedVersion: 1, updates: { amount: request.amount, status: 'available' }, reason }, undefined, tx);
			}
		}
	});
	return readFactionProfile(storyId, { factionId: request.factionId });
}

export async function saveFactionMembers(storyId: string, input: unknown, saveReason?: string) {
	const request = saveMembersSchema.parse(input);
	const desiredIds = [...new Set(request.characterIds)];
	if (desiredIds.length !== request.characterIds.length) throw new MutationError('INVALID_FIELD', 'Choose each character only once.');
	await getDb().transaction(async tx => {
		const { faction, memberships, goals, resources } = await rows(tx, storyId, request.factionId);
		const version = Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
		if (version !== request.expectedVersion) throw new MutationError('REVISION_CONFLICT', 'This faction changed. Reload it before saving members.');
		if (desiredIds.length) {
			const found = await tx.select({ id: entities.id }).from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.type, 'character'), inArray(entities.id, desiredIds)));
			if (found.length !== desiredIds.length) throw new MutationError('INVALID_REFERENCE', 'Choose characters from this game.');
		}
		const reason = saveReason ?? 'Manual faction members edit.';
		if (!memberships.length) {
			if (desiredIds.length === faction.memberEntityIds.length && desiredIds.every(id => faction.memberEntityIds.includes(id))) return;
			await patchWorldRecord(storyId, 'factions', faction.id, { expectedVersion: faction.serverVersion, updates: { memberEntityIds: desiredIds }, jsonMode: 'replace', reason }, undefined, tx);
			return;
		}
		const desired = new Set(desiredIds);
		const active = new Set(memberships.filter(row => row.status === 'active').map(row => row.entityId));
		for (const row of memberships) {
			if (row.status === 'active' && row.entityId && !desired.has(row.entityId))
				await patchWorldRecord(storyId, 'factionMemberships', row.id, { expectedVersion: row.serverVersion, updates: { status: 'inactive' }, reason }, undefined, tx);
		}
		for (const id of desiredIds) {
			if (active.has(id)) continue;
			const existing = memberships.find(row => row.entityId === id && row.status !== 'active');
			if (existing) await patchWorldRecord(storyId, 'factionMemberships', existing.id, { expectedVersion: existing.serverVersion, updates: { status: 'active' }, reason }, undefined, tx);
			else {
				const membershipId = `faction_member_${randomUUID()}`;
				await tx.insert(factionMemberships).values({ id: membershipId, storyId, factionId: faction.id, entityId: id, status: 'draft' });
				await patchWorldRecord(storyId, 'factionMemberships', membershipId, { expectedVersion: 1, updates: { status: 'active' }, reason }, undefined, tx);
			}
		}
	});
	return readFactionProfile(storyId, { factionId: request.factionId });
}

export async function saveFactionLeader(storyId: string, input: unknown, saveReason?: string) {
	const request = saveLeaderSchema.parse(input);
	await getDb().transaction(async tx => {
		const { faction, memberships, goals, resources } = await rows(tx, storyId, request.factionId);
		const version = Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
		if (version !== request.expectedVersion) throw new MutationError('REVISION_CONFLICT', 'This faction changed. Reload it before saving its leader.');
		const reason = saveReason ?? (request.characterId ? 'Manual faction leader assignment.' : 'Clear faction leader.');

		if (request.characterId) {
			const [character] = await tx.select({ id: entities.id }).from(entities)
				.where(and(eq(entities.storyId, storyId), eq(entities.id, request.characterId), eq(entities.type, 'character'))).limit(1);
			if (!character) throw new MutationError('INVALID_REFERENCE', 'Choose a character from this game.');
		}

		// The leader is recorded on the membership and in metadata. entityId is the faction's own record (its
		// description, status and identity); writing the leader there made House Targaryen read as Aegon (2026-11).
		// A patch stamps the row with the story's new revision (not the old one plus one), so it is read back.
		let currentFactionVersion = faction.serverVersion;
		const refreshFactionVersion = async () => { const [row] = await tx.select({ serverVersion: factions.serverVersion }).from(factions).where(eq(factions.id, faction.id)).limit(1); currentFactionVersion = row?.serverVersion ?? currentFactionVersion; };
		const metadata = faction.metadata && typeof faction.metadata === 'object' && !Array.isArray(faction.metadata) ? faction.metadata as Record<string, unknown> : {};
		if ((metadata.leaderEntityId ?? null) !== request.characterId) {
			const { leaderEntityId: _previous, ...rest } = metadata;
			await patchWorldRecord(storyId, 'factions', faction.id, {
				expectedVersion: currentFactionVersion,
				updates: { metadata: request.characterId ? { ...rest, leaderEntityId: request.characterId } : rest },
				jsonMode: 'replace',
				reason,
			}, undefined, tx);
			await refreshFactionVersion();
		}
		const relinkedEntityId = await ownFactionEntityId(tx, storyId, faction);
		if (relinkedEntityId !== undefined) {
			await patchWorldRecord(storyId, 'factions', faction.id, { expectedVersion: currentFactionVersion, updates: { entityId: relinkedEntityId }, reason }, undefined, tx);
			await refreshFactionVersion();
		}

		for (const row of memberships) {
			if (row.role === 'leader' && row.entityId !== request.characterId) {
				await patchWorldRecord(storyId, 'factionMemberships', row.id, {
					expectedVersion: row.serverVersion,
					updates: { role: 'member' },
					reason,
				}, undefined, tx);
			}
		}

		if (request.characterId) {
			const existing = memberships.find(row => row.entityId === request.characterId);
			if (existing) {
				if (existing.role !== 'leader' || existing.status !== 'active') {
					await patchWorldRecord(storyId, 'factionMemberships', existing.id, {
						expectedVersion: existing.serverVersion,
						updates: { role: 'leader', status: 'active' },
						reason,
					}, undefined, tx);
				}
			} else if (memberships.length > 0) {
				const membershipId = `faction_member_${randomUUID()}`;
				await tx.insert(factionMemberships).values({
					id: membershipId,
					storyId,
					factionId: faction.id,
					entityId: request.characterId,
					role: 'leader',
					status: 'draft',
				});
				await patchWorldRecord(storyId, 'factionMemberships', membershipId, {
					expectedVersion: 1,
					updates: { status: 'active' },
					reason,
				}, undefined, tx);
			} else if (!faction.memberEntityIds.includes(request.characterId)) {
				await patchWorldRecord(storyId, 'factions', faction.id, {
					expectedVersion: currentFactionVersion,
					updates: { memberEntityIds: [...new Set([...faction.memberEntityIds, request.characterId])] },
					jsonMode: 'replace',
					reason,
				}, undefined, tx);
			}
		}
	});
	return readFactionProfile(storyId, { factionId: request.factionId });
}

const HOLDING_NAMES: Record<FactionHoldingKind, string> = { soldiers: 'Soldiers', ships: 'Ships', gold: 'Gold', influence: 'Influence' };

/**
 * `world.faction.holdings.save`: counted soldiers, ships and gold, an influence tier and named assets
 * (contracts/factionHoldings). Omitted fields keep their value, null clears one, `assets` replaces the list.
 * The first save retires the faction's old 0-100 scores, which stay in history.
 */
export async function saveFactionHoldings(storyId: string, input: unknown, saveReason?: string) {
	const request = factionHoldingsSaveArgsSchema.parse(input);
	await getDb().transaction(async tx => {
		const { faction, memberships, goals, resources } = await rows(tx, storyId, request.factionId);
		const version = Math.max(faction.serverVersion, ...memberships.map(row => row.serverVersion), ...goals.map(row => row.serverVersion), ...resources.map(row => row.serverVersion));
		if (version !== request.expectedVersion) throw new MutationError('REVISION_CONFLICT', 'This faction changed. Reload it before saving its holdings.');
		const reason = saveReason ?? 'Manual faction holdings edit.';
		const current = readFactionHoldings(resources);
		const byId = new Map(resources.map(row => [row.id, row]));
		const retire = async (id: string) => {
			const row = byId.get(id);
			if (row && row.status !== 'retired') await patchWorldRecord(storyId, 'factionResources', row.id, { expectedVersion: row.serverVersion, updates: { status: 'retired' }, reason }, undefined, tx);
		};
		const write = async (id: string | null, fresh: { id: string; kind: string }, next: { name: string; amount: number | null; metadata: Record<string, unknown> }) => {
			const row = id ? byId.get(id) : byId.get(fresh.id);
			if (row) {
				const metadata = { ...(row.metadata && typeof row.metadata === 'object' ? row.metadata as Record<string, unknown> : {}), ...next.metadata, holding: true };
				const unchanged = row.status === 'available' && row.name === next.name && row.amount === next.amount && JSON.stringify(metadata) === JSON.stringify(row.metadata);
				if (!unchanged) await patchWorldRecord(storyId, 'factionResources', row.id, { expectedVersion: row.serverVersion, updates: { name: next.name, amount: next.amount, status: 'available', metadata }, jsonMode: 'replace', reason }, undefined, tx);
				return;
			}
			await tx.insert(factionResources).values({ id: fresh.id, storyId, factionId: faction.id, kind: fresh.kind, name: next.name, status: 'draft' });
			await patchWorldRecord(storyId, 'factionResources', fresh.id, { expectedVersion: 1, updates: { amount: next.amount, status: 'available', metadata: { ...next.metadata, holding: true, sourceType: 'author' } }, jsonMode: 'replace', reason }, undefined, tx);
		};
		for (const kind of ['soldiers', 'ships', 'gold'] as const) {
			const desired = request[kind];
			if (desired === undefined) continue;
			const existing = current[kind];
			if (desired === null) { if (existing) await retire(existing.id); continue; }
			await write(existing?.id ?? null, { id: holdingRowId(faction.id, kind), kind }, {
				name: HOLDING_NAMES[kind], amount: desired.amount,
				metadata: { note: desired.note, ...(kind === 'gold' && 'unit' in desired ? { unit: desired.unit } : {}) },
			});
		}
		if (request.influence !== undefined) {
			if (request.influence === null) { if (current.influence) await retire(current.influence.id); }
			else await write(current.influence?.id ?? null, { id: holdingRowId(faction.id, 'influence'), kind: 'influence' }, {
				name: HOLDING_NAMES.influence, amount: request.influence.tier, metadata: { note: request.influence.note },
			});
		}
		if (request.assets) {
			const kept = new Set<string>();
			for (const asset of request.assets) {
				const existing = asset.id ? current.assets.find(row => row.id === asset.id) : undefined;
				if (asset.id && !existing) throw new MutationError('INVALID_REFERENCE', `Asset ${asset.id} is not one of this faction's holdings.`);
				if (existing) kept.add(existing.id);
				await write(existing?.id ?? null, { id: `faction_asset_${randomUUID()}`, kind: 'asset' }, { name: asset.name, amount: asset.amount, metadata: { note: asset.note } });
			}
			for (const asset of current.assets) if (!kept.has(asset.id)) await retire(asset.id);
		}
		for (const row of resources) if (isLegacyScoreRow(row)) await retire(row.id);
		if (faction.resources && typeof faction.resources === 'object' && Object.keys(faction.resources).length) {
			const [fresh] = await tx.select({ serverVersion: factions.serverVersion }).from(factions).where(eq(factions.id, faction.id)).limit(1);
			await patchWorldRecord(storyId, 'factions', faction.id, { expectedVersion: fresh.serverVersion, updates: { resources: {} }, jsonMode: 'replace', reason }, undefined, tx);
		}
	});
	return readFactionProfile(storyId, { factionId: request.factionId });
}
