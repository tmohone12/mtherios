/**
 * `chapter_factions`: after a chapter is committed, the model that keeps the story's books reads the chapter
 * and brings the faction records it changed up to date (description, goals, members, leader, held places,
 * counted holdings). The checks on its answer are in chapterRefreshPlan.ts; every save goes through the same
 * revision-checked paths the faction editor uses, so each change is in the record's history and can be undone.
 *
 * A retry never buys the answer twice: the checked plan is saved on the job before anything is written, and
 * every save is a no-op when the record already holds the value.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { backendJobs, chapters, entities, entityAliases, factionGoals, factions, stories, storyEntries, storyEvents } from '$lib/server/db/schema';
import { INFLUENCE_TIERS } from '$lib/contracts/factionHoldings';
import { isWorldSimEligibleFaction } from '$lib/services/ai/context/factionEligibility';
import { generateChapterRecordJson } from '$lib/server/engine/characterDrafts';
import { patchWorldRecord } from '$lib/server/engine/worldRecords';
import { filterNarrativeContextEntries } from '$lib/server/turn/context';
import { distinctiveNameParts } from '$lib/server/turn/sceneCast';
import { characterAliases } from '$lib/utils/characterState';
import { sceneEvidenceExcerpt } from '$lib/utils/sceneEvidence';
import { addFactionDetail, factionProfileVersion, readFactionProfile, saveFactionHoldings, saveFactionLeader, saveFactionMembers } from './authoring';
import {
	CHAPTER_FACTION_SYSTEM_PROMPT, FACTION_REFRESH_FACTION_LIMIT, chapterFactionPrompt, mergeNamedList, passageBudget, readChapterFactionUpdates,
	type FactionRefreshCandidate, type FactionRefreshUpdate,
} from './chapterRefreshPlan';

type Job = { id: string; storyId: string; payload: unknown; metadata: unknown };
type Profile = Awaited<ReturnType<typeof readFactionProfile>>;
type SavedPlan = { updates: FactionRefreshUpdate[]; refused: string[]; model: string | null };

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const nameKey = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
const compact = (value: string, max: number) => { const text = value.replace(/\s+/g, ' ').trim(); return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`; };

function candidateFromProfile(profile: Profile): FactionRefreshCandidate {
	const { holdings } = profile;
	return {
		factionId: profile.factionId, name: profile.name, description: profile.description, leader: profile.leader?.name ?? null,
		goals: profile.goals.slice(0, 8), members: profile.members.map(member => member.name).slice(0, 40), territories: profile.territories.slice(0, 30),
		holdings: {
			soldiers: holdings.soldiers?.amount ?? null, ships: holdings.ships?.amount ?? null, gold: holdings.gold?.amount ?? null,
			goldUnit: holdings.gold?.unit ?? null,
			influence: INFLUENCE_TIERS.find(entry => entry.tier === holdings.influence?.tier)?.key ?? null,
		},
	};
}

/** The live factions of a story, as the refresh shows them to the model. */
async function loadCandidates(storyId: string): Promise<Profile[]> {
	const db = getDb();
	const rows = await db.select().from(factions).where(eq(factions.storyId, storyId));
	const entityIds = rows.flatMap(row => row.entityId ? [row.entityId] : []);
	const linked = entityIds.length ? await db.select({ id: entities.id, status: entities.status, state: entities.state, metadata: entities.metadata })
		.from(entities).where(and(eq(entities.storyId, storyId), inArray(entities.id, entityIds))) : [];
	const entityById = new Map(linked.map(row => [row.id, row]));
	const live = rows.filter(row => isWorldSimEligibleFaction(row, row.entityId ? entityById.get(row.entityId) : null))
		.sort((a, b) => b.pressure - a.pressure || a.name.localeCompare(b.name)).slice(0, FACTION_REFRESH_FACTION_LIMIT);
	const profiles: Profile[] = [];
	for (const row of live) profiles.push(await readFactionProfile(storyId, { factionId: row.id }));
	return profiles;
}

