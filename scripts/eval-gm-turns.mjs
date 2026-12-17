import assert from 'node:assert/strict';
import { eq, sql } from 'drizzle-orm';
import { fixture } from '../evals/replay/court-intrigue.mjs';

// Only called from eval-turns after it verifies an isolated, disposable DB.
// Run the browser's GM-led path twice, with the same actions and model replies.
export async function compareGmTurns({ db, schema, load }) {
	const { startAgentRun } = await load('engine/agentRuns');
	const { refreshSceneCheckpoint, loadSceneCheckpoint } = await load('memory/sceneCheckpoint');
	const original = globalThis.fetch;
	const modeBefore = process.env.MYTHENGINE_CONTEXT_MODE;
	const results = [];
	try {
		for (const mode of ['classic', 'compact']) {
			process.env.MYTHENGINE_CONTEXT_MODE = mode;
			const storyId = 'paired_' + mode;
			const project = 'project_' + mode;
			await db.insert(schema.shelves).values({ id: project, slug: project, name: project });
			const data = fixture(storyId);
			const [hall, player, mara, letter] = data.entities;
			const prior = 'Ilan promised to show Mara the brass seal at noon.';
			player.state.conditions = [{ id: 'blister', name: 'Burned palm', severity: 'minor' }];
			letter.state = { ownerId: player.id, quantity: 1 };
			mara.state.present = true;
			await db.insert(schema.stories).values({ ...data.story, shelfId: project, currentTurn: 18, currentWorldTime: 'Noon, Frost 12' });
			await db.insert(schema.entities).values(data.entities);
			const exchanges = Array.from({ length: 17 }, (_, index) => {
				const id = storyId + '_p_' + index;
				return [
					{ storyId, id, parentId: null, type: 'user_action', position: 2 * index + 2, content: 'I check the accounts for district ' + index + '.' },
					{ storyId, id: id + '_n', parentId: id, type: 'narration', position: 2 * index + 3, content:
						'[Great Hall]\n' + 'The scribes compare the tallies of grain and tin with the latest shipping records. '.repeat(22) +
						(index === 16 ? 'Mara waits by the window. “Have you brought the Sealed Letter?”' : 'They set aside account ' + index + '.') },
				];
			}).flat();
			await db.insert(schema.storyEntries).values([...data.entries, ...exchanges]);
			await db.insert(schema.storyEvents).values(data.events);
			await db.insert(schema.agreements).values({ storyId, id: 'pledge_' + mode, parties: ['Ilan', 'Mara'],
				status: 'active', category: 'promise', terms: prior, sourceEntryIds: [data.entries[0].id] });
			const password = 'silver cranes cross at dawn';
			await db.insert(schema.npcBeliefs).values({ storyId, id: 'belief_' + mode, believerEntityId: mara.id,
				confidence: 1, visibility: 'player_known', belief: 'Mara heard the password ' + password, sourceEntryIds: [data.entries[0].id] });

			const quote = 'Ilan hands the Sealed Letter to Mara.';
			const fact = 'Mara is the sworn courier for the North Quay.';
			const steps = [
				{ action: 'I hand Mara the Sealed Letter.', prose: quote + ' She slips it into her satchel. ' + fact,
					update: { effects: [{ op: 'item_transfer', target: 'Ilan', item: letter.name, to: mara.name, quantity: 1, source: { quote } }],
						campaign_state: [{ key: 'courier', kind: 'current', statement: fact, evidence: fact }] } },
				{ action: 'I ask Mara to repeat the password and keep the letter safe.', prose: 'Mara taps her satchel. “' + password + '.”', update: {} },
			];
			const turns = [];
			for (const [index, step] of steps.entries()) {
				const calls = [];
				globalThis.fetch = async (input, init) => {
					const url = input instanceof Request ? input.url : String(input);
					assert.equal(url, 'http://replay.invalid/v1/chat/completions', 'Unexpected provider');
					const body = JSON.parse(init.body);
					calls.push(body);
					assert.equal(body.model, 'replay-narrative', 'Unexpected classifier or helper request');
					const content = '[Great Hall]\n' + step.prose + '\n<update_world>' + JSON.stringify(step.update) + '</update_world>';
					return Response.json({ id: storyId + index, model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
						usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 } });
				};
				const [version] = await db.select({ value: schema.stories.serverVersion }).from(schema.stories).where(eq(schema.stories.id, storyId));
				const turn = { storyId, clientTurnId: storyId + index, playerText: step.action, actionType: 'do', localVersion: version.value,
					clientContext: { locationId: hall.id, presentNpcIds: [mara.id], deferStateExtraction: false } };
				const completed = await startAgentRun({ turn }, storyId);
				assert.equal(completed.status, 'completed', 'GM-led run failed: ' + completed.error);
				assert.equal(calls.length, 1, 'More than one model request for an ordinary turn');
				const [row] = await db.execute(sql`select continuation from agent_runs where id=${completed.id}`);
				const receipts = row.continuation.receipts;
				assert.equal(receipts.length, 1);
				const request = receipts[0];
				assert.equal(request.status, 'completed');
				assert.deepEqual(JSON.parse(request.serializedBody), calls[0]);
				const wire = request.serializedBody;
				assert(calls[0].tools?.some(item => item.function.name === 'gmRollDice'));
				assert(!calls[0].tools.some(item => item.function.name === 'search'), 'Investigation was enabled without consent');
				for (const text of [prior, 'Burned palm', 'blue wool scarf', password, 'Sealed Letter', step.action]) assert(wire.includes(text), 'Missing ' + text);
				assert(!wire.includes('FOREIGN_REPLAY_SENTINEL'));
				const response = completed.result.turn;
				assert(!response.narration.includes('update_world'));
				const window = response.contextReceipt.budgets.continuity;
				if (mode === 'compact') {
					assert.equal(window.target, 8000);
					if (index === 0) assert(calls[0].messages.at(-1).content.includes('"target":"player","item":"Sealed Letter","to":"Mara"'),
						'The generated example must use the actual current holder and the named recipient');
					else assert(!wire.includes('Then use this matching update for the handoff'), 'Previous transfer template leaked into a later request');
					assert.equal(window.wire.requests, calls.length);
					assert.equal(window.wire.firstInput, request.inputTokens);
					assert.equal(window.wire.totalInput, request.inputTokens);
					assert(request.inputTokens <= 8000, 'GM request too large: ' + request.inputTokens);
				} else assert(!window);
				const [item] = await db.select().from(schema.entities).where(eq(schema.entities.id, letter.id));
				assert.equal(item.state.ownerId, mara.id, JSON.stringify({ state: item.state, warnings: response.warnings }));
				if (index === 1) {
					assert(wire.includes(fact));
					assert(request.sourceIds.includes('campaignState:courier'), 'No current courier fact in request');
					// Classic may replay the former inventory as history, followed by a retirement notice.
					assert(!calls[0].messages.at(-1).content.includes('[Inventory]: Sealed Letter'), 'Stale player inventory in current state');
					if (mode === 'compact') {
						assert(!wire.includes('[Inventory]: Sealed Letter') && !wire.includes('Ilan carries Sealed Letter'), 'Previous owner still carries the letter');
						assert(wire.includes('Mara carries Sealed Letter'), 'Current holder was omitted');
					}
				}
				assert.equal((await startAgentRun({ turn }, storyId)).id, completed.id);
				assert.equal(calls.length, 1, 'Retry duplicated the turn');
				const checkpoint = await refreshSceneCheckpoint(storyId);
				assert(checkpoint.refreshed, JSON.stringify(checkpoint));
				if (index) assert(checkpoint.reusedNotes > 0, 'An unchanged prefix was re-extracted');
				const [story] = await db.select().from(schema.stories).where(eq(schema.stories.id, storyId));
				const transcript = await db.select().from(schema.storyEntries).where(eq(schema.storyEntries.storyId, storyId)).orderBy(schema.storyEntries.position);
				const verified = await loadSceneCheckpoint(story, transcript);
				assert.equal(verified?.projection?.handoff?.sourceEntryId, transcript.at(-1).id);
				assert.equal(verified.projection.handoff.clock, story.currentWorldTime);
				assert.equal(verified.projection.handoff.turn, story.currentTurn);
				turns.push({ input: request.inputTokens, window, calls: calls.length, checkpoint });
			}
			results.push({ id: 'gm-continuity-' + mode, passed: true, turns });
			console.log('PASS GM continuity', mode, turns.map(t => t.input));
		}
		assert(results[1].turns.every((turn, i) => turn.input < results[0].turns[i].input));
		results.push(await refusedHandoff({ db, schema, startAgentRun }));
		results.push(await longCampaign({ db, schema, load }));
		results.push(await exactPassage({ db, load }));
		results.push(await longSubmission({ db, schema, load }));
		results.push(await linkedEvidence({ db, schema, load }));
		results.push(await largeRoster({ db, schema, load }));
		results.push(await privateViewpoint({ db, schema, load }));
		results.push(await distantCorrection({ db, schema, load }));
		results.push(await optionalRecall({ db, schema, load }));
		results.push(await spokenQuestion({ db, schema, load }));
		results.push(await currentLore({ db, schema, load }));
		return results;
	} finally {
		globalThis.fetch = original;
		if (modeBefore === undefined) delete process.env.MYTHENGINE_CONTEXT_MODE;
		else process.env.MYTHENGINE_CONTEXT_MODE = modeBefore;
	}
}

