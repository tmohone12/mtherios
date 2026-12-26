import { randomUUID } from 'node:crypto';
import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { getMtheriosAppConfig } from '$lib/server/app/config';
import { closeDb, getDb } from '$lib/server/db/client';
import { importWorldDatabaseBundle } from '$lib/server/db/worldDatabaseImport';
import { exportBackendStory } from '$lib/server/memory/canonical';
import { readImageAsset, storeImageAsset } from './imageAssets';
import { collectPortraitAssetIds, pictureAssetSources, portraitAssetUrl, remapPortraitAssetUrls } from './portraitAssetPortability';
import { locationPictureUrl } from '$lib/contracts/locationLore';
import { saveLocationWorkspace } from './locationRecords';
import { patchWorldRecord } from './worldRecords';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
const integration = process.env.MYTHENGINE_IMAGE_INTEGRATION === '1' ? test : test.skip;

test('only exact generated portrait URLs are collected and remapped inside JSON', () => {
  const id = randomUUID();
  const source = { projectId: 'shelf source', gameId: 'story source' };
  const target = { projectId: 'shelf target', gameId: 'story target' };
  const url = portraitAssetUrl(id, source);
  const data = { state: { portrait: url, external: `https://example.test${url}` }, operations: [{ value: url }] };
  expect([...collectPortraitAssetIds([data], source)]).toEqual([id]);
  const newId = randomUUID();
  expect(remapPortraitAssetUrls(data, source, target, new Map([[id, newId]]))).toEqual({
    state: { portrait: portraitAssetUrl(newId, target), external: data.state.external },
    operations: [{ value: portraitAssetUrl(newId, target) }],
  });
  expect(() => remapPortraitAssetUrls(data, source, target, new Map())).toThrow('missing');
});

