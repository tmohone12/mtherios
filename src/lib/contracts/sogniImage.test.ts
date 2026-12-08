import { describe, expect, it } from 'vitest';
import { IMAGE_PROVIDER_TYPES, isImageOnlyProviderType, isImageProviderType } from './modelTasks';
import { catalogApiKeyRef } from './providerKeyRefs';
import { SOGNI_IMAGE_MODELS, isSogniImageModel } from './sogniImage';

describe('Sogni as an image-only provider', () => {
	it('is an image provider and the only image-only one', () => {
		expect(isImageProviderType('sogni')).toBe(true);
		expect(isImageOnlyProviderType('sogni')).toBe(true);
		for (const other of IMAGE_PROVIDER_TYPES.filter(type => type !== 'sogni')) expect(isImageOnlyProviderType(other)).toBe(false);
		expect(isImageOnlyProviderType('anthropic')).toBe(false);
	});

	it('reads its key from SOGNI_API_KEY', () => {
		expect(catalogApiKeyRef('sogni', true)).toBe('env:SOGNI_API_KEY');
	});

	it('offers only text-to-image models, by the names the generation endpoint accepts', () => {
		const ids = SOGNI_IMAGE_MODELS.map(model => model.id);
		expect(ids).toContain('krea-2-turbo');
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(isSogniImageModel(id)).toBe(true);
		// Catalog ids, text models, video and utility models are not offered.
		for (const id of ['krea2_turbo_fp8_scaled', 'qwen4-35b-a3b-gguf-iq4xs', 'ltx25', 'seedance2', 'birefnet_image_background_removal_fp16', 'rtx_vsr_pro', '', 'KREA-2-TURBO'])
			expect(isSogniImageModel(id)).toBe(false);
	});
});
