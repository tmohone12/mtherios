import { imageModels, imageProvider, supportsImageModel, type ImageChoice } from '$lib/contracts/dreamina';

const key = 'mythengine.imageChoice';
let sessionOnly: ImageChoice | undefined;
export const imagePreferenceIsTemporary = () => sessionOnly !== undefined;

export function imagePreference(): ImageChoice {
	if (sessionOnly) return sessionOnly;
	try {
		const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
		const provider = imageProvider.parse(saved?.provider);
		return { provider, model: supportsImageModel(provider, saved.model) ? saved.model : imageModels[provider][0].model };
	} catch {
		return { provider: 'dreamina', model: imageModels.dreamina[0].model };
	}
}

export function saveImagePreference(choice: ImageChoice): boolean {
	try {
		localStorage.setItem(key, JSON.stringify(choice));
		sessionOnly = undefined;
		return true;
	} catch {
		sessionOnly = choice;
		return false;
	}
}
