import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeEngineCommand } from '$lib/server/engine/command';
import { subscribeEngineEvents } from '$lib/server/engine/events';
import { POST } from './+server';

const pinned = 'http://127.0.0.1:5174';
const local = 'http://localhost:5174';
const remote = 'https://story.pc-test.ts.net';
const browser = { origin: pinned, host: '127.0.0.1:5174', 'sec-fetch-site': 'same-origin' };
const forwarded = { origin: remote, host: 'story.pc-test.ts.net', 'sec-fetch-site': 'same-origin', 'x-forwarded-proto': 'https' };

function send(headers: Record<string, string>, command = 'lore.heritage.get', peer = '127.0.0.1', configured = pinned) {
	const url = new URL('/api/engine/command', configured);
	return POST({
		url,
		getClientAddress: () => peer,
		request: new Request(url, {
			method: 'POST', headers: { 'content-type': 'application/json', ...headers },
			body: JSON.stringify({ command, args: {}, storyId: 'disposable' }),
		}),
	} as Parameters<typeof POST>[0]);
}

describe('Lore author gateway', () => {
	beforeEach(() => vi.stubEnv('MYTHENGINE_SCENE_EVIDENCE', '0'));
	afterEach(() => vi.unstubAllEnvs());

	it.each(['religion', 'relationships', 'personal'])('keeps %s reads and writes behind the same author boundary', async section => {
		const get = 'lore.' + section + '.get';
		const save = 'lore.' + section + '.save';
		const published: unknown[] = [];
		const unsubscribe = subscribeEngineEvents(null, event => published.push(event));
		try {
			for (const headers of [browser, forwarded]) {
				const response = await send(headers, get);
				expect(response.headers.get('cache-control')).toBe('private, no-store');
				expect(await response.json()).toMatchObject({ status: 'succeeded', result: { enabled: false, revision: 0 } });
				expect(await (await send(headers, save)).json()).toMatchObject({ status: 'failed', error: 'Scene evidence is disabled.' });
				expect((await send({...headers, 'sec-fetch-site':'cross-site'}, get)).status).toBe(403);
			}
			for (const command of [get, save, 'lore.' + section + '.inspect']) {
				expect(await executeEngineCommand({ storyId: 'disposable', command,
					args: { loreEditorAuthor: true, localDeliveryAuthor: true } }))
					.toMatchObject({status: 'failed', error: 'Lore author required.'});
			}
			expect(published).toEqual([]);
		} finally { unsubscribe(); }
	});

	it.each([
		[browser, '127.0.0.1', pinned],
		[{ ...browser, origin: local, host: 'localhost:5174' }, '::1', pinned],
		[forwarded, '::ffff:127.0.0.1', pinned],
		[forwarded, '192.0.2.20', remote],
		[{}, '127.0.0.1', pinned],
	] as const)('returns the disabled state privately for a matching author request %#', async (headers, peer, configured) => {
		const response = await send(headers, 'lore.heritage.get', peer, configured);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		expect(await response.json()).toMatchObject({ status: 'succeeded', result: {
			enabled: false, characters: [], definitions: [], presets: [],
		} });
	});

	it.each([
		[{ ...browser, origin: 'https://other.example' }, '127.0.0.1'],
		[{ ...browser, 'content-type': 'text/plain' }, '127.0.0.1'],
		[{ ...browser, 'sec-fetch-site': 'cross-site' }, '127.0.0.1'],
		[{ ...browser, origin: local }, '127.0.0.1'],
		[{ ...browser, origin: 'http://localhost:9000', host: 'localhost:9000' }, '127.0.0.1'],
		[{ ...forwarded, host: 'other.pc-test.ts.net' }, '127.0.0.1'],
		[{ ...forwarded, 'x-forwarded-proto': 'http' }, '127.0.0.1'],
		[{ ...forwarded, origin: 'https://other.example', host: 'other.example' }, '127.0.0.1'],
		[forwarded, '192.0.2.20'],
		[{ 'x-forwarded-host': 'localhost:5174' }, '127.0.0.1'],
		[{}, '192.0.2.20'],
	] as const)('refuses mismatched and unauthored requests before dispatch %#', async (headers, peer) => {
		expect((await send(headers, 'lore.heritage.save', peer)).status).toBe(403);
	});

	it('keeps raw scene commands private and blocks model calls, disabled writes and metadata broadcasts', async () => {
		const events: unknown[] = [];
		const unsubscribe = subscribeEngineEvents(null, event => events.push(event));
		try {
			for (const headers of [browser, forwarded]) {
				const raw = await send(headers, 'scene.library.save');
				expect(await raw.json()).toMatchObject({ status: 'failed', error: 'Local author required.' });
				const mutation = await send(headers, 'lore.heritage.save');
				expect(await mutation.json()).toMatchObject({ status: 'failed', error: 'Scene evidence is disabled.' });
			}
			const denied = await executeEngineCommand({ storyId: 'disposable', command: 'lore.heritage.get',
				args: { loreEditorAuthor: true, localDeliveryAuthor: true } });
			expect(denied).toMatchObject({ status: 'failed', error: 'Lore author required.' });
			expect(events).toEqual([]);
		} finally {
			unsubscribe();
		}
	});
});