/** One character per name, alias, or distinctive name part; a name two characters share resolves to nobody. */
async function characterNameIndex(storyId: string): Promise<Map<string, string | null>> {
	const db = getDb();
	const characters = await db.select({ id: entities.id, name: entities.name, status: entities.status, state: entities.state, metadata: entities.metadata })
		.from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'character')));
	const ids = new Set(characters.map(row => row.id));
	const aliases = (await db.select({ entityId: entityAliases.entityId, alias: entityAliases.alias }).from(entityAliases).where(eq(entityAliases.storyId, storyId)))
		.filter(row => ids.has(row.entityId));
	const index = new Map<string, string | null>();
	const add = (name: string, id: string) => {
		const key = nameKey(name);
		if (!key) return;
		index.set(key, index.has(key) && index.get(key) !== id ? null : id);
	};
	// Names first, then aliases, then unique single-character name parts (e.g. "Zhaolara" -> "Zhaolara Targaryen").
	for (const row of characters) add(row.name, row.id);
	const aliasEntries: Array<[string, string]> = [
		...aliases.map((row): [string, string] => [row.alias, row.entityId]),
		...characters.flatMap(row => characterAliases(row as never).map((alias): [string, string] => [alias, row.id])),
	];
	for (const [alias, entityId] of aliasEntries) if (!index.has(nameKey(alias))) add(alias, entityId);
	for (const [id, parts] of distinctiveNameParts(characters)) {
		for (const part of parts) if (!index.has(nameKey(part))) add(part, id);
	}
	return index;
}

