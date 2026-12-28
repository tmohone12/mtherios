// Exercises the browser's narrow editor commands on the isolated compiled
// fixture. Called only by eval-scene-built.mjs, which blocks paid providers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkLoreEditors({origin, sql, command, storyId}) {
	assert.equal(storyId, 'fixture_feast');
	assert.equal((await sql`select current_database() as db`)[0].db, 'mythengine_scene_eval');
	const headers = {origin, 'sec-fetch-site':'same-origin'};
	const call = (section, action, args={}, campaign=storyId) => command('lore.'+section+'.'+action,args,campaign,headers);
	const get = (section,entityId,campaign) => call(section,'get',entityId ? {entityId} : {},campaign);
	const save = (section,view,change,entityId,campaign) => call(section,'save',{expectedRevision:view.revision,entityId,change},campaign);
	const rejects = (promise,reason) => assert.rejects(promise, error => error.message.includes('failed (HTTP 200)') && reason.test(error.message));
	const asAuthor = (sourceId,targetId,predicate,audienceIds,note) => ({
		action:'save',sourceId,targetId,predicate,audienceIds,fromPosition:0,visibility:'audience',note,
	});
	const count = async () => (await sql`select s.server_version, s.current_turn, (select count(*)::int from scene_libraries l where l.story_id=s.id) versions,
		(select count(*)::int from story_entries e where e.story_id=s.id) entries from stories s where id=${storyId}`)[0];
	const before = await count();

	// Start without a transcript, a migration-specific library, or a default
	// character. Author facts must never fabricate a source turn.
	const empty = (await command('story.create',{title:'New author fixture',role:'test'},'__app__')).storyId;
	assert(empty && empty!==storyId);
	const pair = [];
	for (const name of ['Io','Rin']) {
		const id = 'entity_'+randomUUID();
		await command('entity.create',{entry:{id,type:'character',name,description:'Lives by the ford.',visibility:'player_known',status:'active',state:{}}},empty);
		pair.push(id);
	}
	const fresh = await get('relationships',null,empty);
	assert.deepEqual(fresh.people.map(row=>row.id).sort(),[...pair].sort());
	assert.equal(fresh.position,0);
	const twins = asAuthor(pair[0],pair[1],'sibling',pair,'Born in the same winter.');
	const first = await save('relationships',fresh,twins,undefined,empty);
	assert.equal(first.links[0].mode,'author');
	assert.equal(first.links[0].evidence,undefined);
	assert.equal(first.revision,fresh.revision+1);
	assert.deepEqual(await get('relationships',null,empty),first);
	const end = await save('relationships',first,{action:'close',id:first.links[0].id,untilPosition:0},undefined,empty);
	assert.equal(end.links[0].status,'closed');
	assert.equal((await sql`select count(*)::int as n from story_entries where story_id=${empty}`)[0].n,0);
	assert.deepEqual(await count(),before);
	await rejects(get('religion','aruaria',empty),/unavailable|character|story/i);
	await rejects(get('personal','aruaria',empty),/unavailable|character|story/i);

	const read = who=>get('religion',who);
	const selected = await read('aruaria');
	const privateVow = 'Private vow at the old watchtower';
	const personalNote = 'Remembers the missing bell on the longest day.';
	assert.equal(selected.character.affiliations[0].observance,privateVow);
	assert(!JSON.stringify(await read('mhea')).includes(privateVow));
	assert(!JSON.stringify(await get('personal','mhea')).includes(privateVow));
	const custom = 'Place a silver ring on the threshold.';
	const religion = await save('religion',selected,{action:'definition',kind:'religion',label:'Tidekeepers',
		cues:[{id:'threshold',topics:['threshold'],text:custom}]},'aruaria');
	const ref = religion.definitions.find(row=>row.label==='Tidekeepers').id;
	const practice = 'Attends the public watch only.';
	const beliefs = {action:'character',entityId:'aruaria',affiliations:[...selected.character.affiliations,
		{ref,role:'public',status:'participant',visibility:'public',observance:practice,from:5}]};
	const wrong = {...beliefs,affiliations:[{ref,role:'private',visibility:'public',status:'adherent'}]};
	await rejects(save('religion',religion,wrong,'aruaria'),/private|belief/i);
	await rejects(save('religion',religion,beliefs,'mhea'),/choose|character/i);
	const both = await save('religion',religion,beliefs,'aruaria');
	assert.deepEqual(await read('aruaria'),both);
	assert.deepEqual(both.character.affiliations,beliefs.affiliations);
	assert.deepEqual(await save('religion',both,beliefs,'aruaria'),both);
	await rejects(save('religion',religion,beliefs,'aruaria'),/changed|stale/i);
	await rejects(save('religion',both,{action:'remove',id:ref},'aruaria'),/in use|referenc/i);

	const personal = await get('personal','aruaria');
	const {refs,suppress,personal:notes} = personal.character;
	const change = {action:'character',refs,suppress:[...suppress,{ref,cue:'threshold'}],personal:notes};
	const inspect = (view,position,edit=change) => call('personal','inspect',{entityId:'aruaria',change:edit,position,
		expectedRevision:personal.revision,view,topics:'threshold solstice'});
	const baseline = await inspect('public',5,{...change,suppress});
	assert(baseline.notes.some(row=>row.text===custom));
	assert(baseline.labels.some(label=>label.includes('Participation only') && label.includes(practice)));
	for (const marker of [privateVow,personalNote]) assert(!JSON.stringify(baseline).includes(marker));
	assert(!JSON.stringify(await inspect('public',4)).includes('Tidekeepers'));
	assert(!JSON.stringify(await inspect('public',5)).includes(custom));
	const holder = await inspect('holder',5);
	assert(holder.labels.some(label=>label.includes('Character only') && label.includes(privateVow)));
	assert(holder.notes.some(row=>row.source==='Personal note' && row.text===personalNote));
	assert.deepEqual(await get('personal','aruaria'),personal,'Preview changed a profile.');
	const saved = await save('personal',personal,change,'aruaria');
	assert.deepEqual(await get('personal','aruaria'),saved);
	const retained = await read('aruaria');
	assert(retained.character.protectedRefs.includes(ref));
	await rejects(save('religion',retained,{...beliefs,affiliations:selected.character.affiliations},'aruaria'),/exception|protected/i);
	assert.deepEqual((await get('heritage')).characters.find(p=>p.id==='aruaria').ancestry,refs.find(r=>r.kind==='ancestry').ref);

	const readLinks = () => get('relationships');
	const initial = await readLinks();
	const existing = initial.links.find(link=>link.id==='promise');
	assert(existing?.evidence && existing.mode==='reviewed' && !existing.issue);
	const page = await call('relationships','sources',{expectedRevision:initial.revision,entryId:'feast_705'});
	const passage = page.entries.find(row=>row.id==='feast_705');
	assert(passage?.content.includes(existing.evidence.quote));
	const reviewed = {action:'save',id:existing.id,sourceId:existing.sourceId,targetId:existing.targetId,
		predicate:existing.predicate,visibility:existing.visibility,audienceIds:existing.audienceIds,
		fromPosition:existing.fromPosition,evidence:existing.evidence,topics:['marahai','wedding','witness']};
	const update = (v,change) => save('relationships',v,change);
	await rejects(update(initial,{...reviewed,evidence:{...existing.evidence,start:existing.evidence.start+1}}),/quote|date|source|passage/i);
	await rejects(update(initial,twins),/choose|different|story/i);
	const annotated = await update(initial,reviewed);
	assert(annotated.links.find(link=>link.id===existing.id).topics.includes('witness'));
	const reason = 'Recognized at the ferry house.';
	const marriage = asAuthor('aureon','aruaria','spouse',['aruaria','aureon'],reason);
	const spouse = await update(annotated,marriage);
	const record = spouse.links.find(link=>link.note===reason);
	assert.equal(record.mode,'author');
	assert.deepEqual(await update(spouse,{...marriage,id:record.id}),spouse);
	await rejects(update(spouse,{...marriage,sourceId:'aruaria',targetId:'aureon'}),/already|exists|duplicate/i);
	await rejects(update(annotated,marriage),/changed|stale/i);
	const sisters = asAuthor('mhea','aruaria','sibling',['mhea','aureon'],'Sisters of the court.');
	const family = await update(spouse,sisters);
	const path = family.derived.find(row=>row.sourceId==='aureon' && row.targetId==='mhea');
	assert.equal(path.viaId,'aruaria');
	assert.deepEqual(path.audienceIds,['aureon'],'Knowledge escaped the intersection of the two audiences.');
	const id = family.links.find(link=>link.note===sisters.note).id;
	const closed = await update(family,{action:'close',id,untilPosition:family.position});
	assert(!closed.derived.some(row=>row.linkIds.includes(id)));
	const revoked = await update(closed,{action:'revoke',id});
	assert.equal(revoked.links.find(link=>link.id===id)?.status,'revoked');
	assert.deepEqual(await readLinks(),revoked);
	assert.deepEqual((await read('aruaria')).character,retained.character);
	assert.deepEqual((await get('personal','aruaria')).character,saved.character);
	assert.deepEqual(await get('relationships',null,empty),end);
	const after = await count();
	assert.equal(after.current_turn,before.current_turn);
	assert.equal(after.entries,before.entries);
	assert.equal(after.versions-before.versions,8);
	assert.equal(after.server_version-before.server_version,8);
	console.log('Three editors shared eight document revisions without a turn. Verified new-story authoring, scoped beliefs, draft previews, exact evidence, in-law audience, closing, revoking and stale edits.');
	return wire => {
		const messages = JSON.parse(wire).messages.map(row=>JSON.stringify(row.content)).join('\n');
		assert(messages.includes('Tidekeepers') && messages.includes('participation only') && messages.includes(practice));
		assert(messages.includes(reason),'Authored marriage missing from the GM request.');
		assert(!messages.includes(sisters.note) && !messages.includes(privateVow) && !messages.includes(custom));
		console.log('Compiled GM kept the authored marriage and public observance, omitted the closed link, private unrelated vow and excluded custom.');
	};
}
