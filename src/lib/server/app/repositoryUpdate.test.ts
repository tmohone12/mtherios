import { describe, expect, it, vi } from 'vitest';
import { checkRepository, repositoryStatus } from './repositoryUpdate';

const installed = '1'.repeat(40);
const latest = 'a'.repeat(40);
const api = 'https://api.github.com/repos/tmohone12/mtherios';
const config = {
	MYTHENGINE_GIT_COMMIT: installed,
	MYTHENGINE_GIT_BRANCH: 'codex/journal-private-vps',
	MYTHENGINE_VPS: '1',
	MYTHENGINE_GITHUB_TOKEN: 'fixture-secret',
};

describe('read-only GitHub updates', () => {
	it.each([['ahead','available'],['behind','ahead'],['diverged','different']])('identifies %s compared to the installation', async (status, state) => {
		const remote = vi.fn().mockResolvedValueOnce(Response.json({ sha: latest }))
			.mockResolvedValueOnce(Response.json({ status }));
		const local = vi.fn();
		const update = await checkRepository(config, remote, local);
		expect(local).not.toHaveBeenCalled();
		expect(remote.mock.calls.map(([url]) => url)).toEqual([
			api + '/commits/codex%2Fjournal-private-vps', api + '/compare/' + installed + '...' + latest + '?per_page=1',
		]);
		for (const [, init] of remote.mock.calls) {
			expect(init.method ?? 'GET').toBe('GET');
			expect(init.redirect).toBe('error');
			expect(init.headers.Authorization).toBe('Bearer fixture-secret');
		}
		expect(update).toMatchObject({ installed, latest, state });
		expect(JSON.stringify(update)).not.toContain('fixture-secret');
	});
	it('does not invent a release if a container has no build revision', async () => {
		const remote = vi.fn().mockResolvedValue(Response.json({ sha: latest }));
		expect(await checkRepository({ ...config, MYTHENGINE_GIT_COMMIT: 'local' }, remote)).toMatchObject({ state: 'unknown', installed: null, latest });
		expect(remote).toHaveBeenCalledTimes(1);
	});
	it('uses saved credentials only on a local checkout and flags local edits', async () => {
		const remote = vi.fn();
		const local = vi.fn().mockResolvedValue(installed);
		const result = await checkRepository({ MYTHENGINE_GIT_COMMIT: installed, MYTHENGINE_GIT_DIRTY: 'true' }, remote, local);
		expect(local).toHaveBeenCalledWith('master');
		expect(remote).not.toHaveBeenCalled();
		expect(result).toMatchObject({ state: 'current', modified: true });
	});
	it('limits requests to the fixed repository and hides private error content', async () => {
		const remote = vi.fn().mockResolvedValue(new Response('fixture-secret', { status: 404 }));
		const result = await checkRepository({ ...config, MYTHENGINE_UPDATE_BRANCH: 'https://invalid.example/' }, remote);
		expect(remote.mock.calls[0][0]).toBe(api + '/commits/master');
		expect(result).toMatchObject({ state: 'private', latest: null });
		expect(JSON.stringify(result)).not.toContain('fixture-secret');
	});
	it('rejects malformed commit IDs and network failures', async () => {
		const remote = vi.fn().mockResolvedValueOnce(Response.json({ sha: 'not a revision' })).mockRejectedValueOnce(new Error('unreachable'));
		for (let i = 0; i < 2; i++) expect((await checkRepository(config, remote)).state).toEqual('unavailable');
	});
	it('coalesces parallel checks and rate-limits manual refresh', async () => {
		const remote = vi.fn().mockResolvedValue(Response.json({ sha: installed }));
		vi.stubGlobal('fetch', remote);
		try {
			const [first, second] = await Promise.all([repositoryStatus(config, true), repositoryStatus(config, false)]);
			expect(first).toEqual(second);
			expect(first.state).toBe('current');
			expect(await repositoryStatus(config, true)).toEqual(first);
			expect(remote).toHaveBeenCalledTimes(1);
		} finally { vi.unstubAllGlobals(); }
	});
});
