import { and, desc, eq, getTableColumns, inArray, isNotNull, notInArray, or, sql } from 'drizzle-orm';
import { isLegacyScoreRow, readFactionHoldings } from '$lib/contracts/factionHoldings';
import type { CampaignProjection, CampaignVaultStatus, EngineCacheStatus } from '$lib/contracts/engine';
import { getDb } from '$lib/server/db/client';
import { arcs, chapters, entities, factionGoals, factionMemberships, factionProjects, factionResources, factions, memoryNodes, sagas, stories, storyEntries, storyEvents, storyThreads } from '$lib/server/db/schema';
import { getCampaignVaultStatus } from './campaignVault';
import { getEngineCacheStatus } from './cache';
import { isWorldSimEligibleFaction } from '$lib/services/ai/context/factionEligibility';
import { frameStoryThreadIds } from '$lib/server/plotBrain/reconciler';

type JsonRecord = Record<string, unknown>;

export interface BuildCampaignProjectionInput {
	story: JsonRecord;
	entries: JsonRecord[];
	entities?: JsonRecord[];
	threads?: JsonRecord[];
	recentEvents?: JsonRecord[];
	chapters: JsonRecord[];
	arcs: JsonRecord[];
	sagas: JsonRecord[];
	entryCount: number;
	entityCount: number;
	eventCount: number;
	memoryNodeCount: number;
	chapterCount: number;
	arcCount: number;
	sagaCount: number;
	vaultStatus: CampaignVaultStatus;
	cacheStatus: EngineCacheStatus;
}

function clampLimit(value: number | null | undefined, fallback = 80): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
	return Math.max(1, Math.min(200, Math.trunc(value)));
}

function asRecord(value: unknown): JsonRecord {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

/** Entity types the World panel lists in full when a caller asks for `includeFullCast`. */
const CAST_ENTITY_TYPES = ['character', 'faction'];
/** Canonical entity visibilities; 'gm' and 'secret' stay out of the Player view. */
const ENTITY_VISIBILITIES = ['public', 'player_known', 'gm', 'secret'];
/** Upper bound on the character and faction rows a full-cast projection returns. */
export const FULL_CAST_ENTITY_LIMIT = 600;

function normalizeEntityLimit(value: number | null | undefined): number {
	return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(200, Math.trunc(value))) : 200;
}

/**
 * Picks the entity rows a projection returns. By default that is the first `entityLimit` rows. With `includeFullCast`
 * every character and faction row is kept (up to FULL_CAST_ENTITY_LIMIT) and `entityLimit` bounds only the other
 * types, so a story with many locations and items still shows its whole cast. Rows are de-duplicated by id and keep
 * their input order. `entityLimit` 0 always returns no entities.
 */
export function selectProjectionEntities(rows: JsonRecord[], options: { entityLimit: number; includeFullCast?: boolean }): JsonRecord[] {
	if (options.entityLimit <= 0) return [];
	if (!options.includeFullCast) return rows.slice(0, options.entityLimit);
	const seen = new Set<string>();
	let cast = 0;
	let others = 0;
	return rows.filter((row) => {
		const id = String(row.id ?? '');
		if (seen.has(id)) return false;
		const isCast = typeof row.type === 'string' && CAST_ENTITY_TYPES.includes(row.type);
		if (isCast ? cast >= FULL_CAST_ENTITY_LIMIT : others >= options.entityLimit) return false;
		seen.add(id);
		if (isCast) cast += 1;
		else others += 1;
		return true;
	});
}

