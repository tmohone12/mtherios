import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Keep compact transcript and lore pages eligible even when the summary fits under 16 KiB. */
export const COMPRESSION_MIN_BYTES = 8 * 1024;

/**
 * Text bodies worth compressing. Event streams are excluded: they are long-lived and must reach the
 * browser as each event is written, which a buffered compressor would hold back.
 */
const COMPRESSIBLE = /^(?:application\/(?:json|javascript|xml|[\w.+-]+\+json)|text\/(?!event-stream)[\w.+-]+|image\/svg\+xml)\b/i;

export type ResponseEncoding = 'br' | 'gzip';

/** Brotli when the client takes it (much smaller on JSON that carries base64 images), else gzip, else none. */
export function chooseEncoding(acceptEncoding: string | null | undefined): ResponseEncoding | null {
	const accepted = new Map<string, number>();
	for (const part of (acceptEncoding ?? '').split(',')) {
		const [name, ...params] = part.trim().toLowerCase().split(';');
		if (!name) continue;
		const q = params.map(param => param.trim()).find(param => param.startsWith('q='));
		accepted.set(name, q ? Number(q.slice(2)) || 0 : 1);
	}
	const allows = (name: string) => (accepted.get(name) ?? accepted.get('*') ?? 0) > 0;
	return allows('br') ? 'br' : allows('gzip') ? 'gzip' : null;
}

/** Whether a finished response may be compressed: compressible type, not already encoded, not a stream or range. */
export function isCompressible(request: Request, response: Response): boolean {
	if (request.method === 'HEAD' || !response.body || response.status === 204 || response.status === 206 || response.status === 304) return false;
	if (response.headers.has('content-encoding') || request.headers.has('range')) return false;
	if (/\bno-transform\b/i.test(response.headers.get('cache-control') ?? '')) return false;
	const length = Number(response.headers.get('content-length'));
	if (Number.isFinite(length) && length > 0 && length < COMPRESSION_MIN_BYTES) return false;
	return COMPRESSIBLE.test(response.headers.get('content-type') ?? '');
}

/**
 * Compresses a buffered text response for the client. Story loads send megabytes of JSON, and the
 * player reaches the app over Tailscale, which passes responses through uncompressed. Runs on the
 * zlib thread pool, so a large body does not block the event loop.
 */
export async function compressResponse(request: Request, response: Response): Promise<Response> {
	const encoding = chooseEncoding(request.headers.get('accept-encoding'));
	if (!encoding || !isCompressible(request, response)) return response;
	const body = Buffer.from(await response.arrayBuffer());
	const headers = new Headers(response.headers);
	headers.append('vary', 'Accept-Encoding');
	if (body.byteLength < COMPRESSION_MIN_BYTES) {
		headers.set('content-length', String(body.byteLength));
		return new Response(body, { status: response.status, statusText: response.statusText, headers });
	}
	const compressed = encoding === 'br'
		? await brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength } })
		: await gzipAsync(body, { level: 4 });
	headers.set('content-encoding', encoding);
	headers.set('content-length', String(compressed.byteLength));
	return new Response(compressed, { status: response.status, statusText: response.statusText, headers });
}
