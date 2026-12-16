import { z } from 'zod';
import { dreaminaConnection, dreaminaIllustration, imageKeyStatus, type DreaminaEntity } from '$lib/contracts/dreamina';
import { postEngineCommand } from './backendMemory';

export async function imageKeys() {
	return imageKeyStatus.parse(await postEngineCommand('__app__', 'settings.images.status', {}));
}

export async function dreaminaAccount(action: 'status' | 'login' | 'disconnect') {
	return dreaminaConnection.parse(await postEngineCommand('__app__', 'settings.dreamina.' + action,
		action === 'disconnect' ? { confirm: true } : {}));
}

export async function requestIllustration(storyId: string, action: 'quote' | 'generate' | 'check' | 'resume', args: Record<string, unknown>) {
	return dreaminaIllustration.parse(await postEngineCommand(storyId, 'image.dreamina.' + action, args));
}

export async function illustrationHistory(storyId: string, target: string[] | DreaminaEntity) {
	const result = await postEngineCommand(storyId, 'image.dreamina.history', Array.isArray(target) ? { entryIds: target } : target);
	return z.object({ pictures: z.array(dreaminaIllustration) }).parse(result).pictures;
}