export function enrichFactionEntities(input: {
	entities: JsonRecord[];
	factions: Array<typeof factions.$inferSelect>;
	memberships: Array<typeof factionMemberships.$inferSelect>;
	resources: Array<typeof factionResources.$inferSelect>;
	goals: Array<typeof factionGoals.$inferSelect>;
	projects: Array<typeof factionProjects.$inferSelect>;
	/** Names of leader characters that are not among `entities` (the projection loads only a bounded entity window). */
	leaderNames?: Map<string, string>;
}): JsonRecord[] {
	const entityById = new Map(input.entities.map((entity) => [String(entity.id ?? ''), entity]));
	const characterName = (id: string): string | null => {
		const loaded = entityById.get(id);
		const name = loaded?.type === 'character' && typeof loaded.name === 'string' ? loaded.name : input.leaderNames?.get(id);
		return typeof name === 'string' && name.trim() ? name.trim() : null;
	};
	for (const faction of input.factions) {
		// A faction linked to a character (an older leader save) must not overwrite that character's projection.
		const linked = faction.entityId ? entityById.get(faction.entityId) : undefined;
		const entityId = faction.entityId && linked?.type !== 'character' ? faction.entityId : faction.id;
		const factionMetadata = asRecord(faction.metadata);
		// A faction with no entity row of its own has no canonical visibility. It takes the faction row's
		// metadata.visibility and is otherwise GM-only, the same default as the source files (sourceFiles.ts).
		const entity = entityById.get(entityId) ?? {
			id: entityId,
			storyId: faction.storyId,
			type: 'faction',
			name: faction.name,
			description: null,
			status: 'active',
			visibility: typeof factionMetadata.visibility === 'string' && ENTITY_VISIBILITIES.includes(factionMetadata.visibility) ? factionMetadata.visibility : 'gm',
			metadata: {},
			createdAt: faction.createdAt,
			updatedAt: faction.updatedAt,
		};
		const existingState = asRecord(entity.state);
		const entityMetadata = asRecord(entity.metadata);
		const legacyResources = asRecord(faction.resources);
		const ownResources = input.resources.filter((resource) => resource.factionId === faction.id && resource.visibility !== 'secret' && resource.status !== 'retired');
		const holdings = readFactionHoldings(ownResources);
		const normalizedResources = Object.fromEntries(ownResources
			.filter((resource) => isLegacyScoreRow(resource))
			.map((resource) => [resource.kind || resource.name, resource.amount ?? resource.status]));
		const resourceNumber = (key: string, fallback: number) => {
			const value = normalizedResources[key] ?? legacyResources[key];
			return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
		};
		const goals = input.goals
			.filter((goal) => goal.factionId === faction.id && goal.secrecy !== 'secret' && goal.status !== 'completed')
			.sort((a, b) => b.priority - a.priority)
			.map((goal) => ({
				description: goal.goal,
				priority: goal.priority,
				progress: typeof asRecord(goal.metadata).progress === 'number' ? asRecord(goal.metadata).progress : 0,
				type: 'survival',
			}));
		const factionMembershipRows = input.memberships.filter((membership) => membership.factionId === faction.id);
		const knownMembers = factionMembershipRows
			.filter((membership) => membership.visibility !== 'secret' && membership.status === 'active')
			.map((membership) => membership.entityId)
			.filter((id): id is string => Boolean(id));
		const effectiveMembers = factionMembershipRows.length ? knownMembers : asStringArray(faction.memberEntityIds);
		// Same order as the faction sheet (factions/authoring.ts readFactionProfile): an active leader membership,
		// then the saved metadata.leaderEntityId, then an older save whose entityId points at the leader character.
		const leaderMembership = factionMembershipRows.find((membership) => membership.role === 'leader' && membership.status === 'active' && membership.entityId);
		const savedLeaderId = typeof factionMetadata.leaderEntityId === 'string' && factionMetadata.leaderEntityId.trim() ? factionMetadata.leaderEntityId : null;
		const leaderEntityId = leaderMembership?.entityId ?? savedLeaderId ?? (linked?.type === 'character' ? faction.entityId : null);
		// A membership marked secret stays out of the projection, like secret members, goals and projects.
		const leaderIsSecret = Boolean(leaderEntityId && factionMembershipRows.some((membership) => membership.entityId === leaderEntityId && membership.visibility === 'secret'));
		const leaderName = leaderEntityId && !leaderIsSecret ? characterName(leaderEntityId) : null;
		const { leaderName: _staleLeaderName, leaderEntityId: _staleLeaderEntityId, ...baseState } = existingState;
		const visibleProjects = input.projects
			.filter((project) => project.factionId === faction.id && project.visibility !== 'secret' && !['completed', 'cancelled'].includes(project.status))
			.map((project) => ({ id: project.id, project: project.project, progress: project.progress, status: project.status, dueTurn: project.dueTurn }));
		const operational = isWorldSimEligibleFaction(faction, {
			status: typeof entity.status === 'string' ? entity.status : null,
			state: existingState,
			metadata: entityMetadata,
		}) && (factionMetadata.worldSimEnabled === true
			|| goals.length > 0
			|| visibleProjects.length > 0
			|| ownResources.length > 0
			|| effectiveMembers.length > 0
			|| asStringArray(faction.territoryIds).length > 0
			|| asStringArray(faction.goals).length > 0);
		entityById.set(entityId, {
			...entity,
			name: faction.name,
			type: 'faction',
			metadata: {
				...entityMetadata,
				currentStoryEvidence: factionMetadata.currentStoryEvidence,
				worldSimEnabled: factionMetadata.worldSimEnabled,
				worldSimPromoted: factionMetadata.worldSimPromoted,
				factionType: factionMetadata.factionType,
				sourceType: factionMetadata.sourceType,
				...((entityMetadata.scratchSeed === true || factionMetadata.scratchSeed === true) ? { scratchSeed: true } : {}),
			},
			state: {
				...baseState,
				type: 'faction',
				canonicalFactionId: faction.id,
				...(leaderEntityId && !leaderIsSecret ? { leaderEntityId } : {}),
				...(leaderName ? { leaderName } : {}),
				operational,
				knownMembers: [...new Set(effectiveMembers)],
				goals: goals.length > 0 ? goals : asStringArray(faction.goals).map((description) => ({ description, priority: 5, progress: 0, type: 'survival' })),
				resources: {
					military: resourceNumber('military', faction.pressure),
					wealth: resourceNumber('wealth', 50),
					influence: resourceNumber('influence', 50),
					information: resourceNumber('information', 50),
					morale: resourceNumber('morale', 50),
					...normalizedResources,
				},
				holdings,
				disposition: existingState.disposition ?? (faction.pressure >= 70 ? 'aggressive' : faction.pressure >= 40 ? 'scheming' : 'neutral'),
				territory: asStringArray(faction.territoryIds),
				pressure: faction.pressure,
				projects: visibleProjects,
			},
		});
	}
	return [...entityById.values()];
}