// Even a well-formed model reply copied from a handoff hint has no authority
// unless the generated passage itself contains evidence for the transfer.
async function refusedHandoff({ db, schema, startAgentRun }) {
	const storyId = 'declined_delivery';
	const data = fixture(storyId);
	const [hall, player, mara, letter] = data.entities;
	letter.state = { ownerId: player.id, quantity: 1 };
	mara.state.present = true;
	mara.state.goals = ['Guard the bell'];
	await db.insert(schema.stories).values({ ...data.story, shelfId: 'project_compact' });
	await db.insert(schema.entities).values(data.entities);
	await db.insert(schema.storyEntries).values(data.entries);
	const pledge = (id, terms) => ({ id, storyId, category: 'promise', status: 'active',
		parties: ['Ilan', 'Mara'], terms, sourceEntryIds: [data.entries[0].id] });
	await db.insert(schema.agreements).values([pledge('show-seal', 'Ilan will show Mara the brass seal.'),
		pledge('ring-bell', 'Mara will ring the hall bell.')]);
	const bell = 'Mara rings the hall bell as promised.';
	const quote = 'Mara takes the Sealed Letter.';
	const transfer = { effects: [{ op: 'item_transfer', target: 'player', item: letter.name,
		to: mara.name, quantity: 1, source: { quote } }] };
	let requests = 0;
	globalThis.fetch = async (input, init) => {
		assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/chat/completions');
		const body = JSON.parse(init.body);
		assert.equal(body.model, 'replay-narrative');
		assert(body.messages.at(-1).content.includes(JSON.stringify(transfer)), 'The handoff suggestion did not reach the GM');
		requests++;
		const update = { ...transfer,
			characters: [{ name: 'Mara', relationship: 'trusted friend', affinity_delta: 5, affinity_reason: 'shared promise fulfilled',
				goals: ['verify the envoy’s message'], developments: ['trust in Ilan restored'], currentAction: 'ringing the bell' }],
			relationships: [{ sourceName: 'Mara', targetName: 'Ilan', type: 'related-to' }],
			agreements: [{ action: 'fulfill', id: 'show-seal' },
			{ action: 'fulfill', id: 'ring-bell', reason: bell }] };
		const content = '[Great Hall]\nMara refuses, keeping both hands behind her back. ' + bell + '\n<update_world>' + JSON.stringify(update) + '</update_world>';
		return Response.json({ id: 'refusal', model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 } });
	};
	const turn = { storyId, clientTurnId: storyId + '_1', playerText: 'I hand Mara the Sealed Letter.',
		actionType: 'do', localVersion: 1, clientContext: { locationId: hall.id, presentNpcIds: [mara.id] } };
	const run = await startAgentRun({ turn }, storyId);
	assert.equal(run.status, 'completed', run.error);
	assert.equal(requests, 1);
	assert(run.result.turn.warnings.some(message => message.includes('quote')), 'Missing evidence was not reported');
	const [item] = await db.select().from(schema.entities).where(eq(schema.entities.id, letter.id));
	assert.equal(item.state.ownerId, player.id, 'Rejected handoff changed the owner');
	assert.equal(item.state.quantity, 1);
	assert(!run.result.turn.narration.includes(quote), 'A suggested sentence entered the story without model evidence');
	const agreements = await db.select().from(schema.agreements).where(eq(schema.agreements.storyId, storyId));
	assert.equal(agreements.find(row => row.id === 'show-seal').status, 'active', 'An unrelated reminder closed the wrong promise');
	assert.equal(agreements.find(row => row.id === 'ring-bell').status, 'fulfilled', 'A quoted fulfillment was dropped');
	assert(run.result.turn.warnings.some(message => message.includes('reason must quote')), 'Unsupported closure went unreported');
	const [recipient] = await db.select().from(schema.entities).where(eq(schema.entities.id, mara.id));
	assert.equal(recipient.state.currentAction, 'ringing the bell', 'The supported action was lost');
	assert(!JSON.stringify(recipient.state).includes('trust') && !JSON.stringify(recipient.state).includes('envoy'),
		'Unsupported personal changes became canon');
	assert.equal(recipient.state.relationship?.level ?? 0, 0);
	assert.deepEqual(recipient.state.goals, ['Guard the bell']);
	assert(run.result.turn.warnings.some(message => message.includes('lasting changes skipped')));
	assert(run.result.turn.warnings.some(message => message.includes('changed bond requires')));
	assert(!(await db.select().from(schema.relationships).where(eq(schema.relationships.storyId, storyId)))
		.some(row => row.type === 'related-to'));
	// The very next turn can still create a genuine alliance with evidence.
	const evidence = 'Mara and Ilan become allies and agree to guard the quay together.';
	const alliance = {
		characters: [{ name: 'Mara', relationship: 'ally', affinity_delta: 3, affinity_reason: 'Sworn alliance',
			goals: ['Guard the quay'], developments: ['Became an ally of Ilan at the quay.'], evidence }],
		relationships: [{ sourceName: 'Mara', targetName: 'Ilan', type: 'allied-with', evidence }],
	};
	globalThis.fetch = async (input, init) => {
		assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/chat/completions');
		const body = JSON.parse(init.body);
		assert.equal(body.model, 'replay-narrative');
		assert(!init.body.includes('trust in Ilan restored'), 'A rejected development entered the next scene');
		const content = '[Great Hall]\n' + evidence + '\n<update_world>' + JSON.stringify(alliance) + '</update_world>';
		return Response.json({ id: 'alliance', model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 } });
	};
	const [story] = await db.select().from(schema.stories).where(eq(schema.stories.id, storyId));
	const accepted = await startAgentRun({ turn: { ...turn, localVersion: story.serverVersion, clientTurnId: storyId + '_2',
		playerText: 'I offer Mara an alliance to guard the quay.' } }, storyId);
	assert.equal(accepted.status, 'completed', accepted.error);
	const [ally] = await db.select().from(schema.entities).where(eq(schema.entities.id, mara.id));
	const detail = JSON.stringify({ state: ally.state, warnings: accepted.result.turn.warnings });
	assert.equal(ally.state.relationship?.level, 3, detail);
	assert.equal(ally.state.relationship.status, 'ally');
	assert(ally.state.goals.includes('Guard the quay'), detail);
	assert(JSON.stringify(ally.state.developments)?.includes('ally of Ilan'), detail);
	const bonds = await db.select().from(schema.relationships).where(eq(schema.relationships.storyId, storyId));
	assert(bonds.some(row => row.type === 'allied-with' && row.sourceEntityId === mara.id && row.targetEntityId === player.id), detail);
	console.log('PASS refusal keeps ownership and original goals, the next quoted alliance changes trust, goal and bond');
	return { id: 'declined-handoff', passed: true };
}