async function applyUpdate(storyId: string, update: FactionRefreshUpdate, characters: Map<string, string | null>, reason: string): Promise<{ changed: string[]; skipped: string[] }> {
	const db = getDb();
	const changed: string[] = [];
	const skipped: string[] = [];
	const { factionId } = update;
	const factionRow = async () => (await db.select().from(factions).where(and(eq(factions.storyId, storyId), eq(factions.id, factionId))).limit(1))[0];
	const version = () => factionProfileVersion(storyId, factionId);
	const resolve = (name: string) => characters.get(nameKey(name)) ?? null;
	let faction = await factionRow();
	if (!faction) return { changed, skipped: ['The faction no longer exists.'] };

	if (update.description && faction.entityId) {
		const [entity] = await db.select({ id: entities.id, type: entities.type, description: entities.description, serverVersion: entities.serverVersion })
			.from(entities).where(and(eq(entities.storyId, storyId), eq(entities.id, faction.entityId))).limit(1);
		// An older leader save pointed the faction at a character; that record is the leader's, not the faction's.
		if (entity && entity.type !== 'character' && entity.description !== update.description) {
			await patchWorldRecord(storyId, 'entities', entity.id, { expectedVersion: entity.serverVersion, updates: { description: update.description }, reason });
			changed.push('description');
		}
	} else if (update.description) skipped.push('It has no record of its own to describe.');

	if (update.goalsRetired.length) {
		const goalRows = await db.select().from(factionGoals).where(and(eq(factionGoals.storyId, storyId), eq(factionGoals.factionId, factionId)));
		const retired = new Set(update.goalsRetired.map(item => item.goal));
		if (goalRows.length) {
			for (const item of update.goalsRetired) {
				for (const row of goalRows.filter(goal => goal.goal === item.goal && ['active', 'in_progress'].includes(goal.status))) {
					await patchWorldRecord(storyId, 'factionGoals', row.id, { expectedVersion: row.serverVersion, updates: { status: item.outcome === 'achieved' ? 'completed' : 'abandoned' }, reason: `${reason} Goal ${item.outcome}.` });
					changed.push(`retired goal "${compact(item.goal, 60)}" (${item.outcome})`);
				}
			}
		} else if (faction.goals.some(goal => retired.has(goal))) {
			await patchWorldRecord(storyId, 'factions', factionId, { expectedVersion: faction.serverVersion, updates: { goals: faction.goals.filter(goal => !retired.has(goal)) }, jsonMode: 'replace', reason });
			changed.push(`retired ${update.goalsRetired.length} goal(s)`);
		}
	}
	for (const goal of update.goalsAdded) {
		const before = await version();
		const profile = await addFactionDetail(storyId, { kind: 'goal', factionId, expectedVersion: before, goal }, reason);
		if (profile.version !== before) changed.push(`goal "${compact(goal, 60)}"`);
	}

	if (update.membersJoined.length || update.membersLeft.length) {
		const profile = await readFactionProfile(storyId, { factionId });
		const joined = update.membersJoined.flatMap(name => { const id = resolve(name); if (!id) skipped.push(`${name} has no character record, so was not added as a member.`); return id ? [id] : []; });
		const left = new Set(update.membersLeft.flatMap(name => resolve(name) ?? []));
		const current = profile.members.map(member => member.id);
		const next = [...new Set([...current.filter(id => !left.has(id)), ...joined])];
		if (next.length !== current.length || next.some(id => !current.includes(id))) {
			await saveFactionMembers(storyId, { factionId, expectedVersion: profile.version, characterIds: next }, reason);
			changed.push(`members ${current.length} -> ${next.length}`);
		}
	}

	if (update.leader) {
		const leaderId = resolve(update.leader);
		const profile = await readFactionProfile(storyId, { factionId });
		if (!leaderId) skipped.push(`${update.leader} has no character record, so was not made leader.`);
		else if (profile.leader?.id !== leaderId) {
			await saveFactionLeader(storyId, { factionId, expectedVersion: profile.version, characterId: leaderId }, reason);
			changed.push(`leader ${update.leader}`);
		}
	}

	if (update.territoryGained.length || update.territoryLost.length) {
		faction = await factionRow() ?? faction;
		const held = faction.territoryIds ?? [];
		const places = await db.select({ id: entities.id, name: entities.name }).from(entities).where(and(eq(entities.storyId, storyId), eq(entities.type, 'location')));
		const placeName = (value: string) => places.find(place => place.id === value)?.name ?? value;
		// A gained place is stored by its record id when exactly one place has that name, by name otherwise.
		const gained = update.territoryGained.map(name => { const matches = places.filter(place => nameKey(place.name) === nameKey(name)); return matches.length === 1 ? matches[0].id : name; });
		const next = mergeNamedList(held, gained, update.territoryLost, placeName);
		if (next.length !== held.length || next.some((value, index) => value !== held[index])) {
			await patchWorldRecord(storyId, 'factions', factionId, { expectedVersion: faction.serverVersion, updates: { territoryIds: next }, jsonMode: 'replace', reason });
			changed.push(`territory ${held.length} -> ${next.length}`);
		}
	}

	if (update.holdings) {
		const profile = await readFactionProfile(storyId, { factionId });
		const current = profile.holdings;
		const args: Record<string, unknown> = { factionId, expectedVersion: profile.version };
		for (const kind of ['soldiers', 'ships', 'gold'] as const) {
			const stated = update.holdings[kind];
			if (!stated || stated.amount === current[kind]?.amount) continue;
			// A note written for the old number would now be wrong; without a new one the number stands alone.
			args[kind] = { amount: stated.amount, note: stated.note ?? '', ...(kind === 'gold' ? { unit: update.holdings.gold?.unit ?? current.gold?.unit ?? 'gold' } : {}) };
			changed.push(`${kind} ${current[kind]?.amount ?? 'unset'} -> ${stated.amount}`);
		}
		const influence = update.holdings.influence;
		if (influence && influence.tier !== current.influence?.tier) {
			args.influence = { tier: influence.tier, note: influence.note ?? current.influence?.note ?? '' };
			changed.push(`influence ${current.influence?.tier ?? 'unset'} -> ${influence.tier}`);
		}
		if (Object.keys(args).length > 2) await saveFactionHoldings(storyId, args, reason);
	}
	return { changed, skipped };
}