/** The bounded membership window plus the separately read leader rows, each row once (by id), window order first. */
export function mergeMembershipRows<T extends { id: string }>(windowRows: T[], leaderRows: T[]): T[] {
	const seen = new Set(windowRows.map((row) => row.id));
	return [...windowRows, ...leaderRows.filter((row) => !seen.has(row.id))];
}

/** Where a projected story thread's text came from. Only `story` threads are written as player-facing narrative. */
export type ProjectedThreadSource = 'story' | 'scheme' | 'plot_card';

/** Labels the plot Director writes into a plot card's thread text (reconciler.ts describePlotCard). */
const PLOT_CARD_THREAD_LABEL = /^(Goal|Motive|Method|Stakes|Player touchpoints|If ignored|Agency guard): /m;

/**
 * Tags each projected story thread with `source` and `visibility` so player views can leave GM material out.
 * Two writers put GM material into story_threads: every scheme has a linked thread (id = scheme id; text = owner,
 * goal and stage hooks) whatever its secrecy, and the plot Director turns each activated plot card into a thread
 * holding its goal, motive, method and fallback plan. A plot card may also point at an existing narrative thread;
 * that thread keeps its own text and stays player material. Visibility is 'player_known', 'secret' (secret scheme)
 * or 'gm' (Director plot plan).
 */
export function classifyProjectedThreads(input: {
	storyId: string;
	threads: JsonRecord[];
	storyMetadata: unknown;
	schemeNodes: Array<{ id: string; visibility: string | null }>;
}): JsonRecord[] {
	const schemeVisibility = new Map(input.schemeNodes.map((node) => [node.id.replace(/^mem_scheme_/, ''), node.visibility]));
	const plotBrain = asRecord(asRecord(input.storyMetadata).plotBrain);
	const plotCardTitles = new Map<string, string[]>();
	for (const key of ['lastFrame', 'pendingFrame']) {
		const frame = plotBrain[key];
		const cards = Array.isArray(asRecord(frame).plotCards)
			? (asRecord(frame).plotCards as unknown[]).filter((card) => Boolean(card && typeof card === 'object' && !Array.isArray(card))).map(asRecord)
			: [];
		frameStoryThreadIds(input.storyId, frame).forEach((threadId, index) => {
			const title = typeof cards[index]?.title === 'string' ? (cards[index].title as string).trim() : '';
			plotCardTitles.set(threadId, [...(plotCardTitles.get(threadId) ?? []), ...(title ? [title] : [])]);
		});
	}
	return input.threads.map((thread) => {
		const id = String(thread.id ?? '');
		if (schemeVisibility.has(id)) {
			return { ...thread, source: 'scheme' satisfies ProjectedThreadSource, visibility: schemeVisibility.get(id) === 'secret' ? 'secret' : 'player_known' };
		}
		const description = typeof thread.description === 'string' ? thread.description : '';
		const boundTitles = plotCardTitles.get(id);
		const writtenByDirector = id.startsWith('plot_thread_')
			|| (boundTitles !== undefined && (PLOT_CARD_THREAD_LABEL.test(description) || boundTitles.some((title) => description.startsWith(`${title}: `))));
		return writtenByDirector
			? { ...thread, source: 'plot_card' satisfies ProjectedThreadSource, visibility: 'gm' }
			: { ...thread, source: 'story' satisfies ProjectedThreadSource, visibility: 'player_known' };
	});
}

