import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executeEngineCommand } from './command';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
beforeEach(() => vi.clearAllMocks());

/** Every query after the expected sequence fails, proving no hidden write, read or lock happened. */
function database(...sequence: unknown[]) {
  const rows = [...sequence];
  const execute = vi.fn(async () => {
    if (!rows.length) throw new Error('Unexpected database query after expected sequence');
    return rows.shift();
  });
  const tx = { execute };
  mocks.getDb.mockReturnValue({ execute, transaction: (fn: (value: typeof tx) => unknown) => fn(tx) });
  return execute;
}

let commandSequence = 0;
async function command(name: string, args: Record<string, unknown>, storyId = '__app__') {
  return executeEngineCommand({ command: name, storyId, clientCommandId: `retire_${++commandSequence}`, args }, { listStories: async () => [] } as never);
}

const RETIRED_COMMANDS = ['content.games.previewMove', 'content.games.move'] as const;
const moveArgs = { projectId: 'shelf_source', gameId: 'story_1', destinationProjectId: 'shelf_target', sharedItemIds: ['shared_1'] };

describe('retired cross-shelf story moves at the command boundary', () => {
  it('rejects both stale commands in app and game scopes before any database, asset, job or sync work', async () => {
    for (const name of RETIRED_COMMANDS) {
      for (const storyId of ['__app__', 'story_1']) {
        const response = await command(name, moveArgs, storyId);
        expect(response, `${name}@${storyId}`).toMatchObject({
          command: name, storyId, status: 'failed', error: `Unknown engine command: ${name}`,
        });
        expect(response.errorDetails, `${name}@${storyId}`).toBeUndefined();
        expect(mocks.getDb, `${name}@${storyId}`).not.toHaveBeenCalled();
      }
    }
  });

  it('keeps active content authoring and catalog controls routed through the same boundary', async () => {
    const listTypes = database([{ id: 'p' }], [{ id: 'type_1', key: 'notes', extension: 'note', name: 'Notes', revision: 1, definition: { fields: {}, layout: [], defaults: {}, gmContextMode: 'searchable' } }]);
    const types = await command('content.types.list', { projectId: 'p' });
    expect(types).toMatchObject({ status: 'succeeded', result: { types: [{ id: 'type_1' }] } });
    expect(listTypes).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    const listFolders = database([{ id: 'p' }], [{ id: 'story_1' }], [], [], []);
    const folders = await command('content.folders.list', { projectId: 'p', gameId: 'story_1' }, 'story_1');
    expect(folders).toMatchObject({ status: 'succeeded', result: { paths: [], activePaths: [] } });
    expect(listFolders).toHaveBeenCalledTimes(5);
  });

  it('removes the migration server module and UI file and leaves no runtime reference behind', () => {
    expect(existsSync('src/lib/server/engine/gameMigration.ts')).toBe(false);
    expect(existsSync('src/lib/components/content/GameMigration.svelte')).toBe(false);
    const forbidden = /\bcontent\.games\b|gameMigration|migrateGame|GameMigration|Move story to another shelf/;
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|svelte|mjs|js)$/.test(entry.name) && !/\.test\.(ts|mjs)$/.test(entry.name)) files.push(path);
      }
    };
    walk('src');
    walk('scripts');
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(path => forbidden.test(readFileSync(path, 'utf8')))).toEqual([]);
    expect(readFileSync('src/lib/server/engine/command.ts', 'utf8')).not.toMatch(/migrateGame|content\.games/);
  });

  it('forwards generic MCP and CLI commands unchanged so the gateway rejects the retired names', () => {
    const mcp = readFileSync('scripts/mtherios-mcp.mjs', 'utf8');
    const generic = mcp.slice(mcp.indexOf("if (name === 'mtherios_engine_command')"), mcp.indexOf("if (name === 'mtherios_draft_character_update')"));
    expect(generic).toContain('command,');
    expect(generic).not.toContain('content.games');
    expect(mcp).not.toMatch(/content\.games|previewMove|moveGame/);
    const cli = readFileSync('scripts/app-engine.mjs', 'utf8');
    expect(cli).not.toMatch(/content\.games|previewMove|migrateGame|moveGame/);
    const route = readFileSync('src/routes/api/engine/command/+server.ts', 'utf8');
    expect(route).not.toMatch(/content\.games|previewMove|migrateGame/);
  });
});
