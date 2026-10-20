// @ts-nocheck
import { parentPort } from 'node:worker_threads';
import { embedInline } from './localTransformersEmbedding.mjs';

/**
 * Worker-thread side of the in-process embedding provider: the app's main thread posts
 * {id, texts, model, dimensions, cacheDir, priority} and gets {id, vectors} or {id, error} back, so
 * tokenization and tensor work never block request handling.
 *
 * Interactive requests (a turn's query, a search) go before background batches (reindexing), and
 * background batches run in small slices, so a query waits for at most one slice, not a whole batch.
 */
if (!parentPort) throw new Error('localTransformersEmbeddingWorker must run as a worker thread.');

const BACKGROUND_SLICE = 8;
const interactive = [];
const background = [];
let running = false;

function next() {
	if (running) return;
	const job = interactive.shift() ?? background.shift();
	if (!job) return;
	running = true;
	void (async () => {
		try {
			if (job.priority === 'interactive') {
				job.vectors.push(...await embedInline(job.texts, job.options));
				job.offset = job.texts.length;
			} else {
				const slice = job.texts.slice(job.offset, job.offset + BACKGROUND_SLICE);
				job.vectors.push(...await embedInline(slice, job.options));
				job.offset += slice.length;
			}
			if (job.offset >= job.texts.length) parentPort.postMessage({ id: job.id, vectors: job.vectors });
			else background.unshift(job); // continue this batch after any interactive request that arrived meanwhile
		} catch (error) {
			parentPort.postMessage({ id: job.id, error: error instanceof Error ? error.message : String(error) });
		} finally {
			running = false;
			next();
		}
	})();
}

parentPort.on('message', (message) => {
	const { id, texts, model, dimensions, cacheDir, priority } = message ?? {};
	const job = { id, texts: Array.isArray(texts) ? texts : [], options: { model, dimensions, cacheDir }, priority: priority === 'interactive' ? 'interactive' : 'background', offset: 0, vectors: [] };
	if (job.texts.length === 0) { parentPort.postMessage({ id, vectors: [] }); return; }
	(job.priority === 'interactive' ? interactive : background).push(job);
	next();
});