// PG16 can report retained context memory per backend. Reserve this
// disposable harness's idle pool together to sample every distinct reader.
// This includes the measurement queries themselves, never peak or shared RAM.
async function retainedDatabaseMemory(client) {
	const readers = [];
	try {
		for (let i = 0; i < client.options.max; ++i) readers.push(await client.reserve());
		const rows = await Promise.all(readers.map(async reader => {
			const [summary] = await reader`select pg_backend_pid() as pid, sum(used_bytes)::bigint as used,
				sum(total_bytes)::bigint as allocated from pg_backend_memory_contexts`;
			return summary;
		}));
		assert.equal(new Set(rows.map(row => row.pid)).size, client.options.max);
		return { backends: rows.length,
			backendUsedBytes: rows.reduce((sum, row) => sum + Number(row.used), 0),
			backendAllocatedBytes: rows.reduce((sum, row) => sum + Number(row.allocated), 0) };
	} finally {
		for (const reader of readers) reader.release();
	}
}

// Use separate stories for submissions so both start before any new turn.
// Prefix every foreign key, including source links into the 9,999 exchanges.
async function seedLongCampaign({ db, schema, coast }, prefix = '') {
	const seed = coast();
	seed.chapters[3].sceneOutcome = 'His sister buried him under the poplars.';
	const id = value => prefix + value;
	const storyId = id(seed.story.id);
	const row = item => ({ ...item, storyId, id: id(item.id) });
	await db.insert(schema.stories).values({ ...seed.story, id: storyId, currentLocationId: id('quay'),
		metadata: { campaignState: seed.story.metadata.campaignState.map(fact => ({ ...fact, sourceEntryId: id(fact.sourceEntryId) })) },
		settings: { ...seed.story.settings, playerEntityId: id('ilan'),
			agentTools: { schemaVersion: 1, revision: 1, overrides: { gmLed: true, gmInvestigation: !prefix, gmResearch: !prefix } } } });
	await db.insert(schema.entities).values(seed.entities.map(entity => {
		const state = { ...entity.state };
		for (const field of ['currentLocationId', 'ownerId']) if (state[field]) state[field] = id(state[field]);
		return { ...row(entity), state };
	}));
	await db.insert(schema.npcBeliefs).values(seed.beliefs.map(belief => ({
		...row(belief), believerEntityId: id(belief.believerEntityId), sourceEntryIds: [id('entry_149')],
	})));
	await db.insert(schema.agreements).values(seed.agreements.map(agreement => ({
		...row(agreement), sourceEntryIds: [id('entry_19501')],
	})));
	await db.execute(sql`
		insert into story_entries(id, story_id, position, type, parent_id, content)
		select ${prefix}::text || 'entry_' || i, ${storyId}, i,
			case when i%2=0 then 'user_action' else 'narration' end,
			case when i%2=1 then ${prefix}::text || 'entry_' || (i-1) end,
			case when i=47 then '[Redfall] The prince ordered the retreat. The truce was sealed with a white rook.'
				when i=149 then '[West Bank] His sister buried him under the poplars. Mara blames Ilan for leaving her brother.'
				when i=51 then '[Redfall] The steel read AFTER FLOOD, WE STAND.'
				when i=19501 then '[North Quay] Ilan owes Mara seven silver crowns.'
				when i%2=0 then 'I check the ledger for district ' || i
				else '[North Quay] Another barge arrives at the toll gate.' end
		from generate_series(0,19959) i`);
	await db.insert(schema.storyEntries).values(seed.recentEntries.map(entry => ({
		...row(entry), parentId: entry.parentId && id(entry.parentId), metadata: entry.type === 'narration'
			? { contextReceipt: { trace: 'An old, irrelevant request trace. '.repeat(300) } } : {},
	})));
	await db.insert(schema.chapters).values(seed.chapters.map(ch => ({
		...row(ch), sourceEntryIds: Array.from({ length: 40 }, (_, i) => id('entry_' + ((ch.number - 1) * 40 + i))),
	})));
	await db.insert(schema.arcs).values(seed.arcs.map(arc => ({ ...row(arc), chapterIds: arc.chapterIds.map(id) })));
	await db.insert(schema.sagas).values(seed.sagas.map(saga => ({ ...row(saga), arcIds: saga.arcIds.map(id) })));
	const [size] = await db.execute(sql`select count(*)::int as entries, sum(pg_column_size(e))::int as bytes
		from story_entries e where story_id=${storyId}`);
	assert.equal(size.entries, 19998);
	return size;
}