test('a location picture is collected for export beside portraits and follows the game on import', () => {
  const source = { projectId: 'shelf source', gameId: 'story source' };
  const target = { projectId: 'shelf target', gameId: 'story target' };
  const [portraitId, pictureId, oldPictureId, itemId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const tables = {
    entities: [
      { id: 'mira', type: 'character', state: { portrait: portraitAssetUrl(portraitId, source) } },
      { id: 'harbor', type: 'location', state: { locationKind: 'district', picture: portraitAssetUrl(pictureId, source) } },
      { id: 'linked', type: 'location', state: { picture: 'https://example.test/linked.jpg' } },
      { id: 'rope', type: 'item', state: { note: portraitAssetUrl(itemId, source) } },
    ],
    statePatches: [{ id: 'patch', operations: [{ op: 'replace', path: '/entities/harbor/state/picture', before: portraitAssetUrl(oldPictureId, source), value: portraitAssetUrl(pictureId, source) }] }],
    patchProposals: [{ id: 'proposal', operations: [], metadata: {} }],
  };
  const sources = pictureAssetSources({ entities: tables.entities, patches: tables.statePatches, proposals: tables.patchProposals });
  // The current picture, the replaced one still named in history, and the portrait all travel; an item's stray link does not.
  expect(collectPortraitAssetIds(sources, source)).toEqual(new Set([portraitId, pictureId, oldPictureId]));
  const imported = new Map([[portraitId, randomUUID()], [pictureId, randomUUID()], [oldPictureId, randomUUID()], [itemId, randomUUID()]]);
  const copy = remapPortraitAssetUrls(tables, source, target, imported);
  expect(locationPictureUrl(copy.entities[1])).toBe(portraitAssetUrl(imported.get(pictureId)!, target));
  expect(locationPictureUrl(copy.entities[2])).toBe('https://example.test/linked.jpg');
  expect(copy.entities[1].state.locationKind).toBe('district');
  expect(JSON.stringify(copy)).not.toContain(encodeURIComponent(source.gameId));
  // A bundle that lost the picture bytes is refused instead of importing a broken link.
  expect(() => remapPortraitAssetUrls(tables, source, target, new Map([[portraitId, randomUUID()]]))).toThrow('missing from the bundle');
});

integration('a location picture upload round-trips through export and import with its bytes', async () => {
  const db = getDb();
  const projectId = `shelf_place_export_${randomUUID()}`;
  const gameId = `story_place_export_${randomUUID()}`;
  const locationId = randomUUID();
  let copiedProjectId: string | null = null;
  const keys: string[] = [];
  try {
    await db.execute(sql`insert into shelves(id,name,slug) values(${projectId},'Place export',${projectId})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${projectId},'Place export game')`);
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility) values(${locationId},${gameId},'location','Storm Harbor','public')`);
    const [story] = await db.execute(sql`select server_version from stories where id=${gameId}`);
    await saveLocationWorkspace(gameId, { locationId, expectedVersion: Number(story.server_version), picture: `data:image/png;base64,${png.toString('base64')}` });
    const [saved] = await db.execute(sql`select state from entities where id=${locationId}`);
    const url = locationPictureUrl(saved)!;
    expect(url).toMatch(/^\/api\/assets\//);
    const sourceAssets = await db.execute(sql`select id,storage_key from assets where project_id=${projectId} and game_id=${gameId}`);
    expect(sourceAssets).toHaveLength(1);
    keys.push(String(sourceAssets[0].storage_key));
    const bundle = await exportBackendStory(gameId);
    expect(bundle.portraitAssets?.map(image => image.id)).toEqual([String(sourceAssets[0].id)]);
    const copied = await importWorldDatabaseBundle({ bundle, options: { preserveIds: false, replaceExisting: false, syncWiki: false } });
    const [copyProject] = await db.execute(sql`select shelf_id from stories where id=${copied.storyId}`);
    copiedProjectId = String(copyProject.shelf_id);
    const [copy] = await db.execute(sql`select state from entities where story_id=${copied.storyId} and type='location' and name='Storm Harbor'`);
    const copyAssets = await db.execute(sql`select id,storage_key from assets where project_id=${copiedProjectId} and game_id=${copied.storyId}`);
    expect(copyAssets).toHaveLength(1);
    keys.push(String(copyAssets[0].storage_key));
    expect(locationPictureUrl(copy)).toBe(portraitAssetUrl(String(copyAssets[0].id), { projectId: copiedProjectId, gameId: copied.storyId }));
    expect(Buffer.from((await readImageAsset({ projectId: copiedProjectId, gameId: copied.storyId, assetId: String(copyAssets[0].id) })).bytes)).toEqual(png);
  } finally {
    await db.execute(sql`delete from shelves where id in (${projectId},${copiedProjectId ?? projectId})`);
    for (const key of keys) await unlink(path.join(getMtheriosAppConfig().dataRoot, 'uploads', 'assets', key)).catch(() => undefined);
  }
});

integration('exports a generated portrait and remaps current and historical URLs on campaign import', async () => {
  const db = getDb();
  const projectId = `shelf_portrait_export_${randomUUID()}`;
  const gameId = `story_portrait_export_${randomUUID()}`;
  const characterId = randomUUID();
  let copiedProjectId: string | null = null;
  const keys: string[] = [];
  try {
    await db.execute(sql`insert into shelves(id,name,slug) values(${projectId},'Portrait export',${projectId})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${projectId},'Portrait export game')`);
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility) values(${characterId},${gameId},'character','Mira','public')`);
    const asset = await storeImageAsset({ projectId, gameId, bytes: png, visibility: 'public' });
    keys.push(asset.storage_key);
    const url = portraitAssetUrl(asset.id, { projectId, gameId });
    await patchWorldRecord(gameId, 'characters', characterId,
      { updates: { state: { portrait: url } }, expectedVersion: 1, jsonMode: 'merge', reason: 'Fixture portrait' },
      { role: 'client', id: 'portability-test' });
    const secondAsset = await storeImageAsset({ projectId, gameId, bytes: png, visibility: 'public' });
    keys.push(secondAsset.storage_key);
    const secondUrl = portraitAssetUrl(secondAsset.id, { projectId, gameId });
    const [updated] = await db.execute(sql`select server_version from entities where id=${characterId}`);
    await patchWorldRecord(gameId, 'characters', characterId,
      { updates: { state: { portrait: secondUrl } }, expectedVersion: Number(updated.server_version), jsonMode: 'merge', reason: 'Replace fixture portrait' },
      { role: 'client', id: 'portability-test' });
    const bundle = await exportBackendStory(gameId);
    expect(new Set(bundle.portraitAssets?.map(image => image.id))).toEqual(new Set([asset.id, secondAsset.id]));
    if (process.env.MYTHENGINE_IMAGE_HTTP_BASE) {
      const response = await fetch(`${process.env.MYTHENGINE_IMAGE_HTTP_BASE}/api/export/${encodeURIComponent(gameId)}`);
      expect(response.status).toBe(200);
      expect(new Set((await response.json()).portraitAssets.map((image: { id: string }) => image.id))).toEqual(new Set([asset.id, secondAsset.id]));
    }
    const damaged = structuredClone(bundle);
    damaged.portraitAssets = damaged.portraitAssets!.filter(image => image.id === asset.id);
    const directory = path.join(getMtheriosAppConfig().dataRoot, 'uploads', 'assets');
    const beforeFiles = await readdir(directory);
    await expect(importWorldDatabaseBundle({ bundle: damaged,
      options: { preserveIds: false, replaceExisting: false, syncWiki: false } })).rejects.toThrow('missing from the bundle');
    expect((await readdir(directory)).sort()).toEqual(beforeFiles.sort());
    const copied = await importWorldDatabaseBundle({ bundle,
      options: { preserveIds: false, replaceExisting: false, syncWiki: false } });
    const [copyProject] = await db.execute(sql`select shelf_id from stories where id=${copied.storyId}`);
    copiedProjectId = String(copyProject.shelf_id);
    const [copy] = await db.execute(sql`select state from entities where story_id=${copied.storyId} and type='character' and name='Mira'`);
    const copiedUrl = String((copy.state as Record<string, unknown>).portrait);
    const copyAssets = await db.execute(sql`select id,storage_key from assets where project_id=${copiedProjectId} and game_id=${copied.storyId}`);
    expect(copyAssets).toHaveLength(2);
    for (const image of copyAssets) {
      keys.push(String(image.storage_key));
      expect(Buffer.from((await readImageAsset({ projectId: copiedProjectId, gameId: copied.storyId, assetId: String(image.id) })).bytes)).toEqual(png);
    }
    expect(copyAssets.map(image => portraitAssetUrl(String(image.id), { projectId: copiedProjectId!, gameId: copied.storyId }))).toContain(copiedUrl);
    const patches = await db.execute(sql`select operations from state_patches where story_id=${copied.storyId} and reason in ('Fixture portrait','Replace fixture portrait')`);
    expect(collectPortraitAssetIds(patches.map(row => row.operations), { projectId: copiedProjectId, gameId: copied.storyId })).toEqual(new Set(copyAssets.map(image => String(image.id))));
    expect(JSON.stringify(patches)).not.toContain(url);
    expect(JSON.stringify(patches)).not.toContain(secondUrl);
  } finally {
    await db.execute(sql`delete from shelves where id in (${projectId},${copiedProjectId ?? projectId})`);
    for (const key of keys) await unlink(path.join(getMtheriosAppConfig().dataRoot, 'uploads', 'assets', key)).catch(() => undefined);
  }
});

