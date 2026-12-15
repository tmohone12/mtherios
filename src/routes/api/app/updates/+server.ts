import { json, type RequestHandler } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { repositoryStatus } from '$lib/server/app/repositoryUpdate';

export const GET: RequestHandler = async ({ url }) => json(
	await repositoryStatus(env, url.searchParams.get('refresh') === '1'),
	{ headers: { 'Cache-Control': 'private, no-store' } },
);