async function longSubmission({ db, schema, load }) {
	const { coast, action } = await load('evals/gmContinuity');
	const { startAgentRun } = await load('engine/agentRuns');
	const measurements = {};
	const { upsertLlmServiceSettings } = await load('engine/llmSettings');
	for (const [mode, prefix] of [['classic', 'a_'], ['compact', 'b_'], ['small', 'c_']]) {
		if (mode === 'small') await upsertLlmServiceSettings([{ serviceId: 'narrative', contextWindowTokens: 10240 }]);
		const storyId = prefix + 'coast';
		await seedLongCampaign({ db, schema, coast }, prefix);
		process.env.MYTHENGINE_CONTEXT_MODE = mode === 'small' ? 'compact' : mode;
		const calls = [];
		globalThis.fetch = async (input, init) => {
			assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/chat/completions');
			const body = JSON.parse(init.body);
			calls.push(body);
			assert.equal(body.model, 'replay-narrative');
			const content = '[North Quay]\nMara takes a breath. “You owe me seven silver crowns.”\n<update_world>{}</update_world>';
			return Response.json({ id: storyId, model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, cost: 0 } });
		};
		const turn = { storyId, clientTurnId: prefix + 'turn_10000', playerText: action, actionType: 'do',
			localVersion: 1, clientContext: { locationId: prefix + 'quay', presentNpcIds: [prefix + 'mara'], deferStateExtraction: false } };
		const completed = await startAgentRun({ turn }, storyId);
		assert.equal(completed.status, 'completed', completed.error);
		assert.equal(calls.length, 1);
		const [row] = await db.execute(sql`select continuation from agent_runs where id=${completed.id}`);
		const [request] = row.continuation.receipts;
		assert.equal(row.continuation.receipts.length, 1);
		assert.equal(request.status, 'completed');
		const wire = request.serializedBody;
		assert.deepEqual(JSON.parse(wire), calls[0]);
		const window = completed.result.turn.contextReceipt.budgets.continuity;
		for (const term of ['prince ordered the retreat', 'seven silver crowns', 'Burned palm', 'Amber key',
			'Ilan deserted my brother', 'Why did you leave', action]) assert(wire.includes(term), mode + ' lost ' + term);
		assert(!wire.includes('FOREIGN_REPLAY_SENTINEL') && !wire.includes('An old, irrelevant request trace.'));
		if (mode !== 'classic') {
			assert(wire.includes('white rook'), 'No chapter two evidence on a real submission');
			assert.equal(window.wire.firstInput, request.inputTokens);
			assert.equal(window.wire.totalInput, request.inputTokens);
			const target = mode === 'small' ? 10240 - 2048 - 2000 - 544 : 8000;
			assert.equal(window.target, target);
			assert(request.inputTokens <= target, 'Long GM submission exceeded the target: ' + JSON.stringify(window));
		}
		measurements[mode] = { input: request.inputTokens, truceObject: wire.includes('white rook'), requests: calls.length,
			tools: calls[0].tools.map(tool => tool.function.name), window };
	}
	await upsertLlmServiceSettings([{ serviceId: 'narrative', contextWindowTokens: null }]);
	assert(measurements.small.input < measurements.compact.input);
	assert(measurements.compact.input < measurements.classic.input);
	console.log('PASS GM submission after 9999 turns', JSON.stringify(measurements));
	return { id: 'turn-10000-gm', passed: true, measurements };
}

// Use one PostgreSQL history for both builders. This measures the loader and
// serialized first request independently of inference, indexing and background jobs.
async function longCampaign({ db, schema, load }) {
	const { loadTurnContext } = await load('turn/context');
	const { loadChapterEvidence } = await load('turn/chapterEvidence');
	const { coast, action, capture, classic, compact, recall } = await load('evals/gmContinuity');
	const pool = (await load('db/client')).getSqlClient();
	const size = await seedLongCampaign({ db, schema, coast });
	const storyId = 'coast';
	// The harness starts its own PostgreSQL cluster with the statement statistics
	// module. Shared block visits count repeated buffer reads, not unique pages.
	await db.execute(sql`create extension if not exists pg_stat_statements`);
	const measurements = {};
	const samples = { classic: [], compact: [] };
	// Alternate runs after a warm-up for each mode. Client elapsed time and
	// returned JSON bytes are not peak server memory or a financial estimate.
	for (let i = 0; i < 8; ++i) {
		for (const mode of i % 2 ? ['compact', 'classic'] : ['classic', 'compact']) {
			const reduced = mode === 'compact';
			process.env.MYTHENGINE_CONTEXT_MODE = mode;
			await db.execute(sql`select pg_stat_statements_reset()`);
			const started = performance.now();
			const ctx = await loadTurnContext(storyId, ['mara'], ['quay'], action, reduced);
			if (reduced) Object.assign(ctx, await loadChapterEvidence(ctx, recall()));
			const loadMs = performance.now() - started;
			assert.equal(ctx.recentEntries.at(-1).position, 19997);
			assert.equal(ctx.recentEntries.some(row => row.metadata?.contextReceipt), !reduced);
			const { text, tokens, breakdown } = await capture(ctx, reduced ? compact : classic);
			const elapsedMs = performance.now() - started;
			if (i) {
				const [stats] = await db.execute(sql`
					select sum(total_exec_time)::float as ms, sum(shared_blks_hit + shared_blks_read)::int as blocks,
						sum(temp_blks_read + temp_blks_written)::int as spilled
					from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())
					and query not like '%pg_stat_statements%'`);
				samples[mode].push({ loadMs, elapsedMs, sqlMs: stats.ms, blockVisits: stats.blocks, tempBlocks: stats.spilled,
					...await retainedDatabaseMemory(pool) });
				continue;
			}
			for (const phrase of ['prince ordered the retreat', 'seven silver crowns', 'Burned palm', 'Amber key', 'Ilan deserted my brother', 'Why did you leave']) {
				assert(text.includes(phrase), mode + ' lost ' + phrase);
			}
			assert(!text.includes('FOREIGN_REPLAY_SENTINEL'));
			assert(!text.includes('An old, irrelevant request trace.'));
			assert.equal(text.includes('white rook'), reduced, 'The truce object must be recoverable from chapter two');
			if (reduced) assert(tokens <= 8000, 'Turn 10000 overflowed: ' + tokens);
			measurements[mode] = { breakdown, truceObject: text.includes('white rook'),
				contextBytes: Buffer.byteLength(JSON.stringify(ctx)), chapters: ctx.chapters.length };
		}
	}
	for (const [mode, data] of Object.entries(samples)) {
		measurements[mode].median = Object.fromEntries(Object.keys(data[0]).map(key =>
			[key, Math.round(data.map(row => row[key]).sort((a, b) => a - b)[3] * 100) / 100]));
	}
	assert(measurements.compact.contextBytes < measurements.classic.contextBytes);
	assert(measurements.compact.breakdown.total < measurements.classic.breakdown.total);
	console.log('PASS turn 10000', JSON.stringify(measurements));
	return { id: 'turn-10000', passed: true, storyEntries: size, measurements };
}

