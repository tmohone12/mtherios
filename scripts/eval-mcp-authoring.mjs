// Exercise the executable the agent launches, including newline framing,
// discovery and validation. Only the disposable compiled scene lab calls this.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

async function withClient(project, origin, narrow, check) {
	const child = spawn(process.execPath, [resolve(project, 'scripts/mythengine-mcp.mjs'), ...(narrow ? ['--authoring-only'] : [])], {
		windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MYTHENGINE_APP_URL: origin },
	});
	let stderr = '';
	child.stderr.on('data', data => { stderr = (stderr + data).slice(-800); });
	const closed = once(child, 'close');
	// Responses may arrive out of order when two writers compete for a revision.
	const pending = new Map();
	const lines = createInterface({ input: child.stdout });
	lines.on('line', line => {
		const response = JSON.parse(line);
		assert.equal(response.jsonrpc, '2.0');
		assert(pending.has(response.id), 'Unexpected MCP response id.');
		pending.get(response.id).resolve(response);
	});
	lines.on('close', () => {
		for (const call of pending.values()) call.reject(new Error('MCP stopped before responding. ' + stderr));
	});
	let counter = 0;
	async function request(method, params) {
		const id = counter++;
		const timer = setTimeout(() => child.kill(), 30000);
		try {
			return await new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
			});
		} finally {
			pending.delete(id);
			clearTimeout(timer);
		}
	}
	const call = async (tool, args = {}) => {
		const name = tool.startsWith('mtherios_') ? tool : 'mythengine_' + tool;
		const { result, error } = await request('tools/call', { name, arguments: args });
		assert(!error, name + ' protocol error ' + error?.message);
		if (result.isError) throw new Error(name + ' — ' + result.content[0].text);
		const content = JSON.parse(result.content[0].text);
		if (result.structuredContent) assert.deepEqual(result.structuredContent, content);
		return content;
	};
	try {
		const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scene-lab', version: '1' } });
		assert(init.result.capabilities.tools);
		assert.match(init.result.instructions, /revision/);
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
		assert.deepEqual((await request('ping')).result, {});
		const { tools } = (await request('tools/list')).result;
		const names = tools.map(tool => tool.name);
		assert.equal(new Set(names).size, names.length);
		await check({ request, call, names });
	} finally {
		child.stdin.end();
		const timer = setTimeout(() => child.kill(), 3000);
		try { await closed; } finally { clearTimeout(timer); }
	}
}

