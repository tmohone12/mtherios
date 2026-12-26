import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

vi.mock('$env/dynamic/private', () => ({ env: process.env }));

import { closeDb, getDb } from '$lib/server/db/client';
import { executeEngineCommand } from './command';
import { loadAuthoredGmContext } from '$lib/server/turn/authoredContext';
import { defaultCanonicalType, type CanonicalTypeDefinition } from '$lib/contracts/canonicalTypes';

const databaseUrl = process.env.MYTHENGINE_CANONICAL_TYPES_TEST_DATABASE_URL;
const integration = databaseUrl && /canonical_types_test/i.test(new URL(databaseUrl).pathname) ? describe : describe.skip;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const scratch = databaseUrl ? mkdtempSync(resolve(process.cwd(), '.codex-run', 'canonical-types-retirement-')) : '';
if (databaseUrl) {
  writeFileSync(join(scratch, 'config.json'), '{}');
  Object.assign(process.env, {
    MTHERIOS_CONFIG: join(scratch, 'config.json'),
    MTHERIOS_DATA_ROOT: join(scratch, 'data'),
    MTHERIOS_VAULT_ROOT: join(scratch, 'vaults'),
    MTHERIOS_DEFAULT_VAULT: join(scratch, 'vaults', 'default'),
    MTHERIOS_TURN_JOBS: 'false',
    MTHERIOS_WIKI_AUTO_INDEX: 'false',
    MTHERIOS_WIKI_AUTO_LINT: 'false',
    MTHERIOS_GENERATION_TIMING: 'off',
    WIKI_EMBED_PROVIDER: 'local-hash',
    REPLAY_API_KEY: 'synthetic-only',
  });
}