export interface CampaignProjectionOptions {
	entryLimit?: number | null;
	entityLimit?: number | null;
	chapterLimit?: number | null;
	arcLimit?: number | null;
	sagaLimit?: number | null;
	/**
	 * Return every character and faction of the story (up to FULL_CAST_ENTITY_LIMIT) and let `entityLimit` bound only
	 * the other entity types. The browser's World panel asks for this; the turn pipeline does not.
	 */
	includeFullCast?: boolean | null;
	/** Leave out what the browser never reads (browserProjectionView). Only the browser's story loads ask for this. */
	browserView?: boolean | null;
}

export function buildCampaignProjection(
	input: BuildCampaignProjectionInput,
	options: CampaignProjectionOptions = {},
): CampaignProjection {
	const entryLimit = clampLimit(options.entryLimit, 80);
	const entityLimit = normalizeEntityLimit(options.entityLimit);
	const chapterLimit = clampLimit(options.chapterLimit, 200);
	const arcLimit = clampLimit(options.arcLimit, 80);
	const sagaLimit = clampLimit(options.sagaLimit, 40);
	const entries = (input.entries ?? []).slice(-entryLimit);
	const entityRows = selectProjectionEntities(input.entities ?? [], { entityLimit, includeFullCast: options.includeFullCast === true });
	const chapterRows = (input.chapters ?? []).slice(-chapterLimit);
	const arcRows = (input.arcs ?? []).slice(-arcLimit);
	const sagaRows = (input.sagas ?? []).slice(-sagaLimit);
	return {
		mode: 'control_surface',
		story: input.story,
		entries,
		entities: entityRows,
		threads: input.threads ?? [],
		recentEvents: input.recentEvents ?? [],
		chapters: chapterRows,
		arcs: arcRows,
		sagas: sagaRows,
		counts: {
			entries: Math.max(0, Math.trunc(input.entryCount)),
			entities: Math.max(0, Math.trunc(input.entityCount)),
			events: Math.max(0, Math.trunc(input.eventCount)),
			memoryNodes: Math.max(0, Math.trunc(input.memoryNodeCount)),
			chapters: Math.max(0, Math.trunc(input.chapterCount ?? chapterRows.length)),
			arcs: Math.max(0, Math.trunc(input.arcCount ?? arcRows.length)),
			sagas: Math.max(0, Math.trunc(input.sagaCount ?? sagaRows.length)),
		},
		vault: input.vaultStatus,
		cache: input.cacheStatus,
	};
}

/** Fetch the browser window without copying large historical JSON into Node first. */
function browserEntryColumns() {
	return {
		...getTableColumns(storyEntries),
		metadata: sql<typeof storyEntries.$inferSelect.metadata>`case when jsonb_typeof(${storyEntries.metadata}) = 'object'
			then ${storyEntries.metadata} - array['dueEventCandidates','engineCache','wikiContextCitations','retrievedMemoryIds','generationTimings']::text[]
			else ${storyEntries.metadata} end`,
	};
}

function browserEntityColumns() {
	const { sourcePatchIds: _patches, sourceEventIds: _events, ...columns } = getTableColumns(entities);
	return {
		...columns,
		metadata: sql<typeof entities.$inferSelect.metadata>`case when jsonb_typeof(${entities.metadata}) = 'object'
			then ${entities.metadata} - 'entityResolver' else ${entities.metadata} end`,
		state: sql<typeof entities.$inferSelect.state>`case when jsonb_typeof(${entities.state}) = 'object'
			then ${entities.state} - 'eventMemory' else ${entities.state} end`,
	};
}