export async function checkMcpAuthoring({ project, origin, sql, calls }) {
	const priorCalls = calls.length;
	assert.equal(new URL(origin).hostname, '127.0.0.1');
	assert.equal((await sql`select current_database() as db`)[0].db, 'mythengine_scene_eval');
	const count = async () => (await sql`select count(*)::int as n from stories`)[0].n;
	const initial = await count();
	const seed = {
		version: 1, shelf: { name: 'MCP Shallows' }, story: { title: 'West Breakwater', openingScene: 'The bell sounds twice.' },
		protagonist: { id: 'navigator', type: 'character', name: 'Iona', aliases: ['Pilot Iona'] },
		entities: [{ id: 'watch', type: 'character', name: 'Ellis' }, { type: 'location', name: 'Port Vale' },
			{ type: 'faction', name: 'Pilots Guild' }, { type: 'concept', name: 'Missing map', visibility: 'secret' }],
		relationships: [{ source: 'navigator', target: 'Pilots Guild', type: 'works-for', visibility: 'secret' }],
		threads: [{ description: 'Who rang the bell?' }],
	};
	let storyId;
	await withClient(project, origin, true, async ({ request, call, names }) => {
		assert(names.every(name => name.startsWith('mythengine_')));
		for (const name of ['mythengine_engine_command', 'mythengine_run_turn', 'mythengine_import_database', 'mtherios_engine_command']) {
			assert(!names.includes(name));
			const denied = await request('tools/call', { name, arguments: {} });
			assert.equal(denied.error.code, -32602);
		}
		const preview = await call('preview_world_seed', { seed });
		assert(preview.ready && preview.summary.entities === 5);
		const broken = { ...seed, relationships: [{ source: 'navigator', target: 'nonexistent' }] };
		assert.equal((await call('preview_world_seed', { seed: broken })).ready, false);
		await assert.rejects(call('create_world_from_seed', { seed: broken }), /unknown relationship target/i);
		await assert.rejects(call('create_world_from_seed', { seed, replaceExisting: true }), /unrecognized/i);
		assert.equal(await count(), initial);
		const saved = await call('create_world_from_seed', { seed: preview.seedDraft });
		storyId = saved.storyId;
		assert(!saved.bundle && saved.projectId && storyId);
		const read = (tool, args = {}) => call(tool, { storyId, ...args });
		let revision = saved.revision;
		const edit = async (tool, args) => {
			const result = await read(tool, { expectedRevision: revision, ...args });
			assert(Number.isInteger(result.revision) && result.revision >= revision);
			revision = result.revision;
			return result;
		};
		const copy = await call('create_world_from_seed', { seed });
		assert.notEqual(copy.storyId, storyId);
		assert.notEqual(copy.projectId, saved.projectId);
		assert.equal(await count(), initial + 2);
		const list = await call('list_databases');
		assert(list.stories.some(story => story.id === storyId && story.title === seed.story.title));
		assert(list.stories.every(story => !('settings' in story || 'headerPrompt' in story || 'metadata' in story)));
		const index = await read('get_lore_entries');
		assert.equal(index.revision, revision);
		assert.equal(index.entries.length, 4);
		const secret = await read('get_lore_entries', { includeSecrets: true, query: 'Missing map' });
		assert.equal(secret.entries.length, 1);
		assert.equal(secret.entries[0].visibility, 'secret');
		const find = name => index.entries.find(entry => entry.name === name).id;
		const hero = find('Iona'), friend = find('Ellis'), city = find('Port Vale');
		assert(hero !== 'navigator' && friend !== 'watch');
		const [player] = await sql`select settings->>'playerEntityId' as id, current_turn from stories where id=${storyId}`;
		assert.equal(player.id, hero);
		assert.equal(player.current_turn, 0);
		const [connection] = await sql`select source_entity_id, target_entity_id, metadata->>'visibility' as visibility
			from relationships where story_id=${storyId}`;
		assert.equal(connection.source_entity_id, hero);
		assert.equal(connection.target_entity_id, find('Pilots Guild'));
		assert.equal(connection.visibility, 'secret');
		assert.equal((await read('get_lore_entries', { query: 'Pilot Iona' })).entries[0].id, hero);
		assert.equal((await read('get_lore_entries', { limit: 1 })).nextOffset, 1);
		assert.equal((await read('get_heritage', { entityId: hero })).character.isPlayer, true);
		await assert.rejects(call('get_lore_entry', { storyId: copy.storyId, entityId: hero }), /not found/i);
		await assert.rejects(read('create_lore_entries', { expectedRevision: revision, entries: [
			{ type: 'item', name: 'Should roll back' }, { type: 'character', name: 'PILOT-IONA' },
		] }), /distinct/i);
		assert.deepEqual(await read('get_lore_entries'), index);
		const firstRevision = revision;
		const added = await edit('create_lore_entries', { entries: [
			{ type: 'location', name: 'Bell Tower' }, { type: 'item', name: 'Sea Glass', aliases: ['Blue Shard'] },
			{ type: 'concept', name: 'Night Law' }, { type: 'event', name: 'First Toll' },
			{ type: 'faction', name: 'Bell Ringers', description: 'The midnight watch.' },
		] });
		const [tower, item, , , faction] = added.entries;
		assert(faction.factionId && faction.id !== faction.factionId);
		assert.equal((await read('get_lore_entries', { query: 'shard' })).entries[0].id, item.id);
		assert.equal((await read('get_lore_entries', { type: 'faction', query: 'Ringers' })).entries[0].factionId, faction.factionId);
		await assert.rejects(read('create_lore_entries', { expectedRevision: firstRevision, entries: [{ type: 'item', name: 'Stale' }] }), /changed/i);
		const glass = await read('get_lore_entry', { entityId: item.id });
		const update = { entityId: item.id, recordVersion: glass.recordVersion, description: 'A smooth blue shard.' };
		const edited = await read('update_lore_entry', update);
		revision = edited.revision;
		await assert.rejects(read('update_lore_entry', { ...update, description: 'Wrong' }), /changed/i);
		assert.equal((await read('get_lore_entry', { entityId: item.id })).description, update.description);
		console.log('MCP created independent worlds and a canonical batch, preserved the player and secret link, and rejected cross-story, duplicate and stale edits.');

		const rule = { title: 'Port dues', statement: 'Every visitor pays a shell.', category: 'law', scope: 'descendants', origin: 'foundation', salience: 'core' };
		const law = await edit('save_location_lore', { locationId: city, locationKind: 'city', fact: rule });
		assert(law.factId);
		await edit('save_location_lore', { locationId: tower.id, locationKind: 'building', parentLocationId: city });
		const place = await read('get_location_lore', { locationId: tower.id });
		assert(place.facts.some(fact => fact.statement === rule.statement && fact.inherited));
		await assert.rejects(edit('save_location_lore', { locationId: city, parentLocationId: tower.id }), /cycle/i);
		assert.deepEqual(await read('get_location_lore', { locationId: tower.id }), place);
		const exception = { ...rule, scope: 'self', title: 'Bell toll', statement: 'Bell ringers enter free.' };
		const first = await edit('save_location_lore', { locationId: tower.id, fact: { ...exception, exceptionToFactIds: [law.factId] } });
		const revised = await edit('save_location_lore', { locationId: tower.id, fact: { ...exception, id: first.factId, statement: 'Keepers enter free.' } });
		const exceptions = await read('get_location_lore', { locationId: tower.id });
		assert.notEqual(revised.factId, first.factId);
		assert.deepEqual(exceptions.facts.find(row => row.id === revised.factId).lore.exceptionToFactIds, [law.factId]);

		const definition = async (kind, label, extra = {}) => (await edit('save_lore_definition', { kind, label, ...extra })).definition.id;
		const race = await definition('ancestry', 'Hill folk');
		const bloodline = await definition('bloodline', 'Pilots');
		const base = await definition('culture', 'Tide coast', { cues: [{ id: 'greet', text: 'Raise a hand at the quay.', topics: ['quay'] }] });
		const local = await definition('culture', 'Port folk', { extends: base, cues: [{ id: 'toll', text: 'Ring the bell.', topics: ['bell'] }] });
		await definition('culture', 'Port families', { id: local });
		const catalog = await read('get_heritage', { definitionId: local });
		assert.equal(catalog.definition.extends, base);
		assert.deepEqual(catalog.cues.map(row => row.id), ['toll']);
		assert.deepEqual(catalog.inherited.map(row => row.id), ['greet']);
		await edit('set_character_heritage', { entityId: hero, ancestry: race, bloodline, cultures: [{ ref: local, role: 'upbringing' }] });
		await edit('set_character_heritage', { entityId: friend, cultures: [{ ref: local, role: 'household' }] });
		const cleared = await edit('set_character_heritage', { entityId: hero, bloodline: null });
		assert.equal(cleared.character.bloodline, null);
		assert.equal(cleared.character.ancestry, race);
		assert.equal(cleared.character.cultures[0].ref, local);
		await edit('remove_lore_definition', { kind: 'bloodline', id: bloodline });
		await assert.rejects(edit('remove_lore_definition', { kind: 'ancestry', id: race }), /in use/i);
		const faith = await definition('religion', 'The deep watch');
		const vow = 'Hides an ivory whistle at the pier.';
		const affiliations = [{ ref: faith, role: 'private', status: 'adherent', visibility: 'holder_only', observance: vow }];
		await edit('set_character_religion', { entityId: hero, affiliations });
		assert(!(await edit('set_character_religion', { entityId: hero, affiliations })).changed);
		assert(!JSON.stringify(await read('get_religion')).includes(vow));
		assert(!JSON.stringify(await read('get_religion', { entityId: friend })).includes(vow));
		assert.deepEqual((await read('get_religion', { entityId: hero })).character.affiliations, affiliations);

		const tongue = await definition('language', 'Quay speech');
		const house = await definition('houseTradition', 'Dawn chorus');
		const personal = [{ id: 'meeting', topics: ['bell'], text: 'Visit the tower in disguise.', visibility: 'holder_only' }];
		const exposed = await edit('preview_personal_lore', { entityId: hero, personal, topics: 'bell' });
		assert(!JSON.stringify(exposed).includes(vow) && !JSON.stringify(exposed).includes(personal[0].text));
		const inside = await edit('preview_personal_lore', { entityId: hero, personal, topics: 'bell', view: 'holder' });
		assert(JSON.stringify(inside).includes(vow) && JSON.stringify(inside).includes(personal[0].text));
		const details = await read('get_personal_lore', { entityId: hero });
		assert.equal(details.character.personal.length, 0);
		const refs = [...details.character.refs, { kind: 'language', ref: tongue, level: 'Fluent' }, { kind: 'houseTradition', ref: house }];
		await edit('set_personal_lore', { entityId: hero, refs });
		const written = await edit('set_personal_lore', { entityId: hero, personal });
		assert.deepEqual(written.character.refs, refs);
		assert(!JSON.stringify(await read('get_personal_lore')).includes(personal[0].text));
		assert(!JSON.stringify(await read('get_personal_lore')).includes(faith));
		const browser = async (command, args = {}) => {
			const reply = await fetch(origin + '/api/engine/command', {
				method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
				body: JSON.stringify({ storyId, command, args }), signal: AbortSignal.timeout(15000),
			});
			assert.equal(reply.status, 200);
			const response = await reply.json();
			assert.equal(response.status, 'succeeded');
			return response.result;
		};
		const projection = await browser('campaign.status', { browserView: true, includeFullCast: true });
		assert.equal(projection.story.id, storyId);
		assert(projection.entities.some(row => row.id === friend && row.name === 'Ellis'));
		assert.deepEqual((await browser('lore.personal.get', { entityId: hero })).character, written.character);
		assert.deepEqual((await browser('lore.religion.get', { entityId: hero })).character.affiliations, affiliations);
		const clearedNotes = await edit('set_personal_lore', { entityId: hero, personal: [] });
		assert.deepEqual(clearedNotes.character.personal, []);
		assert.deepEqual(clearedNotes.character.refs, refs);
		const before = await read('get_relationships');
		assert.equal(before.revision, revision);
		const fields = { sourceId: hero, targetId: friend, audienceIds: [hero, friend], visibility: 'audience', fromPosition: 0 };
		await assert.rejects(edit('save_relationship', { ...fields, predicate: 'promised' }), /passage/i);
		const sibling = { ...fields, predicate: 'sibling', note: 'Raised by the harbor keeper.' };
		const { link } = await edit('save_relationship', sibling);
		assert.equal(link.mode, 'author');
		assert.equal(link.note, sibling.note);
		assert.deepEqual((await browser('lore.relationships.get')).links.find(row => row.id === link.id), link);
		await assert.rejects(edit('save_relationship', { ...sibling, sourceId: friend, targetId: hero }), /already exists/i);
		const closed = await edit('end_relationship', { action: 'close', id: link.id, untilPosition: 0 });
		assert.equal(closed.link.status, 'closed');
		const revoked = await edit('end_relationship', { action: 'revoke', id: link.id });
		assert.equal(revoked.link.status, 'revoked');
		assert.deepEqual((await read('get_relationships', { linkId: link.id })).links, [revoked.link]);
		const fixture = await call('get_relationships', { storyId: 'fixture_feast', linkId: 'promise' });
		const evidence = fixture.links[0].evidence;
		const passages = await call('get_relationship_sources', { storyId: 'fixture_feast', expectedRevision: fixture.revision, entryId: evidence.entryId });
		assert.equal(passages.entries[0].content.slice(evidence.start, evidence.start + evidence.quote.length), evidence.quote);
		const { id, sourceId, targetId, predicate, audienceIds, visibility, fromPosition, topics } = fixture.links[0];
		const review = { storyId: 'fixture_feast', expectedRevision: fixture.revision,
			id, sourceId, targetId, predicate, audienceIds, visibility, fromPosition, topics, evidence };
		await assert.rejects(call('save_relationship', { ...review, evidence: { ...evidence, start: evidence.start + 1 } }), /quote|passage|source/i);
		assert.equal((await call('save_relationship', review)).changed, false, 'Unchanged citations should retain their original revision.');
		console.log('MCP and browser agreed on assignments and relationships. Private, inherited, empty-list, citation and cycle cases passed.');

		const blank = await call('create_database', { title: 'An empty island', role: 'test', shelfId: copy.projectId });
		assert.equal(blank.shelfId, copy.projectId);
		const empty = { storyId: blank.storyId };
		const sample = await call('preview_lore_import', { ...empty, sample: true });
		assert.equal(sample.excludedExamples, 4);
		const imported = await call('import_lore_definitions', { ...empty, sample: true, expectedRevision: blank.serverVersion });
		assert.equal(imported.totalHeritageDefinitions, sample.counts.definitions);
		assert.equal((await call('get_heritage', empty)).characters.length, 0);
		const playerEntry = await call('create_lore_entries', { ...empty, expectedRevision: imported.revision,
			entries: [{ type: 'character', name: 'Island Keeper', protagonist: true }] });
		assert.equal((await call('get_heritage', empty)).characters[0].isPlayer, true);
		await assert.rejects(call('create_lore_entries', { ...empty, expectedRevision: playerEntry.revision,
			entries: [{ type: 'character', name: 'Wrong Player', protagonist: true }] }), /protagonist/i);
		// Two authors read the same revision. Exactly one transaction may commit.
		const concurrent = ['North', 'South'].map(name => call('create_lore_entries', { ...empty,
			expectedRevision: playerEntry.revision, entries: [{ type: 'item', name }] }));
		const results = await Promise.allSettled(concurrent);
		assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
		assert.match(results.find(result => result.status === 'rejected').reason.message, /changed/i);
		assert.equal((await call('get_lore_entries', { ...empty, type: 'item' })).entries.length, 1);
		const [after] = await sql`select current_turn, server_version, (select count(*)::int from story_entries where story_id=${storyId}) as entries
			from stories where id=${storyId}`;
		assert.equal(after.current_turn, 0);
		assert.equal(after.server_version, revision);
		assert.equal(after.entries, 1, 'Only the seed source should exist.');
	});
	await withClient(project, origin, false, async ({ call, names }) => {
		assert.deepEqual(names, (await call('database_schema')).mcp.tools);
		assert.deepEqual(await call('mtherios_get_lore_entries', { storyId }), await call('get_lore_entries', { storyId }));
		console.log('MCP server restarted and read the saved story. Database manifest, aliases and authoring-only scope verified.');
		assert.equal(calls.length, priorCalls, 'MCP authoring unexpectedly invoked a model.');
		// The full connection may now play the first turn, against the local stub.
		const playerText = 'I ask Ellis about the bell at the quay.';
		const turn = await call('run_turn', { storyId, playerText, clientTurnId: randomUUID(),
			clientContext: { deferStateExtraction: false } });
		assert.equal(turn.status, 'succeeded', turn.error);
		assert(turn.result.narration.includes('Ellis points to the tower.'));
		assert.equal(calls.length, priorCalls + 1);
		const wire = calls.at(-1);
		assert(wire.includes(playerText) && wire.includes('Port families') && wire.includes('Ring the bell.'),
			'First turn did not receive the authored custom.');
		const [game] = await sql`select current_turn from stories where id=${storyId}`;
		assert.equal(game.current_turn, 1);
		console.log('A first turn in the agent-built game picked up the relevant NPC culture and cue in the GM request.');
	});
}