const trackedProjects: string[] = [];
afterEach(async () => {
  if (!databaseUrl) return;
  for (const id of trackedProjects.splice(0)) await getDb().execute(sql`delete from shelves where id=${id}`);
});
afterAll(async () => {
  if (databaseUrl) await closeDb();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const design = (): CanonicalTypeDefinition => ({
  ...defaultCanonicalType('characters'),
  fields: { stats: { kind: 'object', required: true, fields: { hp: { kind: 'number', required: true }, armor: { kind: 'number' } } } },
  defaults: { stats: { hp: 10, armor: 2 } },
  layout: [{ title: 'Stats', fields: [{ path: 'state.stats.hp', label: 'HP' }] }],
});

let sequence = 0;
async function run(name: string, args: Record<string, unknown>, storyId = '__app__') {
  return executeEngineCommand({ command: name, storyId, clientCommandId: `int_${++sequence}`, args });
}
async function ok<T = Record<string, unknown>>(name: string, args: Record<string, unknown>, storyId = '__app__'): Promise<T> {
  const response = await run(name, args, storyId);
  expect(response, response.error ?? undefined).toMatchObject({ status: 'succeeded' });
  return (response as { result: T }).result;
}
const failure = (response: { status: string; errorDetails?: { code?: string } }) => response.errorDetails?.code;

async function fixture() {
  const projectId = `ctp_${randomUUID()}`, gameId = `ctg_${randomUUID()}`;
  const db = getDb();
  await db.execute(sql`insert into shelves(id,name,slug) values(${projectId},'Built-in type retirement fixture',${projectId})`);
  await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${projectId},'Disposable story')`);
  trackedProjects.push(projectId);
  return { projectId, gameId };
}

type View = { record: { id: string; name: string; description?: string }; revision: { metadataRevision: number; recordVersion: number; adapterVersion: 1 } };
async function createCharacter(projectId: string, gameId: string, name: string): Promise<View> {
  return ok<View>('content.canonical.create', { projectId, gameId, kind: 'characters', fields: { name } });
}
async function editCharacter(projectId: string, gameId: string, view: View, changes: { updates?: Record<string, unknown>; metadata?: Record<string, unknown> }): Promise<View> {
  return ok<View>('content.canonical.edit', { projectId, gameId, kind: 'characters', id: view.record.id, expected: view.revision, ...changes });
}
async function seedCharactersHistory(projectId: string, current: CanonicalTypeDefinition, currentRevision: number, history: Array<{ revision: number; definition: CanonicalTypeDefinition; reason: string }>) {
  const db = getDb();
  await db.execute(sql`insert into canonical_type_settings(project_id,kind,definition,revision) values(${projectId},'characters',${JSON.stringify(current)}::jsonb,${currentRevision})`);
  for (const row of history) {
    await db.execute(sql`insert into canonical_type_history(project_id,kind,revision,definition,actor,reason) values(${projectId},'characters',${row.revision},${JSON.stringify(row.definition)}::jsonb,'{"role":"client","id":"local-client"}'::jsonb,${row.reason})`);
  }
}
const rows = async (query: ReturnType<typeof sql>) => getDb().execute(query) as Promise<Array<Record<string, any>>>;

integration('built-in type retirement with disposable PostgreSQL', () => {
  it('rejects public design previews/saves under the lock and persists only the requested context mode', async () => {
    const { projectId, gameId } = await fixture();
    const db = getDb();
    const prior = design();
    await seedCharactersHistory(projectId, prior, 2, [
      { revision: 1, definition: defaultCanonicalType('characters'), reason: 'Default layout baseline' },
      { revision: 2, definition: prior, reason: 'Edit built-in type settings' },
    ]);
    const before = await rows(sql`select definition,revision from canonical_type_settings where project_id=${projectId} and kind='characters'`);
    expect(await rows(sql`select count(*)::int as count from canonical_type_history where project_id=${projectId} and kind='characters'`)).toEqual([{ count: 2 }]);

    const changedField = { ...prior, fields: { ...prior.fields, level: { kind: 'number' as const } } };
    expect(failure(await run('content.canonicalTypes.preview', { projectId, kind: 'characters', expectedRevision: 2, definition: changedField }))).toBe('INVALID_CONTENT');
    expect(failure(await run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: changedField }))).toBe('INVALID_CONTENT');
    expect(failure(await run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: { ...prior, fields: {} } }))).toBe('INVALID_CONTENT');
    expect(failure(await run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: prior, migrateDefaults: true }))).toBe('INVALID_CONTENT');
    expect(failure(await run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: { ...prior, gmContextMode: 'pinned' } }, gameId))).toBe('SCOPE_DENIED');
    expect(failure(await run('content.canonicalTypes.save', { projectId: 'missing_project', kind: 'characters', expectedRevision: 0, definition: defaultCanonicalType('characters') }))).toBe('SCOPE_DENIED');
    expect(await rows(sql`select definition,revision from canonical_type_settings where project_id=${projectId} and kind='characters'`)).toEqual(before);
    expect(await rows(sql`select count(*)::int as count from canonical_type_history where project_id=${projectId} and kind='characters'`)).toEqual([{ count: 2 }]);

    const saved = await ok<{ revision: number; definition: CanonicalTypeDefinition }>('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: { ...prior, gmContextMode: 'pinned' } });
    expect(saved).toMatchObject({ revision: 3, definition: { ...prior, gmContextMode: 'pinned' } });
    const [stored] = await rows(sql`select definition,revision from canonical_type_settings where project_id=${projectId} and kind='characters'`);
    expect(stored).toMatchObject({ revision: 3, definition: { ...prior, gmContextMode: 'pinned' } });
    expect(await rows(sql`select revision,reason from canonical_type_history where project_id=${projectId} and kind='characters' and revision=3`)).toEqual([{ revision: 3, reason: 'Edit built-in type settings' }]);

    const omitted = await ok<{ revision: number; definition: CanonicalTypeDefinition }>('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 3, definition: { layout: prior.layout, gmContextMode: 'partial' } });
    expect(omitted).toMatchObject({ revision: 4, definition: { ...prior, gmContextMode: 'partial' } });
    const [afterOmitted] = await rows(sql`select definition from canonical_type_settings where project_id=${projectId} and kind='characters'`);
    expect(afterOmitted.definition).toMatchObject({ fields: prior.fields, defaults: prior.defaults, layout: prior.layout, gmContextMode: 'partial' });
    expect(failure(await run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 3, definition: { ...prior, gmContextMode: 'searchable' } }))).toBe('REVISION_CONFLICT');

    const fresh = await fixture();
    const atZero = await ok<{ revision: number; definition: CanonicalTypeDefinition }>('content.canonicalTypes.save', { projectId: fresh.projectId, kind: 'characters', expectedRevision: 0, definition: { layout: defaultCanonicalType('characters').layout, gmContextMode: 'pinned', fields: {}, defaults: {} } });
    expect(atZero.revision).toBe(1);
    expect(atZero.definition).toEqual({ ...defaultCanonicalType('characters'), gmContextMode: 'pinned' });
    const [zero] = await rows(sql`select definition,revision from canonical_type_settings where project_id=${fresh.projectId} and kind='characters'`);
    expect(zero.revision).toBe(1);
    expect(zero.definition.fields).toBeUndefined();
    expect(zero.definition.defaults).toBeUndefined();
    expect(await rows(sql`select revision,reason from canonical_type_history where project_id=${fresh.projectId} and kind='characters' order by revision`)).toEqual([
      { revision: 0, reason: 'Default layout baseline' },
      { revision: 1, reason: 'Edit built-in type settings' },
    ]);
    expect(await rows(sql`select definition,revision from canonical_type_settings where project_id=${fresh.projectId} and kind='characters'`)).toHaveLength(1);
  }, 60_000);

  it('restores a server-selected historical layout and migrates defaults in one reviewed transaction', async () => {
    const { projectId, gameId } = await fixture();
    const db = getDb();
    const record = await createCharacter(projectId, gameId, 'Mira');
    const target = design();
    const current = defaultCanonicalType('characters');
    await seedCharactersHistory(projectId, current, 2, [
      { revision: 1, definition: target, reason: 'Legacy design revision' },
      { revision: 2, definition: current, reason: 'Edit built-in type settings' },
    ]);
    const preview = await ok<{ compatible: boolean; migrationCount: number; changes: Array<{ field: string }>; expectedSnapshot: string }>('content.canonicalTypes.previewRestore', { projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, migrateDefaults: true });
    expect(preview.compatible).toBe(true);
    expect(preview.migrationCount).toBe(1);
    expect(preview.changes.map(change => change.field)).toEqual(expect.arrayContaining(['fields', 'defaults', 'layout']));

    await db.execute(sql`update entities set metadata=jsonb_set(coalesce(metadata,'{}'::jsonb),'{note}','"changed-after-preview"'::jsonb), server_version=server_version+1 where id=${record.record.id}`);
    expect(failure(await run('content.canonicalTypes.restore', { projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, expectedSnapshot: preview.expectedSnapshot, confirmed: true, migrateDefaults: true }))).toBe('REVISION_CONFLICT');
    expect(await rows(sql`select revision from canonical_type_settings where project_id=${projectId} and kind='characters'`)).toEqual([{ revision: 2 }]);
    expect((await rows(sql`select metadata from entities where id=${record.record.id}`))[0].metadata.contentFields).toBeUndefined();

    const freshPreview = await ok<{ expectedSnapshot: string; compatible: boolean; migrationCount: number }>('content.canonicalTypes.previewRestore', { projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, migrateDefaults: true });
    expect(freshPreview).toMatchObject({ compatible: true, migrationCount: 1 });
    expect(failure(await run('content.canonicalTypes.restore', { projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, expectedSnapshot: freshPreview.expectedSnapshot }))).toBe('CONFIRMATION_REQUIRED');
    const restored = await ok<{ revision: number; definition: CanonicalTypeDefinition }>('content.canonicalTypes.restore', { projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, expectedSnapshot: freshPreview.expectedSnapshot, confirmed: true, migrateDefaults: true });
    expect(restored).toMatchObject({ revision: 3, definition: target });
    const [settings] = await rows(sql`select definition,revision from canonical_type_settings where project_id=${projectId} and kind='characters'`);
    expect(settings).toMatchObject({ revision: 3, definition: target });
    expect(await rows(sql`select revision,reason from canonical_type_history where project_id=${projectId} and kind='characters' and revision=3`)).toEqual([{ revision: 3, reason: 'Restore built-in type revision 1' }]);
    const [entity] = await rows(sql`select metadata,server_version from entities where id=${record.record.id}`);
    expect(entity.metadata.contentFields).toEqual({ stats: { hp: 10, armor: 2 } });
    expect(entity.metadata.note).toBe('changed-after-preview');
    expect(Number(entity.server_version)).toBeGreaterThan(1);
    expect((await rows(sql`select reason from state_patches where story_id=${gameId} and reason=${'Apply missing built-in field defaults at type revision 3'}`)).length).toBeGreaterThan(0);

    const conflict = await fixture();
    const bad = await createCharacter(conflict.projectId, conflict.gameId, 'Orin');
    await getDb().execute(sql`update entities set metadata=${JSON.stringify({ contentFields: { stats: { hp: 'bad' } } })}::jsonb where id=${bad.record.id}`);
    await seedCharactersHistory(conflict.projectId, current, 2, [
      { revision: 1, definition: target, reason: 'Legacy design revision' },
      { revision: 2, definition: current, reason: 'Edit built-in type settings' },
    ]);
    const blockedPreview = await ok<{ compatible: boolean; conflicts: Array<{ id: string }>; expectedSnapshot: string }>('content.canonicalTypes.previewRestore', { projectId: conflict.projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, migrateDefaults: true });
    expect(blockedPreview.compatible).toBe(false);
    expect(blockedPreview.conflicts).toEqual([expect.objectContaining({ id: bad.record.id })]);
    expect(failure(await run('content.canonicalTypes.restore', { projectId: conflict.projectId, kind: 'characters', targetRevision: 1, expectedRevision: 2, expectedSnapshot: blockedPreview.expectedSnapshot, confirmed: true, migrateDefaults: true }))).toBe('SCHEMA_CONFLICT');
    expect(await rows(sql`select revision from canonical_type_settings where project_id=${conflict.projectId} and kind='characters'`)).toEqual([{ revision: 2 }]);
  }, 60_000);

  it('keeps inherited and explicit GM context, per-record overrides and type freshness working', async () => {
    const { projectId, gameId } = await fixture();
    await createCharacter(projectId, gameId, 'Mira');
    let explicit = await createCharacter(projectId, gameId, 'Orin');
    const pinned = await ok<{ revision: number; definition: CanonicalTypeDefinition }>('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 0, definition: { ...defaultCanonicalType('characters'), gmContextMode: 'pinned' } });
    expect(pinned.revision).toBe(1);
    explicit = await editCharacter(projectId, gameId, explicit, { metadata: { gmContextMode: 'searchable' } });
    const ctx = { story: { id: gameId, shelfId: projectId }, recentEntries: [], scenePov: null };
    const first = await loadAuthoredGmContext(ctx as never);
    expect(first.records.map(entry => entry.title)).toEqual(['Mira']);
    expect(first.records[0].mode).toBe('pinned');

    const searchable = await ok<{ revision: number }>('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 1, definition: { ...defaultCanonicalType('characters'), gmContextMode: 'searchable' } });
    expect(searchable.revision).toBe(2);
    const inheritedNow = await loadAuthoredGmContext(ctx as never);
    expect(inheritedNow.records).toEqual([]);
    expect(inheritedNow.fingerprint).not.toBe(first.fingerprint);

    const explicitPinned = await editCharacter(projectId, gameId, explicit, { metadata: { gmContextMode: 'pinned' } });
    expect(explicitPinned.revision.metadataRevision).toBeGreaterThan(2);
    const second = await loadAuthoredGmContext(ctx as never);
    expect(second.records.map(entry => entry.title)).toEqual(['Orin']);
    expect(second.records[0].mode).toBe('pinned');

    const changed = await createCharacter(projectId, gameId, 'Talin');
    const edited = await editCharacter(projectId, gameId, changed, { updates: { description: 'Changed description' } });
    const stalePreview = await ok<{ expectedSnapshot: string }>('content.canonical.previewRestore', { projectId, gameId, kind: 'characters', id: changed.record.id, targetRevision: 1, expected: edited.revision });
    const contextSave = await ok<{ revision: number }>('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 2, definition: { ...defaultCanonicalType('characters'), gmContextMode: 'partial' } });
    expect(contextSave.revision).toBe(3);
    expect(failure(await run('content.canonical.restore', { projectId, gameId, kind: 'characters', id: changed.record.id, targetRevision: 1, expected: edited.revision, expectedSnapshot: stalePreview.expectedSnapshot, confirmed: true }))).toBe('REVISION_CONFLICT');
    const [still] = await rows(sql`select description from entities where id=${changed.record.id}`);
    expect(still.description).toBe('Changed description');
  }, 60_000);

  it('serializes concurrent context saves under the project lock so exactly one wins', async () => {
    const { projectId } = await fixture();
    const definition = defaultCanonicalType('characters');
    const [a, b] = await Promise.all([
      run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 0, definition: { ...definition, gmContextMode: 'pinned' } }),
      run('content.canonicalTypes.save', { projectId, kind: 'characters', expectedRevision: 0, definition: { ...definition, gmContextMode: 'partial' } }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['failed', 'succeeded']);
    const failed = a.status === 'failed' ? a : b;
    expect(failure(failed)).toBe('REVISION_CONFLICT');
    expect(await rows(sql`select revision from canonical_type_settings where project_id=${projectId} and kind='characters'`)).toEqual([{ revision: 1 }]);
    expect(await rows(sql`select revision from canonical_type_history where project_id=${projectId} and kind='characters' order by revision`)).toEqual([{ revision: 0 }, { revision: 1 }]);
  }, 60_000);

  it('preserves export/import portability and aborts a conflicting import with its whole transaction', async () => {
    const source = await fixture();
    const target = await fixture();
    const targetDesign = design();
    await seedCharactersHistory(source.projectId, targetDesign, 1, [{ revision: 1, definition: targetDesign, reason: 'Legacy stored definition' }]);
    const bundle = await ok<{ canonicalTypes: Array<{ kind: string; definition: CanonicalTypeDefinition }> }>('content.export', { projectId: source.projectId });
    expect(bundle.canonicalTypes).toContainEqual({ kind: 'characters', definition: targetDesign });
    const preview = await ok<{ ready: boolean }>('content.import.preview', { projectId: target.projectId, bundle });
    expect(preview.ready).toBe(true);
    await ok('content.import', { projectId: target.projectId, bundle });
    const [imported] = await rows(sql`select definition,revision from canonical_type_settings where project_id=${target.projectId} and kind='characters'`);
    expect(imported).toMatchObject({ revision: 1, definition: targetDesign });
    expect(await rows(sql`select revision,reason from canonical_type_history where project_id=${target.projectId} and kind='characters' order by revision`)).toEqual([
      { revision: 0, reason: 'Default layout baseline' },
      { revision: 1, reason: 'Imported built-in type settings' },
    ]);

    const conflictingBundle = structuredClone(bundle);
    conflictingBundle.canonicalTypes[0].definition = { ...targetDesign, fields: { ...targetDesign.fields, level: { kind: 'number' } } };
    expect(failure(await run('content.import', { projectId: target.projectId, bundle: conflictingBundle }))).toBe('SCHEMA_CONFLICT');
    expect(await rows(sql`select definition,revision from canonical_type_settings where project_id=${target.projectId} and kind='characters'`)).toEqual([{ definition: targetDesign, revision: 1 }]);
    expect(await rows(sql`select count(*)::int as count from canonical_type_history where project_id=${target.projectId} and kind='characters'`)).toEqual([{ count: 2 }]);
  }, 60_000);
});
