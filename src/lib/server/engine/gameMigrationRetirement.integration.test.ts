import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

vi.mock('$env/dynamic/private', () => ({ env: process.env }));

import { closeDb, getDb } from '$lib/server/db/client';
import { executeEngineCommand } from './command';
import { getMtheriosAppConfig } from '$lib/server/app/config';
import { storeImageAsset } from './imageAssets';
import { portraitAssetUrl } from './portraitAssetPortability';
import { exportBackendStory } from '$lib/server/memory/canonical';

const databaseUrl = process.env.MYTHENGINE_GAME_MIGRATION_TEST_DATABASE_URL;
const integration = databaseUrl && /game_migration_test/i.test(new URL(databaseUrl).pathname) ? describe : describe.skip;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const scratch = databaseUrl ? mkdtempSync(resolve(process.cwd(), '.codex-run', 'game-migration-retirement-')) : '';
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

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
const trackedProjects: string[] = [];
const trackedStories: string[] = [];
afterEach(async () => {
  if (!databaseUrl) return;
  const db = getDb();
  for (const id of trackedStories.splice(0)) await db.execute(sql`delete from stories where id=${id}`);
  for (const id of trackedProjects.splice(0)) await db.execute(sql`delete from shelves where id=${id}`);
});
afterAll(async () => {
  if (databaseUrl) await closeDb();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const RETIRED_COMMANDS = ['content.games.previewMove', 'content.games.move'] as const;
let sequence = 0;
async function run(name: string, args: Record<string, unknown>, storyId = '__app__') {
  return executeEngineCommand({ command: name, storyId, clientCommandId: `gm_int_${++sequence}`, args });
}
async function ok<T = Record<string, any>>(name: string, args: Record<string, unknown>, storyId = '__app__'): Promise<T> {
  const response = await run(name, args, storyId);
  expect(response, response.error ?? undefined).toMatchObject({ status: 'succeeded' });
  return (response as { result: T }).result;
}
const rows = async (query: ReturnType<typeof sql>) => getDb().execute(query) as Promise<Array<Record<string, any>>>;
const failureText = (response: { status: string; error?: string | null; errorDetails?: unknown }) => response.error;

async function assetFiles() {
  try { return (await readdir(join(getMtheriosAppConfig().dataRoot, 'uploads', 'assets'))).sort(); }
  catch { return []; }
}

async function seedMoveFixture() {
  const db = getDb();
  const sourceProject = `gms_${randomUUID()}`;
  const targetProject = `gmt_${randomUUID()}`;
  const gameId = `gmg_${randomUUID()}`;
  trackedProjects.push(sourceProject, targetProject);
  trackedStories.push(gameId);
  await db.execute(sql`insert into shelves(id,name,slug) values(${sourceProject},'Move source',${sourceProject}),(${targetProject},'Move target',${targetProject})`);
  await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${sourceProject},'Disposable move game')`);
  const typeId = randomUUID();
  await db.execute(sql`insert into content_types(id,project_id,key,extension,name,definition) values(${typeId},${sourceProject},'notes','note','Notes','{"fields":{},"layout":[],"defaults":{},"gmContextMode":"searchable"}'::jsonb)`);
  const cover = await storeImageAsset({ projectId: sourceProject, gameId, bytes: png, visibility: 'public' });
  const itemId = randomUUID();
  await db.execute(sql`insert into content_items(id,project_id,game_id,type_id,title,slug,data,visibility,cover_asset_id,cover_revision,revision)
    values(${itemId},${sourceProject},${gameId},${typeId},'Game note','game-note','{}'::jsonb,'public',${cover.id},1,1)`);
  const sharedAsset = await storeImageAsset({ projectId: sourceProject, bytes: png, visibility: 'public' });
  const sharedItemId = randomUUID();
  await db.execute(sql`insert into content_items(id,project_id,type_id,title,slug,data,visibility,cover_asset_id,cover_revision,revision)
    values(${sharedItemId},${sourceProject},${typeId},'Shared rule','shared-rule','{}'::jsonb,'public',${sharedAsset.id},1,1)`);
  await db.execute(sql`insert into content_folders(id,project_id,game_id,path) values(${randomUUID()},${sourceProject},${gameId},'Rules')`);
  const portraitAsset = await storeImageAsset({ projectId: sourceProject, gameId, bytes: png, visibility: 'public' });
  const characterId = randomUUID();
  await db.execute(sql`insert into entities(id,story_id,type,name,visibility,state)
    values(${characterId},${gameId},'character','Mira','public',${JSON.stringify({ portrait: portraitAssetUrl(portraitAsset.id, { projectId: sourceProject, gameId }) })}::jsonb)`);
  await db.execute(sql`update canonical_content set folder='', slug='mira', gm_context_mode='pinned'
    where project_id=${sourceProject} and game_id=${gameId} and kind='characters' and record_id=${characterId}`);
  const chatAsset = await storeImageAsset({ projectId: sourceProject, gameId, bytes: png, visibility: 'public' });
  await db.execute(sql`insert into story_entries(id,story_id,type,content,position,metadata,server_version)
    values(${randomUUID()},${gameId},'user_action','Show the cover',1,'{"clientTurnId":"gm-move-turn"}'::jsonb,1)`);
  await db.execute(sql`insert into story_image_cards(id,project_id,game_id,client_turn_id,call_id,tool,asset_id,applied)
    values(${`story_image_${randomUUID()}`},${sourceProject},${gameId},'gm-move-turn','gm-move-call','generateImage',${chatAsset.id},false)`);
  return { sourceProject, targetProject, gameId, typeId, itemId, sharedItemId, coverAssetId: cover.id, sharedAssetId: sharedAsset.id, portraitAssetId: portraitAsset.id, chatAssetId: chatAsset.id, characterId };
}

async function moveSnapshot(projects: string[], gameId: string) {
  const db = getDb();
  const list = sql.join(projects.map(id => sql`${id}`), sql`,`);
  return JSON.parse(JSON.stringify({
    shelves: await rows(sql`select * from shelves where id in (${list}) order by id`),
    stories: await rows(sql`select * from stories where id=${gameId}`),
    contentTypes: await rows(sql`select * from content_types where project_id in (${list}) order by id`),
    contentItems: await rows(sql`select * from content_items where project_id in (${list}) order by id`),
    contentFolders: await rows(sql`select * from content_folders where project_id in (${list}) order by id`),
    contentRevisions: await rows(sql`select * from content_revisions where project_id in (${list}) order by id`),
    canonicalContent: await rows(sql`select * from canonical_content where project_id in (${list}) order by id`),
    canonicalContentHistory: await rows(sql`select h.* from canonical_content_history h join canonical_content c on c.id=h.content_id where c.project_id in (${list}) order by h.content_id,h.revision`),
    canonicalTypeSettings: await rows(sql`select * from canonical_type_settings where project_id in (${list}) order by project_id,kind`),
    canonicalTypeHistory: await rows(sql`select * from canonical_type_history where project_id in (${list}) order by project_id,kind,revision`),
    entities: await rows(sql`select * from entities where story_id=${gameId} order by id`),
    statePatches: await rows(sql`select * from state_patches where story_id=${gameId} order by id`),
    patchProposals: await rows(sql`select * from patch_proposals where story_id=${gameId} order by id`),
    assets: await rows(sql`select * from assets where project_id in (${list}) order by id`),
    storyImageCards: await rows(sql`select * from story_image_cards where game_id=${gameId} order by id`),
    storyEntries: await rows(sql`select * from story_entries where story_id=${gameId} order by id`),
    backendJobs: await rows(sql`select * from backend_jobs where story_id=${gameId} order by id`),
    syncOps: await rows(sql`select * from sync_ops where story_id=${gameId} order by id`),
  }));
}

integration('retired cross-shelf story moves with disposable PostgreSQL', () => {
  it('rejects stale commands in app and game scopes without mutating ownership, history, assets, jobs or sync', async () => {
    const fixture = await seedMoveFixture();
    const before = await moveSnapshot([fixture.sourceProject, fixture.targetProject], fixture.gameId);
    const filesBefore = await assetFiles();
    const args = { projectId: fixture.sourceProject, gameId: fixture.gameId, destinationProjectId: fixture.targetProject, sharedItemIds: [fixture.sharedItemId] };

    const responses: Array<{ name: string; storyId: string; response: Awaited<ReturnType<typeof run>> }> = [];
    let previewSnapshot = 'a'.repeat(64);
    for (const name of RETIRED_COMMANDS) {
      for (const storyId of ['__app__', fixture.gameId]) {
        const requestArgs = name === 'content.games.move' ? { ...args, expectedSnapshot: previewSnapshot } : args;
        const response = await run(name, requestArgs, storyId);
        responses.push({ name, storyId, response });
        const expectedSnapshot = (response as { result?: { expectedSnapshot?: string } }).result?.expectedSnapshot;
        if (name === 'content.games.previewMove' && expectedSnapshot) previewSnapshot = expectedSnapshot;
      }
    }
    for (const { name, storyId, response } of responses) {
      expect.soft(response, `${name}@${storyId}`).toMatchObject({ status: 'failed' });
      expect.soft(failureText(response), `${name}@${storyId}`).toBe(`Unknown engine command: ${name}`);
      expect.soft((response as { errorDetails?: unknown }).errorDetails, `${name}@${storyId}`).toBeUndefined();
    }
    expect(await moveSnapshot([fixture.sourceProject, fixture.targetProject], fixture.gameId)).toEqual(before);
    expect(await assetFiles()).toEqual(filesBefore);

    // Active controls on the same fixture through the same engine boundary still work.
    const shelves = await ok<{ shelves: Array<{ id: string }> }>('shelf.list', {});
    expect(shelves.shelves.map(shelf => shelf.id)).toEqual(expect.arrayContaining([fixture.sourceProject, fixture.targetProject]));
    const stories = await ok<{ stories: Array<{ id: string }> }>('story.list', { shelfId: fixture.sourceProject });
    expect(stories.stories.map(story => story.id)).toContain(fixture.gameId);
    const folders = await ok<{ paths: string[] }>('content.folders.list', { projectId: fixture.sourceProject, gameId: fixture.gameId }, fixture.gameId);
    expect(folders.paths).toContain('Rules');
    const list = await ok<{ items: Array<{ id: string }> }>('content.list', { projectId: fixture.sourceProject, gameId: fixture.gameId }, fixture.gameId);
    expect(list.items.map(item => item.id)).toContain(fixture.itemId);
    const exported = await ok<{ assets: Array<{ id: string }>; items: Array<{ id: string }> }>('content.export', { projectId: fixture.sourceProject, gameId: fixture.gameId }, fixture.gameId);
    expect(exported.assets.map(asset => asset.id)).toContain(fixture.coverAssetId);
    expect(exported.items.map(item => item.id)).toContain(fixture.itemId);
    const canonical = await ok<{ record: { name: string }; envelope: { gm_context_mode: string } }>('content.canonical', { projectId: fixture.sourceProject, gameId: fixture.gameId, kind: 'characters', id: fixture.characterId }, fixture.gameId);
    expect(canonical.record.name).toBe('Mira');
    expect(canonical.envelope.gm_context_mode).toBe('pinned');
  }, 60_000);

  it('keeps shelf selection and content authoring, history, folder and GM context controls working', async () => {
    const db = getDb();
    const projectId = `gmc_${randomUUID()}`;
    const gameId = `gmg_${randomUUID()}`;
    trackedProjects.push(projectId);
    trackedStories.push(gameId);
    await db.execute(sql`insert into shelves(id,name,slug) values(${projectId},'Control shelf',${projectId})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${projectId},'Control game')`);
    const shelves = await ok<{ shelves: Array<{ id: string }> }>('shelf.list', {});
    expect(shelves.shelves.map(shelf => shelf.id)).toContain(projectId);
    const stories = await ok<{ stories: Array<{ id: string }> }>('story.list', { shelfId: projectId });
    expect(stories.stories.map(story => story.id)).toContain(gameId);

    const savedType = await ok<{ type: { id: string; revision: number } }>('content.types.save', {
      projectId, key: 'notes', extension: 'note', name: 'Notes',
      definition: { fields: { text: { kind: 'longtext' } }, layout: [], defaults: { text: '' }, gmContextMode: 'searchable' },
    });
    const created = await ok<{ item: { id: string; revision: number; type_revision: number } }>('content.write', {
      projectId, gameId, typeId: savedType.type.id, expectedTypeRevision: 1,
      title: 'Field note', description: '', folder: '', slug: 'field-note', data: { text: 'first' }, visibility: 'gm', gmContextMode: 'searchable',
    });
    const updated = await ok<{ item: { revision: number; gm_context_mode: string } }>('content.update', {
      projectId, gameId, id: created.item.id, expectedRevision: created.item.revision, expectedTypeRevision: created.item.type_revision,
      changes: { gmContextMode: 'pinned' },
    });
    expect(updated.item).toMatchObject({ revision: 2, gm_context_mode: 'pinned' });

    const history = await ok<{ revisions: Array<{ revision: number }> }>('content.history', { projectId, gameId, targetKind: 'item', id: created.item.id }, gameId);
    expect(history.revisions.map(revision => revision.revision)).toEqual([2, 1]);
    const preview = await ok<{ compatible: boolean; expectedSnapshot: string; changes: Array<{ field: string; from: unknown; to: unknown }> }>(
      'content.history.previewRestore', { projectId, gameId, targetKind: 'item', id: created.item.id, targetRevision: 1, expectedRevision: 2 }, gameId);
    expect(preview.compatible).toBe(true);
    expect(preview.changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'gm_context_mode', from: 'pinned', to: 'searchable' })]));
    const restored = await ok<{ item: { revision: number; gm_context_mode: string } }>('content.history.restore', {
      projectId, gameId, targetKind: 'item', id: created.item.id, targetRevision: 1, expectedRevision: 2, expectedSnapshot: preview.expectedSnapshot, confirmed: true,
    }, gameId);
    expect(restored.item).toMatchObject({ revision: 3, gm_context_mode: 'searchable' });

    await ok('content.folders.create', { projectId, gameId, path: 'Notes' }, gameId);
    const folderPreview = await ok<{ expectedSnapshot: string }>('content.folders.previewMove', { projectId, gameId, from: 'Notes', to: 'Filed' }, gameId);
    await ok('content.folders.move', { projectId, gameId, from: 'Notes', to: 'Filed', expectedSnapshot: folderPreview.expectedSnapshot }, gameId);
    const folders = await ok<{ paths: string[] }>('content.folders.list', { projectId, gameId }, gameId);
    expect(folders.paths).toEqual(expect.arrayContaining(['Filed']));
    expect(folders.paths).not.toContain('Notes');
    const moved = await ok<{ item: { folder: string; slug: string; revision: number } }>('content.organize', {
      projectId, gameId, id: created.item.id, expectedRevision: 3, expectedTypeRevision: 1, operation: 'move', folder: '', slug: 'field-note-moved',
    }, gameId);
    expect(moved.item).toMatchObject({ folder: '', slug: 'field-note-moved', revision: 4 });

    const canonical = await ok<{ record: { id: string; name: string }; revision: { metadataRevision: number; recordVersion: number; adapterVersion: 1 } }>(
      'content.canonical.create', { projectId, gameId, kind: 'characters', fields: { name: 'Mira' } });
    expect(canonical.record.name).toBe('Mira');
    const editedCanonical = await ok<{ envelope: { gm_context_mode: string } }>('content.canonical.edit', {
      projectId, gameId, kind: 'characters', id: canonical.record.id, expected: canonical.revision, metadata: { gmContextMode: 'pinned' },
    });
    expect(editedCanonical.envelope.gm_context_mode).toBe('pinned');
    const canonicalHistory = await ok<{ revisions: Array<{ revision: number }> }>('content.canonical.history', {
      projectId, gameId, kind: 'characters', id: canonical.record.id,
    });
    expect(canonicalHistory.revisions.length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('keeps an already-moved save readable, portable, history-compatible and untouched by stale move commands', async () => {
    const db = getDb();
    const sourceProject = `gmo_src_${randomUUID()}`;
    const targetProject = `gmo_dst_${randomUUID()}`;
    const gameId = `gmo_game_${randomUUID()}`;
    const typeId = randomUUID();
    const itemId = randomUUID();
    const characterId = randomUUID();
    const locationId = randomUUID();
    trackedProjects.push(sourceProject, targetProject);
    trackedStories.push(gameId);
    await db.execute(sql`insert into shelves(id,name,slug) values(${sourceProject},'Move origin',${sourceProject}),(${targetProject},'Moved save',${targetProject})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${targetProject},'Already moved game')`);
    await db.execute(sql`insert into content_types(id,project_id,key,extension,name,definition) values(${typeId},${targetProject},'portrait','monster','Portrait','{"fields":{},"layout":[],"defaults":{},"gmContextMode":"searchable"}'::jsonb)`);
    const priorCover = await storeImageAsset({ projectId: targetProject, gameId, bytes: png, visibility: 'public' });
    const cover = await storeImageAsset({ projectId: targetProject, gameId, bytes: png, visibility: 'public' });
    await db.execute(sql`insert into content_items(id,project_id,game_id,type_id,title,slug,data,visibility,cover_asset_id,cover_revision,revision)
      values(${itemId},${targetProject},${gameId},${typeId},'Goblin','goblin','{}'::jsonb,'public',${cover.id},2,2)`);
    const snapshot = (revision: number, title: string, coverAssetId: string) => ({ id: itemId, project_id: targetProject, game_id: gameId,
      type_id: typeId, title, description: '', folder: '', slug: 'goblin', data: {}, gm_context_mode: null, branch_id: null, pov_character: null,
      visibility: 'public', revision, cover_asset_id: coverAssetId, cover_revision: revision, deleted_at: null });
    await db.execute(sql`insert into content_revisions(id,project_id,target_kind,target_id,revision,prior_revision,type_revision,snapshot,actor,reason) values
      (${randomUUID()},${targetProject},'item',${itemId},1,null,1,${JSON.stringify(snapshot(1, 'Goblin Scout', priorCover.id))}::jsonb,'{"role":"client","id":"local-client"}'::jsonb,'Create document'),
      (${randomUUID()},${targetProject},'item',${itemId},2,1,1,${JSON.stringify(snapshot(2, 'Goblin', cover.id))}::jsonb,'{"role":"client","id":"local-client"}'::jsonb,${'Move game from project ' + sourceProject})`);
    const portraitAsset = await storeImageAsset({ projectId: targetProject, gameId, bytes: png, visibility: 'public' });
    const pictureAsset = await storeImageAsset({ projectId: targetProject, gameId, bytes: png, visibility: 'public' });
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility,state)
      values(${characterId},${gameId},'character','Mira','public',${JSON.stringify({ portrait: portraitAssetUrl(portraitAsset.id, { projectId: targetProject, gameId }) })}::jsonb)`);
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility,state)
      values(${locationId},${gameId},'location','Storm Harbor','public',${JSON.stringify({ picture: portraitAssetUrl(pictureAsset.id, { projectId: targetProject, gameId }) })}::jsonb)`);
    await db.execute(sql`update canonical_content set folder='', slug='mira', gm_context_mode='pinned', revision=2
      where project_id=${targetProject} and game_id=${gameId} and kind='characters' and record_id=${characterId}`);
    await db.execute(sql`insert into sync_ops(id,story_id,type,payload,client_version,status)
      values(${randomUUID()},${gameId},'project_migration',${JSON.stringify({ sourceProjectId: sourceProject, destinationProjectId: targetProject, sharedIds: {}, typeIds: {}, expectedSnapshot: 'a'.repeat(64) })}::jsonb,2,'applied')`);
    await db.execute(sql`insert into backend_jobs(id,project_id,story_id,type,payload,status,max_attempts)
      values(${randomUUID()},${targetProject},${gameId},'sync_story_vault',${JSON.stringify({ serverVersion: 3, reason: 'project-migration' })}::jsonb,'completed',3)`);

    const list = await ok<{ items: Array<{ id: string; cover_asset_id: string }> }>('content.list', { projectId: targetProject, gameId }, gameId);
    expect(list.items.find(item => item.id === itemId)?.cover_asset_id).toBe(cover.id);
    const history = await ok<{ revisions: Array<{ revision: number; snapshot: { project_id: string } }> }>('content.history', { projectId: targetProject, gameId, targetKind: 'item', id: itemId }, gameId);
    expect(history.revisions.map(revision => revision.revision)).toEqual([2, 1]);
    expect(history.revisions[0].snapshot.project_id).toBe(targetProject);
    const preview = await ok<{ compatible: boolean; expectedSnapshot: string; changes: Array<{ field: string; from: unknown; to: unknown }> }>(
      'content.history.previewRestore', { projectId: targetProject, gameId, targetKind: 'item', id: itemId, targetRevision: 1, expectedRevision: 2 }, gameId);
    expect(preview.compatible).toBe(true);
    expect(preview.changes).toEqual([{ field: 'title', from: 'Goblin', to: 'Goblin Scout' }]);
    const restored = await ok<{ item: { title: string; revision: number; cover_asset_id: string } }>('content.history.restore', {
      projectId: targetProject, gameId, targetKind: 'item', id: itemId, targetRevision: 1, expectedRevision: 2, expectedSnapshot: preview.expectedSnapshot, confirmed: true,
    }, gameId);
    expect(restored.item).toMatchObject({ title: 'Goblin Scout', revision: 3, cover_asset_id: cover.id });

    const canonical = await ok<{ record: { name: string }; envelope: { gm_context_mode: string } }>('content.canonical', { projectId: targetProject, gameId, kind: 'characters', id: characterId }, gameId);
    expect(canonical.record.name).toBe('Mira');
    expect(canonical.envelope.gm_context_mode).toBe('pinned');
    const canonicalHistory = await ok<{ revisions: Array<{ revision: number }> }>('content.canonical.history', { projectId: targetProject, gameId, kind: 'characters', id: characterId });
    expect(canonicalHistory.revisions.map(revision => revision.revision)).toEqual([1]);

    const bundle = await ok<{ assets: Array<{ id: string }>; revisions: Array<{ targetId: string; revision: number }>; items: Array<{ id: string }> }>(
      'content.export', { projectId: targetProject, gameId }, gameId);
    expect(bundle.assets.map(asset => asset.id)).toEqual(expect.arrayContaining([cover.id, priorCover.id]));
    expect(bundle.revisions.filter(revision => revision.targetId === itemId).map(revision => revision.revision)).toEqual([1, 2, 3]);
    expect(bundle.items.map(item => item.id)).toContain(itemId);

    const storyBundle = await exportBackendStory(gameId);
    expect(new Set(storyBundle.portraitAssets?.map(image => image.id))).toEqual(new Set([portraitAsset.id, pictureAsset.id]));

    const freshProject = `gmo_new_${randomUUID()}`;
    const freshGame = `gmo_new_game_${randomUUID()}`;
    trackedProjects.push(freshProject);
    trackedStories.push(freshGame);
    await db.execute(sql`insert into shelves(id,name,slug) values(${freshProject},'Fresh copy',${freshProject})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${freshGame},${freshProject},'Fresh copy game')`);
    const imported = await ok<{ itemIds: Record<string, string>; assetIds: Record<string, string> }>('content.import', { projectId: freshProject, gameId: freshGame, bundle }, freshGame);
    expect(imported.itemIds[itemId]).toBeTruthy();
    expect(imported.itemIds[itemId]).not.toBe(itemId);
    const [copy] = await rows(sql`select project_id,game_id,title,cover_asset_id from content_items where id=${imported.itemIds[itemId]}`);
    expect(copy).toMatchObject({ project_id: freshProject, game_id: freshGame, title: 'Goblin Scout' });
    expect(imported.assetIds[cover.id]).toBeTruthy();
    expect(copy.cover_asset_id).toBe(imported.assetIds[cover.id]);

    const beforeStale = await moveSnapshot([sourceProject, targetProject, freshProject], gameId);
    for (const name of RETIRED_COMMANDS) for (const storyId of ['__app__', gameId]) {
      const response = await run(name, { projectId: targetProject, gameId, destinationProjectId: sourceProject }, storyId);
      expect(response, `${name}@${storyId}`).toMatchObject({ status: 'failed', error: `Unknown engine command: ${name}` });
    }
    expect(await moveSnapshot([sourceProject, targetProject, freshProject], gameId)).toEqual(beforeStale);
  }, 60_000);
});