export async function getCampaignProjection(
	storyId: string,
	options: CampaignProjectionOptions = {},
	/** Browser bootstrap already has the story and its own history lists. Never accept this from wire args. */
	bootstrapStory?: typeof stories.$inferSelect,
): Promise<CampaignProjection> {
	const db = getDb();
	const entryLimit = clampLimit(options.entryLimit, 80);
	const entityLimit = normalizeEntityLimit(options.entityLimit);
	const includeFullCast = options.includeFullCast === true && entityLimit > 0;
	const reusingBootstrap = options.browserView === true && bootstrapStory?.id === storyId;
	const entityColumns = options.browserView ? browserEntityColumns() : getTableColumns(entities);
	const projectedEntities = { ...entityColumns, parentLocationId: sql<string | null>`case when ${entities.type} = 'location' then
		(select parent_location_id from location_nodes where location_id = entities.id and story_id = entities.story_id) end` };
	const chapterLimit = clampLimit(options.chapterLimit, 200);
	const arcLimit = clampLimit(options.arcLimit, 80);
	const sagaLimit = clampLimit(options.sagaLimit, 40);
	const [story] = reusingBootstrap ? [bootstrapStory] : await db.select().from(stories).where(eq(stories.id, storyId)).limit(1);
	if (!story) throw new Error(`Story not found: ${storyId}`);

	const [
		entryRows,
		entityRows,
		leaderNameRows,
		factionRows,
		factionMembershipRows,
		leaderMembershipRows,
		factionResourceRows,
		factionGoalRows,
		factionProjectRows,
		threadRows,
		schemeNodeRows,
		recentEventRows,
		counts,
		chapterRows,
		arcRows,
		sagaRows,
		vaultStatus,
		cacheStatus,
	] = await Promise.all([
		db
			.select(options.browserView ? browserEntryColumns() : getTableColumns(storyEntries))
			.from(storyEntries)
			.where(eq(storyEntries.storyId, storyId))
			.orderBy(desc(storyEntries.position))
			.limit(entryLimit),
		entityLimit <= 0
			? Promise.resolve([] as Array<typeof entities.$inferSelect>)
			: includeFullCast
				? Promise.all([
					db
						.select(entityColumns)
						.from(entities)
						.where(and(eq(entities.storyId, storyId), inArray(entities.type, CAST_ENTITY_TYPES)))
						.orderBy(desc(entities.updatedAt))
						.limit(FULL_CAST_ENTITY_LIMIT),
					db
						.select(projectedEntities)
						.from(entities)
						.where(and(eq(entities.storyId, storyId), notInArray(entities.type, CAST_ENTITY_TYPES)))
						.orderBy(desc(entities.updatedAt))
						.limit(entityLimit),
				]).then(([castRows, otherRows]) => [...castRows, ...otherRows])
				: db
					.select(projectedEntities)
					.from(entities)
					.where(eq(entities.storyId, storyId))
					.orderBy(desc(entities.updatedAt))
					.limit(entityLimit),
		// Leader characters by id and name, so a faction's leader resolves even when that character is outside the entity window.
		db.select({ id: entities.id, name: entities.name }).from(entities).where(and(
			eq(entities.storyId, storyId),
			eq(entities.type, 'character'),
			or(
				inArray(entities.id, db.select({ id: sql<string>`${factions.metadata}->>'leaderEntityId'` }).from(factions)
					.where(and(eq(factions.storyId, storyId), sql`${factions.metadata}->>'leaderEntityId' is not null`))),
				inArray(entities.id, db.select({ id: sql<string>`${factions.entityId}` }).from(factions)
					.where(and(eq(factions.storyId, storyId), isNotNull(factions.entityId)))),
				inArray(entities.id, db.select({ id: sql<string>`${factionMemberships.entityId}` }).from(factionMemberships)
					.where(and(eq(factionMemberships.storyId, storyId), eq(factionMemberships.role, 'leader'), isNotNull(factionMemberships.entityId)))),
			),
		)).limit(400),
		db.select().from(factions).where(eq(factions.storyId, storyId)).limit(200),
		db.select().from(factionMemberships).where(eq(factionMemberships.storyId, storyId)).limit(400),
		// The memberships that decide a faction's leader and whether that leadership is secret, read on their own so
		// the 400-row window above cannot drop them: every leader-role row, and the rows of a saved or linked leader.
		db.select().from(factionMemberships).where(and(
			eq(factionMemberships.storyId, storyId),
			isNotNull(factionMemberships.entityId),
			or(
				eq(factionMemberships.role, 'leader'),
				sql`exists (select 1 from ${factions} where ${factions.id} = ${factionMemberships.factionId}
					and (${factions.metadata}->>'leaderEntityId' = ${factionMemberships.entityId} or ${factions.entityId} = ${factionMemberships.entityId}))`,
			),
		)).limit(600),
		db.select().from(factionResources).where(eq(factionResources.storyId, storyId)).limit(400),
		db.select().from(factionGoals).where(eq(factionGoals.storyId, storyId)).limit(400),
		db.select().from(factionProjects).where(eq(factionProjects.storyId, storyId)).limit(400),
		db.select({
			id: storyThreads.id,
			description: storyThreads.description,
			status: storyThreads.status,
			significance: storyThreads.significance,
			closureReason: storyThreads.closureReason,
			updatedAt: storyThreads.updatedAt,
		}).from(storyThreads).where(eq(storyThreads.storyId, storyId))
			.orderBy(sql`case when ${storyThreads.status} in ('closed', 'abandoned') then 1 else 0 end`, desc(storyThreads.updatedAt)).limit(120),
		db.select({ id: memoryNodes.id, visibility: memoryNodes.visibility }).from(memoryNodes).where(and(
			eq(memoryNodes.storyId, storyId),
			sql`${memoryNodes.metadata}->>'sourceType' = 'scheme_import'`,
		)),
		reusingBootstrap ? [] : db.select({
			id: storyEvents.id,
			title: storyEvents.title,
			body: storyEvents.body,
			status: storyEvents.status,
			occurredTurn: storyEvents.occurredTurn,
			scheduledTurn: storyEvents.scheduledTurn,
			threadIds: storyEvents.threadIds,
			metadata: storyEvents.metadata,
			updatedAt: storyEvents.updatedAt,
		}).from(storyEvents).where(and(
			eq(storyEvents.storyId, storyId),
			sql`(jsonb_array_length(${storyEvents.threadIds}) > 0 or ${storyEvents.metadata}->>'plotBrain' = 'true')`,
		)).orderBy(desc(storyEvents.updatedAt)).limit(100),
		// One snapshot and one round trip for every counter. Each subquery can use its story index.
		db.execute(sql`select
			(select count(*)::int from story_entries where story_id = ${storyId}) as entries,
			(select count(*)::int from chapters where story_id = ${storyId}) as chapters,
			(select count(*)::int from arcs where story_id = ${storyId}) as arcs,
			(select count(*)::int from sagas where story_id = ${storyId}) as sagas,
			(select count(*)::int from entities where story_id = ${storyId}) as entities,
			(select count(*)::int from story_events where story_id = ${storyId}) as events,
			(select count(*)::int from memory_nodes where story_id = ${storyId}) as memories`),
		reusingBootstrap ? [] : db
			.select()
			.from(chapters)
			.where(eq(chapters.storyId, storyId))
			.orderBy(desc(chapters.number))
			.limit(chapterLimit),
		reusingBootstrap ? [] : db
			.select()
			.from(arcs)
			.where(eq(arcs.storyId, storyId))
			.orderBy(desc(arcs.number))
			.limit(arcLimit),
		reusingBootstrap ? [] : db
			.select()
			.from(sagas)
			.where(eq(sagas.storyId, storyId))
			.orderBy(desc(sagas.number))
			.limit(sagaLimit),
		getCampaignVaultStatus(storyId),
		getEngineCacheStatus(storyId),
	]);

	const projection = buildCampaignProjection({
		story,
		entries: [...entryRows].sort((a, b) => a.position - b.position),
		entities: enrichFactionEntities({
			entities: entityRows,
			factions: factionRows,
			memberships: mergeMembershipRows(factionMembershipRows, leaderMembershipRows),
			resources: factionResourceRows,
			goals: factionGoalRows,
			projects: factionProjectRows,
			leaderNames: new Map(leaderNameRows.map((row) => [row.id, row.name])),
		}),
		threads: classifyProjectedThreads({ storyId, threads: threadRows, storyMetadata: story.metadata, schemeNodes: schemeNodeRows }),
		recentEvents: recentEventRows,
		chapters: [...chapterRows].sort((a, b) => a.number - b.number),
		arcs: [...arcRows].sort((a, b) => a.number - b.number),
		sagas: [...sagaRows].sort((a, b) => a.number - b.number),
		entryCount: Number(counts[0]?.entries ?? entryRows.length),
		chapterCount: Number(counts[0]?.chapters ?? chapterRows.length),
		arcCount: Number(counts[0]?.arcs ?? arcRows.length),
		sagaCount: Number(counts[0]?.sagas ?? sagaRows.length),
		entityCount: Number(counts[0]?.entities ?? 0),
		eventCount: Number(counts[0]?.events ?? 0),
		memoryNodeCount: Number(counts[0]?.memories ?? 0),
		vaultStatus,
		cacheStatus,
	}, { entryLimit, entityLimit, chapterLimit, arcLimit, sagaLimit, includeFullCast });
	return options.browserView === true ? browserProjectionView(projection) : projection;
}

