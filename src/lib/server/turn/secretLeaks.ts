import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { secretNoteDigest } from './secretWire';
import { getDb } from '$lib/server/db/client';
import { entities, facts, stories, storyEvents } from '$lib/server/db/schema';
import { MutationError } from '$lib/server/engine/mutationSafety';
import {
	SECRET_LEAK_SOURCE_TYPE,
	SECRET_REVEALED_EVENT_TYPE,
	describeSecretLeakCondition,
	readSecretMetadata,
	secretLeakSchema,
	type SecretLeakCondition,
	type SecretListItem,
	type SecretListResult,
} from '$lib/contracts/secretLeaks';

type FactRow = typeof facts.$inferSelect;
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type DbOrTx = Db | Tx;

const SECRET_STATUSES = ['active', 'contested', 'disputed'];
const MAX_LEAKABLE_SECRETS = 100;
const QUESTION_WORDS = /\b(?:ask|asks|asked|asking|question|questions|questioned|interrogate|interrogates|demand|demands|demanded|press|presses|pressed|confront|confronts|confronted|tell me|what do you know|who are you|is it true)\b/i;

const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asStringArray = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
const nowIso = () => new Date().toISOString();
const compact = (value: string, max: number): string => {
	const text = value.replace(/\s+/g, ' ').trim();
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
};

export interface SurfacingSecret {
	fact: Pick<FactRow, 'id' | 'title' | 'statement' | 'subjectEntityId' | 'targetEntityId' | 'metadata'>;
	condition: SecretLeakCondition;
}

export interface SecretLeakEvaluation {
	/** Secrets whose leak condition holds this turn; the narrator may bring them to light. */
	surfacing: SurfacingSecret[];
	/** Direct questions put to a secret's holder this turn, counted before the reveal check. */
	askIncrements: Array<{ factId: string; entityId: string; count: number; snapshot: string }>;
}

// Exclude mutable counts: two independently accepted questions can share a prepared snapshot.
function secretSnapshot(fact: SurfacingSecret['fact']): string {
	return secretNoteDigest(JSON.stringify([fact.id, fact.title, fact.statement, fact.subjectEntityId, fact.targetEntityId,
		readSecretMetadata(fact.metadata).leak, asRecord(asRecord(fact.metadata).secret).leakUpdatedAt]));
}

/** A player action that puts a question to someone: a question mark or an asking verb. */
export function isDirectQuestion(playerText: string): boolean {
	const text = playerText.trim();
	if (!text) return false;
	return text.includes('?') || QUESTION_WORDS.test(text);
}

/**
 * Pure check of every secret's conditions against this turn. `asked` conditions count the question
 * being put now, so a secret that needs one question surfaces on the turn it is asked.
 */
export function evaluateSecretLeaks(input: {
	secrets: Array<Pick<FactRow, 'id' | 'title' | 'statement' | 'subjectEntityId' | 'targetEntityId' | 'metadata' | 'visibility' | 'status'>>;
	currentTurn: number;
	sceneLocationId: string | null;
	addresseeId: string | null;
	playerAsks: boolean;
}): SecretLeakEvaluation {
	const surfacing: SurfacingSecret[] = [];
	const askIncrements: SecretLeakEvaluation['askIncrements'] = [];
	for (const fact of input.secrets) {
		if (fact.visibility !== 'secret' || !SECRET_STATUSES.includes(fact.status)) continue;
		const secret = readSecretMetadata(fact.metadata);
		if (!secret.leak || secret.revealed) continue;
		const asked = new Map<string, number>();
		if (input.playerAsks && input.addresseeId) {
			const holders = new Set(secret.leak.conditions.filter(condition => condition.kind === 'asked').map(condition => condition.entityId));
			if (holders.has(input.addresseeId)) {
				const count = (secret.asks[input.addresseeId] ?? 0) + 1;
				asked.set(input.addresseeId, count);
				askIncrements.push({ factId: fact.id, entityId: input.addresseeId, count, snapshot: secretSnapshot(fact) });
			}
		}
		const holding = secret.leak.conditions.find(condition => {
			switch (condition.kind) {
				case 'location': return Boolean(input.sceneLocationId) && condition.locationId === input.sceneLocationId;
				case 'asked': return (asked.get(condition.entityId) ?? secret.asks[condition.entityId] ?? 0) >= condition.times;
				case 'turn': return input.currentTurn >= condition.turn;
			}
		});
		if (holding) surfacing.push({ fact, condition: holding });
	}
	return { surfacing, askIncrements };
}

