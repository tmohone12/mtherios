import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as sourceContracts from '$lib/contracts/sourceFiles';
import { sourceListArgsSchema, sourceSearchArgsSchema, sourceReadArgsSchema, sourceRunReadSchema } from '$lib/contracts/sourceFiles';
import { executeEngineCommand } from './command';

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), readContent: vi.fn(), readCanonicalWorkspace: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./content', async original => ({ ...await original<typeof import('./content')>(), readContent: mocks.readContent }));
vi.mock('./canonicalContent', async original => ({ ...await original<typeof import('./canonicalContent')>(), readCanonicalWorkspace: mocks.readCanonicalWorkspace }));

import { listSourceFiles, readRunSourceFile, readSourceFile, searchSourceFiles } from './sourceFiles';

const authority = { role: 'gm' as const, projectId: 'project', gameId: 'game', branchId: 'branch', povCharacter: 'Mara' };
let commandSequence = 0;
async function command(name: string, storyId: string, args: Record<string, unknown>) {
  return executeEngineCommand({ command: name, storyId, clientCommandId: `retire_mount_${++commandSequence}`, args }, { listStories: async () => [] } as never);
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDb.mockImplementation(() => { throw new Error('Unexpected database access'); });
});

describe('retired external source folders and mounts', () => {
  it('removes mount kinds, mountId and mount management schemas from the source contracts while keeping logical kinds', () => {
    expect(sourceListArgsSchema.parse({})).toMatchObject({ sourceKind: 'content', path: '', limit: 20 });
    expect(sourceListArgsSchema.parse({ sourceKind: 'canonical', path: 'Rules', limit: 5 })).toMatchObject({ sourceKind: 'canonical', path: 'Rules' });
    expect(sourceSearchArgsSchema.parse({ query: 'promise' })).toMatchObject({ sourceKind: 'content', query: 'promise' });
    expect(sourceReadArgsSchema.parse({ sourceRef: 'content:promise' })).toMatchObject({ sourceRef: 'content:promise', startLine: 1, lineCount: 100 });
    expect(sourceRunReadSchema.parse({ projectId: 'project', gameId: 'game', runId: 'run', sourceRef: 'content:promise' })).toMatchObject({ sourceRef: 'content:promise' });
    for (const stale of [{ sourceKind: 'mounts' }, { sourceKind: 'mounted', mountId: 'old' }, { mountId: 'old' }]) {
      expect(sourceListArgsSchema.safeParse(stale).success, JSON.stringify(stale)).toBe(false);
    }
    for (const stale of [{ sourceKind: 'mounts', query: 'promise' }, { sourceKind: 'mounted', mountId: 'old', query: 'promise' }, { query: 'promise', mountId: 'old' }]) {
      expect(sourceSearchArgsSchema.safeParse(stale).success, JSON.stringify(stale)).toBe(false);
    }
    expect(sourceReadArgsSchema.safeParse({ sourceRef: 'content:promise', mountId: 'old' }).success).toBe(false);
    for (const removed of ['sourceMountListSchema', 'sourceMountSaveSchema', 'sourceMountRemoveSchema']) {
      expect(Object.hasOwn(sourceContracts, removed), removed).toBe(false);
    }
  });

  it('fails closed stale list and search requests before any database, folder or logical source access', async () => {
    const stale = [{ sourceKind: 'mounts' }, { sourceKind: 'mounted', mountId: 'old' }, { mountId: 'old' }];
    for (const input of stale) {
      await expect(listSourceFiles(authority, input), JSON.stringify(input)).rejects.toThrow();
      await expect(searchSourceFiles(authority, { ...input, query: 'promise' }), JSON.stringify(input)).rejects.toThrow();
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.readContent).not.toHaveBeenCalled();
    expect(mocks.readCanonicalWorkspace).not.toHaveBeenCalled();
  });

  it('fails closed mount: read refs and run source replay without files, source_mounts or logical fallback', async () => {
    for (const sourceRef of ['mount:selected:lore%2Fpromise.md', 'mount:old:city-rule.md', 'mount::x', 'mount:']) {
      await expect(readSourceFile(authority, { sourceRef }), sourceRef).rejects.toMatchObject({
        code: 'SOURCE_UNAVAILABLE', message: expect.stringMatching(/source folders are retired/i),
      });
    }
    await expect(readRunSourceFile({ projectId: 'project', gameId: 'game', runId: 'run', sourceRef: 'mount:old:city-rule.md', expectedHash: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE', message: expect.stringMatching(/source folders are retired/i) });
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.readContent).not.toHaveBeenCalled();
    expect(mocks.readCanonicalWorkspace).not.toHaveBeenCalled();
  });

  it('rejects stale mount commands in app and game scopes as unknown without database access or success', async () => {
    const args = { projectId: 'project', id: 'mount', expectedRevision: 1, name: 'References', path: '/tmp/references', roles: ['gm'] };
    for (const name of ['source.mounts.list', 'source.mounts.save', 'source.mounts.remove']) {
      for (const storyId of ['__app__', 'game']) {
        const response = await command(name, storyId, args);
        expect(response, `${name}@${storyId}`).toMatchObject({ command: name, storyId, status: 'failed', error: `Unknown engine command: ${name}` });
        expect(response.errorDetails, `${name}@${storyId}`).toBeUndefined();
      }
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('removes SourceMountSettings and mounted-source runtime code while keeping source_mounts history and the logical source owner', () => {
    expect(existsSync('src/lib/components/settings/SourceMountSettings.svelte')).toBe(false);
    const server = readFileSync('src/lib/server/engine/sourceFiles.ts', 'utf8');
    for (const forbidden of ["from 'node:fs", "from 'node:path", 'source_mounts', 'mountId', 'sourceMountsCommand', 'saveSourceMount', 'listMountedSources', 'readMountedSource', 'searchMountedSources', 'validateSourceMountRoot', 'resolveMountedSource']) {
      expect(server, forbidden).not.toContain(forbidden);
    }
    for (const kept of ['export async function listSourceFiles', 'export async function searchSourceFiles', 'export async function readSourceFile', 'export async function readRunSourceFile', 'sourceTextRange']) {
      expect(server, kept).toContain(kept);
    }
    const panel = readFileSync('src/lib/components/settings/AgentSettingsPanel.svelte', 'utf8');
    expect(panel).not.toContain('SourceMountSettings');
    expect(panel).not.toContain('Local source folders');
    // Existing mounted folders and records remain in place; only runtime access is retired.
    expect(existsSync('drizzle/0048_source_mounts.sql')).toBe(true);
    expect(readFileSync('src/lib/server/db/schema.ts', 'utf8')).toContain("pgTable('source_mounts'");

    const forbiddenRuntime = /\bSourceMountSettings\b|\bsource\.mounts\b|\b(?:save|list|remove)SourceMount\b|\bsourceMountsCommand\b|\b(?:validateSourceMountRoot|resolveMountedSource|listMountedSources|readMountedSource|searchMountedSources)\b/;
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|svelte|mjs|js)$/.test(entry.name) && !/\.(?:test|integration\.test)\.(ts|mjs)$/.test(entry.name)) files.push(path);
      }
    };
    walk('src');
    walk('scripts');
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(path => forbiddenRuntime.test(readFileSync(path, 'utf8')))).toEqual([]);
    expect(files.filter(path => path !== join('src','lib','server','db','schema.ts') && /source_mounts/.test(readFileSync(path, 'utf8')))).toEqual([]);
  });
});