integration('keeps an already-moved save portrait and location picture readable and portable in its destination project', async () => {
  const db = getDb();
  const destinationProject = `shelf_portrait_moved_${randomUUID()}`;
  const gameId = `story_portrait_moved_${randomUUID()}`;
  const characterId = randomUUID();
  const locationId = randomUUID();
  const keys: string[] = [];
  let copiedProjectId: string | null = null;
  try {
    await db.execute(sql`insert into shelves(id,name,slug) values(${destinationProject},'Portrait moved',${destinationProject})`);
    await db.execute(sql`insert into stories(id,shelf_id,title) values(${gameId},${destinationProject},'Portrait moved game')`);
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility) values(${characterId},${gameId},'character','Mira','public')`);
    await db.execute(sql`insert into entities(id,story_id,type,name,visibility) values(${locationId},${gameId},'location','Storm Harbor','public')`);
    const portrait = await storeImageAsset({ projectId: destinationProject, gameId, bytes: png, visibility: 'public' });
    keys.push(portrait.storage_key);
    const picture = await storeImageAsset({ projectId: destinationProject, gameId, bytes: png, visibility: 'public' });
    keys.push(picture.storage_key);
    const portraitUrl = portraitAssetUrl(portrait.id, { projectId: destinationProject, gameId });
    const pictureUrl = portraitAssetUrl(picture.id, { projectId: destinationProject, gameId });
    await patchWorldRecord(gameId, 'characters', characterId,
      { updates: { state: { portrait: portraitUrl } }, expectedVersion: 1, jsonMode: 'merge', reason: 'Fixture portrait' },
      { role: 'client', id: 'portability-test' });
    await db.execute(sql`update entities set state=${JSON.stringify({ picture: pictureUrl })}::jsonb where id=${locationId}`);
    // A save that crossed shelves before the move command was retired keeps its receipt and destination-scoped addresses.
    await db.execute(sql`insert into sync_ops(id,story_id,type,payload,client_version,status)
      values(${randomUUID()},${gameId},'project_migration',${JSON.stringify({ sourceProjectId: `shelf_source_${randomUUID()}`, destinationProjectId: destinationProject })}::jsonb,2,'applied')`);
    const [entity] = await db.execute(sql`select state from entities where id=${characterId}`);
    expect((entity.state as Record<string, unknown>).portrait).toBe(portraitUrl);
    const [place] = await db.execute(sql`select state from entities where id=${locationId}`);
    expect(locationPictureUrl(place)).toBe(pictureUrl);
    for (const [assetId, url] of [[portrait.id, portraitUrl], [picture.id, pictureUrl]] as const) {
      expect(Buffer.from((await readImageAsset({ projectId: destinationProject, gameId, assetId })).bytes)).toEqual(png);
      expect(url).toContain(`projectId=${destinationProject}`);
    }
    const bundle = await exportBackendStory(gameId);
    expect(new Set(bundle.portraitAssets?.map(image => image.id))).toEqual(new Set([portrait.id, picture.id]));
    const copied = await importWorldDatabaseBundle({ bundle, options: { preserveIds: false, replaceExisting: false, syncWiki: false } });
    const [copyProject] = await db.execute(sql`select shelf_id from stories where id=${copied.storyId}`);
    copiedProjectId = String(copyProject.shelf_id);
    const [copy] = await db.execute(sql`select state from entities where story_id=${copied.storyId} and type='character' and name='Mira'`);
    const copyAssets = await db.execute(sql`select id,storage_key from assets where project_id=${copiedProjectId} and game_id=${copied.storyId}`);
    expect(copyAssets).toHaveLength(2);
    const copyUrl = String((copy.state as Record<string, unknown>).portrait);
    expect(copyAssets.map(image => portraitAssetUrl(String(image.id), { projectId: copiedProjectId!, gameId: copied.storyId }))).toContain(copyUrl);
    for (const image of copyAssets) {
      keys.push(String(image.storage_key));
      expect(Buffer.from((await readImageAsset({ projectId: copiedProjectId, gameId: copied.storyId, assetId: String(image.id) })).bytes)).toEqual(png);
    }
    const [receipt] = await db.execute(sql`select type,status from sync_ops where story_id=${gameId} and type='project_migration'`);
    expect(receipt).toMatchObject({ type: 'project_migration', status: 'applied' });
  } finally {
    await db.execute(sql`delete from shelves where id in (${destinationProject},${copiedProjectId ?? destinationProject})`);
    for (const key of keys) await unlink(path.join(getMtheriosAppConfig().dataRoot, 'uploads', 'assets', key)).catch(() => undefined);
  }
});

afterAll(async () => { if (process.env.MYTHENGINE_IMAGE_INTEGRATION === '1') await closeDb(); });