/** Secret facts that carry leak conditions and have not been revealed. */
export async function loadLeakableSecrets(storyId: string, db: DbOrTx = getDb()): Promise<FactRow[]> {
	return db.select().from(facts).where(and(
		eq(facts.storyId, storyId),
		eq(facts.visibility, 'secret'),
		inArray(facts.status, SECRET_STATUSES),
		sql`${facts.metadata}->'secret'->'leak' is not null`,
		sql`${facts.metadata}->'secret'->'revealed' is null`,
	)).orderBy(desc(facts.updatedAt)).limit(MAX_LEAKABLE_SECRETS);
}

/** Narrator-only guidance for secrets that may surface this turn. */
export function renderSecretSurfacingNote(items: SurfacingSecret[], names: { entity: (id: string) => string | null }): string {
	const lines = items.slice(0, 4).map(({ fact, condition }) => {
		const secret = readSecretMetadata(fact.metadata);
		const holder = fact.subjectEntityId ? names.entity(fact.subjectEntityId) : null;
		const how = secret.leak?.how ? ` How it comes out: ${compact(secret.leak.how, 200)}` : '';
		return `- ${compact(fact.title, 100)}${holder ? ` (concerns ${holder})` : ''}: ${compact(fact.statement, 500)} Why now: ${describeSecretLeakCondition(condition, { entity: names.entity, location: names.entity })}.${how}`;
	});
	return [
		'The author has decided these secrets may come to light in this scene. Bring each one out through the scene itself (a confession, a slip, a letter, a witness, a discovery) at a natural moment; do not state it as narrator exposition, and do not reveal more than the secret says. If the scene cannot carry it yet, let a strong hint land and leave the rest for later.',
		...lines,
	].join('\n');
}

