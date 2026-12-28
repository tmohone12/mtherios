import { z } from 'zod';
import { worldSeedEntityTypeSchema, worldSeedVisibilitySchema } from './worldSeed';

const name = z.string().trim().min(1).max(500);
export const loreEntriesQuery = z.strictObject({
	type: worldSeedEntityTypeSchema.optional(),
	includeSecrets: z.boolean().default(false),
	query: z.string().trim().max(160).optional(),
	offset: z.number().int().nonnegative().max(2147483647).default(0),
	limit: z.number().int().min(1).max(100).default(30),
});

export const loreEntriesCreate = z.strictObject({
	expectedRevision: z.number().int().nonnegative(),
	entries: z.array(z.strictObject({
		type: worldSeedEntityTypeSchema,
		name,
		description: z.string().trim().max(12000).optional(),
		visibility: worldSeedVisibilitySchema.default('player_known'),
		aliases: z.array(name).max(32).default([]),
		protagonist: z.boolean().default(false),
	})).min(1).max(25),
});
