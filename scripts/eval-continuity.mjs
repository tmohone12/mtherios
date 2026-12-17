#!/usr/bin/env node
// This comparison never loads application config, user data or a remote model.
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const { values } = parseArgs({ options: {
	'local-model': { type: 'string' }, 'output-tokens': { type: 'string', default: '2048' },
	port: { type: 'string', default: '11434' }, scenario: { type: 'string' }, mode: { type: 'string' },
} });
const model = values['local-model'];
const hash = text => createHash('sha256').update(text).digest('hex');
const port = Number(values.port);
const outputTokens = Number(values['output-tokens']);
assert(Number.isInteger(outputTokens) && outputTokens >= 64 && outputTokens <= 4096, 'Set --output-tokens to 64–4096');
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid local port');
// A long CPU prefill can legitimately exceed the five-minute fetch header timeout.
function local(path, body) {
	return new Promise((resolve, reject) => {
		const call = request({ hostname: '127.0.0.1', port, path: '/api/' + path,
			method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
			signal: AbortSignal.timeout(120 * 60_000),
		}, response => {
			let data = '';
			response.setEncoding('utf8');
			response.on('data', chunk => { data += chunk; });
			response.on('error', reject);
			response.on('end', () => {
				if (response.statusCode !== 200) return reject(new Error(`Ollama ${response.statusCode}: ${data.slice(0, 350)}`));
				try { resolve(JSON.parse(data)); } catch (error) { reject(error); }
			});
		});
		call.on('error', reject);
		call.end(body ? JSON.stringify(body) : undefined);
	});
}
if (model) {
	assert(!/(?:cloud|:remote)/i.test(model) && (await local('tags')).models.some(entry => entry.name === model && entry.size > 0 && !entry.remote_host),
		'Specify an exact installed local Ollama model. This script never pulls a model.');
}
const vite = await createServer({ configFile: false, envFile: false, appType: 'custom',
	server: { middlewareMode: true, hmr: false, ws: false, watch: null }, resolve: { alias: { $lib: resolve('src/lib') } },
	plugins: [{ name: 'fixture-env', resolveId: id => id === '$env/dynamic/private' ? '\0fixture-env' : undefined,
		load: id => id === '\0fixture-env' ? 'export const env = {};' : undefined }],
});
try {
	const { capture, coast, classic, compact, continuityCases, council } = await vite.ssrLoadModule('/src/lib/server/evals/gmContinuity.ts');
	const { splitGmWorldUpdate, readGmWorldUpdateArgs, gmWorldUpdateQuoteProblems, checkCompactEvidence } = await vite.ssrLoadModule('/src/lib/server/turn/gmLed.ts');
	const { worldStateUpdateSchema } = await vite.ssrLoadModule('/src/lib/services/ai/tools/schemas.ts');
	const { dueEventFeedbackSchema } = await vite.ssrLoadModule('/src/lib/server/events/dueEventFeedback.ts');
	const cases = continuityCases().filter(test => !values.scenario || values.scenario.split(',').includes(test.name));
	assert(cases.length, 'Unknown scenario');
	const modes = Object.entries({ classic, compact }).filter(([mode]) => !values.mode || values.mode === mode);
	assert(modes.length, 'Unknown mode');
	const options = { temperature: 0, seed: 42, num_predict: outputTokens, num_ctx: 40960 };
	for (const [mode, settings] of modes) {
		const { breakdown, text } = await capture(coast(), settings);
		console.log(JSON.stringify({ scenario: 'long-campaign', mode, breakdown, requestSha256: hash(text) }));
		const scene = council();
		const crowded = await capture(scene.ctx, { ...settings, ...scene.options }, scene.query);
		console.log(JSON.stringify({ scenario: 'crowded-council', mode, breakdown: crowded.breakdown, requestSha256: hash(crowded.text) }));
	}
	for (const test of cases) for (const [mode, settings] of modes) {
		const { text, breakdown } = await capture(test.ctx, settings, test.query);
		const { messages, tools } = JSON.parse(text);
		const result = { scenario: test.name, mode, breakdown, requestSha256: hash(text) };
		if (model) {
			console.error(`${test.name} ${mode} via local Ollama`);
			const reply = await local('chat', { model, stream: false, messages, tools, options, keep_alive: '5m' });
			const content = reply.message.content;
			const block = splitGmWorldUpdate(content);
			const match = term => new RegExp(term, 'i').test(block.narration);
			const updateProblems = [];
			try {
				if (block.status !== 'declared' || !block.body) updateProblems.push('Block ' + block.status);
				else {
					const raw = JSON.parse(block.body);
					if (!raw || typeof raw !== 'object' || Array.isArray(raw)) updateProblems.push('Expected a JSON object');
					const args = readGmWorldUpdateArgs(raw);
					updateProblems.push(...args.ignored.map(key => 'Unknown update key ' + key));
					for (const feedback of args.dueEventFeedback) dueEventFeedbackSchema.parse(feedback);
					const parsed = worldStateUpdateSchema.parse(args.update);
					updateProblems.push(...gmWorldUpdateQuoteProblems(parsed, block.narration));
					if (mode === 'compact') updateProblems.push(...checkCompactEvidence(parsed, block.narration).warnings);
				}
			} catch (error) {
				updateProblems.push(...(error.issues?.map(issue => issue.path.join('.') + ' ' + issue.code) ?? ['Invalid JSON']));
			}
			Object.assign(result, { model, options, digest: (await local('tags')).models.find(item => item.name === model)?.digest,
				input: reply.prompt_eval_count, output: reply.eval_count, seconds: reply.total_duration / 1e9, done: reply.done_reason,
				prefillSeconds: reply.prompt_eval_duration / 1e9, decodeSeconds: reply.eval_duration / 1e9,
				missing: test.present.filter(term => !match(term)), unexpected: test.absent.filter(match),
				validUpdate: !updateProblems.length, updateProblems,
				content, toolCalls: reply.message.tool_calls ?? [] });
			assert(reply.prompt_eval_count < options.num_ctx - options.num_predict, 'Context may have been truncated');
		}
		console.log(JSON.stringify(result));
	}
} finally {
	await vite.close();
}
