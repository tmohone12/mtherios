import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

type DirectoryLockOptions = { lockPath: string; collection: string; timeoutMs: number; pollMs: number };

// The directory lock is the non-Windows path in production. It is exercised directly here so
// that the same behavior is tested on every platform, including Windows development machines.
const { acquireDirectoryCollectionLock } = await import(
	pathToFileURL(resolve(process.cwd(), 'scripts/wiki-core/lib/collection-lock.mjs')).href
) as {
	acquireDirectoryCollectionLock: (options: DirectoryLockOptions) => Promise<() => Promise<void>>;
};

const tempRoots: string[] = [];

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function lockRoot(): Promise<string> {
	const root = await mkdtemp(resolve(os.tmpdir(), 'mtherios-collection-lock-'));
	tempRoots.push(root);
	return root;
}

/** A pid that belonged to a real process which has already exited. */
function exitedPid(): number {
	const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
	expect(child.status).toBe(0);
	expect(child.pid).toBeGreaterThan(0);
	return child.pid;
}

async function plantLock(lockPath: string, owner: Record<string, unknown>): Promise<void> {
	await mkdir(lockPath);
	await writeFile(resolve(lockPath, 'owner.json'), JSON.stringify(owner), 'utf8');
}

describe('directory collection lock', () => {
	it('takes over a lock whose owner process on this host no longer exists', async () => {
		const lockPath = resolve(await lockRoot(), 'abc.lock');
		const pid = exitedPid();
		await plantLock(lockPath, { ownerToken: `${pid}-dead`, pid, hostname: os.hostname(), acquiredAt: new Date().toISOString() });

		const release = await acquireDirectoryCollectionLock({ lockPath, collection: 'story_test', timeoutMs: 2_000, pollMs: 5 });

		const owner = JSON.parse(await readFile(resolve(lockPath, 'owner.json'), 'utf8')) as { pid: number; ownerToken: string };
		expect(owner.pid).toBe(process.pid);
		expect(owner.ownerToken).not.toBe(`${pid}-dead`);
		await release();
		expect(await readdir(resolve(lockPath, '..'))).toEqual([]);
	});

	it('does not take over a lock whose owner process is still running', async () => {
		const lockPath = resolve(await lockRoot(), 'abc.lock');
		await plantLock(lockPath, { ownerToken: 'someone-else', pid: process.pid, hostname: os.hostname(), acquiredAt: new Date(0).toISOString() });

		await expect(acquireDirectoryCollectionLock({ lockPath, collection: 'story_test', timeoutMs: 150, pollMs: 5 }))
			.rejects.toThrow('Timed out waiting for Qdrant collection lock for "story_test"');
		expect(JSON.parse(await readFile(resolve(lockPath, 'owner.json'), 'utf8')).ownerToken).toBe('someone-else');
	});

	it('does not take over a lock recorded by another host, whose processes it cannot see', async () => {
		const lockPath = resolve(await lockRoot(), 'abc.lock');
		const pid = exitedPid();
		await plantLock(lockPath, { ownerToken: 'other-host', pid, hostname: `${os.hostname()}-elsewhere`, acquiredAt: new Date(0).toISOString() });

		await expect(acquireDirectoryCollectionLock({ lockPath, collection: 'story_test', timeoutMs: 150, pollMs: 5 }))
			.rejects.toThrow('Timed out waiting for Qdrant collection lock');
		expect(JSON.parse(await readFile(resolve(lockPath, 'owner.json'), 'utf8')).ownerToken).toBe('other-host');
	});

	it('does not take over a lock whose owner record cannot be read', async () => {
		const lockPath = resolve(await lockRoot(), 'abc.lock');
		await mkdir(lockPath);
		await writeFile(resolve(lockPath, 'owner.json'), '{ not json', 'utf8');

		await expect(acquireDirectoryCollectionLock({ lockPath, collection: 'story_test', timeoutMs: 150, pollMs: 5 }))
			.rejects.toThrow('Timed out waiting for Qdrant collection lock');
		expect(await readFile(resolve(lockPath, 'owner.json'), 'utf8')).toBe('{ not json');
	});

	// Windows refuses to rename a directory while a waiter has its owner record open, and it never
	// uses this lock in production (it takes the named-pipe path), so contention is checked elsewhere.
	it.skipIf(process.platform === 'win32')('lets only one waiter at a time in when several find the same abandoned lock', async () => {
		const lockPath = resolve(await lockRoot(), 'abc.lock');
		const pid = exitedPid();
		await plantLock(lockPath, { ownerToken: `${pid}-dead`, pid, hostname: os.hostname(), acquiredAt: new Date().toISOString() });
		let inside = 0;
		let mostInside = 0;
		let entered = 0;

		await Promise.all(Array.from({ length: 8 }, async () => {
			const release = await acquireDirectoryCollectionLock({ lockPath, collection: 'story_test', timeoutMs: 5_000, pollMs: 1 });
			inside += 1;
			entered += 1;
			mostInside = Math.max(mostInside, inside);
			await new Promise((resolveWait) => setTimeout(resolveWait, 3));
			inside -= 1;
			await release();
		}));

		expect(entered).toBe(8);
		expect(mostInside).toBe(1);
		expect(await readdir(resolve(lockPath, '..'))).toEqual([]);
	});
});
