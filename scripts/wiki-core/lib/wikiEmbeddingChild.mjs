// @ts-nocheck
import { fork } from 'node:child_process';
import { embedWithLocalTransformers, resolveModelCacheDir } from './localTransformersEmbedding.mjs';

/** Only trusted wiki scripts use this private channel. The server chooses the
 * model and cache; the child can never request a provider or file path. */
export function runLocalWikiChild(script, args, config, { env, signal, timeout, maxBuffer, background }) {
	signal?.throwIfAborted();
	const child = fork(script, args, { env: { ...env, MYTHENGINE_WIKI_PARENT_EMBED: '1' },
		execArgv: [], silent: true, signal, timeout, windowsHide: true });
	const result = new Promise((resolve, reject) => {
		let stdout = '', stderr = '', bytes = 0;
		const append = (chunk, error) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > maxBuffer) { child.kill(); reject(new Error('Wiki output exceeds maxBuffer')); return; }
			if (error) stderr += chunk; else stdout += chunk;
		};
		child.stdout.setEncoding('utf8').on('data', chunk => append(chunk, false));
		child.stderr.setEncoding('utf8').on('data', chunk => append(chunk, true));
		child.once('error', reject);
		child.once('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(new Error(`Wiki child exited: ${code}`), { stdout, stderr })));
		child.on('message', async ({ id, texts }) => {
			let reply;
			try {
				if (!Array.isArray(texts) || texts.length > 32 || texts.some(t => typeof t !== 'string')) throw new Error('Invalid embedding batch');
				const vectors = await embedWithLocalTransformers(texts, { model: config.model, dimensions: config.dimensions,
					cacheDir: resolveModelCacheDir(env), offThread: true, priority: background ? 'background' : 'interactive', signal });
				reply = { id, vectors };
			} catch (error) { reply = { id, error: String(error) }; }
			if (child.connected) child.send(reply, error => { if (error) { child.kill(); reject(error); } });
		});
	});
	return Object.assign(result, { child });
}
