import { describe, expect, it } from 'vitest';
import { gmToolDefinitions } from '../engine/agentRuns';
import { countTokens } from '$lib/utils/tokens';
import { continuityTarget, excerpt } from './continuityWindow';
import { action, capture, classic, coast, compact, council, recall } from '../evals/gmContinuity';

describe('long campaign continuity', () => {
	it.each([
		{ name: 'dense', dense: true, room: 32000, pairs: 6 },
		{ name: 'sparse', dense: false, room: 32000, pairs: 6 },
		{ name: 'limited model', dense: true, room: 10000, pairs: 1 },
		{ name: 'smaller cap', dense: false, room: 32000, cap: 5400, pairs: 4 },
		{ name: 'explicit input cap', dense: true, room: 32000, pairs: 1, cap: 10000 },
		{ name: 'turn preference', dense: true, room: 32000, pairs: 2, turns: 2 },
		{ name: 'token preference', dense: true, room: 32000, pairs: 1, tokens: 512 },
	])('keeps consecutive full exchanges on the wire: $name', async ({ dense, room, pairs, cap, turns, tokens }) => {
		const ctx = coast();
		const entries = ctx.recentEntries.slice(-12);
		for (const [i, row] of entries.entries()) {
			if (row.type === 'narration') row.content = `Reply ${i}: ` + ' copper'.repeat(330) + ` Who holds key ${i}?`;
		}
		const result = await capture(ctx, { ...compact, continuityInputRoom: room,
			recentDialogueTurns: turns ?? 6, recentDialogueTokens: tokens,
			inputCap: cap ? { capTokens: cap, charsPerToken: 4, reservedChars: 0 } : undefined,
			wikiContextMarkdown: 'Optional history. '.repeat(500),
			...(dense ? { extraReserveTokens: 1000, authoredContext: { fingerprint: 'dense', records: [
				{ id: 'rule', mode: 'pinned' as const, title: 'Rules', text: 'Pinned' + ' rule'.repeat(4800), tokens: 4801 },
			] } } : {}),
		});
		const { messages } = JSON.parse(result.text);
		const dialogue = messages.filter((m: { role: string }) => ['user', 'assistant'].includes(m.role));
		expect(dialogue.pop().content).toContain(action);
		expect(dialogue).toHaveLength(pairs * 2);
		const kept = entries.slice(-pairs * 2);
		expect(dialogue).toEqual(kept.map(row => ({ role: row.type === 'narration' ? 'assistant' : 'user', content: row.content })));
		const receipt = result.packet.continuity!;
		expect(receipt.dialogue).toBe(kept.reduce((sum, row) => sum + countTokens(row.content), 0));
		expect(receipt.target).toBe(Math.min(8000, cap ?? room));
		expect(receipt.overTarget).toBe(Math.max(0, receipt.estimated - receipt.target));
		expect(result.tokens).toBeLessThanOrEqual(cap ?? room);
		expect(receipt.estimated).toBeLessThanOrEqual(cap ?? room);
		if (dense) expect(receipt.held).toContain('wiki');
		else expect(result.tokens).toBeLessThanOrEqual(8000);
	});

	it('keeps a mandatory time-skip notice inside the input budget when dense context borrows dialogue room', async () => {
		const ctx = coast();
		const entries = ctx.recentEntries.slice(-12);
		for (const [i, row] of entries.entries()) {
			if (row.type === 'narration') row.content = `Reply ${i}: ` + ' copper'.repeat(330) + ` Who holds key ${i}?`;
		}
		ctx.timeSkip = { changeId: 'change_1', jobId: 'job_7', span: 'week', days: 7, appliedMinutes: 7 * 1440,
			beforeLabel: 'Fifth Moon 24, 305 AC', afterLabel: 'Sixth Moon 1, 305 AC',
			reason: 'World Chronicle: one week.', createdAt: '2026-12-01T00:00:00.000Z' };
		ctx.events = Array.from({ length: 5 }, (_, i) => ({
			id: `happening_${i}`, storyId: ctx.story.id, type: 'world_happening', status: 'committed', visibility: 'public',
			title: `Happening ${i}`, body: ' copper'.repeat(220), worldTime: 'Fifth Moon 27, 305 AC',
			metadata: { chronicleJobId: 'job_7' },
		})) as unknown as typeof ctx.events;
		const denseAuthoredContext = { fingerprint: 'dense', records: [
			{ id: 'rule', mode: 'pinned' as const, title: 'Rules', text: 'Pinned' + ' rule'.repeat(4800), tokens: 4801 },
		] };
		const timeSkipOptions = { ...compact, recentDialogueTurns: 6, authoredContext: denseAuthoredContext };
		const result = await capture(ctx, { ...timeSkipOptions, continuityInputRoom: 10300 });
		const { messages } = JSON.parse(result.text);
		const dialogue = messages.filter((m: { role: string }) => ['user', 'assistant'].includes(m.role));
		expect(dialogue.pop().content).toContain(action);
		expect(dialogue).toHaveLength(2);
		const kept = entries.slice(-2);
		expect(dialogue).toEqual(kept.map(row => ({ role: row.type === 'narration' ? 'assistant' : 'user', content: row.content })));
		expect(result.text).toContain('Time skip: one week (7 days) passed off-screen');
		expect(result.text).toContain('Happening 4');
		expect(result.text).toContain('Pinned rule rule');
		const receipt = result.packet.continuity!;
		expect(result.tokens).toBeLessThanOrEqual(10300);
		expect(receipt.estimated).toBeLessThanOrEqual(10300);
		expect(receipt.overTarget).toBe(Math.max(0, receipt.estimated - receipt.target));
		expect(receipt.overTarget).toBeGreaterThan(0);

		const ample = await capture(ctx, { ...timeSkipOptions, continuityInputRoom: 32000 });
		const ampleMessages = JSON.parse(ample.text).messages;
		const ampleDialogue = ampleMessages.filter((m: { role: string }) => ['user', 'assistant'].includes(m.role));
		expect(ampleDialogue.pop().content).toContain(action);
		expect(ampleDialogue).toHaveLength(12);
		expect(ampleDialogue).toEqual(entries.map(row => ({ role: row.type === 'narration' ? 'assistant' : 'user', content: row.content })));
		expect(ample.text).toContain('Time skip: one week (7 days) passed off-screen');
		expect(ample.text).toContain('Happening 4');
		expect(ample.text).toContain('Pinned rule rule');
		expect(ample.tokens).toBeLessThanOrEqual(32000);
		expect(ample.packet.continuity!.estimated).toBeLessThanOrEqual(32000);
	});

	it('retains the live scene and retrieves a buried clue after 9,999 turns', async () => {
		const baseline = await capture(coast(), classic);
		expect(baseline.tokens).toBeGreaterThan(12000);
		const brief = await capture(coast(), compact);
		expect(brief.tokens).toBeGreaterThan(5_000);
		expect(brief.tokens).toBeLessThan(baseline.tokens * 0.3);
		expect(brief.tokens).toBeLessThanOrEqual(8_000);
		for (const text of ['white rook', 'prince ordered', 'Frost 12 at dusk', 'seven silver crowns', 'Burned palm', 'Amber key', 'Why did you leave?', 'Mara now commands', 'deserted my brother']) expect(brief.text).toContain(text);
		expect(baseline.text).not.toContain('white rook');
		expect(brief.text).toContain('Ilan carries Amber key');
		expect(brief.text).toContain('Mara’s own belief: “Ilan deserted my brother.”');
	});

	it.each([
		{ providerType: 'anthropic', model: 'claude-sonnet-4-5' },
		{ providerType: 'openrouter', model: 'anthropic/claude-sonnet-4.5' },
		{ providerType: 'openrouter', model: 'google/gemini-2.5-pro' },
		{ providerType: 'openai-compatible', model: 'local-model' },
	] as const)('keeps the action, evidence and tools together on $providerType / $model', async route => {
		const { ctx, query, options } = council();
		const current = await capture(ctx, { ...compact, ...options }, query, undefined, undefined, route);
		const body = JSON.parse(current.text);
		expect(current.tokens).toBeLessThanOrEqual(8_000);
		for (const term of ['white rook', 'prince ordered', 'seven silver crowns', 'Burned palm', 'Why did you leave?']) {
			expect(current.text).toContain(term);
		}
		expect(JSON.stringify(body.tools)).toContain('gmRollDice');
		expect(JSON.stringify(body.messages.at(-1))).toContain(query);
		expect(current.text.split(query)).toHaveLength(2);
		expect(current.text).toContain('<update_world>');
	});

	it('fits a large cast and dialogue window without dropping speakers, injuries or the last reply', async () => {
		const { ctx, query, names, options } = council();
		const old = await capture(ctx, { ...classic, ...options }, query);
		const current = await capture(ctx, { ...compact, ...options }, query);
		expect(old.tokens).toBeGreaterThan(55_000);
		expect(current.tokens, JSON.stringify(current.breakdown)).toBeLessThanOrEqual(8000);
		for (const [i, name] of names.entries()) {
			expect(current.text).toContain('Reserved ' + name);
			expect(current.text).toContain('Clipped ' + name);
			expect(current.text).toContain('Cut on finger ' + i);
		}
		for (const phrase of ['Why did you leave?', 'white rook', 'Burned palm', 'Amber key', 'seven silver crowns']) {
			expect(current.text).toContain(phrase);
		}
	});

	it('shares the available space between four actors and enabled GM tools', async () => {
		const { ctx, query, names, options } = council();
		const tools = [gmToolDefinitions.gmRollDice, gmToolDefinitions.askPlayerToRoll, gmToolDefinitions.search,
			gmToolDefinitions.read, gmToolDefinitions.recall, gmToolDefinitions.list, gmToolDefinitions.research,
			gmToolDefinitions.bash, gmToolDefinitions.map];
		const memory = recall(query);
		memory.packet = 'The river was high at dusk that evening. '.repeat(76);
		const current = await capture(ctx, { ...compact, ...options,
			extraReserveTokens: Math.max(0, countTokens(JSON.stringify(tools)) - 330) }, query, memory, tools);
		expect(current.tokens, JSON.stringify(current.breakdown)).toBeLessThanOrEqual(8000);
		expect(current.breakdown.dialogue).toBeLessThanOrEqual(current.packet.continuity!.dialogueLimit);
		for (const name of names) expect(current.text).toContain('Clipped ' + name);
		expect(current.text).toContain('white rook');
		expect(current.text).toContain('Why did you leave?');
	});

	it('attributes history to the underlying records, with no stale replay of old pages', async () => {
		const { packet } = await capture(coast(), { ...compact, appendOnlyDialogue: true,
			contextCarry: () => ({ v: 1, parts: [{ key: 'player', lines: ['Stale inventory'] }] }) });
		const chapter = packet.stableContextRecords.find(row => row.kind === 'chapters' && row.id === 'chapter_2');
		expect(chapter).toBeDefined();
		expect(packet.stableContext.slice(chapter!.start, chapter!.end)).toContain('white rook');
		expect(packet.stableContextRecords.some(row => row.kind === 'sagas' && row.id === 'saga_1')).toBe(true);
		expect(packet.contextCarry).toBeUndefined();
		expect(JSON.stringify(packet.messages)).not.toContain('Stale inventory');
		expect(packet.dynamicPrompt).toContain('[debt] active debt');
		expect(packet.stableContext).toContain('[key:ruler]');
		expect(packet.dialogueSourceIds.at(-1)).toBe('narration_19');
		expect(packet.messages.length).toBeLessThanOrEqual(12);
	});

	it('follows a named relationship into an old source, without treating it as shared knowledge', async () => {
		const ctx = coast();
		ctx.chapters[3].sourceEventIds = ['burial'];
		ctx.chapters[3].sceneOutcome = 'His sister buried him under the poplars.';
		ctx.entities.push({ ...ctx.entities[2], id: 'toma', name: 'Toma', state: { present: false } });
		const edge = { id: 'kin', storyId: 'coast', sourceEntityId: 'mara', targetEntityId: 'toma', type: 'related-to',
			strength: 0.8, label: 'lost brother', sourceEventIds: ['burial'], sourceEntryIds: [], metadata: {} };
		ctx.relationships = [edge, { ...edge, id: 'unrelated', storyId: 'other', label: 'foreign bond' },
			{ ...edge, id: 'former', label: 'old ties', metadata: { validToTurn: 100 } },
			{ ...edge, id: 'secret', label: 'concealed alias', metadata: { visibility: 'secret' } },
			{ ...edge, id: 'nested', label: 'imported secret', metadata: { originalMetadata: { secrecy: 'secret' } } }] as unknown as typeof ctx.relationships;
		const { packet, text } = await capture(ctx, compact, 'I sit beside Mara.');
		expect(text).toContain('buried him under the poplars');
		expect(text).toContain('lost brother');
		expect(text).not.toMatch(/foreign bond|old ties|concealed alias|imported secret/);
		expect(packet.dynamicContextRecords.filter(row => row.kind === 'relationships').map(row => row.id)).toEqual(['kin']);
		expect(JSON.stringify(packet.dialogueActorCards)).not.toContain('buried him');
	});

	it('offers a grounded transfer shape only for a single item held by the player and one present recipient', async () => {
		const ctx = coast();
		const query = 'I hand Mara the Amber key.';
		const hinted = await capture(ctx, compact, query);
		expect(hinted.packet.handoffHint).toContain('"target":"player","item":"Amber key","to":"Mara","quantity":1');
		expect(hinted.packet.handoffHint).toContain('"quote":"Mara takes the Amber key."');
		expect(hinted.packet.handoffHint).toContain('If refused, leave ownership unchanged.');
		expect(JSON.parse(hinted.text).messages.at(-1).content).toContain(hinted.packet.handoffHint);
		expect(hinted.tokens).toBeLessThanOrEqual(8_000);
		expect((await capture(ctx, compact, 'I give my Amber key to Mara.')).packet.handoffHint).toBeTruthy();
		for (const text of ['I offer Mara the Amber key.', 'I hand her the Amber key.', 'I hand Mara the Amber key if she agrees.', 'I do not give Mara the Amber key.']) {
			expect((await capture(ctx, compact, text)).packet.handoffHint).toBeUndefined();
		}
		expect((await capture(ctx, { ...compact, playerActionType: 'think' }, query)).packet.handoffHint).toBeUndefined();
		expect((await capture(ctx, classic, query)).packet.handoffHint).toBeUndefined();
		const key = ctx.entities.find(row => row.id === 'key')!;
		ctx.entities.push({ ...key, id: 'other_key' });
		expect((await capture(ctx, compact, query)).packet.handoffHint).toBeUndefined();
		ctx.entities.pop();
		for (const state of [{ ownerId: 'mara', quantity: 1 }, { ownerId: 'ilan', quantity: 0 }, { ownerId: 'ilan', quantity: 2 }]) {
			key.state = state;
			expect((await capture(ctx, compact, query)).packet.handoffHint).toBeUndefined();
		}
		key.state = { ownerId: 'ilan', quantity: 1 };
		const mara = ctx.entities.find(row => row.id === 'mara')!;
		ctx.entities.push({ ...mara, id: 'other_mara' });
		expect((await capture(ctx, compact, query)).packet.handoffHint).toBeUndefined();
		ctx.entities.pop();
		mara.visibility = 'secret';
		expect((await capture(ctx, compact, query)).packet.handoffHint).toBeUndefined();
	});

	it('excludes deleted and foreign inventory and actors, even with a matching name', async () => {
		const ctx = coast();
		ctx.entities.push({ ...ctx.entities[2], id: 'stale', name: 'Departed Captain', status: 'deleted' },
			{ ...ctx.entities[3], id: 'other', name: 'Foreign seal', storyId: 'another' },
			{ ...ctx.entities[3], id: 'staleKey', name: 'Removed relic', status: 'deleted' });
		const { text, packet } = await capture(ctx, { ...compact, presentNpcIds: ['mara', 'stale'] });
		expect(text).toContain('Ilan carries Amber key');
		expect(text).not.toMatch(/Departed Captain|Foreign seal|Removed relic/);
		expect(packet.dialogueActorCards.some(row => row.id === 'stale')).toBe(false);
	});

	it('rejects retracted chapters and their parent summaries when a correction arrives', async () => {
		const ctx = coast();
		ctx.chapters[1].sourceEntryIds = ['wrong'];
		ctx.events = [{ id: 'fix', type: 'correction', status: 'committed', metadata: { supersedesEntryIds: ['wrong'] } }] as unknown as typeof ctx.events;
		const result = await capture(ctx, compact);
		expect(result.text).not.toContain('white rook');
		expect(result.text).not.toContain('the prince ordered');
		expect(result.packet.stableContextRecords.map(record => record.id)).not.toContain('arc_1');
	});

	it('finds the requested clue near the end of a long unpunctuated chapter record', async () => {
		const ctx = coast();
		ctx.chapters[1].sceneOutcome = 'The ledger lists ' + 'barges and blankets '.repeat(500)
			+ 'and the Redfall truce was sealed with a white rook';
		const result = await capture(ctx, compact);
		expect(result.text).toContain('sealed with a white rook');
		expect(result.tokens).toBeLessThanOrEqual(8_000);
	});

	it('never mines a primary chapter or its checkpoint for a separate viewpoint', async () => {
		const ctx = coast();
		ctx.scenePov = { character: 'Toma' } as typeof ctx.scenePov;
		ctx.sceneLocationId = null;
		const result = await capture(ctx, compact, '/pov Toma walks alone');
		expect(result.text).not.toContain('white rook');
		for (const text of ['Why did you leave', 'Amber key', 'Burned palm', 'seven silver', 'Ilan deserted']) {
			expect(result.text).not.toContain(text);
		}
		expect(result.packet.sceneCheckpoint).toBeUndefined();
	});

	it('does not turn a matching private campaign fact or timeline row into actor knowledge', async () => {
		const ctx = coast();
		const question = '/pov Mara | She waits at North Quay.';
		const visible = { type: 'reveal' as const, title: 'The new harbor bell', body: 'The harbor bell is now green.', status: 'committed' as const,
			locationIds: ['quay'], npcEntityIds: ['mara'], factionIds: [], turnsUntilDue: null, worldTime: null };
		ctx.gmBrief = { storyId: ctx.story.id, currentTurn: 10000, currentWorldTime: 'Dusk', scheduledEvents: [], dueEvents: [], npcEvents: [],
			recentEvents: [{ ...visible, id: 'visible', visibility: 'public' },
				{ ...visible, id: 'personal', visibility: 'player_known', title: 'The harbor spy', body: 'The old harbor bell conceals spy papers.' }] };
		const primary = await capture(ctx, compact, 'I wait with Mara at the North Quay.');
		expect(primary.text).toContain('Mara now commands');
		expect(primary.text).toContain('harbor spy');
		ctx.scenePov = { character: 'Mara', direction: null };
		ctx.sceneActorId = 'mara';
		ctx.sceneLocationId = 'quay';
		const scene = await capture(ctx, compact, question);
		expect(scene.text).toContain('The new harbor bell');
		expect(scene.text).not.toContain('harbor spy');
		expect(scene.text).not.toContain('Mara now commands');
		expect(scene.text).toContain('Ilan deserted my brother');
	});

	it('continues only the matching cutaway and returns to the primary exchange', async () => {
		const ctx = coast();
		ctx.recentEntries.push(...['Mara', 'Toma'].map((character, i) => ({
			...ctx.recentEntries.at(-1)!, id: 'cut_' + i, position: 19998 + i, parentId: null,
			metadata: { narrativeMode: 'parallel_pov', parallelPov: { character } },
			content: '[Warehouse]\nThe private dispatch belongs to ' + character + '.',
		})));
		const result = await capture(ctx, compact);
		expect(result.text).not.toContain('private dispatch');
		expect(result.text).toContain('Why did you leave');
		ctx.scenePov = { character: 'Mara', direction: null };
		const elsewhere = await capture(ctx, compact, '/pov Mara');
		expect(elsewhere.text).not.toContain('private dispatch');
		// The cutaway took place at the warehouse. Only resume that exchange
		// while its named actor is actually there.
		const quay = ctx.entities.find(row=>row.id==='quay')!;
		ctx.entities.push({...quay,id:'warehouse',name:'Warehouse',state:{}});
		ctx.entities.find(row=>row.id==='mara')!.state.currentLocationId='warehouse';
		const cut = await capture(ctx, compact, '/pov Mara');
		expect(cut.text).toContain('private dispatch belongs to Mara');
		expect(cut.text).not.toContain('private dispatch belongs to Toma');
		expect(cut.text).not.toContain('Why did you leave');
	});

	it('uses original, source-linked excerpts if the checkpoint worker is late', async () => {
		const ctx = coast();
		ctx.recentEntries[1].content = '[North Quay]\nMara swore to leave the western gate unbarred.';
		ctx.recentEntries[2].metadata = { actionType: 'think' };
		ctx.recentEntries[3].content = '[North Quay]\nI swear to hide the red witness.';
		const receipt = await capture(ctx, compact);
		expect(receipt.text).toContain('Mara swore to leave the western gate unbarred.');
		expect(receipt.packet.sceneCheckpoint?.notes.some(row => row.sourceEntryId === 'narration_1')).toBe(true);
		expect(receipt.text).not.toContain('red witness');
		ctx.recentEntries.at(-1)!.content = '[Old Mill]\nMara sits across the table.';
		expect((await capture(ctx, compact)).text).not.toContain('western gate unbarred');
	});

	it('keeps unspoken thoughts out of direct questions and binds first-person beliefs to the speaker', async () => {
		const ctx = coast();
		ctx.recentEntries.at(-2)!.metadata = { actionType: 'think' };
		ctx.recentEntries.at(-2)!.content = 'Only I know about the hidden emerald.';
		const question = 'I ask Mara why she distrusts me.';
		const { text, packet } = await capture(ctx, compact, question);
		expect(text).not.toContain('hidden emerald');
		expect(packet.dialogueSourceIds).not.toContain(ctx.recentEntries.at(-2)!.id);
		expect(packet.questionHint).toContain('Mara is speaking to Ilan');
		expect(packet.questionHint).toContain('“I” and “my” refer to Mara');
		expect(packet.questionHint).toContain('Ilan deserted my brother');
		expect(text).toContain('“my” means Mara’s');
		expect((await capture(ctx, compact, 'I ask myself why I stayed.')).text).toContain('hidden emerald');
		expect((await capture(ctx, classic, question)).text).toContain('hidden emerald');
		expect((await capture(ctx, { ...compact, playerActionType: 'think' }, question)).text).toContain('hidden emerald');
	});

	it('names the current holder without guessing between matching stacks', async () => {
		const ctx = coast();
		const question = 'I ask Mara who holds the key.';
		const key = ctx.entities.find(row => row.id === 'key')!;
		expect((await capture(ctx, compact, question)).packet.questionHint).toContain('Ilan holds Amber key');
		key.state = { ownerId: 'mara', quantity: 1 };
		expect((await capture(ctx, compact, question)).packet.questionHint).toContain('Mara holds Amber key');
		ctx.entities.push({ ...key, id: 'spare', name: 'Copper key' });
		expect((await capture(ctx, compact, question)).packet.questionHint).toBeUndefined();
	});

	it('keeps a private thought labelled and both ends of an oversized exchange intact', async () => {
		const ctx = coast();
		ctx.recentEntries.at(-2)!.metadata = { actionType: 'think' };
		ctx.recentEntries.at(-2)!.content = 'The key is mine. ' + 'A thought. '.repeat(1500) + 'I will keep quiet.';
		ctx.recentEntries.at(-1)!.content = '[North Quay]\n' + 'The wind rose. '.repeat(1800) + 'Mara holds out her palm.';
		const { packet, tokens, text } = await capture(ctx, { ...compact, recentDialogueTokens: 1100 }, 'I reconsider my decision in silence.');
		expect(packet.messages[0].content).toMatch(/PRIVATE THOUGHT[\s\S]*mine[\s\S]*keep quiet/);
		expect(packet.messages[1].content).toMatch(/North Quay[\s\S]*holds out her palm/);
		expect(packet.dialoguePartialSourceIds).toEqual(['player_19', 'narration_19']);
		expect(text.match(/Mara holds out her palm/g)).toHaveLength(1);
		expect(tokens).toBeLessThanOrEqual(8000);
	});

	it('reports a soft overrun instead of clipping player instructions or required state', async () => {
		const pinned = 'Pinned: ' + 'red orange blue '.repeat(2900) + 'end of rule';
		const { packet, text } = await capture(coast(), { ...compact, authoredContext: { fingerprint: 'test',
			records: [{ id: 'page', mode: 'pinned', title: 'Oaths', text: pinned, tokens: 9000 }] } });
		expect(packet.continuity?.overTarget).toBeGreaterThan(0);
		expect(text).toContain('end of rule');
		expect(text).toContain('Burned palm');
		expect(text).toContain('seven silver crowns');
		expect(text).toContain('Why did you leave?');
	});

	it('limits the full request when the GM has investigation tools and a large recall packet', async () => {
		const tools = [gmToolDefinitions.gmRollDice, gmToolDefinitions.askPlayerToRoll, gmToolDefinitions.search,
			gmToolDefinitions.read, gmToolDefinitions.recall, gmToolDefinitions.list, gmToolDefinitions.research];
		const memory = recall();
		memory.packet = 'The weekly toll belongs to the northern court. '.repeat(95);
		const result = await capture(coast(), { ...compact, wikiContextMarkdown: 'Deep lore. '.repeat(1000),
			extraReserveTokens: Math.max(0, countTokens(JSON.stringify(tools)) - 330) }, action, memory, tools);
		expect(result.tokens).toBeLessThanOrEqual(8000);
		expect(result.text).toContain('white rook');
		expect(result.text).toContain('Why did you leave?');
		expect(result.packet.continuity?.held).toContain('wiki');
	});

	it('honors classic rollback, smaller budgets and Unicode boundaries', () => {
		expect(continuityTarget({})).toBe(40_000);
		expect(continuityTarget({}, 64_000)).toBe(40_000);
		expect(continuityTarget({}, 24_000)).toBe(24_000);
		expect(continuityTarget({}, 5980)).toBe(5980);
		expect(continuityTarget({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '5400' }, 5980)).toBe(5400);
		expect(continuityTarget({ MYTHENGINE_CONTEXT_MODE: 'classic' })).toBeUndefined();
		expect(continuityTarget({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '6500' })).toBe(6500);
		expect(continuityTarget({ MTHERIOS_TURN_INPUT_TOKEN_CAP: '0.5' })).toBe(1);
		const cut = excerpt('鏡🌲'.repeat(600), 41);
		expect(countTokens(cut)).toBeLessThanOrEqual(41);
		expect(cut).not.toMatch(/[\uD800-\uDFFF]/u);
	});
});
