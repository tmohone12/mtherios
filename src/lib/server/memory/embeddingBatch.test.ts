import { expect, it, vi } from 'vitest';
const extractor = vi.hoisted(() => vi.fn());
vi.mock('@huggingface/transformers', () => ({ env: {}, pipeline: async () => extractor }));
import { embedInline } from '../../../../scripts/wiki-core/lib/localTransformersEmbedding.mjs';

it('bounds local batches and releases output even on invalid dimensions', async () => {
	const dispose = vi.fn();
	extractor.mockImplementation((batch: string[]) => ({ tolist: () => batch.map(() => [1]), dispose }));
	vi.stubEnv('WIKI_EMBED_BATCH', '2');
	try {
		await embedInline(['a','b','c'], { dimensions: 1 });
		expect(extractor.mock.calls.map(([batch]) => batch.length)).toEqual([2, 1]);
		await expect(embedInline(['d'], { dimensions: 2 })).rejects.toThrow(/fewer/);
		expect(dispose).toHaveBeenCalledTimes(3);
	} finally { vi.unstubAllEnvs(); }
});