/** Each question and each disclosure gets its own savepoint under the narration transaction. */
export async function applySecretLeakOutcome(input: {
	storyId: string;
	currentTurn: number;
	entryId: string;
	serverVersion: number;
	evaluation: SecretLeakEvaluation;
	verifiedFactIds: readonly string[];
	db?: DbOrTx;
}): Promise<{ revealedFactIds: string[]; eventIds: string[]; askedFactIds: string[]; failed: boolean }> {
	const db = input.db ?? getDb();
	const now = nowIso();
	const revealedFactIds: string[] = [];
	const eventIds: string[] = [];
	const askedFactIds: string[] = [];
	let failed = false;
	for (const ask of input.evaluation.askIncrements) {
		try {
			const counted = await db.transaction(async tx => {
				const [row] = await tx.select().from(facts).where(and(eq(facts.storyId, input.storyId), eq(facts.id, ask.factId))).for('update').limit(1);
				if (!row || row.visibility !== 'secret' || !SECRET_STATUSES.includes(row.status)) return false;
				const current = readSecretMetadata(row.metadata);
				if (current.revealed || !current.leak?.conditions.some(c => c.kind === 'asked' && c.entityId === ask.entityId)
					|| ask.snapshot !== secretSnapshot(row)) return false;
				const metadata = asRecord(row.metadata);
				const secret = asRecord(metadata.secret);
				// The source entry, not the anticipated counter value, identifies this accepted question.
				const askEntryIds = asStringArray(secret.askEntryIds);
				if (askEntryIds.includes(input.entryId)) return false;
				const asks = { ...asRecord(secret.asks), [ask.entityId]: (current.asks[ask.entityId] ?? 0) + 1 };
				await tx.update(facts).set({ metadata: { ...metadata, secret: { ...secret, asks, askEntryIds: [...askEntryIds, input.entryId] } }, updatedAt: now })
					.where(and(eq(facts.storyId, input.storyId), eq(facts.id, ask.factId)));
				return true;
			});
			if (counted) askedFactIds.push(ask.factId);
		} catch { failed = true; }
	}
	for (const { fact, condition } of input.evaluation.surfacing.slice(0, 4)) {
		if (!input.verifiedFactIds.includes(fact.id)) continue;
		try {
			const eventId = await db.transaction(async tx => {
				const [row] = await tx.select().from(facts).where(and(eq(facts.storyId, input.storyId), eq(facts.id, fact.id))).for('update').limit(1);
				if (!row || row.visibility !== 'secret' || !SECRET_STATUSES.includes(row.status)) return null;
				const current = readSecretMetadata(row.metadata);
				if (current.revealed || !current.leak || secretSnapshot(row) !== secretSnapshot(fact)) return null;
				const eventId = `event_secret_${fact.id}_t${input.currentTurn}`.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 200);
				const metadata = asRecord(row.metadata);
				const secret = asRecord(metadata.secret);
				const revealed = { turn: input.currentTurn, entryId: input.entryId, eventId, at: now, by: 'condition', conditionKind: condition.kind };
				await tx.update(facts).set({
					visibility: 'player_known',
					metadata: { ...metadata, secret: { ...secret, revealed } },
					sourceEntryIds: [...new Set([...asStringArray(row.sourceEntryIds), input.entryId])],
					serverVersion: input.serverVersion,
					updatedAt: now,
				}).where(and(eq(facts.storyId, input.storyId), eq(facts.id, fact.id)));
				await tx.insert(storyEvents).values({
					id: eventId,
					storyId: input.storyId,
					type: SECRET_REVEALED_EVENT_TYPE,
					status: 'committed',
					title: `Revealed: ${compact(row.title, 120)}`,
					body: row.statement,
					actorEntityIds: [], // A fact's subjects are not evidence of witnesses.
					targetEntityIds: [],
					locationId: null,
					locationIds: [],
					factionIds: [],
					threadIds: [],
					visibility: 'player_known',
					createdTurn: input.currentTurn,
					occurredTurn: input.currentTurn,
					scheduledTurn: null,
					worldTime: null,
					memoryImpact: {},
					sourceEntryIds: [input.entryId],
					sourcePatchIds: [],
					metadata: { sourceType: SECRET_LEAK_SOURCE_TYPE, factId: fact.id, conditionKind: condition.kind, condition },
					serverVersion: input.serverVersion,
					createdAt: now,
					updatedAt: now,
				});
				return eventId;
			});
			if (eventId) {
				revealedFactIds.push(fact.id);
				eventIds.push(eventId);
			}
		} catch { failed = true; }
	}
	return { revealedFactIds, eventIds, askedFactIds, failed };
}

// ── Author commands ─────────────────────────────────────────────────────────

const listArgsSchema = z.object({ limit: z.number().int().min(1).max(500).default(200), includeRevealed: z.boolean().default(true) }).strict();
const saveArgsSchema = z.object({
	factId: z.string().trim().min(1).max(200),
	expectedVersion: z.number().int().min(0),
	leak: secretLeakSchema.nullable(),
}).strict();
const revealArgsSchema = z.object({ factId: z.string().trim().min(1).max(200), expectedVersion: z.number().int().min(0) }).strict();

