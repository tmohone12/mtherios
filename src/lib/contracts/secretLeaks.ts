import { z } from 'zod';

/**
 * Secrets with leak conditions. A secret is a `facts` row with visibility `secret`; the author
 * attaches leak conditions under `metadata.secret.leak`. When a condition holds during a turn the
 * narrator is told the secret may now surface, and once that narration is saved the fact becomes
 * `player_known` with a source-linked `secret_revealed` story event (see server/turn/secretLeaks.ts).
 */
export const SECRET_REVEALED_EVENT_TYPE = 'secret_revealed';
export const SECRET_LEAK_SOURCE_TYPE = 'secret_leak';

const idSchema = z.string().trim().min(1).max(200);

export const secretLeakConditionSchema = z.discriminatedUnion('kind', [
	/** The player character is at this location (the scene's current location). */
	z.object({ kind: z.literal('location'), locationId: idSchema }).strict(),
	/** The player has put a direct question to this character this many times (counted per turn). */
	z.object({ kind: z.literal('asked'), entityId: idSchema, times: z.number().int().min(1).max(20).default(1) }).strict(),
	/** The campaign has reached this turn number. */
	z.object({ kind: z.literal('turn'), turn: z.number().int().min(1).max(1_000_000) }).strict(),
]);
export type SecretLeakCondition = z.infer<typeof secretLeakConditionSchema>;
export type SecretLeakConditionKind = SecretLeakCondition['kind'];

export const secretLeakSchema = z.object({
	/** Any one condition holding reveals the secret. */
	conditions: z.array(secretLeakConditionSchema).min(1).max(6),
	/** Author guidance on how the secret should come out (a confession, a found letter, a slip). */
	how: z.string().trim().max(300).optional(),
}).strict();
export type SecretLeak = z.infer<typeof secretLeakSchema>;

export const secretRevealSchema = z.object({
	turn: z.number().int().min(0),
	entryId: z.string().nullable().default(null),
	eventId: z.string().nullable().default(null),
	at: z.string(),
	by: z.enum(['condition', 'author']),
	conditionKind: z.string().nullable().default(null),
}).strict();
export type SecretReveal = z.infer<typeof secretRevealSchema>;

export interface SecretMetadata {
	leak: SecretLeak | null;
	/** Direct questions put to each character so far, by entity ID. */
	asks: Record<string, number>;
	revealed: SecretReveal | null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Reads `metadata.secret`; malformed parts are ignored rather than failing the turn. */
export function readSecretMetadata(metadata: unknown): SecretMetadata {
	const secret = asRecord(asRecord(metadata).secret);
	const leak = secretLeakSchema.safeParse(secret.leak);
	const revealed = secretRevealSchema.safeParse(secret.revealed);
	const asks: Record<string, number> = {};
	for (const [entityId, count] of Object.entries(asRecord(secret.asks))) {
		if (typeof count === 'number' && Number.isFinite(count) && count > 0) asks[entityId] = Math.trunc(count);
	}
	return { leak: leak.success ? leak.data : null, asks, revealed: revealed.success ? revealed.data : null };
}

export function describeSecretLeakCondition(
	condition: SecretLeakCondition,
	names: { entity?: (id: string) => string | null | undefined; location?: (id: string) => string | null | undefined } = {},
): string {
	switch (condition.kind) {
		case 'location': return `the player reaches ${names.location?.(condition.locationId) || condition.locationId}`;
		case 'asked': return `the player asks ${names.entity?.(condition.entityId) || condition.entityId} directly ${condition.times === 1 ? 'once' : `${condition.times} times`}`;
		case 'turn': return `turn ${condition.turn} is reached`;
	}
}

/** `world.secret.list` row. */
export const secretListItemSchema = z.object({
	id: z.string(),
	title: z.string(),
	statement: z.string(),
	type: z.string(),
	status: z.string(),
	visibility: z.string(),
	subjectEntityId: z.string().nullable(),
	subjectName: z.string().nullable(),
	targetEntityId: z.string().nullable(),
	targetName: z.string().nullable(),
	serverVersion: z.number(),
	updatedAt: z.string(),
	leak: secretLeakSchema.nullable(),
	asks: z.record(z.string(), z.number()),
	revealed: secretRevealSchema.nullable(),
});
export type SecretListItem = z.infer<typeof secretListItemSchema>;

export const secretListResultSchema = z.object({
	secrets: z.array(secretListItemSchema),
	characters: z.array(z.object({ id: z.string(), name: z.string() })),
	locations: z.array(z.object({ id: z.string(), name: z.string() })),
	currentTurn: z.number(),
	total: z.number(),
});
export type SecretListResult = z.infer<typeof secretListResultSchema>;
