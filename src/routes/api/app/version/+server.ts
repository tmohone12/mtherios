import { json, type RequestHandler } from '@sveltejs/kit';
import { version } from '$app/environment';

/**
 * The build this server is running. The browser compares it with the build it was built from
 * (PwaLifecycle.svelte) to learn about an update even when the service worker could not.
 * It lives under /api so the service worker never answers it from a cache.
 */
export const GET: RequestHandler = async () => json({ version }, { headers: { 'Cache-Control': 'no-store' } });
