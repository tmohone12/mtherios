import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { getDb } from '$lib/server/db/client';
import { loadLocationLore, renderLocationLore } from '$lib/server/memory/locationLore';
import { createContextCheckpoint, exportBackendStory, revertToContextCheckpoint } from '$lib/server/memory/canonical';
import { importWorldDatabaseBundle } from '$lib/server/db/worldDatabaseImport';
import { worldStateUpdateSchema } from '$lib/services/ai/tools/schemas';
import { applyValidatedTurnUpdate } from './patchValidator';
import { saveLocationWorkspace } from '$lib/server/engine/locationRecords';

const integration = test.skipIf(process.env.MYTHENGINE_LOCATION_INTEGRATION !== '1');
async function fixture(run: (storyId: string) => Promise<void>) {
	const db = getDb();
	const storyId = randomUUID(), shelf = randomUUID();
	try {
		await db.execute(sql`insert into shelves(id,name,slug) values(${shelf},'Scene test',${shelf})`);
		await db.execute(sql`insert into stories(id,shelf_id,title) values(${storyId},${shelf},'Scene test')`);
		await run(storyId);
	} finally {
		await db.execute(sql`delete from shelves where id=${shelf}`);
	}
}

integration('editor moves a scoped Tower past a root namesake but rejects final collisions', () => fixture(async storyId => {
	const db = getDb();
	const [bay, city, tower, root] = Array.from({ length: 4 }, () => randomUUID());
	await db.execute(sql`update stories set current_turn=10, server_version=4 where id=${storyId}`);
	await db.execute(sql`insert into entities(id,story_id,type,name) values
		(${bay},${storyId},'location','Bay'),(${city},${storyId},'location','City'),(${tower},${storyId},'location','Tower')`);
	await db.execute(sql`insert into relationships(id,story_id,source_entity_id,target_entity_id,type,metadata) values
		(${randomUUID()},${storyId},${city},${bay},'part-of','{}'),
		(${randomUUID()},${storyId},${tower},${city},'part-of','{"validFromTurn":2}')`);
	await db.execute(sql`insert into entities(id,story_id,type,name) values(${root},${storyId},'location','Tower')`);
	const paths = () => db.execute(sql`select display_path from location_nodes where story_id=${storyId} and local_name='Tower' order by display_path`);
	expect(await paths()).toEqual([{ display_path: 'Bay > City > Tower' }, { display_path: 'Tower' }]);
	const move = await saveLocationWorkspace(storyId, { locationId: tower, expectedVersion: 4, parentLocationId: bay });
	expect(move.serverVersion).toBe(5);
	const history = () => db.execute(sql`select target_entity_id, metadata, source_patch_ids from relationships
		where source_entity_id=${tower} order by metadata->'validFromTurn'`);
	const edges = [
		{ target_entity_id: city, metadata: { validFromTurn: 2, validToTurn: 10 }, source_patch_ids: [move.patchId] },
		{ target_entity_id: bay, metadata: { validFromTurn: 10 }, source_patch_ids: [move.patchId] }
	];
	for (const [locationId, parentLocationId] of [[tower, null], [root, bay]] as const) {
		await expect(saveLocationWorkspace(storyId, { locationId, expectedVersion: 5, parentLocationId }))
			.rejects.toMatchObject({ code: '23505', constraint_name: 'location_nodes_scoped_name' });
		expect(await history()).toEqual(edges);
		expect(await paths()).toEqual([{ display_path: 'Bay > Tower' }, { display_path: 'Tower' }]);
		expect(await db.execute(sql`select server_version from stories where id=${storyId}`)).toEqual([{ server_version: 5 }]);
	}
}));