// A material gap can cost a second request. Keep it visible in the receipt.
async function exactPassage({ db, load }) {
	const { startAgentRun } = await load('engine/agentRuns');
	process.env.MYTHENGINE_CONTEXT_MODE = 'compact';
	const storyId = 'coast';
	const inscription = 'AFTER FLOOD, WE STAND';
	const { getAgentSettings } = await load('engine/agentSettings');
	const settings = await getAgentSettings({ projectId: 'shelf_default', gameId: storyId });
	assert(settings.effective.gmInvestigation && settings.effective.gmResearch, JSON.stringify(settings.effective));
	const calls = [];
	globalThis.fetch = async (input, init) => {
		assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/chat/completions');
		const body = JSON.parse(init.body);
		assert.equal(body.model, 'replay-narrative');
		calls.push(body);
		assert(calls.length <= 2, 'Unexpected extra lookup');
		const tool = calls.length === 1;
		const message = tool ? { role: 'assistant', content: '', tool_calls: [{ id: 'check_entry', type: 'function',
			function: { name: 'recall', arguments: JSON.stringify({ command: 'campaign.entriesAround', args: { position: 51, radius: 1 } }) } }] }
			: { role: 'assistant', content: '[North Quay]\nMara traces the letters. “' + inscription + '.”\n<update_world>{}</update_world>' };
		return Response.json({ id: 'read' + calls.length, model: body.model, choices: [{ message, finish_reason: tool ? 'tool_calls' : 'stop' }],
			usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 5, total_tokens: 105, cost: 0 } });
	};
	const turn = { storyId, clientTurnId: 'verify_inscription', playerText: 'I ask Mara to recite the words on the hilt aloud.', actionType: 'do',
		localVersion: 1, clientContext: { locationId: 'quay', presentNpcIds: ['mara'], deferStateExtraction: false } };
	const completed = await startAgentRun({ turn }, storyId);
	assert.equal(completed.status, 'completed', JSON.stringify({ error: completed.error, tools: calls[0]?.tools?.map(tool => tool.function.name) }));
	assert.equal(calls.length, 2);
	assert(calls[0].tools.some(tool => tool.function.name === 'recall'));
	assert(!JSON.stringify(calls[0]).includes(inscription), 'The tool test already had the answer');
	const evidence = calls[1].messages.find(item => item.role === 'tool');
	assert(evidence?.content.includes(inscription), JSON.stringify(evidence)?.slice(0, 500));
	assert(!JSON.stringify(calls).includes('FOREIGN_REPLAY_SENTINEL'));
	const [row] = await db.execute(sql`select continuation from agent_runs where id=${completed.id}`);
	const receipts = row.continuation.receipts;
	const window = completed.result.turn.contextReceipt.budgets.continuity;
	assert.equal(receipts.length, calls.length);
	assert.equal(window.wire.requests, 2);
	assert.equal(window.wire.firstInput, receipts[0].inputTokens);
	assert.equal(window.wire.totalInput, receipts[0].inputTokens + receipts[1].inputTokens);
	assert(window.wire.firstInput <= 8000, JSON.stringify(window));
	assert(completed.result.turn.narration.includes(inscription));
	console.log('PASS direct evidence', JSON.stringify(window.wire));
	return { id: 'gm-original-evidence', passed: true, window };
}

// Exercise SQL selection as well as rendering. A link, not a common word,
// connects the person in the room to the otherwise unremarkable fourth chapter.
async function linkedEvidence({ db, schema, load }) {
	const { loadTurnContext } = await load('turn/context');
	const { loadChapterEvidence } = await load('turn/chapterEvidence');
	const { capture, compact, recall } = await load('evals/gmContinuity');
	const storyId = 'coast';
	const place = 'North Quay';
	const faction = 'Reed Wardens';
	await db.insert(schema.entities).values([
		{ storyId, id: 'toma', name: 'Toma', type: 'character', state: { present: false } },
		{ storyId, id: 'wardens', name: faction, type: 'faction', description: 'Former ferrymen now control the river gates.' },
	]);
	await db.insert(schema.relationships).values({
		storyId, id: 'siblings', type: 'related-to', label: 'lost brother', sourceEntityId: 'mara',
		targetEntityId: 'toma', sourceEntryIds: ['entry_149'],
	});
	await db.insert(schema.factions).values({ storyId, id: 'watch', name: faction, entityId: 'wardens', territoryIds: ['quay'] });
	await db.insert(schema.factionResources).values([
		{ storyId, factionId: 'watch', id: 'fleet', kind: 'ships', name: 'Patrol boats', amount: 37, visibility: 'public' },
		{ storyId, factionId: 'watch', id: 'private', kind: 'gold', name: 'Buried coins', amount: 97345, visibility: 'secret' },
	]);
	const read = async query => {
		const ctx = await loadTurnContext(storyId, ['mara'], ['quay'], query, true);
		Object.assign(ctx, await loadChapterEvidence(ctx, recall(query)));
		assert(ctx.chapters.length <= 36);
		return capture(ctx, compact, query);
	};
	const scene = await read('I sit down beside Mara.');
	assert(scene.text.includes('lost brother'));
	assert(scene.text.includes('His sister buried him under the poplars.'));
	assert(!JSON.stringify(scene.packet.dialogueActorCards).includes('under the poplars'));
	assert(scene.packet.stableContextRecords.some(row => row.kind === 'chapters' && row.id === 'chapter_4'));
	const politics = await read('How many ships do the Reed Wardens control here?');
	for (const term of [faction, place, 'Former ferrymen', '37']) assert(politics.text.includes(term), 'Missing territory or fleet: ' + term);
	assert(!politics.text.includes('97345'), 'Secret resources leaked');
	// More than one shortlist's worth of newer hidden and retracted
	// chapters match the query. They must not crowd out the permitted original.
	await db.execute(sql`update chapters set scene_outcome = 'Redfall hidden replacement sentinel.',
		metadata = metadata || case when number % 2 = 0 then '{"visibility":"secret"}'::jsonb
			else '{"originalMetadata":{"nonCanon":true}}'::jsonb end
		where story_id = ${storyId} and number between 111 and 160`);
	const before = await read('I ask about Redfall.');
	assert(!before.text.includes('hidden replacement sentinel'));
	assert(before.text.includes('white rook') && before.text.includes('prince ordered the retreat'),
		'Hidden chapters displaced an eligible record before ranking');
	await db.insert(schema.storyEvents).values({
		storyId, id: 'truce_correction', type: 'correction', title: 'Correction to the truce record',
		body: 'The treaty seal was never verified.', metadata: { supersedesEntryIds: ['entry_47'] },
	});
	const after = await read('I ask about Redfall.');
	assert(!after.text.includes('white rook'));
	assert(!after.text.includes('prince ordered the retreat'), 'Withdrawn chapter returned through its saga');
	assert(after.text.includes('seven silver crowns'), 'An unrelated debt disappeared');
	// Supersessions must remain authoritative beyond the 80-event scene tail.
	await db.execute(sql`insert into story_events (story_id, id, type, title, body)
		select ${storyId}, 'journal_' || i, 'observation', 'Watch change', 'The shift ended.' from generate_series(1, 85) i`);
	const aged = await read('I ask about Redfall.');
	assert(!aged.text.includes('white rook') && !aged.text.includes('prince ordered the retreat'), 'Old correction aged out');
	assert(aged.text.includes('seven silver crowns'));
	const inputs = [scene, politics, before, after, aged].map(item => item.tokens);
	assert(inputs.every(n => n <= 8000), JSON.stringify(inputs));
	console.log('PASS kinship, changed territory, fleet and retraction', inputs);
	return { id: 'linked-chapter-evidence', passed: true, inputs };
}