async function nameMaps(storyId: string, db: DbOrTx) {
	const rows = await db.select({ id: entities.id, name: entities.name, type: entities.type }).from(entities)
		.where(and(eq(entities.storyId, storyId), inArray(entities.type, ['character', 'location']), sql`${entities.status} <> 'deleted'`))
		.orderBy(entities.name).limit(3000);
	return {
		names: new Map(rows.map(row => [row.id, row.name])),
		characters: rows.filter(row => row.type === 'character').map(row => ({ id: row.id, name: row.name })),
		locations: rows.filter(row => row.type === 'location').map(row => ({ id: row.id, name: row.name })),
	};
}

function secretView(row: FactRow, names: Map<string, string>): SecretListItem {
	const secret = readSecretMetadata(row.metadata);
	return {
		id: row.id, title: row.title, statement: row.statement, type: row.type, status: row.status, visibility: row.visibility,
		subjectEntityId: row.subjectEntityId, subjectName: row.subjectEntityId ? names.get(row.subjectEntityId) ?? null : null,
		targetEntityId: row.targetEntityId, targetName: row.targetEntityId ? names.get(row.targetEntityId) ?? null : null,
		serverVersion: row.serverVersion, updatedAt: row.updatedAt,
		leak: secret.leak, asks: secret.asks, revealed: secret.revealed,
	};
}

/** `world.secret.list`: secret facts with leak conditions first, then other secrets, then revealed ones. */
export async function listStorySecrets(storyId: string, input: unknown, db: DbOrTx = getDb()): Promise<SecretListResult> {
	const args = listArgsSchema.parse(input ?? {});
	const [story] = await db.select({ currentTurn: stories.currentTurn }).from(stories).where(eq(stories.id, storyId)).limit(1);
	if (!story) throw new MutationError('NOT_FOUND', `Story not found: ${storyId}`);
	const rows = await db.select().from(facts).where(and(
		eq(facts.storyId, storyId),
		inArray(facts.status, SECRET_STATUSES),
		args.includeRevealed
			? sql`(${facts.visibility} = 'secret' or ${facts.metadata}->'secret'->'revealed' is not null)`
			: eq(facts.visibility, 'secret'),
	)).orderBy(desc(facts.updatedAt)).limit(args.limit);
	const { names, characters, locations } = await nameMaps(storyId, db);
	const rank = (item: SecretListItem) => item.revealed ? 2 : item.leak ? 0 : 1;
	const secrets = rows.map(row => secretView(row, names)).sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
	const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(facts)
		.where(and(eq(facts.storyId, storyId), eq(facts.visibility, 'secret'), inArray(facts.status, SECRET_STATUSES)));
	return { secrets, characters, locations, currentTurn: story.currentTurn, total: Number(total) };
}

async function lockedFact(tx: Tx, storyId: string, factId: string, expectedVersion: number): Promise<FactRow> {
	const [row] = await tx.select().from(facts).where(and(eq(facts.storyId, storyId), eq(facts.id, factId))).for('update').limit(1);
	if (!row) throw new MutationError('NOT_FOUND', 'That secret was not found in this story.', { factId });
	if (row.serverVersion !== expectedVersion) {
		throw new MutationError('VERSION_CONFLICT', 'The secret changed since it was loaded; reload and try again.', { factId, expectedVersion, currentVersion: row.serverVersion });
	}
	return row;
}