integration('snapshot restores same-name places in distinct scopes and rolls back duplicate siblings', () => fixture(async storyId => {
	const db = getDb();
	const bay = randomUUID(), city = randomUUID(), first = randomUUID(), second = randomUUID();
	await db.execute(sql`insert into entities(id,story_id,type,name) values
		(${bay},${storyId},'location','Bay'),(${city},${storyId},'location','City')`);
	for (const [id, parent] of [[first, bay], [second, city]]) {
		await db.execute(sql`insert into entities(id,story_id,type,name) values(${id},${storyId},'location','Tower')`);
		await db.execute(sql`insert into relationships(id,story_id,source_entity_id,target_entity_id,type)
			values(${randomUUID()},${storyId},${id},${parent},'part-of')`);
	}
	const bundle = await exportBackendStory(storyId);
	const request = { bundle, options: { preserveIds: true, replaceExisting: true, syncWiki: false,
		sourceProjectId: bundle.shelf.id, destinationProjectId: bundle.shelf.id } };
	const copy = await importWorldDatabaseBundle({ bundle, options: { ...request.options, preserveIds: false, replaceExisting: false } });
	expect(copy.storyId).not.toBe(storyId);
	expect(await db.execute(sql`select n.display_path, p.name from location_nodes n
		join entities p on p.id=n.ancestor_ids[1] and p.story_id=n.story_id
		where n.story_id=${copy.storyId} and n.local_name='Tower' order by n.display_path`))
		.toEqual([{ display_path: 'Bay > Tower', name: 'Bay' }, { display_path: 'City > Tower', name: 'City' }]);
	const towers = () => db.execute(sql`select display_path,ancestor_ids from location_nodes
		where story_id=${storyId} and local_name='Tower' order by display_path`);
	const expected = [{ display_path: 'Bay > Tower', ancestor_ids: [bay] }, { display_path: 'City > Tower', ancestor_ids: [city] }];
	expect((await importWorldDatabaseBundle(request)).storyId).toBe(storyId);
	expect(await towers()).toEqual(expected);
	bundle.worldDatabase.relationships.find(edge => edge.sourceEntityId === second)!.targetEntityId = bay;
	await expect(importWorldDatabaseBundle(request)).rejects.toMatchObject({ code: '23505', constraint_name: 'location_nodes_scoped_name' });
	expect(await towers()).toEqual(expected);
}));

