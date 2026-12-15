import { z } from 'zod';
import { memoryNodeTypeEnumSchema } from './memory';

const entityId = z.string().trim().min(1).max(256);

/** Player-facing recall is always local. Privileged flags are deliberately absent. */
export const memoryGraphRequestSchema = z.object({
	query: z.string().trim().max(500).default(''),
	actorEntityId: entityId.optional(),
	lastTurn: z.boolean().optional(),
	sceneEntityIds: z.array(entityId).max(24).default([]),
	presentNpcIds: z.array(entityId).max(16).default([]),
	tokenBudget: z.number().int().min(160).max(2400).default(1200),
}).strict().refine(request => !request.lastTurn || (!request.actorEntityId && !request.query), {
	message: 'Last turn is only available in the player viewpoint without a query.',
});

const graphEntity = z.object({
	id: z.string(), name: z.string(), type: z.string(),
});

const graphMemory = z.object({
	key: z.string(),
	type: memoryNodeTypeEnumSchema,
	title: z.string(),
	text: z.string(),
	turn: z.number().int().nonnegative().nullable(),
	confidence: z.number().nullable(),
	estimatedTokens: z.number().int().nonnegative(),
	signals: z.array(z.string()),
	usedLastTurn: z.boolean(),
	promptStatus: z.enum(['sent', 'partial', 'omitted']).optional(),
	links: z.array(z.object({
		entityId: z.string(),
		relation: z.enum(['believes', 'knows', 'involves', 'at']),
	})),
	sources: z.array(z.object({
		id: z.string(), position: z.number().int(), excerpt: z.string(),
	})),
});

export const memoryGraphSchema = z.object({
	actor: graphEntity.nullable(),
	entities: z.array(graphEntity),
	memories: z.array(graphMemory),
	tokenEstimate: z.number().int().nonnegative(),
	tokenBudget: z.number().int(),
	partial: z.boolean(),
	lastTurn: z.object({ entryId: z.string(), position: z.number().int() }).optional(),
});

export type MemoryGraphRequest = z.input<typeof memoryGraphRequestSchema>;
export type MemoryGraph = z.infer<typeof memoryGraphSchema>;
export type GraphEntity = z.infer<typeof graphEntity>;
export type GraphMemory = z.infer<typeof graphMemory>;
