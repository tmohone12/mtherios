import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { executeEngineCommand } from './command';
import { importCanonicalTypes } from './canonicalTypes';
import { canonicalTypeRestoreSchema, canonicalTypeSaveSchema, defaultCanonicalType, type CanonicalTypeDefinition } from '$lib/contracts/canonicalTypes';
import { contentTypeSaveSchema } from '$lib/contracts/content';
import { patchWorldRecord } from './worldRecords';

const mocks = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('$lib/server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('./worldRecords', async importOriginal => ({
  ...(await importOriginal<typeof import('./worldRecords')>()),
  patchWorldRecord: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

const design = (kind: 'characters' | 'items' = 'characters'): CanonicalTypeDefinition => ({
  ...defaultCanonicalType(kind),
  fields: { stats: { kind: 'object', required: true, fields: { hp: { kind: 'number', required: true }, armor: { kind: 'number' } } } },
  defaults: { stats: { hp: 10, armor: 2 } },
  layout: [{ title: 'Stats', fields: [{ path: 'state.stats.hp', label: 'HP' }] }],
});

/** Every query after the expected sequence fails, proving no hidden write, read or lock happened. */
function database(...sequence: unknown[]) {
  const rows = [...sequence];
  const execute = vi.fn(async () => {
    if (!rows.length) throw new Error('Unexpected database query after expected sequence');
    return rows.shift();
  });
  const tx = { execute };
  mocks.getDb.mockReturnValue({ transaction: (fn: (value: typeof tx) => unknown) => fn(tx) });
  return execute;
}

let commandSequence = 0;
async function command(name: string, args: Record<string, unknown>, storyId = '__app__', handlers: Record<string, unknown> = {}) {
  return executeEngineCommand({ command: name, storyId, clientCommandId: `retirement_${++commandSequence}`, args }, handlers as never);
}

const impactRow = (row: Partial<Record<string, number>> = {}) => [{ total: 0, inherited: 0, pinned: 0, partial: 0, estimated_chars: 0, ...row }];
const failedWith = (code: string) => expect.objectContaining({ status: 'failed', errorDetails: expect.objectContaining({ code }) });

describe('retired built-in type designer at the command boundary', () => {
  it('rejects design saves and empty-map clears while keeping a context-only save and its locked design', async () => {
    const prior = design();
    for (const definition of [
      { ...prior, fields: { ...prior.fields, level: { kind: 'number' as const } } },
      { ...prior, fields: {} },
      { ...prior, defaults: {} },
      { ...prior, layout: [] },
      { ...prior, layout: [{ title: 'Other', fields: [{ path: 'name', label: 'Name' }] }] },
    ]) {
      const execute = database([{ id: 'p' }], [{ revision: 2, definition: prior }]);
      const response = await command('content.canonicalTypes.save', { projectId: 'p', kind: 'characters', expectedRevision: 2, definition });
      expect(response).toMatchObject(failedWith('INVALID_CONTENT'));
      expect(execute).toHaveBeenCalledTimes(2);
    }
    const migrate = database([{ id: 'p' }], [{ revision: 2, definition: prior }]);
    await expect(command('content.canonicalTypes.save', { projectId: 'p', kind: 'characters', expectedRevision: 2, definition: prior, migrateDefaults: true })).resolves.toMatchObject(failedWith('INVALID_CONTENT'));
    expect(migrate).toHaveBeenCalledTimes(2);

    const control = database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ revision: 3 }], []);
    const saved = await command('content.canonicalTypes.save', { projectId: 'p', kind: 'characters', expectedRevision: 2, definition: { ...prior, gmContextMode: 'pinned' } });
    expect(saved).toMatchObject({ status: 'succeeded' });
    expect((saved as { status: string; result?: { revision: number; definition: CanonicalTypeDefinition } }).result).toMatchObject({ revision: 3, definition: { ...prior, gmContextMode: 'pinned' } });
    expect(control).toHaveBeenCalledTimes(4);
  });

  it('treats omitted maps as unchanged and never writes an empty map over the locked prior definition', async () => {
    const prior = design();
    const omitted = database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ revision: 3 }], []);
    const response = await command('content.canonicalTypes.save', {
      projectId: 'p', kind: 'characters', expectedRevision: 2,
      definition: { layout: prior.layout, gmContextMode: 'partial' },
    });
    expect(response).toMatchObject({ status: 'succeeded' });
    const result = (response as { status: string; result?: { revision: number; definition: CanonicalTypeDefinition } }).result!;
    expect(result.revision).toBe(3);
    expect(result.definition).toEqual({ ...prior, gmContextMode: 'partial' });
    expect(omitted).toHaveBeenCalledTimes(4);

    const emptyMaps = database([{ id: 'p' }], [], [], [], [{ revision: 1 }], []);
    const atZero = await command('content.canonicalTypes.save', {
      projectId: 'p', kind: 'characters', expectedRevision: 0,
      definition: { layout: defaultCanonicalType('characters').layout, gmContextMode: 'pinned', fields: {}, defaults: {} },
    });
    expect(atZero).toMatchObject({ status: 'succeeded' });
    const stored = (atZero as { status: string; result?: { revision: number; definition: CanonicalTypeDefinition } }).result!;
    expect(stored.revision).toBe(1);
    expect(stored.definition).toEqual({ ...defaultCanonicalType('characters'), gmContextMode: 'pinned' });
    expect(Object.hasOwn(stored.definition, 'fields')).toBe(false);
    expect(Object.hasOwn(stored.definition, 'defaults')).toBe(false);
    expect(emptyMaps).toHaveBeenCalledTimes(6);
    const alteredLayout = database([{ id: 'p' }], []);
    await expect(command('content.canonicalTypes.preview', {
      projectId: 'p', kind: 'characters', expectedRevision: 0,
      definition: { layout: [{ title: 'Other', fields: [{ path: 'name', label: 'Name' }] }], gmContextMode: 'pinned' },
    })).resolves.toMatchObject(failedWith('INVALID_CONTENT'));
    expect(alteredLayout).toHaveBeenCalledTimes(2);
  });

  it('rejects every design preview and migrateDefaults request without locking records or writing', async () => {
    const prior = design();
    const requests: Array<{ definition: CanonicalTypeDefinition; migrateDefaults?: boolean }> = [
      { definition: { ...prior, fields: { ...prior.fields, level: { kind: 'number' } } } },
      { definition: { ...prior, defaults: {} } },
      { definition: { ...prior, layout: [] } },
      { definition: prior, migrateDefaults: true },
    ];
    for (const request of requests) {
      const execute = database([{ id: 'p' }], [{ revision: 2, definition: prior }]);
      const response = await command('content.canonicalTypes.preview', { projectId: 'p', kind: 'characters', expectedRevision: 2, ...request });
      expect(response).toMatchObject(failedWith('INVALID_CONTENT'));
      expect(execute).toHaveBeenCalledTimes(2);
    }
  });

  it('keeps preview impact and save compatible for a context-only change', async () => {
    const prior = design();
    const previewDb = database([{ id: 'p' }], [{ revision: 5, definition: prior }], impactRow({ total: 4, inherited: 2, pinned: 3, partial: 1, estimated_chars: 48 }));
    const preview = await command('content.canonicalTypes.preview', {
      projectId: 'p', kind: 'characters', expectedRevision: 5,
      definition: { ...prior, gmContextMode: 'pinned' },
    });
    expect(preview).toMatchObject({ status: 'succeeded' });
    expect((preview as { result: unknown }).result).toMatchObject({
      definition: { ...prior, gmContextMode: 'pinned' }, revision: 5, requiresClearConfirmation: false,
      compatible: true, conflicts: [], migrationCount: 0,
      impact: { total: 4, inherited: 2, pinned: 3, partial: 1, estimatedTokens: 12 },
    });
    expect((preview as { result: { expectedSnapshot: string } }).result.expectedSnapshot).toMatch(/^[a-f0-9]{64}$/);
    expect(previewDb).toHaveBeenCalledTimes(3);
  });

  it('checks the locked revision before the retired-design decision', async () => {
    const prior = design();
    const execute = database([{ id: 'p' }], [{ revision: 2, definition: prior }]);
    const stale = await command('content.canonicalTypes.save', {
      projectId: 'p', kind: 'characters', expectedRevision: 1, definition: { ...prior, gmContextMode: 'pinned' },
    });
    expect(stale).toMatchObject(failedWith('REVISION_CONFLICT'));
    expect(execute).toHaveBeenCalledTimes(2);

    const staleDesign = database([{ id: 'p' }], [{ revision: 2, definition: prior }]);
    const designStale = await command('content.canonicalTypes.save', {
      projectId: 'p', kind: 'characters', expectedRevision: 1, definition: { ...prior, fields: {} },
    });
    expect(designStale).toMatchObject(failedWith('REVISION_CONFLICT'));
    expect(staleDesign).toHaveBeenCalledTimes(2);
  });

  it('rejects scope, unknown projects and caller authority before any write', async () => {
    await expect(command('content.canonicalTypes.save', { projectId: 'p', kind: 'characters', expectedRevision: 2, definition: design() }, 'story_game', { listStories: async () => [] })).resolves.toMatchObject(failedWith('SCOPE_DENIED'));
    expect(mocks.getDb).not.toHaveBeenCalled();

    const missing = database([]);
    await expect(command('content.canonicalTypes.preview', { projectId: 'missing', kind: 'items', expectedRevision: 0, definition: defaultCanonicalType('items') })).resolves.toMatchObject(failedWith('SCOPE_DENIED'));
    expect(missing).toHaveBeenCalledTimes(1);

    expect(canonicalTypeSaveSchema.safeParse({ projectId: 'p', kind: 'characters', expectedRevision: 0, definition: design(), role: 'human' }).success).toBe(false);
    expect(canonicalTypeSaveSchema.safeParse({ projectId: 'p', kind: 'characters', expectedRevision: 0, definition: design(), allowDesign: true }).success).toBe(false);
    expect(canonicalTypeRestoreSchema.safeParse({ projectId: 'p', kind: 'characters', targetRevision: 1, expectedRevision: 0, definition: design() }).success).toBe(false);
    expect(canonicalTypeRestoreSchema.safeParse({ projectId: 'p', kind: 'characters', targetRevision: 1, expectedRevision: 0, allowDesign: true }).success).toBe(false);
    vi.clearAllMocks();
    await expect(command('content.canonicalTypes.save', { projectId: 'p', kind: 'characters', expectedRevision: 0, definition: design(), role: 'human' })).resolves.toMatchObject({ status: 'failed' });
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('keeps content.types.save accepting custom field definitions (later scope untouched)', () => {
    expect(contentTypeSaveSchema.safeParse({
      projectId: 'p', key: 'gear', extension: 'gear', name: 'Gear',
      definition: { fields: { notes: { kind: 'text' } }, defaults: {}, layout: [], gmContextMode: 'searchable' },
    }).success).toBe(true);
  });
});

