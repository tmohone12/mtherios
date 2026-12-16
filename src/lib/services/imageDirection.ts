import { z } from 'zod';
import { scenePrompt, type DreaminaEntity } from '$lib/contracts/dreamina';
import { postEngineCommand } from './backendMemory';

export const artStyles = {
	cinematic: 'Cinematic realism', dark: 'Dark fantasy', oil: 'Classical oil', anime: 'Anime',
	graphic: 'Graphic novel', photo: 'Photorealism', custom: 'Custom',
};
const template = z.string().max(800);
const templates = z.object({ scene: template, portrait: template, location: template });
const text = z.string().trim().min(1);
const settingsSchema = z.object({
	style: z.enum(Object.keys(artStyles) as (keyof typeof artStyles)[]),
	custom: z.string().max(600), templates, profileId: text.nullable(),
});
const direction = z.object({
	settings: settingsSchema, defaults: templates,
	profiles: z.array(z.object({ id: text, label: text, binding: z.string().regex(/^[a-f0-9]{16}$/) })),
});
export type Direction = z.infer<typeof direction>;
export type ArtTarget = DreaminaEntity | { entryId: string };

export async function getDirection(storyId: string) {
	return direction.parse(await postEngineCommand(storyId, 'image.direction.get', {}));
}

export async function saveDirection(storyId: string, settings: Direction['settings']) {
	return direction.parse(await postEngineCommand(storyId, 'image.direction.save', { settings: settingsSchema.parse(settings) }));
}

export async function draftPrompt(storyId: string, target: ArtTarget, ai?: { expectedProfile: string; previous?: string }) {
	const args = ai ? { target, mode: 'ai', expectedProfile: ai.expectedProfile, previous: ai.previous?.trim() ? ai.previous : undefined }
		: { target, mode: 'local' };
	return z.object({ prompt: scenePrompt }).parse(await postEngineCommand(storyId, 'image.direction.draft', args)).prompt;
}
