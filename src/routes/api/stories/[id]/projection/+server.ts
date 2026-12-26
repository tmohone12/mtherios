import { json, type RequestHandler } from '@sveltejs/kit';
import { executeLegacyEngineCommand } from '$lib/server/engine/routeCompatibility';
import { apiError, positiveInteger } from '$lib/server/memory/http';

export const GET: RequestHandler = async ({ params, url }) => {
	try {
		if (!params.id) return json({ error: 'Missing story id.' }, { status: 400 });
		return json(await executeLegacyEngineCommand({
			storyId: params.id,
			command: 'campaign.status',
			args: {
				entryLimit: positiveInteger(url.searchParams.get('limit'), 80),
			},
		}));
	} catch (error) {
		return apiError(error);
	}
};