describe('private history restore authority', () => {
  const prior = design();
  const laterLayout = [{ title: 'Bio', fields: [{ path: 'name', label: 'Name' }] }];

  it('previews and restores a different layout from server-selected history with a fresh snapshot', async () => {
    const target = { ...prior, layout: laterLayout };
    database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ definition: target }], impactRow());
    const preview = await command('content.canonicalTypes.previewRestore', { projectId: 'p', kind: 'characters', targetRevision: 7, expectedRevision: 2 });
    expect(preview).toMatchObject({ status: 'succeeded' });
    const reviewed = (preview as { status: string; result: { compatible: boolean; changes: Array<{ field: string; from: unknown; to: unknown }>; expectedSnapshot: string; targetRevision: number; definition: CanonicalTypeDefinition } }).result;
    expect(reviewed.compatible).toBe(true);
    expect(reviewed.changes).toEqual([{ field: 'layout', from: prior.layout, to: laterLayout }]);
    expect(reviewed.targetRevision).toBe(7);
    expect(reviewed.definition).toEqual(target);

    const write = database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ definition: target }], [{ revision: 3 }], []);
    const restored = await command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 7, expectedRevision: 2, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true,
    });
    expect(restored).toMatchObject({ status: 'succeeded' });
    expect((restored as { result: { revision: number; definition: CanonicalTypeDefinition } }).result).toMatchObject({ revision: 3, definition: target });
    expect(write).toHaveBeenCalledTimes(5);
  });

  it('requires reviewed confirmation and a snapshot before restoring a cleared layout', async () => {
    const target = { ...prior, layout: [] };
    database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ definition: target }], impactRow());
    const preview = await command('content.canonicalTypes.previewRestore', { projectId: 'p', kind: 'characters', targetRevision: 3, expectedRevision: 2 });
    const reviewed = (preview as { result: { requiresClearConfirmation: boolean; expectedSnapshot: string } }).result;
    expect(reviewed.requiresClearConfirmation).toBe(true);

    const unconfirmed = database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ definition: target }]);
    await expect(command('content.canonicalTypes.restore', { projectId: 'p', kind: 'characters', targetRevision: 3, expectedRevision: 2 })).resolves.toMatchObject(failedWith('CONFIRMATION_REQUIRED'));
    expect(unconfirmed).toHaveBeenCalledTimes(3);

    const write = database([{ id: 'p' }], [{ revision: 2, definition: prior }], [{ definition: target }], [{ revision: 3 }], []);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 3, expectedRevision: 2, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true,
    })).resolves.toMatchObject({ status: 'succeeded' });
    expect(write).toHaveBeenCalledTimes(5);
  });

  it('restores fields and migrates missing defaults through the shared canonical writer', async () => {
    const base = defaultCanonicalType('characters');
    const target = design();
    const record = { id: 'c1', name: 'NPC', story_id: 'g', server_version: 2, metadata: {} };
    database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [record], impactRow());
    const preview = await command('content.canonicalTypes.previewRestore', { projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, migrateDefaults: true });
    const reviewed = (preview as { status: string; result: { compatible: boolean; migrationCount: number; conflicts: unknown[]; expectedSnapshot: string; changes: Array<{ field: string }> } }).result;
    expect(reviewed).toMatchObject({ compatible: true, migrationCount: 1, conflicts: [] });
    expect(reviewed.changes.map(change => change.field)).toEqual(expect.arrayContaining(['fields', 'defaults', 'layout']));

    const write = database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [record], [{ revision: 2 }], []);
    const restored = await command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true, migrateDefaults: true,
    });
    expect(restored).toMatchObject({ status: 'succeeded' });
    expect((restored as { result: { revision: number; definition: CanonicalTypeDefinition } }).result).toMatchObject({ revision: 2, definition: target });
    expect(write).toHaveBeenCalledTimes(6);
    expect(patchWorldRecord).toHaveBeenCalledTimes(1);
    expect(patchWorldRecord).toHaveBeenCalledWith(
      'g', 'characters', 'c1',
      { expectedVersion: 2, updates: { metadata: { contentFields: { stats: { hp: 10, armor: 2 } } } }, reason: 'Apply missing built-in field defaults at type revision 2' },
      { role: 'client', id: 'local-client' }, expect.anything(),
    );
  });

  it('rejects a changed record after preview, missing confirmation, missing target and an unchanged target without writes', async () => {
    const base = defaultCanonicalType('characters');
    const target = design();
    database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [{ id: 'c1', name: 'NPC', story_id: 'g', server_version: 2, metadata: {} }], impactRow());
    const preview = await command('content.canonicalTypes.previewRestore', { projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, migrateDefaults: true });
    const snapshot = (preview as { result: { expectedSnapshot: string } }).result.expectedSnapshot;

    const changed = database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [{ id: 'c1', name: 'NPC', story_id: 'g', server_version: 3, metadata: {} }]);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, expectedSnapshot: snapshot, confirmed: true, migrateDefaults: true,
    })).resolves.toMatchObject(failedWith('REVISION_CONFLICT'));
    expect(changed).toHaveBeenCalledTimes(4);
    expect(patchWorldRecord).not.toHaveBeenCalled();

    database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }]);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, expectedSnapshot: snapshot,
    })).resolves.toMatchObject(failedWith('CONFIRMATION_REQUIRED'));

    database([{ id: 'p' }], [{ revision: 1, definition: base }], []);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 99, expectedRevision: 1, expectedSnapshot: snapshot, confirmed: true,
    })).resolves.toMatchObject(failedWith('INVALID_CONTENT'));

    database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: base }]);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 1, expectedRevision: 1, expectedSnapshot: snapshot, confirmed: true,
    })).resolves.toMatchObject(failedWith('INVALID_CONTENT'));
  });

  it('reports restore conflicts and rejects an incompatible restore without writing', async () => {
    const base = defaultCanonicalType('characters');
    const target = design();
    const record = { id: 'c1', name: 'NPC', story_id: 'g', server_version: 2, metadata: { contentFields: { stats: { hp: 'bad' } } } };
    database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [record], impactRow());
    const preview = await command('content.canonicalTypes.previewRestore', { projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, migrateDefaults: true });
    const reviewed = (preview as { result: { compatible: boolean; conflictCount?: number; conflicts: Array<{ id: string; name: string }>; expectedSnapshot: string } }).result;
    expect(reviewed.compatible).toBe(false);
    expect(reviewed.conflicts).toEqual([expect.objectContaining({ id: 'c1', name: 'NPC' })]);

    const blocked = database([{ id: 'p' }], [{ revision: 1, definition: base }], [{ definition: target }], [record]);
    await expect(command('content.canonicalTypes.restore', {
      projectId: 'p', kind: 'characters', targetRevision: 9, expectedRevision: 1, expectedSnapshot: reviewed.expectedSnapshot, confirmed: true, migrateDefaults: true,
    })).resolves.toMatchObject(failedWith('SCHEMA_CONFLICT'));
    expect(blocked).toHaveBeenCalledTimes(4);
    expect(patchWorldRecord).not.toHaveBeenCalled();
  });

  it('does not export a bypass flag and never accepts a restore definition from the caller', () => {
    const source = readFileSync('src/lib/server/engine/canonicalTypes.ts', 'utf8');
    expect(source).not.toMatch(/export[^;\n]*allowDesign/);
    expect(source).not.toMatch(/allowDesign\s*[:=]\s*request/);
    expect(source).toMatch(/select definition from canonical_type_history where project_id=\$\{request\.projectId\} and kind=\$\{request\.kind\} and revision=\$\{request\.targetRevision\}/);
    expect(source).not.toMatch(/saveCanonicalType\([^)]*allowDesign/);
  });
});

