import { z } from 'zod';

export const dreaminaConnection = z.object({
	state: z.enum(['unavailable', 'disconnected', 'pending', 'connected', 'blocked']),
	name: z.string().optional(),
	link: z.string().url().optional(),
	message: z.string().optional(),
});

export const scenePrompt = z.string().trim().min(8).max(1800);
const id = z.string().uuid();
const reference = z.string().min(1).max(256);
export const dreaminaEntity = z.object({ entityId: reference, kind: z.enum(['portrait', 'location']) }).strict();
export type DreaminaEntity = z.infer<typeof dreaminaEntity>;
export const dreaminaQuote = z.union([
	z.object({ id, entryId: reference, prompt: scenePrompt }).strict(),
	dreaminaEntity.extend({ id, prompt: scenePrompt }),
]);
export const dreaminaApproval = z.object({ id, creditLimit: z.number().int().nonnegative() }).strict();
export const dreaminaLookup = z.object({ id }).strict();
export const dreaminaHistory = z.union([z.object({ entryIds: z.array(reference).max(120) }).strict(), dreaminaEntity]);
export const dreaminaIllustration = z.object({
	id, entryId: z.string(), kind: z.enum(['scene', 'portrait', 'location']).optional(),
	state: z.enum(['draft', 'quoted', 'checking', 'running', 'complete', 'failed']),
	creditLimit: z.number().int().nonnegative().optional(),
	prompt: z.string().optional(),
	asset: z.string().optional(),
	canvas: z.string().url().optional(),
	message: z.string().optional(),
});
export type DreaminaConnection = z.infer<typeof dreaminaConnection>;
export type DreaminaIllustration = z.infer<typeof dreaminaIllustration>;
export const DREAMINA_IMAGE = { model: 'seedream_5.0_flash', name: 'Seedream 5.0 Flash', ratio: '16:9', resolution: '1.5K' } as const;
