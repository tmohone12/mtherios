import { json, type RequestHandler } from '@sveltejs/kit';
import { apiError } from '$lib/server/memory/http';
import {
	readStoryWikiBrowser,
	StoryWikiNotFoundError,
	StoryWikiRequestError,
} from '$lib/server/wiki/wikiBrowser';

const FORBIDDEN_PATH_PARAMS = ['vaultPath', 'path', 'collection', 'vault', 'root'];

/**
 * Read-only story-scoped wiki browser endpoint.
 * GET /api/wiki/browse?storyId=<id>[&page=<vault-relative-path>]
 *
 * The vault directory is always derived from storyId on the server. Path, vault and collection
 * parameters are refused rather than ignored so callers cannot probe arbitrary files.
 */
export const GET: RequestHandler = async ({ url, request, getClientAddress }) => {
	// A GM tab is not an authorization boundary. Restrict private vaults to the local operator.
	const headers = request.headers;
	if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(getClientAddress())
		|| !['127.0.0.1','localhost','[::1]'].includes(url.hostname)
		|| headers.has('forwarded') || headers.has('x-forwarded-for') || headers.has('x-forwarded-host')
		|| (headers.has('host') && headers.get('host') !== url.host)
		|| (headers.has('origin') && headers.get('origin') !== url.origin)
		|| (headers.has('sec-fetch-site') && headers.get('sec-fetch-site') !== 'same-origin')) {
		return json({ error: 'Private wiki requires local operator access.' }, { status: 403 });
	}
	try {
		for (const key of FORBIDDEN_PATH_PARAMS) {
			if (url.searchParams.has(key)) {
				return json({ error: 'This route reads only the selected story vault.' }, { status: 400 });
			}
		}
		const storyId = url.searchParams.get('storyId')?.trim() ?? '';
		if (!storyId) return json({ error: 'storyId is required.' }, { status: 400 });
		const page = url.searchParams.get('page')?.trim() || null;
		return json(await readStoryWikiBrowser(storyId, { page }), { headers: { 'Cache-Control': 'private, no-store' } });
	} catch (error) {
		if (error instanceof StoryWikiRequestError) return json({ error: error.message }, { status: 400 });
		if (error instanceof StoryWikiNotFoundError) return json({ error: error.message }, { status: 404 });
		return apiError(error);
	}
};
