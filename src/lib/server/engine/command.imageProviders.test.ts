import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { executeEngineCommand } from './command';
import { ArtDraft } from '$lib/components/story/artDraft.svelte';
import { illustrationHistory, requestIllustration } from '$lib/services/dreamina';
import { DreaminaError, personalSpace } from './dreaminaCli';

// Exercise real SQL claims and history without a running game or provider.
const mocks = vi.hoisted(() => ({ db: vi.fn(), key: vi.fn(), save: vi.fn(), patch: vi.fn(), fetch: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.db }));
vi.mock('./dreaminaCli', async original => ({ ...await original<object>(), personalSpace: vi.fn() }));
vi.mock('./llmEnvironment', async original => ({ ...await original<object>(), resolveApiKeyRef: mocks.key }));
vi.mock('./imageAssets', async original => ({ ...await original<object>(), storeImageAsset: mocks.save, findImageAssetForJob: async () => null }));
vi.mock('./worldRecords', async original => ({ ...await original<object>(), patchWorldRecord: mocks.patch }));
vi.mock('$lib/server/memory/retrieval', async original => ({ ...await original<object>(), playerTranscriptCondition: () => 1 }));
const id = '9c2ae2d0-455f-4e17-ae9f-2a7f6edc61ff';
const prompt = 'A harbor at sunrise';
const draft = { id, provider: 'openai', entryId: 'entry', prompt };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let db: DatabaseSync;
let version: number;
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal('fetch', mocks.fetch);
	mocks.key.mockReturnValue('fixture-key');
	mocks.fetch.mockImplementation(async () => Response.json({ data: [{ b64_json: png }] }));
	mocks.save.mockResolvedValue({ id: 'asset_1' });
	version = 2;
	db = new DatabaseSync(':memory:');
	db.exec(`create table stories(id, shelf_id); insert into stories values('game','library');
		create table story_entries(id,story_id,type); insert into story_entries values('entry','game','narration');
		create table entities(id,story_id,visibility); insert into entities values('hero','game','public');
		create table dreamina_scenes(id primary key,story_id,entry_id,entity_id,target_kind,target_version,account_hash,prompt,model,
		canvas_id,canvas_url,node_id,quote_version,credit_limit,state,asset_id,message,created_at default current_timestamp,updated_at default current_timestamp)`);
	db.function('now', () => new Date().toISOString());
	const dialect = new PgDialect();
	mocks.db.mockReturnValue({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ version, state: {} }] }) }) }),
		execute: async (query: SQL) => {
			const { sql, params } = dialect.sqlToQuery(query);
			return db.prepare(sql.replace(/\$\d+/g, '?')).all(...params as (string | number | null)[]);
		},
	});
});
afterEach(() => { db.close(); vi.unstubAllGlobals(); });
function command(action: string, args: Record<string, unknown>, storyId = 'game') {
	return executeEngineCommand({ storyId, command: 'image.dreamina.' + action, clientCommandId: crypto.randomUUID(), args },
		{ listStories: async () => [{ id: 'game' }, { id: 'other' }] });
}
async function review(args: Record<string, unknown> = draft) {
	const response = await command('quote', args);
	expect(response, response.error ?? '').toMatchObject({ status: 'succeeded', result: { state: 'quoted', provider: args.provider, prompt, review: expect.any(String) } });
	expect(JSON.stringify(response.result)).not.toMatch(/fixture-key|creditLimit|account_hash/);
	expect(mocks.fetch).not.toHaveBeenCalled();
	return { id: args.id, provider: args.provider, review: (response.result as { review: string }).review };
}
it('keeps interrupted edits off the saved quote and sends only the last approved model and text', async () => {
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		if (url !== '/api/engine/command') return mocks.fetch(url, init);
		return Response.json(await executeEngineCommand(JSON.parse(String(init.body)), { listStories: async () => [{ id: 'game' }] }));
	});
	const target = { entryId: 'entry' };
	const history = async () => (await illustrationHistory('game', ['entry']))[0];
	const quote = await requestIllustration('game', 'quote', draft);
	const original = new ArtDraft('game', target);
	original.history(quote);
	await original.prefill();
	original.edit('Tentative change');
	original.close(true);
	const other = new ArtDraft('game', { entryId: 'other' });
	other.edit('Another target');
	other.close();
	const resumed = new ArtDraft('game', target);
	resumed.history(await history());
	expect(resumed.prompt).toBe(prompt);
	await resumed.prefill();
	expect(resumed.prompt).toBe('Tentative change');
	resumed.close();
	const fresh = new ArtDraft('game', target);
	fresh.history(await history());
	await fresh.prefill();
	expect(fresh.prompt).toBe(prompt);
	const model = 'gpt-image-1.5';
	fresh.edit('Harbor at dusk, reflected in glass');
	const last = await requestIllustration('game', 'quote', { ...draft, id: crypto.randomUUID(), model, prompt: fresh.prompt });
	const approval = { id: last.id, provider: last.provider, review: last.review };
	await expect(requestIllustration('game', 'generate', { ...approval, review: quote.review })).rejects.toThrow();
	expect(mocks.fetch).not.toHaveBeenCalled();
	await requestIllustration('game', 'generate', approval);
	await vi.waitFor(async () => expect((await requestIllustration('game', 'check', { id: last.id })).state).toBe('complete'));
	expect(mocks.fetch).toHaveBeenCalledOnce();
	expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({ model, prompt: fresh.prompt, n: 1 });
});
it('reports key presence only, from the fixed server refs', async () => {
	mocks.key.mockImplementation((ref: string) => ref === 'env:OPENAI_API_KEY' ? 'fixture-key' : '');
	const response = await executeEngineCommand({ storyId: '__app__', command: 'settings.images.status', clientCommandId: crypto.randomUUID(), args: {} });
	expect(response.result).toEqual({ openai: true, openrouter: false });
	expect(mocks.key).toHaveBeenCalledWith('env:OPENROUTER_API_KEY');
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it.each(['scene', 'portrait', 'location'])('keeps an interrupted Dreamina %s separate from a fresh API approval after reload', async kind => {
	const passage = kind === 'scene';
	const target = passage ? { entryId: 'entry' } : { kind, entityId: 'hero' };
	const history = passage ? { entryIds: ['entry'] } : target;
	const previous = crypto.randomUUID();
	db.prepare(`insert into dreamina_scenes(id,story_id,entry_id,entity_id,target_kind,account_hash,model,state,created_at)
		values(?,'game',?,?,?,'legacy','seedream_5.0_flash','running','2020-01-01')`).run(previous, passage ? 'entry' : null, passage ? null : 'hero', kind);
	const message = passage ? 'Dreamina CLI unavailable' : 'Reconnect your Dreamina account';
	vi.mocked(personalSpace).mockRejectedValueOnce(new DreaminaError(message));
	await command('resume', { id: previous });
	await vi.waitFor(async () => expect(await command('history', history)).toMatchObject({ result: { pictures: [
		{ id: previous, provider: 'dreamina', state: 'running', message },
	] } }));
	const approval = await review({ id, prompt, provider: 'openai', ...target });
	expect(await command('history', history)).toMatchObject({ result: { pictures: [{ id, state: 'quoted', provider: 'openai' }] } });
	expect((await command('generate', { ...approval, id: previous })).status).toBe('failed');
	expect(mocks.fetch).not.toHaveBeenCalled();
	await command('generate', approval);
	await vi.waitFor(async () => expect(await command('check', { id })).toMatchObject({ result: { state: 'complete' } }));
	expect(await command('check', { id: previous })).toMatchObject({ result: { state: 'running', message } });
	expect(personalSpace).toHaveBeenCalledOnce();
	expect(mocks.fetch).toHaveBeenCalledOnce();
});
it('does not reset the recovery clock or resubmit after a server interruption', async () => {
	const approval = await review();
	db.exec("update dreamina_scenes set state='running', updated_at='2020-01-01'");
	await command('resume', { id });
	await vi.waitFor(async () => expect(await command('generate', approval)).toMatchObject({ result: { state: 'failed' } }));
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it('keeps a fresh interrupted claim read-only, including its original submission time', async () => {
	await review();
	const started = new Date(Date.now() - 60_000).toISOString();
	db.prepare("update dreamina_scenes set state='running', updated_at=?").run(started);
	await command('resume', { id });
	await vi.waitFor(() => expect(db.prepare('select updated_at,message from dreamina_scenes').get()).toEqual({ updated_at: started, message: expect.any(String) }));
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it.each([
	['openai', 'gpt-image-2'], ['openai', 'gpt-image-1.5'],
	['openrouter', 'google/gemini-3.1-flash-image'], ['openrouter', 'bytedance-seed/seedream-5-0-flash'],
	['openrouter', 'openai/gpt-image-2.5-flare'], ['openrouter', 'black-forest-labs/flux.2-max'],
])('persists and sends only the reviewed %s model %s', async (provider, model) => {
	const target = provider === 'openai' ? { entryId: 'entry' } : { kind: 'portrait', entityId: 'hero' };
	const history = provider === 'openai' ? { entryIds: ['entry'] } : target;
	const approval = await review({ ...target, provider, model, prompt, id });
	expect(await command('history', history)).toMatchObject({ result: { pictures: [{ ...approval, model, prompt }] } });
	expect((await command('quote', { ...target, provider, prompt, id })).status).toBe('failed');
	expect((await command('generate', { ...approval, model })).status).toBe('failed');
	expect(mocks.fetch).not.toHaveBeenCalled();
	await Promise.all([command('generate', approval), command('generate', approval)]);
	await vi.waitFor(async () => expect(await command('history', history)).toMatchObject({ result: { pictures: [{ provider, model, state: 'complete' }] } }));
	await command('resume', { id });
	expect(mocks.fetch).toHaveBeenCalledOnce();
	expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({ model, prompt, n: 1 });
	expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ provider, model }));
});
it('rejects invalid selections and drift even to another supported model', async () => {
	for (const selection of [{ model: 'gpt-4' }, { model: null }, { model: '' }, { model: 'black-forest-labs/flux.2-pro' },
		{ provider: 'other' }, { provider: 'dreamina', model: 'gpt-image-2' }, { provider: 'openrouter', model: 'gpt-image-2' }]) {
		expect((await command('quote', { ...draft, ...selection })).status).toBe('failed');
	}
	expect(personalSpace).not.toHaveBeenCalled();
	const approval = await review({ ...draft, model: 'gpt-image-2' });
	db.exec("update dreamina_scenes set model='gpt-image-1.5'");
	expect((await command('generate', approval)).status).toBe('failed');
	db.exec("update dreamina_scenes set model='gpt-4'");
	const { result } = await command('check', { id });
	expect((await command('generate', { ...approval, review: (result as { review: string }).review })).status).toBe('failed');
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it('does not accept a review after prompt or model drift', async () => {
	const approval = await review();
	db.exec("update dreamina_scenes set prompt='different prompt'");
	expect((await command('generate', approval)).status).toBe('failed');
	db.prepare("update dreamina_scenes set prompt=?,model='different-model'").run(prompt);
	expect((await command('generate', approval)).status).toBe('failed');
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it('binds approval to the reviewed account, request and provider; concurrent approvals submit once', async () => {
	const approval = await review();
	for (const args of [{ id, creditLimit: 0 }, { ...approval, provider: 'openrouter' }, { ...approval, review: '0'.repeat(64) }]) {
		expect((await command('generate', args)).status).toBe('failed');
	}
	expect((await command('generate', approval, 'other')).status).toBe('failed');
	mocks.key.mockReturnValue('changed');
	expect((await command('generate', approval)).status).toBe('failed');
	mocks.key.mockReturnValue('fixture-key');
	expect(mocks.fetch).not.toHaveBeenCalled();
	await Promise.all([command('generate', approval), command('generate', approval)]);
	await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
	expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', gameId: 'game', projectId: 'library', bytes: Buffer.from(png, 'base64') }));
	expect(await command('history', { entryIds: ['entry'] })).toMatchObject({ result: { pictures: [{ provider: 'openai', state: 'complete', asset: expect.any(String) }] } });
	await command('resume', { id });
	expect(mocks.fetch).toHaveBeenCalledOnce();
	const [url, options] = mocks.fetch.mock.calls[0];
	expect(url).toBe('https://api.openai.com/v1/images/generations');
	expect(options).toMatchObject({ redirect: 'error', method: 'POST', signal: expect.any(AbortSignal) });
	expect(JSON.parse(options.body)).toEqual({ model: 'gpt-image-2.5-flare', prompt, size: '1536x1024', n: 1 });
});
it.each(['portrait','location'])('routes %s to FLUX and attaches at the reviewed revision', async kind => {
	const approval = await review({ id, prompt, provider: 'openrouter', kind, entityId: 'hero' });
	await command('generate', approval);
	await vi.waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	const [url, options] = mocks.fetch.mock.calls[0];
	expect(url).toBe('https://openrouter.ai/api/v1/images');
	expect(JSON.parse(options.body)).toEqual({ model: 'black-forest-labs/flux.2-pro', prompt, n: 1, aspect_ratio: kind === 'portrait' ? '3:4' : '16:9', response_format: 'b64_json' });
	expect(mocks.patch.mock.calls[0][3]).toMatchObject({ expectedVersion: 2, updates: { state: { [kind === 'portrait' ? 'portrait' : 'picture']: expect.any(String) } } });
});
it('refuses a missing key and a stale target before spend', async () => {
	mocks.key.mockReturnValue('');
	expect((await command('quote', draft)).status).toBe('failed');
	mocks.key.mockReturnValue('fixture-key');
	const approval = await review({ id, prompt, provider: 'openai', kind: 'portrait', entityId: 'hero' });
	version++;
	expect(await command('generate', approval)).toMatchObject({ result: { state: 'failed' } });
	expect(mocks.fetch).not.toHaveBeenCalled();
});
it.each(['png', 'jpeg', 'webp'] as const)('rejects header-only and cut-off %s without replacing art or resubmitting', async format => {
	const bytes = await sharp(Buffer.from(png, 'base64')).toFormat(format).toBuffer();
	const header = bytes.subarray(0, { png: 8, jpeg: 3, webp: 12 }[format]);
	const hollow = Buffer.from(bytes).fill(0, header.length, bytes.length - 12);
	for (const body of [header, bytes.subarray(0, -1), hollow, bytes]) {
		mocks.fetch.mockClear();
		const requestId = crypto.randomUUID();
		const approval = await review({ id: requestId, prompt, provider: 'openrouter', kind: 'portrait', entityId: 'hero' });
		mocks.fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: body.toString('base64') }] }));
		await command('generate', approval);
		const state = body === bytes ? 'complete' : 'failed';
		await vi.waitFor(async () => expect(await command('check', { id: requestId })).toMatchObject({ result: { state } }));
		await command('resume', { id: requestId });
		await command('generate', approval);
		expect(mocks.fetch).toHaveBeenCalledOnce();
		expect(mocks.save).toHaveBeenCalledTimes(body === bytes ? 1 : 0);
		expect(mocks.patch).toHaveBeenCalledTimes(body === bytes ? 1 : 0);
	}
});
it.each(['timeout','url','invalid','oversize'])('does not leak or retry after %s', async failure => {
	const approval = await review();
	mocks.fetch.mockImplementationOnce(async () => {
		if (failure === 'timeout') throw new Error('fixture-key');
		if (failure === 'oversize') return Response.json({ data: [{ b64_json: png }] }, { headers: { 'content-length': '25000000' } });
		return Response.json({ data: [failure === 'url' ? { url: 'https://example.invalid' } : { b64_json: 'bm90YW5pbWFnZQ==' }] });
	});
	await command('generate', approval);
	await vi.waitFor(async () => expect(await command('check', { id })).toMatchObject({ result: { state: 'failed' } }));
	for (const action of ['resume','generate']) {
		const response = await command(action, action === 'generate' ? approval : { id });
		expect(JSON.stringify(response)).not.toContain('fixture-key');
	}
	expect(mocks.fetch).toHaveBeenCalledOnce();
	expect(mocks.save).not.toHaveBeenCalled();
});
