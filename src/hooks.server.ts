import type { Handle, ServerInit } from '@sveltejs/kit';
import { compressResponse } from '$lib/server/http/compression';
import { catchUpQueuedJobs } from '$lib/server/jobs/turnJobs';

/** API JSON is compressed for the client (http/compression.ts); event streams and small bodies pass through. */
export const handle: Handle = async ({ event, resolve }) => compressResponse(event.request, await resolve(event));

/**
 * Runs once when the server process starts. Queued jobs run in this process as soon as they are
 * queued (jobs/turnJobs.ts); work queued before a restart has no enqueue to kick it, so the start
 * does that once. It never blocks or fails startup: the lanes run detached and errors are logged.
 */
export const init: ServerInit = async () => {
	void catchUpQueuedJobs();
};
