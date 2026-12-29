import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { storyVaultPath } from '../wiki/storyVault';
import { executeLocalStandingCommand } from './standingBackup';

const config = vi.hoisted(() => ({ vaultRoot: '' }));
vi.mock('../app/config', () => ({ getMtheriosAppConfig: () => config, ensureServerDataDirs: vi.fn() }));
vi.mock('../db/client', () => ({ getDb: () => ({ transaction: (run: () => unknown) => run(), execute: async () => [] }) }));
vi.mock('./standing', () => ({ authorize: vi.fn(), readHistory: async () => state, history: { parse: () => [] } }));
vi.mock('./standingCheckpoints', () => ({ archiveCheckpoints: async () => [] }));
vi.mock('../memory/canonical', () => ({ exportBackendStorySnapshot: async () => bundle }));
vi.mock('../db/worldDatabaseImport', () => ({ importWorldDatabaseBundle: async () => ({ ok: true, warnings: [] }) }));

const state = { acts: [], revision: 'revision' };
const bundle = { worldDatabase: { story: { id: 'source', serverVersion: 2 } }, shelf: { id: 'shelf' } };
const token = randomBytes(32), key = randomBytes(32);
const backup = () => executeLocalStandingCommand('source', { op: 'backup' }, token, key);
const restore = (backup: unknown, id = 'source') => executeLocalStandingCommand(id,
	{ op: 'restore', sourceId: 'source', remap: id !== 'source', backup }, token, key);

beforeEach(async () => {
	config.vaultRoot = await mkdtemp(join(tmpdir(), 'standing-wiki-'));
	await mkdir(join(storyVaultPath('source'), 'notes'), { recursive: true });
});
afterEach(async () => { await rm(config.vaultRoot, { recursive: true, force: true }); });

it('restores missing Markdown into a remapped vault and keeps both versions on repeated in-place restore', async () => {
	const notes = join(storyVaultPath('source'), 'notes');
	await writeFile(join(notes, 'Log.md'), 'old\r\n');
	await writeFile(join(notes, 'Lost.md'), 'missing');
	const sealed = await backup();
	await writeFile(join(notes, 'Log.md'), 'new');
	await writeFile(join(notes, 'Log.restored-1.md'), 'previous conflict');
	await rm(join(notes, 'Lost.md'));
	await expect(restore(sealed)).resolves.toMatchObject({ warnings: [expect.stringContaining('Log.restored-2.md')] });
	await restore(sealed);
	expect(await readFile(join(notes, 'Log.md'), 'utf8')).toBe('new');
	expect(await readFile(join(notes, 'Lost.md'), 'utf8')).toBe('missing');
	expect(await readdir(notes)).toHaveLength(4);
	expect(await readFile(join(notes, 'Log.restored-1.md'), 'utf8')).toBe('previous conflict');
	expect(await readFile(join(notes, 'Log.restored-2.md'), 'utf8')).toBe('old\r\n');
	await restore(sealed, 'copy');
	expect(await readFile(join(storyVaultPath('copy'), 'notes', 'Log.md'), 'utf8')).toBe('old\r\n');
});

it('accepts DB-only standing-v1 backups without changing local notes', async () => {
	const path = join(storyVaultPath('source'), 'mine.md');
	await writeFile(path, 'mine');
	const nonce = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, nonce);
	cipher.setAAD(Buffer.from('MythEngine:standing-v1:main'));
	const data = Buffer.concat([cipher.update(JSON.stringify({ state, bundle, checkpoints: [] })), cipher.final()]);
	await expect(restore({ format: 'standing-v1', nonce: nonce.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: data.toString('base64') })).resolves.toMatchObject({ ok: true });
	expect(await readFile(path, 'utf8')).toBe('mine');
});

it('does not restore through a symlinked directory', async () => {
	await writeFile(join(storyVaultPath('source'), 'notes', 'private.md'), 'private');
	const sealed = await backup();
	await mkdir(storyVaultPath('copy'));
	await symlink(config.vaultRoot, join(storyVaultPath('copy'), 'notes'));
	await expect(restore(sealed, 'copy')).resolves.toMatchObject({ warnings: [expect.stringContaining('wiki')] });
	await expect(readFile(join(config.vaultRoot, 'private.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});