/** `world.secret.save`: sets or clears the leak conditions of one secret (revision-checked). */
export async function saveSecretLeak(storyId: string, input: unknown, db: Db = getDb()): Promise<{ secret: SecretListItem; serverVersion: number }> {
	const args = saveArgsSchema.parse(input);
	return db.transaction(async (tx: Tx) => {
		const [story] = await tx.select({ serverVersion: stories.serverVersion }).from(stories).where(eq(stories.id, storyId)).for('update').limit(1);
		if (!story) throw new MutationError('NOT_FOUND', `Story not found: ${storyId}`);
		const row = await lockedFact(tx, storyId, args.factId, args.expectedVersion);
		if (row.visibility !== 'secret' && !readSecretMetadata(row.metadata).revealed) {
			throw new MutationError('SCOPE_DENIED', 'Only secret facts can carry leak conditions.', { factId: args.factId, visibility: row.visibility });
		}
		const { names } = await nameMaps(storyId, tx);
		for (const condition of args.leak?.conditions ?? []) {
			const id = condition.kind === 'location' ? condition.locationId : condition.kind === 'asked' ? condition.entityId : null;
			if (id && !names.has(id)) throw new MutationError('INVALID_REFERENCE', `Unknown ${condition.kind === 'location' ? 'location' : 'character'}: ${id}`, { condition });
		}
		const now = nowIso();
		const serverVersion = story.serverVersion + 1;
		const metadata = asRecord(row.metadata);
		const secret = asRecord(metadata.secret);
		const [updated] = await tx.update(facts).set({
			metadata: { ...metadata, secret: { ...secret, leak: args.leak, leakUpdatedAt: now } },
			serverVersion, updatedAt: now,
		}).where(and(eq(facts.storyId, storyId), eq(facts.id, args.factId))).returning();
		await tx.update(stories).set({ serverVersion, updatedAt: now }).where(eq(stories.id, storyId));
		return { secret: secretView(updated, names), serverVersion };
	});
}

/** `world.secret.reveal`: the author reveals a secret now, without waiting for a condition. */
export async function revealSecretNow(storyId: string, input: unknown, db: Db = getDb()): Promise<{ secret: SecretListItem; serverVersion: number; eventId: string | null }> {
	const args = revealArgsSchema.parse(input);
	return db.transaction(async (tx: Tx) => {
		const [story] = await tx.select({ serverVersion: stories.serverVersion, currentTurn: stories.currentTurn }).from(stories).where(eq(stories.id, storyId)).for('update').limit(1);
		if (!story) throw new MutationError('NOT_FOUND', `Story not found: ${storyId}`);
		const row = await lockedFact(tx, storyId, args.factId, args.expectedVersion);
		const { names } = await nameMaps(storyId, tx);
		if (readSecretMetadata(row.metadata).revealed) return { secret: secretView(row, names), serverVersion: story.serverVersion, eventId: null };
		const now = nowIso();
		const serverVersion = story.serverVersion + 1;
		const eventId = `event_secret_${row.id}_author_t${story.currentTurn}`.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 200);
		const metadata = asRecord(row.metadata);
		const secret = asRecord(metadata.secret);
		const [updated] = await tx.update(facts).set({
			visibility: 'player_known',
			metadata: { ...metadata, secret: { ...secret, revealed: { turn: story.currentTurn, entryId: null, eventId, at: now, by: 'author', conditionKind: null } } },
			serverVersion, updatedAt: now,
		}).where(and(eq(facts.storyId, storyId), eq(facts.id, row.id))).returning();
		await tx.insert(storyEvents).values({
			id: eventId, storyId, type: SECRET_REVEALED_EVENT_TYPE, status: 'committed',
			title: `Revealed: ${compact(row.title, 120)}`, body: row.statement,
			actorEntityIds: [], // A fact's subjects are not evidence of witnesses.
			targetEntityIds: [], locationId: null, locationIds: [], factionIds: [], threadIds: [], visibility: 'player_known',
			createdTurn: story.currentTurn, occurredTurn: story.currentTurn, scheduledTurn: null, worldTime: null, memoryImpact: {},
			sourceEntryIds: [], sourcePatchIds: [], metadata: { sourceType: SECRET_LEAK_SOURCE_TYPE, factId: row.id, by: 'author' },
			serverVersion, createdAt: now, updatedAt: now,
		}).onConflictDoNothing();
		await tx.update(stories).set({ serverVersion, updatedAt: now }).where(eq(stories.id, storyId));
		return { secret: secretView(updated, names), serverVersion, eventId };
	});
}
