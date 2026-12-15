import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { chooseEncoding, compressResponse, COMPRESSION_MIN_BYTES } from './compression';

const big = JSON.stringify({ entries: Array.from({ length: 2000 }, (_, index) => ({ id: `entry_${index}`, content: 'The tiger walks the walls of Volantis.' })) });
const request = (acceptEncoding: string | null, init: RequestInit = {}) =>
	new Request('http://app.test/api/engine/command', { method: 'POST', ...init, headers: { ...(acceptEncoding ? { 'accept-encoding': acceptEncoding } : {}), ...(init.headers ?? {}) } });
const json = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { 'content-type': 'application/json', ...headers } });

describe('response compression', () => {
	it('prefers brotli, falls back to gzip, and honours q=0', () => {
		expect(chooseEncoding('gzip, deflate, br, zstd')).toBe('br');
		expect(chooseEncoding('gzip, deflate')).toBe('gzip');
		expect(chooseEncoding('br;q=0, gzip')).toBe('gzip');
		expect(chooseEncoding('*')).toBe('br');
		expect(chooseEncoding('identity')).toBeNull();
		expect(chooseEncoding(null)).toBeNull();
	});

	it('compresses large JSON with brotli and the body decodes to the original', async () => {
		const response = await compressResponse(request('gzip, br'), json(big));
		expect(response.headers.get('content-encoding')).toBe('br');
		expect(response.headers.get('vary')).toContain('Accept-Encoding');
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(Number(response.headers.get('content-length'))).toBe(bytes.byteLength);
		expect(bytes.byteLength).toBeLessThan(big.length / 5);
		expect(brotliDecompressSync(bytes).toString('utf8')).toBe(big);
	});

	it('still compresses a compact transcript page under 16 KiB', async () => {
		const page = JSON.stringify({ entries: Array.from({ length: 60 }, (_, i) =>
			({ id: i, content: 'The lantern glows. '.repeat(10) })) });
		expect(page.length).toBeLessThan(16 * 1024);
		const response = await compressResponse(request('br'), json(page, { 'content-length': String(page.length) }));
		expect(response.headers.get('content-encoding')).toBe('br');
		expect(brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(page);
	});

	it('uses gzip when brotli is not accepted', async () => {
		const response = await compressResponse(request('gzip'), json(big));
		expect(response.headers.get('content-encoding')).toBe('gzip');
		expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8')).toBe(big);
	});

	it('leaves streams, small bodies, binary, encoded, ranged and HEAD responses alone', async () => {
		const stream = new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: x\n\n')); } }), { headers: { 'content-type': 'text/event-stream' } });
		expect(await compressResponse(request('br'), stream)).toBe(stream);
		const image = new Response(new Uint8Array(COMPRESSION_MIN_BYTES * 2), { headers: { 'content-type': 'image/png' } });
		expect(await compressResponse(request('br'), image)).toBe(image);
		const encoded = json(big, { 'content-encoding': 'gzip' });
		expect(await compressResponse(request('br'), encoded)).toBe(encoded);
		const ranged = json(big);
		expect(await compressResponse(request('br', { method: 'GET', headers: { range: 'bytes=0-10' } }), ranged)).toBe(ranged);
		const noTransform = json(big, { 'cache-control': 'no-transform' });
		expect(await compressResponse(request('br'), noTransform)).toBe(noTransform);
		const declaredSmall = json('{"ok":true}', { 'content-length': '11' });
		expect(await compressResponse(request('br'), declaredSmall)).toBe(declaredSmall);
		const plain = json(big);
		expect(await compressResponse(request(null), plain)).toBe(plain);

		const small = await compressResponse(request('br'), json('{"ok":true}'));
		expect(small.headers.get('content-encoding')).toBeNull();
		expect(await small.text()).toBe('{"ok":true}');
	});

	it('keeps the status and other headers', async () => {
		const response = await compressResponse(request('br'), new Response(big, { status: 409, headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'abc' } }));
		expect(response.status).toBe(409);
		expect(response.headers.get('x-request-id')).toBe('abc');
		expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
	});
});