export async function applyChapterFactionFollowUp(job: Job): Promise<Record<string, unknown>> {
	const db = getDb();
	const jobMetadata = record(job.metadata);
	const receipt = record(jobMetadata.chapterFactionsReceipt);
	if (typeof receipt.appliedAt === 'string') return { ...receipt, reused: true };

	// A follow-up applies only to the exact chapter revision that enqueued it.
	const payload = record(job.payload);
	const chapterId = typeof payload.chapterId === 'string' ? payload.chapterId : '';
	const [chapter] = chapterId ? await db.select().from(chapters).where(and(eq(chapters.storyId, job.storyId), eq(chapters.id, chapterId))).limit(1) : [];
	if (!chapter) return { applied: false, reason: 'chapter_missing', chapterId };
	if (chapter.serverVersion !== payload.chapterServerVersion || record(chapter.metadata).projectionFingerprint !== payload.projectionFingerprint) {
		return { applied: false, reason: 'chapter_revision_changed', chapterId, chapterServerVersion: chapter.serverVersion };
	}

	let plan = jobMetadata.chapterFactionsPlan ? jobMetadata.chapterFactionsPlan as SavedPlan : null;
	if (!plan) {
		const profiles = await loadCandidates(job.storyId);
		if (!profiles.length) return { applied: false, reason: 'no_factions', chapterId };
		const candidates = profiles.map(candidateFromProfile);
		const sourceIds = chapter.sourceEntryIds ?? [];
		const entryRows = sourceIds.length ? await db.select().from(storyEntries).where(and(eq(storyEntries.storyId, job.storyId), inArray(storyEntries.id, sourceIds))) : [];
		const entries = filterNarrativeContextEntries(entryRows).filter(entry => ['user_action', 'narration'].includes(entry.type)).sort((a, b) => a.position - b.position);
		if (!entries.length) return { applied: false, reason: 'no_chapter_passages', chapterId };
		const budget = passageBudget(entries.length);
		const passages = entries.map(entry => ({ id: entry.id, content: sceneEvidenceExcerpt(entry.content, budget) }));
		const eventIds = chapter.sourceEventIds ?? [];
		const eventRows = eventIds.length ? await db.select({ title: storyEvents.title, body: storyEvents.body, status: storyEvents.status, createdAt: storyEvents.createdAt })
			.from(storyEvents).where(and(eq(storyEvents.storyId, job.storyId), inArray(storyEvents.id, eventIds))) : [];
		const events = eventRows.filter(event => event.status !== 'cancelled').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, 40)
			.map(event => compact(`${event.title}: ${event.body}`, 320));
		const [story] = await db.select({ worldTime: stories.currentWorldTime }).from(stories).where(eq(stories.id, job.storyId)).limit(1);
		const prompt = chapterFactionPrompt({
			chapterNumber: chapter.number, chapterTitle: chapter.title, worldTime: story?.worldTime ?? null, summary: compact(chapter.sceneOutcome, 4000),
			factionChanges: chapter.factionChanges ?? [], irreversibleChanges: chapter.irreversibleChanges ?? [], events, factions: candidates, passages,
		});
		const answer = await generateChapterRecordJson({
			storyId: job.storyId, operation: 'chapter.faction_update', systemPrompt: CHAPTER_FACTION_SYSTEM_PROMPT, prompt, maxTokens: 8192,
			metadata: { chapterNumber: chapter.number, factionCount: candidates.length, passageCount: passages.length },
		});
		if (!answer) return { applied: false, reason: 'no_model_available', chapterId };
		// Quotes are checked against the passages only: the summary and events are the model's own kind of writing.
		const checked = readChapterFactionUpdates(answer.parsed, candidates, passages.map(passage => passage.content).join('\n'));
		plan = { ...checked, model: answer.model };
		await db.update(backendJobs).set({ metadata: sql`${backendJobs.metadata} || ${JSON.stringify({ chapterFactionsPlan: plan })}::jsonb` }).where(eq(backendJobs.id, job.id));
	}

	const reason = `Chapter ${chapter.number} faction refresh.`;
	const characters = plan.updates.length ? await characterNameIndex(job.storyId) : new Map<string, string | null>();
	const results: Array<Record<string, unknown>> = [];
	for (const update of plan.updates) {
		try {
			const applied = await applyUpdate(job.storyId, update, characters, reason);
			results.push({ factionId: update.factionId, ...applied });
		} catch (error) {
			// One faction that could not be saved (edited meanwhile, a bad reference) does not hold back the others.
			results.push({ factionId: update.factionId, changed: [], error: error instanceof Error ? error.message : String(error) });
		}
	}
	const result = {
		applied: true, chapterId: chapter.id, chapterNumber: chapter.number, model: plan.model,
		factionsChanged: results.filter(item => Array.isArray(item.changed) && item.changed.length > 0).length,
		factions: results, refused: plan.refused, appliedAt: new Date().toISOString(),
	};
	await db.update(backendJobs).set({ metadata: sql`${backendJobs.metadata} || ${JSON.stringify({ chapterFactionsReceipt: result })}::jsonb` }).where(eq(backendJobs.id, job.id));
	return result;
}
