import { json, type RequestHandler } from '@sveltejs/kit';
import { executeLegacyEngineCommand } from '$lib/server/engine/routeCompatibility';
import { apiError, positiveInteger } from '$lib/server/memory/http';

export const GET: RequestHandler = async ({ params, url }) => {
	try {
		if (!params.id) return json({ error: 'Missing story id.' }, { status: 400 });
		const type = url.searchParams.get('type') ?? 'entities';
		return json(await executeLegacyEngineCommand({
			storyId: params.id,
			command: 'world.records',
			args: {
				type,
				q: url.searchParams.get('q') ?? '',
				cursor: url.searchParams.get('cursor'),
				limit: positiveInteger(url.searchParams.get('limit'), 50),
			},
		}));
	} catch (error) {
		return apiError(error);
	}
};
