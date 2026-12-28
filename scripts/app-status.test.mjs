import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Run the actual CLI offline with an explicit status fixture.
function report(status) {
	const source = `globalThis.fetch = async () => Response.json(${JSON.stringify(status)});
		await import('./scripts/app-status.mjs');`;
	return execFileSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
}

test('disabled local AI is not an outage; enabled Ollama failures remain visible', () => {
	const config = { localKevEnabled: false, localEmbeddingsEnabled: false };
	const services = { ollama: { ok: false, error: 'fetch failed' } };
	assert.match(report({ config, services }), /ollama:\s+disabled/);
	assert.match(report({ config: { ...config, localKevEnabled: true }, services }), /ollama:\s+down/);
});

test('job stats failure is not a healthy empty queue', () => {
	const output = report({ jobs: { error: 'connection lost' } });
	assert.match(output, /backlog:\s+unavailable/);
	assert.doesNotMatch(output, /failed=0/);
});
