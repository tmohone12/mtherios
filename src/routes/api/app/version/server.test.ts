import { describe, expect, it } from 'vitest';
import { version } from '$app/environment';
import { parseServerVersion } from '$lib/utils/pwa';
import { GET } from './+server';

describe('GET /api/app/version', () => {
	it('reports the build the server is running, uncached', async () => {
		const response = await GET({} as Parameters<typeof GET>[0]);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(parseServerVersion(await response.json())).toBe(version);
	});
});
