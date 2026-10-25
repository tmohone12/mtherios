import type { ServerInit } from '@sveltejs/kit';
import { catchUpQueuedJobs } from '$lib/server/jobs/turnJobs';

/**
 * Runs once when the server process starts. Queued jobs run in this process as soon as they are
 * queued (jobs/turnJobs.ts); work queued before a restart has no enqueue to kick it, so the start
 * does that once. It never blocks or fails startup: the lanes run detached and errors are logged.
 */
export const init: ServerInit = async () => {
	void catchUpQueuedJobs();
};