/*
 * The browser view of story rows. A story load sent megabytes the browser never reads: source-id lists, chapter and
 * arc source accounts, resolver notes, server-only story histories and turn bookkeeping. These are left out of the
 * browser's copy only; the turn pipeline, CLI and MCP keep full rows. Every key dropped here is either unread in the
 * browser or merged from the server's own row when the browser saves (canonical.ts upsertBackendEntityFromEntry
 * unions source ids and starts metadata from the stored row; entries are insert-only from the browser).
 */
const BROWSER_OMITTED = {
	entryMetadata: ['dueEventCandidates', 'engineCache', 'wikiContextCitations', 'retrievedMemoryIds', 'generationTimings'],
	entity: ['sourcePatchIds', 'sourceEventIds'],
	entityMetadata: ['entityResolver'],
	entityState: ['eventMemory'],
	chapter: ['sourceEventIds'],
	chapterMetadata: ['sourceAccounts', 'completion'],
	arc: ['sourceEventIds'],
	arcMetadata: ['sourceAccounts', 'sourceEntryIds'],
	saga: ['sourceEventIds'],
	sagaMetadata: ['sourceEntryIds'],
	storyMetadata: ['campaignStateReviewHistory', 'campaignStateRemovalHistory', 'factionWorkflow'],
} as const;

