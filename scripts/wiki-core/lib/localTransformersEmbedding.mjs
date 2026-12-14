// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

/**
 * In-process text embeddings through Transformers.js (ONNX Runtime), shared by the
 * memory embedding path (src/lib/server/memory/embeddings.ts) and the wiki CLI
 * (scripts/wiki-core/lib/embeddings.mjs). No server, no API key: the model is
 * downloaded once from Hugging Face into the model cache and loaded from disk after.
 *
 * Tokenization and tensor work run in JavaScript and block whichever thread runs them, so the
 * app server embeds through a worker thread (`offThread: true`), while CLI children, which have
 * nothing else to do, embed inline.
 */
export const LOCAL_TRANSFORMERS_PROVIDER = 'transformers';
export const DEFAULT_LOCAL_TRANSFORMERS_MODEL = 'hotchpotch/bekko-embedding-v1-a25m';
/** Native width of the default model; it truncates cleanly to 256 / 128 / 64 (Matryoshka). */
export const DEFAULT_LOCAL_TRANSFORMERS_DIMENSIONS = 384;
export const MODEL_CACHE_ENV = 'MYTHENGINE_MODEL_CACHE_DIR';
/** ONNX intra-op threads per process; the app and its wiki-index children share the cores with request handling. */
export const EMBED_THREADS_ENV = 'MYTHENGINE_EMBED_THREADS';

const MAX_BATCH = 32;

/** One loaded pipeline per model; loading takes seconds and ~500 MB of memory. */
const pipelines = new Map();
/** Inline inference runs one batch at a time so parallel callers never multiply ONNX memory. */
let inlineQueue = Promise.resolve();

export function resolveModelCacheDir(env = process.env) {
	const configured = env[MODEL_CACHE_ENV]?.trim();
	if (configured) return path.resolve(configured);
	const dataRoot = env.MTHERIOS_DATA_ROOT?.trim() || env.MYTHENGINE_DATA_ROOT?.trim();
	return path.resolve(dataRoot || path.join(process.cwd(), 'data'), 'models');
}

export function resolveEmbedThreads(env = process.env) {
	const configured = Number.parseInt(env[EMBED_THREADS_ENV] ?? '', 10);
	if (Number.isFinite(configured) && configured > 0) return configured;
	// An eighth of the cores (one to four; two on a 16-thread machine): embedding is background work
	// next to request handling, other indexers and whatever else the machine runs, and a single
	// query still embeds in well under a second.
	return Math.max(1, Math.min(4, Math.floor(os.cpus().length / 8)));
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
			const threads = resolveEmbedThreads();
			return transformers.pipeline('feature-extraction', model, {
				dtype: 'fp32',
				session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
			});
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

function normalizeOptions(options = {}) {
	return {
		model: options.model?.trim() || DEFAULT_LOCAL_TRANSFORMERS_MODEL,
		dimensions: Math.max(1, Math.trunc(Number(options.dimensions) || DEFAULT_LOCAL_TRANSFORMERS_DIMENSIONS)),
		cacheDir: options.cacheDir ?? resolveModelCacheDir(),
	};
}

/**
 * Embeds on the calling thread with mean pooling and L2 normalization (the model card's recipe);
 * a configured width below the model's native width keeps the leading dimensions.
 */
export async function embedInline(texts, options = {}) {
	if (!Array.isArray(texts) || texts.length === 0) return [];
	const { model, dimensions, cacheDir } = normalizeOptions(options);
	const signal = options.signal;
	signal?.throwIfAborted();
	const extractor = await loadPipeline(model, cacheDir);
	const run = inlineQueue.then(async () => {
		const vectors = [];
		const requested = Number(options.batchSize ?? process.env.WIKI_EMBED_BATCH);
		const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, MAX_BATCH) : 8;
		for (let index = 0; index < texts.length; index += size) {
			signal?.throwIfAborted();
			const batch = texts.slice(index, index + size).map((text) => (typeof text === 'string' && text.trim() ? text : ' '));
			const output = await extractor(batch, { pooling: 'mean', normalize: true });
			try {
				const rows = output.tolist();
				if (rows.length !== batch.length) throw new Error(`Local embedding returned ${rows.length} vectors for ${batch.length} inputs.`);
				for (const row of rows) vectors.push(truncateVector(Array.from(row, Number), dimensions));
			} finally {
				output.dispose?.();
			}
		}
		return vectors;
	});
	inlineQueue = run.catch(() => {});
	return run;
}

// ── Worker thread (the app server) ──────────────────────────────────────────

let worker = null;
let nextRequestId = 1;
const pending = new Map();

function workerScriptPath() {
	// Next to this module when it runs from the scripts tree; the bundled server resolves it from the checkout.
	const candidates = [
		path.join(path.dirname(fileURLToPath(import.meta.url)), 'localTransformersEmbeddingWorker.mjs'),
		path.resolve(process.cwd(), 'scripts', 'wiki-core', 'lib', 'localTransformersEmbeddingWorker.mjs'),
	];
	const found = candidates.find((candidate) => fs.existsSync(candidate));
	if (!found) throw new Error('The local embedding worker script was not found; run from the MythEngine checkout.');
	return found;
}

/** Settles one request; the worker stops holding the process open once nothing is pending. */
function settle(id, outcome) {
	const request = pending.get(id);
	if (!request) return;
	pending.delete(id);
	if (pending.size === 0) worker?.unref();
	outcome(request);
}

function failPending(error) {
	for (const id of [...pending.keys()]) settle(id, (request) => request.reject(error));
}

function ensureWorker() {
	if (worker) return worker;
	const created = new Worker(workerScriptPath(), { env: { ...process.env } });
	created.unref();
	created.on('message', (message) => settle(message?.id, (request) => {
		if (message.error) request.reject(new Error(message.error));
		else request.resolve(message.vectors);
	}));
	created.on('error', (error) => {
		if (worker === created) worker = null;
		failPending(error instanceof Error ? error : new Error(String(error)));
	});
	created.on('exit', (code) => {
		if (worker === created) worker = null;
		failPending(new Error(`The local embedding worker exited with code ${code}.`));
	});
	worker = created;
	return created;
}

/** Short requests are interactive (a turn's query, a search); larger ones are background indexing. */
const INTERACTIVE_MAX_TEXTS = 4;

function embedOffThread(texts, options) {
	const { model, dimensions, cacheDir } = normalizeOptions(options);
	const priority = options.priority ?? (texts.length <= INTERACTIVE_MAX_TEXTS ? 'interactive' : 'background');
	const signal = options.signal;
	signal?.throwIfAborted();
	const target = ensureWorker();
	const id = nextRequestId++;
	return new Promise((resolve, reject) => {
		const onAbort = () => settle(id, (request) => request.reject(signal.reason ?? new Error('Embedding cancelled.')));
		signal?.addEventListener('abort', onAbort, { once: true });
		pending.set(id, {
			resolve: (vectors) => { signal?.removeEventListener('abort', onAbort); resolve(vectors); },
			reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
		});
		target.ref();
		target.postMessage({ id, texts, model, dimensions, cacheDir, priority });
	});
}

/**
 * Embeds texts; `offThread: true` runs the model in a worker thread (one request at a time there)
 * so the caller's event loop stays responsive, otherwise inline on this thread.
 */
export async function embedWithLocalTransformers(texts, options = {}) {
	if (!Array.isArray(texts) || texts.length === 0) return [];
	return options.offThread ? embedOffThread(texts, options) : embedInline(texts, options);
}

export function isLocalTransformersProvider(provider) {
	return provider === LOCAL_TRANSFORMERS_PROVIDER;
}
