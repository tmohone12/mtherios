import { describe, expect, it } from 'vitest';
import { capture, coast, compact, recall } from '../evals/gmContinuity';
import { buildNpcDialoguePrompt, npcDialogueSpans } from './dialoguePass';
import { turnDialogueSelection } from './orchestrator';

function quay(crowded = true) {
	const ctx = coast();
	const names = crowded ? ['Mara', 'Lenna', 'Serra', 'Taric', 'Rhea'] : ['Mara'];
	const npc = ctx.entities[2];
	const cast = [...names, 'Orven'].map(name => ({
		...npc, name, id: name.toLowerCase(), description: name, visibility: 'public' as const,
		state: { present: name !== 'Orven', currentLocationId: name === 'Orven' ? 'elsewhere' : 'quay',
			aliases: name === 'Rhea' ? ['The Kite', 'Captain'] : name === 'Taric' ? ['Captain'] : [],
			speechStyle: 'VOICE_' + name, personality: 'TRAIT_' + name },
	}));
	ctx.entities.splice(2, 1, ...cast);
	ctx.beliefs.push({ ...ctx.beliefs[0], id: 'secret', believerEntityId: 'orven', visibility: 'secret', belief: 'PRIVATE_ORVEN' });
	const facts = (ctx.story.metadata as { campaignState: { statement: string; evidence: string }[] }).campaignState;
	facts[0].statement = facts[0].evidence = 'Orven now commands the eastern fleet.';
	return { ctx, options: { ...compact, presentNpcIds: cast.map(row => row.id) } };
}