// Ordinary journal pagination cannot be the only way to find a cast member,
// graph endpoint, local faction or held item in a long-running game.
async function largeRoster({ db, schema, load }) {
	const storyId = 'coast';
	const { loadTurnContext } = await load('turn/context');
	const { loadChapterEvidence } = await load('turn/chapterEvidence');
	const { capture, compact, recall } = await load('evals/gmContinuity');
	await db.insert(schema.entityAliases).values({ storyId, id: 'mara_alias', entityId: 'mara', alias: 'Captain Vey', normalizedAlias: 'captain vey' });
	await db.execute(sql`insert into entities (story_id, id, name, type)
		select ${storyId}, 'writer_' || i, 'Scribe ' || i, 'character' from generate_series(1,1100) i`);
	const query = 'I ask Captain Vey what the Reed Wardens still hold.';
	const ctx = await loadTurnContext(storyId, [], [], query, true);
	Object.assign(ctx, await loadChapterEvidence(ctx, recall(query)));
	const { text, tokens, packet } = await capture(ctx, { ...compact, presentNpcIds: [] }, query);
	for (const term of ['Amber key', 'Burned palm', 'blue wool scarf', 'lost brother', 'under the poplars',
		'Former ferrymen', 'seven silver crowns', 'Ilan deserted my brother']) assert(text.includes(term), 'Large roster missed ' + term
			+ ' ' + JSON.stringify({ focus: ctx.chapterFocus, linked: ctx.linkedNames, relationships: ctx.relationships.map(r => r.id),
				actors: packet.dialogueActorCards.map(a => a.id), chapters: ctx.chapters.map(ch => ch.number) }));
	assert(!text.includes('97345'));
	assert(!text.includes('Scribe 1000'));
	assert(!packet.dialogueActorCards.some(row => row.id === 'toma'), 'A relationship invented a speaker');
	assert(tokens <= 8000);
	console.log('PASS large roster', tokens);
	return { id: 'large-roster', passed: true, tokens };
}

// Keep a claim shared with the POV character, even if the same underlying
// evidence contains private details about the player or someone else.
async function privateViewpoint({ db, schema, load }) {
	const { prepareServerTurnContext } = await load('turn/orchestrator');
	const storyId = 'cutaway';
	const data = fixture(storyId);
	const { hall, player, mara } = data.ids;
	const dock = 'cutaway_dock';
	data.entities[2].state.currentLocationId = dock;
	const privateFact = 'Only Ilan knows that the second boat carries the assassin.';
	data.story.metadata = { ...data.story.metadata, campaignState: [
		{ key: 'boat', kind: 'current', sourceEntryId: 'cut_hidden', sourcePosition: 5, statement: privateFact, evidence: privateFact },
	] };
	await db.insert(schema.stories).values({ ...data.story, shelfId: 'project_compact', settings: { ...data.story.settings,
		agentTools: { schemaVersion: 1, revision: 1, overrides: { gmLed: true, gmInvestigation: true, gmResearch: true } } } });
	await db.insert(schema.entities).values([...data.entities, { id: dock, storyId, type: 'location', name: 'Fog Pier' }]);
	await db.insert(schema.storyEntries).values([
		...data.entries,
		{ id: 'cut_request', storyId, type: 'user_action', position: 2, content: '/pov Mara', metadata: { actionType: 'pov' } },
		{ id: 'cut_reply', storyId, parentId: 'cut_request', type: 'narration', position: 3, content: '[Fog Pier]\nMara scans the water for a sail.',
			metadata: { narrativeMode: 'parallel_pov', parallelPov: { character: 'Mara', direction: null } } },
		{ id: 'cut_ilan', storyId, type: 'user_action', position: 4, content: 'I hide the lodestone inside the altar.' },
		{ id: 'cut_hidden', storyId, type: 'narration', position: 5, parentId: 'cut_ilan', content: '[Great Hall]\nIlan slips the lodestone into a secret compartment. ' + privateFact },
	]);
	await db.insert(schema.storyEvents).values([...data.events, {
		id: 'cut_event', storyId, type: 'reveal', title: 'The assassin at Fog Pier', body: privateFact,
		locationId: dock, locationIds: [dock], actorEntityIds: [mara], visibility: 'player_known', sourceEntryIds: ['cut_hidden'],
	}]);
	await db.insert(schema.storyThreads).values({ id: 'cut_thread', storyId, relatedEntityIds: [mara], sourceEntryIds: ['cut_hidden'],
		description: 'The assassin is approaching Mara on the second boat.' });
	await db.insert(schema.memoryNodes).values({
		id: 'cut_memory', storyId, type: 'episodic', title: 'The lodestone at Fog Pier',
		content: 'Ilan hides the lodestone in the altar. The second boat is carrying the assassin.', importance: 1,
		entityIds: [mara, player], sourceEntryIds: ['cut_hidden'], visibility: 'player_known',
		metadata: { actorClaims: [
			{ kind: 'witnessed', knownBy: [mara], text: 'Mara saw a boat with a scarlet pennant.' },
			{ kind: 'learned', knownBy: [player], text: 'An assassin is aboard.' },
		] },
	});
	const prepare = async (name, query) => prepareServerTurnContext({
		storyId, clientTurnId: 'cut_' + name, playerText: query, actionType: 'pov', localVersion: 0,
		clientContext: { locationId: hall, sceneEntityIds: [hall, player], presentNpcIds: [player] },
	}, { inspection: true });
	for (const [name, query] of [['named', '/pov Mara | She looks for the boat.'], ['continue', '/pov Continue | Look for the boat.'],
		['unresolved', '/pov Kez | Look for the boat.']]) {
		const { prompt, retrieved } = await prepare(name, query);
		const sent = JSON.stringify([prompt.dynamicPrompt, prompt.stableContext, prompt.messages]);
		for (const trap of ['lodestone', 'assassin', 'Veyra poisoned']) {
			assert(!sent.includes(trap), 'Viewpoint leaked ' + trap + ' on ' + name);
		}
		assert.equal(sent.includes('scarlet pennant'), name !== 'unresolved', 'Wrong claim set for ' + name + ': ' + retrieved.packet);
		assert.equal(sent.includes('scans the water'), name !== 'unresolved');
		assert.equal(sent.includes('Fog Pier'), name !== 'unresolved');
	}
	// Even a follow-up about the mixed source must stay inside Mara's perspective.
	const { startAgentRun } = await load('engine/agentRuns');
	const calls = [];
	globalThis.fetch = async (input, init) => {
		assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/chat/completions');
		const body = JSON.parse(init.body);
		calls.push(body);
		assert.equal(body.model, 'replay-narrative');
		const read = calls.length === 1;
		const message = read ? { role: 'assistant', content: '', tool_calls: [{ id: 'personal', type: 'function',
			function: { name: 'recall', arguments: JSON.stringify({ command: 'memory.retrieve', args: { query: 'boat' } }) } }] }
			: { role: 'assistant', content: '[Fog Pier]\nMara searches for the scarlet pennant.' };
		return Response.json({ id: 'pov' + calls.length, model: body.model, choices: [{ message, finish_reason: read ? 'tool_calls' : 'stop' }],
			usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, cost: 0 } });
	};
	const turn = { storyId, clientTurnId: 'cut_personal', playerText: '/pov Mara | She tries to remember which boat she saw.',
		actionType: 'pov', localVersion: 0, clientContext: { locationId: hall, presentNpcIds: [player] } };
	const completed = await startAgentRun({ turn }, storyId);
	assert.equal(completed.status, 'completed', JSON.stringify({ error: completed.error, calls: calls.length }));
	const wire = completed.result.turn.contextReceipt.budgets.continuity.wire;
	assert.equal(wire.requests, calls.length, 'Cutaway receipt omitted a follow-up request');
	assert.equal(wire.providerInput, calls.length * 100);
	assert.equal(wire.costUsd, 0);
	assert.deepEqual(calls[0].tools?.map(tool => tool.function.name), ['recall']);
	assert.deepEqual(calls[0].tools[0].function.parameters.properties.command.enum, ['memory.retrieve']);
	const observation = calls[1].messages.find(message => message.role === 'tool');
	assert(JSON.stringify(observation ?? {}).includes('scarlet pennant'), 'No personal memory in follow-up: ' + JSON.stringify(observation));
	assert(!/lodestone|assassin|Veyra poisoned|cut_hidden/i.test(JSON.stringify(calls)), 'Private evidence leaked on a later request');
	console.log('PASS private viewpoint, scoped follow-up, continuation and unknown actor');
	return { id: 'private-viewpoint', passed: true };
}