function withoutKeys<T>(value: T, keys: readonly string[]): T {
	if (!value || typeof value !== 'object' || Array.isArray(value) || !keys.some((key) => Object.hasOwn(value, key))) return value;
	const copy = { ...(value as Record<string, unknown>) };
	for (const key of keys) delete copy[key];
	return copy as T;
}

/** A row without `keys`, and without `nestedKeys` inside each named nested object (metadata, state). */
function browserRow<T>(row: T, keys: readonly string[], nested: Record<string, readonly string[]> = {}): T {
	const copy = withoutKeys(row, keys) as Record<string, unknown>;
	let result = copy;
	for (const [field, nestedKeys] of Object.entries(nested)) {
		const inner = copy?.[field];
		const trimmed = withoutKeys(inner, nestedKeys);
		if (trimmed !== inner) result = { ...result, [field]: trimmed };
	}
	return result as T;
}

export const browserEntryRow = <T>(row: T): T => browserRow(row, [], { metadata: BROWSER_OMITTED.entryMetadata });
export const browserEntityRow = <T>(row: T): T => browserRow(row, BROWSER_OMITTED.entity, { metadata: BROWSER_OMITTED.entityMetadata, state: BROWSER_OMITTED.entityState });
export const browserChapterRow = <T>(row: T): T => browserRow(row, BROWSER_OMITTED.chapter, { metadata: BROWSER_OMITTED.chapterMetadata });
export const browserArcRow = <T>(row: T): T => browserRow(row, BROWSER_OMITTED.arc, { metadata: BROWSER_OMITTED.arcMetadata });
export const browserSagaRow = <T>(row: T): T => browserRow(row, BROWSER_OMITTED.saga, { metadata: BROWSER_OMITTED.sagaMetadata });
export const browserStoryRow = <T>(row: T): T => browserRow(row, [], { metadata: BROWSER_OMITTED.storyMetadata });

/** The projection the browser loads: same rows, without the fields it never reads. */
export function browserProjectionView(projection: CampaignProjection): CampaignProjection {
	return {
		...projection,
		story: browserStoryRow(projection.story),
		entries: projection.entries.map(browserEntryRow),
		entities: projection.entities.map(browserEntityRow),
		chapters: projection.chapters.map(browserChapterRow),
		arcs: projection.arcs.map(browserArcRow),
		sagas: projection.sagas.map(browserSagaRow),
	};
}