describe('portability and MCP parity', () => {
  it('keeps imported historical definitions server selected and rejects conflicting imports before writing', async () => {
    const target = design();
    const existing = { ...defaultCanonicalType('characters'), fields: { other: { kind: 'text' } } };
    const tx = { execute: vi.fn().mockResolvedValueOnce([{ revision: 1, definition: existing }]) };
    await expect(importCanonicalTypes(tx as never, 'p', [{ kind: 'characters', definition: target }])).rejects.toMatchObject({ code: 'SCHEMA_CONFLICT' });
    expect(tx.execute).toHaveBeenCalledTimes(1);

    const fresh = { execute: vi.fn() };
    const rows: unknown[] = [[], [], [], [{ revision: 1 }], []];
    fresh.execute.mockImplementation(async () => rows.length ? rows.shift() : []);
    await expect(importCanonicalTypes(fresh as never, 'p', [{ kind: 'characters', definition: target }])).resolves.toBeUndefined();
    expect(fresh.execute.mock.calls.length).toBeGreaterThanOrEqual(12);
  });

  it('forwards the generic MCP command unchanged so the retired design rejection applies there too', () => {
    const source = readFileSync('scripts/mtherios-mcp.mjs', 'utf8');
    const generic = source.slice(source.indexOf("if (name === 'mtherios_engine_command')"), source.indexOf("if (name === 'mtherios_draft_character_update')"));
    expect(generic).toContain("command,");
    expect(generic).not.toContain('content.canonicalTypes');
    expect(source).toContain("if (command === 'world.delivery' || command === 'world.rival') throw new Error('Local author required.');");
  });
});
