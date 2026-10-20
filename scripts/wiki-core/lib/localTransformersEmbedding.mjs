// @ts-nocheck
import path from 'node:path';

/**
 * In-process text embeddings through Transformers.js (ONNX Runtime), shared by the
 * memory embedding path (src/lib/server/memory/embeddings.ts) and the wiki CLI
 * (scripts/wiki-core/lib/embeddings.mjs). No server, no API key: the model is
 * downloaded once from Hugging Face into the model cache and loaded from disk after.
 */
export const LOCAL_TRANSFORMERS_PROVIDER = 'transformers';
export const DEFAULT_LOCAL_TRANSFORMERS_MODEL = 'hotchpotch/bekko-embedding-v1-a25m';
/** Native width of the default model; it truncates cleanly to 256 / 128 / 64 (Matryoshka). */
export const DEFAULT_LOCAL_TRANSFORMERS_DIMENSIONS = 384;
export const MODEL_CACHE_ENV = 'MYTHENGINE_MODEL_CACHE_DIR';

const MAX_BATCH = 32;

/** One loaded pipeline per model; loading takes seconds and ~500 MB of memory. */
const pipelines = new Map();
/** Inference runs one batch at a time so parallel jobs never multiply ONNX memory. */
let queue = Promise.resolve();

export function resolveModelCacheDir(env = process.env) {
	const configured = env[MODEL_CACHE_ENV]?.trim();
	if (configured) return path.resolve(configured);
	const dataRoot = env.MTHERIOS_DATA_ROOT?.trim() || env.MYTHENGINE_DATA_ROOT?.trim();
	return path.resolve(dataRoot || path.join(process.cwd(), 'data'), 'models');
}

async function loadPipeline(model, cacheDir) {
	const key = `${cacheDir}\u0000${model}`;
	let loading = pipelines.get(key);
	if (!loading) {
		loading = (async () => {
			const transformers = await import('@huggingface/transformers');
			transformers.env.cacheDir = cacheDir;
			transformers.env.allowLocalModels = true;
			transformers.env.allowRemoteModels = true;
			return transformers.pipeline('feature-extraction', model, { dtype: 'fp32' });
		})();
		pipelines.set(key, loading);
		loading.catch(() => pipelines.delete(key));
	}
	return loading;
}

function truncateVector(vector, dimensions) {
	if (vector.length === dimensions) return vector;
	if (vector.length < dimensions) {
		throw new Error(`Local embedding model produced ${vector.length} dimensions, fewer than the configured ${dimensions}.`);
	}
	const head = vector.slice(0, dimensions);
	const norm = Math.sqrt(head.reduce((sum, value) => sum + value * value, 0)) || 1;
	return head.map((value) => value / norm);
}

/**
 * Embeds texts with mean pooling and L2 normalization (the model card's recipe); a
 * configured width below the model's native width keeps the leading dimensions.
 */
export async function embedWithLocalTransformers(texts, options = {}) {
	if (!Array.isArray(texts) || texts.length === 0) return [];
	const model = options.model?.trim() || DEFAULT_LOCAL_TRANSFORMERS_MODEL;
	const dimensions = Math.max(1, Math.trunc(Number(options.dimensions) || DEFAULT_LOCAL_TRANSFORMERS_DIMENSIONS));
	const cacheDir = options.cacheDir ?? resolveModelCacheDir();
	const signal = options.signal;
	signal?.throwIfAborted();
	const extractor = await loadPipeline(model, cacheDir);
	const run = queue.then(async () => {
		const vectors = [];
		for (let index = 0; index < texts.length; index += MAX_BATCH) {
			signal?.throwIfAborted();
			const batch = texts.slice(index, index + MAX_BATCH).map((text) => (typeof text === 'string' && text.trim() ? text : ' '));
			const output = await extractor(batch, { pooling: 'mean', normalize: true });
			const rows = output.tolist();
			if (rows.length !== batch.length) throw new Error(`Local embedding returned ${rows.length} vectors for ${batch.length} inputs.`);
			for (const row of rows) vectors.push(truncateVector(Array.from(row, (value) => Number(value)), dimensions));
		}
		return vectors;
	});
	queue = run.catch(() => {});
	return run;
}

export function isLocalTransformersProvider(provider) {
	return provider === LOCAL_TRANSFORMERS_PROVIDER;
}
