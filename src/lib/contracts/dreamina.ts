import { z } from 'zod';

export const dreaminaConnection = z.object({
	state: z.enum(['unavailable', 'disconnected', 'pending', 'connected', 'blocked']),
	name: z.string().optional(),
	link: z.string().url().optional(),
	message: z.string().optional(),
});

export const scenePrompt = z.string().trim().min(8).max(1800);
export const imageProvider = z.enum(['dreamina', 'openai', 'openrouter']);
export type ImageProvider = z.infer<typeof imageProvider>;
export type ApiProvider = Exclude<ImageProvider, 'dreamina'>;
export const imageApis = {
	openai: { name: 'OpenAI Images', key: 'OPENAI_API_KEY', portrait: '1024x1536', landscape: '1536x1024' },
	openrouter: { name: 'OpenRouter Images', key: 'OPENROUTER_API_KEY', portrait: '3:4', landscape: '16:9' },
} as const;
export const DREAMINA_IMAGE = { model: 'seedream_5.0_flash', name: 'Seedream 5.0 Flash', ratio: '16:9', resolution: '1.5K' } as const;
// First in each list is also the legacy default for clients omitting model.
export const imageModels = {
	dreamina: [DREAMINA_IMAGE],
	openai: [
		{ model: 'gpt-image-2.5-flare', name: 'GPT Image 2.5 Flare' },
		{ model: 'gpt-image-2', name: 'GPT Image 2' },
		{ model: 'gpt-image-1.5', name: 'GPT Image 1.5' },
	],
	openrouter: [
		{ model: 'black-forest-labs/flux.2-pro', name: 'FLUX.2 Pro' },
		{ model: 'black-forest-labs/flux.2-max', name: 'FLUX.2 Max' },
		{ model: 'bytedance-seed/seedream-5-0-flash', name: 'Seedream 5.0 Flash' },
		{ model: 'openai/gpt-image-2.5-flare', name: 'GPT Image 2.5 Flare' },
		{ model: 'google/gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' },
	],
} as const;
export type ImageChoice = { provider: ImageProvider; model: string };
export function supportsImageModel(provider: ImageProvider, model: string) {
	return imageModels[provider].some(option => option.model === model);
}
export const imageKeyStatus = z.object({ openai: z.boolean(), openrouter: z.boolean() });
const review = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().uuid();
const reference = z.string().min(1).max(256);
export const dreaminaEntity = z.object({ entityId: reference, kind: z.enum(['portrait', 'location']) }).strict();
export type DreaminaEntity = z.infer<typeof dreaminaEntity>;
const quoteFields = { id, prompt: scenePrompt, provider: imageProvider.default('dreamina'), model: z.string().optional() };
export const dreaminaQuote = z.union([
	z.object({ ...quoteFields, entryId: reference }).strict(),
	dreaminaEntity.extend(quoteFields),
]).refine(({ provider, model }) => model === undefined || supportsImageModel(provider, model), 'Unsupported image model for this provider.');
export const dreaminaApproval = z.union([
	z.object({ id, provider: z.literal('dreamina').default('dreamina'), creditLimit: z.number().int().nonnegative() }).strict(),
	z.object({ id, provider: imageProvider.exclude(['dreamina']), review }).strict(),
]);
export const dreaminaLookup = z.object({ id }).strict();
export const dreaminaHistory = z.union([z.object({ entryIds: z.array(reference).max(120) }).strict(), dreaminaEntity]);
export const dreaminaIllustration = z.object({
	provider: imageProvider.optional(), model: z.string().optional(), review: review.optional(),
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