describe('compact main-scene speaker focus', () => {
	it.each([false, true])('keeps public topic evidence but not a remote speaker (crowd: %s)', async crowded => {
		const { ctx, options } = quay(crowded);
		const playerAction = 'I ask Mara what she knows about Orven.';
		const { packet, text } = await capture(ctx, options, playerAction);
		expect(packet.dynamicContextRecords.filter(row => row.kind === 'requiredActors').map(row => row.id)).toEqual(['mara']);
		expect(text).toContain('eastern fleet');
		expect(text).toContain('VOICE_Mara');
		expect(text).not.toMatch(/VOICE_Orven|TRAIT_Orven|PRIVATE_ORVEN/);
		expect(packet.dialogueActorCards.map(row => row.id)).not.toContain('orven');
		expect(packet.dialogueActorCards[0].text).not.toMatch(/eastern fleet|PRIVATE_ORVEN/);
		const draft = 'Mara says, “He was here.”';
		const spans = npcDialogueSpans(draft, playerAction, packet.dialogueActorCards);
		expect(spans[0].speakerId).toBe('mara');
		const dialogue = buildNpcDialoguePrompt({ draft, spans, playerAction, context: packet.prompt,
			contextRecords: packet.contextRecords, actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' });
		expect(dialogue).toContain('VOICE_Mara');
		expect(dialogue).not.toMatch(/VOICE_Orven|TRAIT_Orven|PRIVATE_ORVEN/);
	});

	it('prioritizes the latest speaker over stale hints and expanded retrieval names', async () => {
		const { ctx, options } = quay();
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nRhea says, “Who gave the order?”';
		const { packet, text } = await capture(ctx, options, 'I ask her about Orven.', recall('Mara Lenna Serra Taric Orven'));
		expect(packet.dialogueActorCards[0].id).toBe('rhea');
		expect(text).toContain('VOICE_Rhea');
		expect(text).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
	});

	it('keeps multiple addressees including a unique alias ahead of the retrieved cast', async () => {
		const { ctx, options } = quay();
		const { packet, text } = await capture(ctx, options, 'Mara and The Kite, where is Orven?', recall('Mara Lenna Serra Taric Orven'));
		expect(packet.dialogueActorCards.slice(0, 2).map(row => row.id)).toEqual(['mara', 'rhea']);
		expect(text).toContain('VOICE_Mara');
		expect(text).toContain('VOICE_Rhea');
	});

	it('does not select either captain as the addressee by shared alias', async () => {
		const { ctx, options } = quay();
		const { packet, text } = await capture(ctx, options, 'Captain, who gave the order?');
		expect(packet.dialogueActorCards[0].id).toBe('mara');
		expect(packet.dynamicContextRecords.filter(row => row.kind === 'requiredActors').map(row => row.id))
			.toEqual(packet.dialogueActorCards.map(row => row.id));
		expect(text).toContain('VOICE_Mara');
	});

	it('keeps a quoted letter as evidence without making the sender a speaker', async () => {
		const { ctx, options } = quay(false);
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nA letter from Orven says, “Report.”';
		const { packet, text } = await capture(ctx, options, 'I wait.');
		expect(text).toContain('Report.');
		expect(text).toContain('eastern fleet');
		expect(text).not.toMatch(/VOICE_Orven|TRAIT_Orven|PRIVATE_ORVEN/);
		expect(packet.dialogueActorCards.map(row => row.id)).not.toContain('orven');
	});

	it.each(['Orven’s letter simply says, “Report.”', 'The letter from Orven, dated yesterday, says, “Report.”',
		'Orven says, “Report.”'])('does not infer a live connection from a quote alone: %s', async draft => {
		const { ctx, options } = quay(false);
		const playerAction = 'I wait.';
		ctx.recentEntries.at(-1)!.content = '[North Quay]\n' + draft;
		const { packet, text } = await capture(ctx, options, playerAction);
		expect(text).toContain('eastern fleet');
		expect(text).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
		expect(packet.dialogueActorCards.map(actor => actor.id)).not.toContain('orven');
	});

	it.each(['Orven’s letter simply says, “Report.”', 'The letter from Orven, dated yesterday, says, “Report.”',
		'Orven says, “Report.”'])('requires positive evidence again before editing remote speech: %s', async draft => {
		const { ctx, options } = quay(false);
		const playerAction = 'I wait.';
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nOver the radio, Orven says, “Listening.”';
		const { packet } = await capture(ctx, options, playerAction);
		expect(packet.dialogueActorCards.map(row => row.id)).toContain('orven');
		const spans = npcDialogueSpans(draft, playerAction, packet.dialogueActorCards);
		expect(buildNpcDialoguePrompt({ draft, spans, playerAction, context: packet.prompt, contextRecords: packet.contextRecords,
			actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' })).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
		expect(spans).toEqual([]);
	});

	it.each(['Mara shows the letter to Rhea and Rhea asks, “Who sent it?”',
		'Mara hands the letter to Rhea who asks, “Who sent it?”'])('keeps a live speaker near a document: %s', async draft => {
		const { ctx } = quay();
		ctx.recentEntries.at(-1)!.content = '[North Quay]\n' + draft;
		const playerAction = 'I ask her about Mara.';
		const { packet, text } = await capture(ctx, compact, playerAction);
		expect(text).toContain('VOICE_Rhea');
		const spans = npcDialogueSpans(draft, playerAction, packet.dialogueActorCards);
		expect(spans.map(row => row.speakerId)).toEqual(['rhea']);
		expect(buildNpcDialoguePrompt({ draft, spans, playerAction, context: packet.prompt, contextRecords: packet.contextRecords,
			actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' })).toContain('VOICE_Rhea');
	});

	it('does not treat a shared place as proof of participation despite explicit absence', async () => {
		const { ctx, options } = quay(false);
		const orven = ctx.entities.find(row => row.id === 'orven')!;
		orven.state = { ...orven.state, currentLocationId: 'quay' };
		orven.updatedAt = '2026-01-02T00:00:00Z';
		for (const entry of ctx.recentEntries) entry.createdAt = '2026-01-01T00:00:00Z';
		const { packet, text } = await capture(ctx, options, 'I wait.');
		expect(packet.dialogueActorCards.map(actor => actor.id)).not.toContain('orven');
		expect(text).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
	});

	it('skips the production dialogue pass for a quoted letter with an empty cast', async () => {
		const { ctx } = quay(false);
		ctx.entities = ctx.entities.filter(actor => actor.id !== 'mara');
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nA letter from Orven arrives.';
		const playerAction = 'I open the letter from Orven.';
		const { packet } = await capture(ctx, compact, playerAction);
		expect(packet.dialogueActorCards).toEqual([]);
		const draft = 'The letter from Orven reads, “Return at once.”';
		expect(npcDialogueSpans(draft, playerAction)).toHaveLength(1);
		expect(turnDialogueSelection(draft, packet.dialogueActorCards, { mode: 'all', playerAction, consequentialActorIds: new Set() }))
			.toEqual({ spans: [], skipStatus: 'skipped_no_quoted_speech' });
	});

	it.each([false, true])('uses the remote location over a recorded present flag of %s', async present => {
		const { ctx } = quay(false);
		const orven = ctx.entities.find(row => row.id === 'orven')!;
		orven.state = { ...orven.state, present };
		const snapshot = structuredClone(orven.state);
		orven.updatedAt = '2026-01-02T00:00:00Z';
		for (const entry of ctx.recentEntries) entry.createdAt = '2026-01-01T00:00:00Z';
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nOver the radio, Orven says, “Listening.”';
		const { packet, text } = await capture(ctx, compact, 'Orven, respond.');
		expect(packet.dialogueActorCards[0]).toMatchObject({ id: 'orven', requiresLiveChannel: true });
		expect(orven.state).toEqual(snapshot);
		for (const surface of [packet.dialogueActorCards[0].text, text]) {
			expect(surface).toContain('VOICE_Orven');
			expect(surface).toContain('not currently visible');
			expect(surface).not.toContain('[Key History]: present in the current scene');
		}
		const selection = turnDialogueSelection('Over the radio, Orven replies, “Ready.”', packet.dialogueActorCards,
			{ mode: 'all', playerAction: 'Orven, respond.', consequentialActorIds: new Set() });
		expect(selection.skipStatus).toBeNull();
		expect(selection.spans.map(span => span.speakerId)).toEqual(['orven']);
	});

	it('keeps live lines on both sides of a quoted document in one narration', async () => {
		const { ctx, options } = quay(false);
		const draft = 'Mara says, “Look.” The letter from Orven says, “Report.” Over the radio, Orven replies, “Still here.”';
		ctx.recentEntries.at(-1)!.content = '[North Quay]\n' + draft;
		const { packet, text } = await capture(ctx, options, 'I wait.');
		expect(text).toContain('VOICE_Orven');
		expect(text).toContain('VOICE_Mara');
		expect(npcDialogueSpans(draft, '', packet.dialogueActorCards).map(row => [row.speakerId, row.text]))
			.toEqual([['mara', 'Look.'], ['orven', 'Still here.']]);
	});

	it('skips a document quote even with a speaker card available, keeping adjacent live speech', async () => {
		const { ctx, options } = quay(false);
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nOver the radio, Orven says, “Report.”';
		const playerAction = 'I wait.';
		const { packet, text } = await capture(ctx, options, playerAction);
		expect(text).toContain('VOICE_Orven');
		const draft = 'The letter from Orven says, “Return at once.” Mara replies, “Too late.”';
		const spans = npcDialogueSpans(draft, playerAction, packet.dialogueActorCards);
		const dialogue = buildNpcDialoguePrompt({ draft, spans, playerAction, context: packet.prompt,
			contextRecords: packet.contextRecords, actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' });
		expect(dialogue).not.toMatch(/VOICE_Orven|TRAIT_Orven|PRIVATE_ORVEN/);
		expect(dialogue).toContain('VOICE_Mara');
		expect(spans.map(row => [row.speakerId, row.text])).toEqual([['mara', 'Too late.']]);
		const letter = 'The letter from Orven says, “Return at once.”';
		const documentSpans = npcDialogueSpans(letter, playerAction, packet.dialogueActorCards);
		expect(documentSpans).toEqual([]);
		expect(buildNpcDialoguePrompt({ draft: letter, spans: documentSpans, playerAction, context: packet.prompt,
			contextRecords: packet.contextRecords, actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' }))
			.not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
	});

	it.each(['What about you, Rhea?', 'Tell me about Orven, Rhea.'])('protects a trailing vocative: %s', async action => {
		const { ctx, options } = quay();
		const { packet, text } = await capture(ctx, options, action);
		expect(text).toContain('VOICE_Rhea');
		expect(packet.dialogueActorCards[0].id).toBe('rhea');
		expect(text).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
	});

	it('does not promote the author of a letter into a speaker', async () => {
		const { ctx, options } = quay(false);
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nA letter from Orven arrives.';
		const { packet, text } = await capture(ctx, options, 'I ask Mara about Orven.');
		expect(text).toContain('eastern fleet');
		expect(text).toContain('VOICE_Mara');
		expect(text).not.toMatch(/VOICE_Orven|TRAIT_Orven|PRIVATE_ORVEN/);
		expect(packet.dialogueActorCards.map(row => row.id)).toEqual(['mara']);
	});

	it.each(['I ask her about Mara.', 'I ask Rhea about Mara, Lenna, Serra and Taric.'])('keeps the partner ahead of co-present topics: %s', async action => {
		const { ctx, options } = quay();
		if (action.includes('her')) ctx.recentEntries.at(-1)!.content = '[North Quay]\nRhea says, “Who gave the order?”';
		const { packet, text } = await capture(ctx, options, action);
		expect(text).toContain('VOICE_Rhea');
		expect(packet.dialogueActorCards[0].id).toBe('rhea');
		expect(packet.dynamicContextRecords.filter(row => row.kind === 'requiredActors').map(row => row.id)).toEqual(['rhea']);
	});

	it.each(['Ana', 'Kit'])('matches a distinct short name or alias in a crowd: %s', async name => {
		const { ctx, options } = quay();
		const fifth = ctx.entities.find(row => row.id === 'rhea')!;
		fifth.name = 'Ana';
		fifth.state = { ...fifth.state, aliases: ['Kit'], speechStyle: 'VOICE_Ana' };
		const { packet, text } = await capture(ctx, options, `I ask ${name} about Orven.`);
		expect(text).toContain('VOICE_Ana');
		expect(packet.dialogueActorCards[0].id).toBe(fifth.id);
	});

	it('accepts an unambiguous lowercase alias in direct address but not as a common noun', async () => {
		const { ctx, options } = quay();
		const fifth = ctx.entities.find(row => row.id === 'rhea')!;
		fifth.state = { ...fifth.state, aliases: ['Kit'] };
		const direct = await capture(ctx, options, 'i ask kit about orven');
		expect(direct.text).toContain('VOICE_Rhea');
		expect(direct.packet.dialogueActorCards[0].id).toBe('rhea');
		const noun = await capture(ctx, options, 'i pack my kit');
		expect(noun.packet.dialogueActorCards[0].id).toBe('mara');
	});

	it.each(['I ask Lenna about Mara. I ask Rhea about Taric.', 'I ask Lenna about Mara and then ask Rhea about Taric.'])('preserves multiple direct questions: %s', async action => {
		const { ctx, options } = quay();
		const { packet, text } = await capture(ctx, options, action);
		expect(packet.dynamicContextRecords.filter(row => row.kind === 'requiredActors').map(row => row.id)).toEqual(['lenna', 'rhea']);
		expect(text).toContain('VOICE_Rhea');
		expect(text).toContain('VOICE_Lenna');
	});

	it('ignores short common words and shared aliases', async () => {
		const { ctx, options } = quay();
		for (const row of ctx.entities.filter(row => ['taric', 'rhea'].includes(row.id))) {
			row.state = { ...row.state, aliases: row.id === 'rhea' ? ['Kit', 'Her', 'Ask'] : ['Kit'] };
		}
		const { packet, text } = await capture(ctx, options, 'Ask her about Kit.');
		expect(packet.dialogueActorCards[0].id).toBe('mara');
		expect(text).toContain('VOICE_Mara');
	});

	it('keeps a radio speaker absent even without a location record', async () => {
		const { ctx, options } = quay(false);
		ctx.entities.find(row => row.id === 'orven')!.state = { present: false, speechStyle: 'VOICE_Orven' };
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nOver the radio, Orven says, “Report.”';
		const { packet, text } = await capture(ctx, options, 'Orven, respond.');
		expect(text).toContain('VOICE_Orven');
		expect(text).toContain('not currently visible');
		expect(packet.dialogueActorCards[0].text).toContain('not currently visible');
	});

	it('retains an established remote voice without asserting physical presence', async () => {
		const { ctx, options } = quay(false);
		ctx.recentEntries.at(-1)!.content = '[North Quay]\nOver the radio, Orven says, “Report.”';
		const { packet, text } = await capture(ctx, options, 'Orven, can you hear me?');
		const card = packet.dialogueActorCards.find(row => row.id === 'orven');
		expect(card?.text).toContain('VOICE_Orven');
		expect(card?.text).not.toContain('present in the current scene');
		expect(card?.text).toContain('not currently visible');
		expect(card?.text).not.toContain('PRIVATE_ORVEN');
		expect(text).toContain('VOICE_Orven');
	});

	it('retains a present addressee without browser hints or a narration header', async () => {
		const { ctx } = quay();
		ctx.recentEntries.at(-1)!.content = 'The door opens.';
		const { packet, text } = await capture(ctx, compact, 'I ask Rhea about Orven.');
		expect(packet.dialogueActorCards[0]?.id).toBe('rhea');
		expect(text).toContain('VOICE_Rhea');
	});

	it('rejects a stale browser hint even without a recorded location', async () => {
		const { ctx, options } = quay(false);
		ctx.entities.find(row => row.id === 'orven')!.state = { present: false, voice: 'VOICE_Orven' };
		const { packet, text } = await capture(ctx, options, 'I ask Mara about Orven.');
		expect(packet.dialogueActorCards.map(row => row.id)).toEqual(['mara']);
		expect(text).not.toContain('VOICE_Orven');
	});

	it('prefers an addressee beyond both cast limits to an earlier browser list', async () => {
		const { ctx, options } = quay();
		const extras = Array.from({ length: 15 }, (_, i) => ({ ...ctx.entities[2], name: 'Guard ' + i, id: 'guard' + i }));
		ctx.entities.unshift(...extras);
		options.presentNpcIds.unshift(...extras.map(row => row.id));
		const { packet, text } = await capture(ctx, options, 'Rhea, tell me about Orven.');
		expect(packet.dialogueActorCards[0]?.id).toBe('rhea');
		expect(text).toContain('VOICE_Rhea');
		expect(text).not.toMatch(/VOICE_Orven|PRIVATE_ORVEN/);
	});
});
