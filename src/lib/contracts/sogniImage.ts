/**
 * Sogni (api.sogni.ai) makes images only here: MythEngine never sends it narration or any
 * other text task. Pure (no imports), shared by the browser picker and the server.
 *
 * The ids are the `model` values Sogni's `generate_image` workflow step accepts
 * (docs.sogni.ai/api-reference/direct-generation). They are not the worker ids its public
 * model catalog lists (`krea2_turbo_fp8_scaled`): Sogni runs its default model when a step
 * names one it does not know, so only names its documentation gives are offered, and the
 * catalog's background removers, upscalers and edit-only models are left out.
 */
export const SOGNI_BASE_URL = 'https://api.sogni.ai/v1';

export interface SogniImageModel {
	id: string;
	label: string;
	/** Runs on an outside vendor: Sogni bills Premium Spark and refuses accounts without it. */
	premium: boolean;
}

export const SOGNI_IMAGE_MODELS: readonly SogniImageModel[] = [
	{ id: 'krea-2-turbo', label: 'Krea 2 Turbo', premium: false },
	{ id: 'z-turbo', label: 'Z-Image Turbo', premium: false },
	{ id: 'z-image', label: 'Z-Image', premium: false },
	{ id: 'flux-3-klein', label: 'FLUX 3 Image Klein', premium: false },
	{ id: 'qwen-2512', label: 'Qwen Image 2512', premium: false },
	{ id: 'qwen-2512-lightning', label: 'Qwen Image 2512 Lightning', premium: false },
	{ id: 'chroma1-hd', label: 'Chroma1-HD', premium: false },
	{ id: 'chroma-v46-flash', label: 'Chroma v.46 Flash', premium: false },
	{ id: 'ming-image-design', label: 'Ming Image 0.2 Design', premium: false },
	{ id: 'dark-beast-krea2', label: 'Dark Beast KREA 2', premium: false },
	{ id: 'gpt-image-2', label: 'GPT Image 2', premium: true },
	{ id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst', premium: true },
	{ id: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare', premium: true },
	{ id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst', premium: true },
	{ id: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare', premium: true },
	{ id: 'seedream-5-5', label: 'Seedream 5.5', premium: true },
	{ id: 'seedream-5-0-pro', label: 'Seedream 5.0 Pro', premium: true },
];

export const SOGNI_DEFAULT_IMAGE_MODEL = 'krea-2-turbo';

export function isSogniImageModel(model: string): boolean {
	return SOGNI_IMAGE_MODELS.some(item => item.id === model);
}
