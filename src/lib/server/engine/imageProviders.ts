import { createHash } from 'node:crypto';
import { imageApis, supportsImageModel, type ApiProvider } from '$lib/contracts/dreamina';
import { resolveApiKeyRef } from './llmEnvironment';
import { imageMediaType } from './imageAssets';
import { DreaminaError } from './dreaminaCli';

const endpoints = {
	openai: 'https://api.openai.com/v1/images/generations',
	openrouter: 'https://openrouter.ai/api/v1/images',
};
const keyFor = (provider: ApiProvider) => resolveApiKeyRef('env:' + imageApis[provider].key).trim();
export function imageKeys() {
	return { openai: !!keyFor('openai'), openrouter: !!keyFor('openrouter') };
}

export function imageAccount(provider: ApiProvider) {
	const key = keyFor(provider);
	if (!key) throw new DreaminaError(`Set ${imageApis[provider].key} on the server first. See Image generation in Settings.`);
	// Existing Dreamina digests are bare hex. Namespace API accounts even if keys coincide.
	const digest = provider + ':' + createHash('sha256').update(key).digest('hex');
	return { provider, digest, key };
}
export type ImageAccount = ReturnType<typeof imageAccount>;

// A 10 MB asset expands to ~13.4 MB in base64. Bound decompressed bytes, not just Content-Length.
async function readImage(response: Response) {
	const limit = 14_000_000;
	const reader = response.body?.getReader();
	if (!reader) throw new Error();
	try {
		if (!response.ok || Number(response.headers.get('content-length')) > limit) throw new Error();
		const chunks = [];
		let total = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new Error();
			chunks.push(value);
		}
		const { data } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		if (!Array.isArray(data) || data.length !== 1 || typeof data[0]?.b64_json !== 'string') throw new Error();
		const bytes = Buffer.from(data[0].b64_json, 'base64');
		if (bytes.toString('base64') !== data[0].b64_json) throw new Error();
		return bytes;
	} finally { void reader.cancel().catch(() => {}); }
}

/** Only the winner of the durable submission claim may call this. Never follow output URLs. */
export async function generateImage({ provider, key }: ImageAccount, model: string, prompt: string, portrait: boolean) {
	if (!supportsImageModel(provider, model)) throw new DreaminaError('Unsupported image model for this provider.');
	const config = imageApis[provider];
	const size = portrait ? config.portrait : config.landscape;
	const format = provider === 'openai' ? { size } : { aspect_ratio: size, response_format: 'b64_json' };
	try {
		// Load the decoder before spending, but don't require it for Dreamina or history.
		const { default: sharp } = await import('sharp');
		const response = await fetch(endpoints[provider], {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
			headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ model, prompt, n: 1, ...format }),
		});
		const bytes = await readImage(response);
		const type = imageMediaType(bytes);
		// Decoders can tolerate missing end markers (notably PNG IEND). Require a
		// complete container as well as a bounded, strict decode of the pixels.
		if (type === 'image/png' && !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) throw new Error();
		if (type === 'image/jpeg' && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw new Error();
		if (type === 'image/webp' && bytes.readUInt32LE(4) !== bytes.length - 8) throw new Error();
		const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 8_000_000 });
		if (((await image.metadata()).pages ?? 1) > 1) throw new Error();
		await image.timeout({ seconds: 10 }).raw().toBuffer();
		return bytes;
	} catch {
		throw new DreaminaError(`${config.name} returned no usable image. Check the server key, model access and provider billing before starting another request. You may have been charged.`);
	}
}