integration.each(['nested', 'explicit', 'legacy', 'legacy-id', 'conflict-id', 'closed', 'ambiguous'])('resolves scoped location: %s', mode => fixture(async storyId => {
	const db = getDb();
	const [bay, city, playerEntryId, assistantEntryId, legacy] = Array.from({ length: 5 }, () => randomUUID());
	const original = 'Meereen - Royal Apartments atop Great Pyramid';
	const header = mode === 'explicit' ? "Slaver's Bay - Meereen - Great Pyramid - Royal Apartments" : original;
	const narration = `[ Time 09:16 | Day 15, Fifth Moon, 298 AC | Location - ${header}, eastern balcony | Weather Clear ]\nYou wait.`;
	await db.execute(sql`insert into story_entries(id,story_id,type,position,content) values
		(${playerEntryId},${storyId},'player',1,'Wait'), (${assistantEntryId},${storyId},'narration',2,${narration})`);
	await db.execute(sql`insert into entities(id,story_id,type,name,state) values
		(${bay},${storyId},'location','Slaver''s Bay','{"locationKind":"region"}'),
		(${city},${storyId},'location','Meereen','{"locationKind":"city"}')`);
	await db.execute(sql`insert into relationships(id,story_id,source_entity_id,target_entity_id,type) values
		(${randomUUID()},${storyId},${city},${bay},'part-of')`);
	await db.execute(sql`insert into facts(id,story_id,subject_entity_id,title,statement,metadata) values
		(${randomUUID()},${storyId},${city},'Access','The gates close at dusk.',
		'{"locationLore":{"version":1,"category":"access","scope":"descendants","origin":"foundation","salience":"core"}}')`);
	if (['legacy', 'legacy-id', 'conflict-id', 'closed', 'ambiguous'].includes(mode)) {
		await db.execute(sql`insert into entities(id,story_id,type,name,source_entry_ids) values
			(${legacy},${storyId},'location',${original},'["original-entry"]')`);
		if (mode === 'closed') await db.execute(sql`insert into relationships(id,story_id,source_entity_id,target_entity_id,type,metadata)
			values(${randomUUID()},${storyId},${legacy},${city},'part-of','{"validToTurn":0}')`);
		if (mode === 'ambiguous') await db.execute(sql`insert into entities(id,story_id,type,name) values(${randomUUID()},${storyId},'location','Meereen')`);
	}
	const update = worldStateUpdateSchema.parse({
		locations: mode.endsWith('-id') ? [{ entityId: mode === 'legacy-id' ? legacy : bay, name: original, current: true }] : [],
	});
	const result = await applyValidatedTurnUpdate({ storyId, playerEntryId, assistantEntryId, narration, update,
		parseWarnings: [], retrievedMemoryIds: [], serverVersion: 2 }, { enqueueProjectionJobs: false });
	const [scene] = await db.execute(sql`select current_location_id, current_location_spot, current_turn from stories where id=${storyId}`);
	if (mode === 'conflict-id') {
		expect(result.warnings.join(' ')).toMatch(/conflicting location ID/);
		expect(scene.current_location_id).toBeNull();
		expect(await db.execute(sql`select location_id from location_nodes where story_id=${storyId}`)).toHaveLength(3);
		expect(await db.execute(sql`select source_entity_id from relationships where story_id=${storyId}`)).toEqual([{ source_entity_id: city }]);
		return;
	}
	if (mode === 'closed' || mode === 'ambiguous') {
		expect(result.warnings.join(' ')).toMatch(/history|ambiguous/);
		expect(scene.current_location_id).toBeNull();
		expect(await db.execute(sql`select id from relationships where source_entity_id=${legacy}`)).toHaveLength(mode === 'closed' ? 1 : 0);
		return;
	}
	expect(scene.current_location_spot).toBe('eastern balcony');
	const lore = await loadLocationLore({ storyId, locationId: String(scene.current_location_id), atTurn: Number(scene.current_turn) });
	const [leaf] = await db.execute(sql`select n.ancestor_ids,n.local_name,n.kind,e.source_entry_ids from location_nodes n
		join entities e on e.id=n.location_id where n.location_id=${scene.current_location_id}`);
	expect(leaf.ancestor_ids).toEqual([bay, city, expect.any(String)]);
	expect(leaf.local_name).toBe('Royal Apartments');
	if (mode === 'legacy' || mode === 'legacy-id') {
		expect(scene.current_location_id).toBe(legacy);
		expect(leaf.kind).toBe('room');
		expect(leaf.source_entry_ids).toEqual(expect.arrayContaining(['original-entry', assistantEntryId]));
	}
	expect(lore.chain).toHaveLength(4);
	expect(renderLocationLore(lore).text).toContain('The gates close at dusk.');
}));

integration.each([false, true])('restores checkpoint scene pair (legacy=%s)', legacy => fixture(async storyId => {
	const db = getDb();
	await db.execute(sql`update stories set current_location_id='A',current_location_spot='balcony' where id=${storyId}`);
	const { checkpoint } = await createContextCheckpoint(storyId);
	if (legacy) await db.execute(sql`update context_checkpoints set snapshot=snapshot #- '{story,currentLocationSpot}' where id=${checkpoint.id}`);
	await db.execute(sql`update stories set current_location_id='B',current_location_spot='roof' where id=${storyId}`);
	await revertToContextCheckpoint(storyId, { checkpointId: checkpoint.id });
	const [scene] = await db.execute(sql`select current_location_id,current_location_spot from stories where id=${storyId}`);
	expect(scene).toMatchObject({ current_location_id: 'A', current_location_spot: legacy ? null : 'balcony' });
}));