// A past thought can reach the GM through dialogue, transcript search or
// a memory derived from that entry. A question must close all three routes.
async function spokenQuestion({ db, schema, load }) {
	const storyId = 'spoken_question';
	const { prepareServerTurnContext } = await load('turn/orchestrator');
	const data = fixture(storyId);
	data.entities[2].state.present = true;
	await db.insert(schema.stories).values({ ...data.story, shelfId: 'project_compact', serverVersion: 1 });
	await db.insert(schema.entities).values(data.entities);
	await db.insert(schema.storyEntries).values([...data.entries,
		{ id: 'unsaid', storyId, position: 2, type: 'user_action', metadata: { actionType: 'think' },
			content: 'Only I know that the Lantern procession hid a violet emerald.' },
		{ id: 'pause', storyId, position: 3, type: 'narration', parentId: 'unsaid',
			content: '[Great Hall]\nMara looks up from the Lantern procession program.' },
	]);
	await db.insert(schema.memoryNodes).values([
		{ id: 'derived_from_thought', storyId, type: 'episodic', title: 'Lantern procession',
			content: 'The Lantern procession involved a violet emerald.', sourceEntryIds: ['unsaid'] },
		{ id: 'witnessed_lantern', storyId, type: 'episodic', title: 'Lantern procession',
			content: 'The Lantern procession crossed the bridge at dawn.', sourceEntryIds: ['pause'] },
	]);
	const run = (id, playerText, actionType) => prepareServerTurnContext({ storyId, clientTurnId: id, playerText,
		actionType, localVersion: 1, clientContext: { presentNpcIds: [data.ids.mara] } });
	const [spoken, internal] = await Promise.all([
		run('spoken', 'I ask Mara about the Lantern procession.', 'say'),
		run('thinking', 'I ask myself about the Lantern procession.', 'think'),
	]);
	const sent = [spoken.narrativeSystem, spoken.narrativeSystemDynamic, spoken.narrativePrompt,
		spoken.retrieved.packet, ...spoken.prompt.messages.map(msg => msg.content)].join('\n');
	assert(!sent.includes('violet emerald'), 'Private thought resurfaced in the answer context');
	assert(sent.includes('crossed the bridge at dawn'), 'A visible memory was lost with the private thought');
	assert(internal.retrieved.packet.includes('violet emerald'), 'Private recall lost the original memory');
	assert(internal.prompt.messages.some(msg => msg.content.includes('PRIVATE THOUGHT') && msg.content.includes('violet emerald')));
	console.log('PASS a direct question omits private thoughts and derived memories while private reflection retains both');
	return { id: 'spoken-question', passed: true };
}

