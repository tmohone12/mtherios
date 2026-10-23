import { dev } from '$app/environment';
import { error } from '@sveltejs/kit';

/** Dev-only harness for the shared ui/ components; production builds answer 404. */
export function load() {
	if (!dev) error(404, 'Not found');
}
