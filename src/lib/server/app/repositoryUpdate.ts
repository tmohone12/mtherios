import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { repositoryUrl, type RepositoryUpdate } from '$lib/contracts/repositoryUpdate';

const execute = promisify(execFile);
const api = 'https://api.github.com/repos/tmohone12/mtherios';
const sha = /^[0-9a-f]{40}$/;
const isBranch = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(name)
	&& !name.includes('..') && !name.includes('//') && !name.endsWith('/') && name !== 'HEAD';
const cacheTime = 15 * 60_000;
type Config = Record<string, string | undefined>;

async function checkoutHead(branch: string) {
	// Use saved HTTPS credentials in a local checkout. Never prompt or return child output on failure.
	const ref = 'refs/heads/' + branch;
	const { stdout } = await execute('git', ['-c', 'credential.interactive=never', 'ls-remote', '--exit-code', '--refs', repositoryUrl + '.git', ref], {
		env: { ...process.env, GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
		timeout: 7000, maxBuffer: 4096, windowsHide: true, shell: false,
	});
	const [id, name] = stdout.trim().split(/\s+/);
	if (name !== ref || !sha.test(id)) throw new Error('Unexpected revision');
	return id;
}

/** A read-only status check. Hosts, paths and credentials never come from a browser. */
export async function checkRepository(config: Config, request = fetch, local = checkoutHead): Promise<RepositoryUpdate> {
	const candidate = config.MYTHENGINE_UPDATE_BRANCH || config.MYTHENGINE_GIT_BRANCH || 'master';
	const branch = isBranch(candidate) ? candidate : 'master';
	const revision = config.MYTHENGINE_GIT_COMMIT || '';
	const installed = sha.test(revision) ? revision : null;
	const modified = config.MYTHENGINE_GIT_DIRTY === 'true';
	const result = (state: RepositoryUpdate['state'], latest: string | null = null): RepositoryUpdate =>
		({ state, branch, installed, latest, checkedAt: Date.now(), modified });
	try {
		const file = config.MYTHENGINE_GITHUB_TOKEN_FILE;
		const token = (file ? await readFile(file, 'utf8') : config.MYTHENGINE_GITHUB_TOKEN ?? '').trim();
		if (!token && config.MYTHENGINE_VPS !== '1') {
			const latest = await local(branch).catch(() => null);
			if (latest && sha.test(latest)) return result(!installed ? 'unknown' : installed === latest ? 'current' : 'different', latest);
		}
		const read = (path: string) => request(api + path, {
			headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MythEngine-update-check', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
			signal: AbortSignal.timeout(7000), cache: 'no-store', redirect: 'error',
		});
		const response = await read('/commits/' + encodeURIComponent(branch));
		if (!response.ok) return result([401,403,404].includes(response.status) ? 'private' : 'unavailable');
		const latest: unknown = (await response.json()).sha;
		if (typeof latest !== 'string' || !sha.test(latest)) return result('unavailable');
		if (!installed) return result('unknown', latest);
		if (installed === latest) return result('current', latest);
		// Keep a custom checkout or an ahead branch distinct from a verified fast-forward.
		const comparison = await read('/compare/' + installed + '...' + latest + '?per_page=1');
		if (!comparison.ok) return result('different', latest);
		const diff = await comparison.json();
		return result(diff.status === 'ahead' ? 'available' : diff.status === 'behind' ? 'ahead' : 'different', latest);
	} catch {
		return result('unavailable');
	}
}

let cached: RepositoryUpdate | undefined;
let checking: Promise<RepositoryUpdate> | undefined;
export function repositoryStatus(config: Config, refresh: boolean) {
	if (checking) return checking;
	const ttl = refresh ? 30_000 : cached?.latest ? cacheTime : 60_000;
	if (cached && Date.now() - cached.checkedAt < ttl) return Promise.resolve(cached);
	checking = checkRepository(config).then(value => cached = value).finally(() => { checking = undefined; });
	return checking;
}