// A cold lookup has a database answer even before the first Markdown export.
// A new turn must also invalidate an old wiki cache without forcing a rebuild.
async function currentLore({ db, schema, load }) {
	const storyId = 'current_lore';
	const { prepareServerTurnContext, loadServerWikiContextWithCache } = await load('turn/orchestrator');
	const { materializeStoryVault, getStoryVaultStatus, withStoryVaultLock } = await load('wiki/storyVault');
	const data = fixture(storyId);
	await db.insert(schema.stories).values({ ...data.story, shelfId: 'project_compact', serverVersion: 1 });
	await db.insert(schema.entities).values(data.entities);
	await db.insert(schema.storyEntries).values(data.entries);
	await db.insert(schema.memoryNodes).values({ id: 'brine', storyId, type: 'canonical', title: 'Salt Rite',
		content: 'The Salt Rite uses brine to welcome a ship into the harbor.', sourceEntryIds: [data.entries[0].id] });
	const query = 'Salt Rite';
	const cold = await prepareServerTurnContext({ storyId, clientTurnId: 'cold_read',
		playerText: 'I ask about the lore of the Salt Rite.', actionType: 'do', localVersion: 1 });
	assert(cold.retrieved.packet.includes('brine'), 'Missing wiki lost the canonical answer');
	assert(cold.contextReceipt.skipped.some(row => row.source === 'wiki_context' && row.reason === 'unavailable'));
	assert(!(await withStoryVaultLock(storyId, () => getStoryVaultStatus(storyId))).exists, 'Automatic query rewrote the vault');
	// The setting lookup seeds from wiki/ pages. A canonical memory lives
	// under memory/ and reaches the turn through the separate retrieval path.
	await db.insert(schema.entities).values({ id: 'salt_rite', storyId, type: 'concept', name: query,
		description: 'The ceremony calls for three copper basins at sunrise.' });
	await materializeStoryVault({ storyId, clean: true });
	const read = existingVersion => loadServerWikiContextWithCache(storyId, query, { existingVersion, maxChars: 2000, exact: true });
	const ready = await read(1);
	assert(ready.markdown.includes('copper basins'), 'Current wiki context missing: ' + JSON.stringify(ready));
	const warm = await prepareServerTurnContext({ storyId, clientTurnId: 'ready_read',
		playerText: 'I ask about the lore of the Salt Rite.', actionType: 'do', localVersion: 1 });
	assert(warm.wikiContext?.markdown.includes('copper basins'), 'The ready setting page was lost from an automatic read');
	assert(warm.narrativeSystemDynamic.includes('copper basins'), 'Setting lore did not reach the narrator');
	assert(warm.narrativeSystemDynamic.includes('brine'), 'The canonical record was lost when the setting page was available');
	await db.update(schema.stories).set({ serverVersion: 2 }).where(eq(schema.stories.id, storyId));
	const stale = await read(2);
	assert(stale.vaultUnavailable && !stale.markdown, 'Reused stale wiki content');
	assert.equal((await getStoryVaultStatus(storyId)).manifestVersion, 1, 'Implicit refresh changed the vault');
	console.log('PASS automatic lore reads cold, current and stale versions');
	return { id: 'current-lore', passed: true };
}

// The model is a stub, but candidate ranking, pgvector and visibility checks
// are real. A private hit must not count as a public answer or block a fallback.
async function optionalRecall({ db, schema, load }) {
	const storyId = 'optional_recall';
	const { retrieveMemoryPacket } = await load('memory/retrieval');
	const { memoryEmbeddingConfig } = await load('memory/embeddings');
	const original = globalThis.fetch;
	const environment = { MEMORY_EMBEDDING_PROVIDER: 'openai', MEMORY_EMBEDDING_MODEL: 'replay-embedding',
		MEMORY_EMBEDDING_BASE_URL: 'http://replay.invalid/v1', MEMORY_EMBEDDING_API_KEY: 'synthetic-only' };
	const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
	try {
		Object.assign(process.env, environment);
		const vector = Array(memoryEmbeddingConfig().dimensions).fill(0);
		vector[0] = 1;
		await db.insert(schema.stories).values({ id: storyId, title: 'Optional embeddings' });
		await db.insert(schema.memoryNodes).values([
			{ id: 'direct', storyId, type: 'canonical', title: 'Brass gong', content: 'A brass gong hangs from the watchtower.', visibility: 'public' },
			{ id: 'hidden', storyId, type: 'canonical', title: 'Evacuation signal', content: 'Private trapdoor', visibility: 'secret', embedding: vector },
			{ id: 'semantic', storyId, type: 'canonical', title: 'Leave town', content: 'Three bells mean everyone should leave town.', visibility: 'public', embedding: vector },
		]);
		const calls = [];
		globalThis.fetch = async (input, init) => {
			assert.equal(input instanceof Request ? input.url : String(input), 'http://replay.invalid/v1/embeddings');
			calls.push(JSON.parse(init.body).input);
			return Response.json({ data: [{ index: 0, embedding: vector }] });
		};
		const recall = (query, includeSemantic = true) => retrieveMemoryPacket({
			storyId, query, includeSecret: false, includeSemantic, tokenBudget: 500,
		}, { compactTurn: true });
		const direct = await recall('brass gong');
		assert(direct.packet.includes('watchtower'));
		assert.equal(calls.length, 0, 'A sufficient lexical answer still paid for an embedding');
		const indirect = await recall('evacuation signal');
		assert.equal(calls.length, 1, 'Unresolved question should use one embedding');
		assert(!indirect.packet.includes('Private trapdoor'));
		assert(indirect.nodes.some(node => node.id === 'semantic' && node.metadata?.retrieval?.vectorScore > 0.99),
			'The semantic hit was lost or omitted: ' + JSON.stringify(indirect.retrievalDebug));
		await recall('evacuation signal', false);
		assert.equal(calls.length, 1, 'Economy mode still requested an embedding');
		console.log('PASS optional embedding, hidden hit and economy mode');
		return { id: 'optional-embeddings', passed: true, directCalls: 0, fallbackCalls: 1, disabledCalls: 0 };
	} finally {
		globalThis.fetch = original;
		for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
}

// No extraction, no recent overlap, no search words shared with the correction.
// The original stays readable as evidence, never as the settled answer.
async function distantCorrection({ db, schema, load }) {
	const storyId = 'coast';
	const { retrieveMemoryPacket } = await load('memory/retrieval');
	const { loadTurnContext } = await load('turn/context');
	const { loadChapterEvidence } = await load('turn/chapterEvidence');
	const { capture, compact, recall } = await load('evals/gmContinuity');
	const query = 'Where is the tomb under the poplars?';
	const read = () => retrieveMemoryPacket({ storyId, query, includeSemantic: false, includeSecret: false }, { compactTurn: true });
	await db.insert(schema.memoryNodes).values({ storyId, id: 'burial_summary', type: 'episodic', title: 'The tomb',
		content: 'His sister buried him under the poplars.', sourceEntryIds: ['entry_149'], importance: 1 });
	assert((await read()).packet.includes('under the poplars'));
	await db.update(schema.storyEntries).set({ content: 'His sister scattered his ashes at sea.',
		metadata: { supersedesEntryId: 'entry_149', isCorrection: true, contextReceipt: { secrets: 'PRIVATE_RECEIPT' } },
	}).where(eq(schema.storyEntries.id, 'entry_467'));
	const found = await read();
	assert(!found.packet.includes('under the poplars'), 'Superseded burial returned through a source projection');
	assert(found.packet.includes('scattered his ashes at sea'), 'Missed the unrelated wording of a replacement');
	assert(!JSON.stringify(found).includes('PRIVATE_RECEIPT'));
	const ctx = await loadTurnContext(storyId, ['mara'], ['quay'], query, true);
	Object.assign(ctx, await loadChapterEvidence(ctx, recall(query)));
	const { text } = await capture(ctx, compact, query, found);
	assert(ctx.retractedSourceIds.includes('entry_149'));
	assert(!text.includes('buried him under the poplars'), 'The old chapter defeated the corrected passage');
	assert(text.includes('scattered his ashes at sea'));
	const [old] = await db.select({ content: schema.storyEntries.content }).from(schema.storyEntries).where(eq(schema.storyEntries.id, 'entry_149'));
	assert(old.content.includes('under the poplars'), 'A read modified its evidence');
	console.log('PASS aged transcript replacement without lexical overlap');
	return { id: 'distant-correction', passed: true };
}
