import { expect, it } from 'vitest';
import { capture, coast } from '../evals/gmContinuity';
import { buildNpcDialoguePrompt, npcDialogueSpans } from './dialoguePass';

// The same synthetic request can be captured on the pre-integration snapshot.
it.each([6000, 8000, 10000, 15000, 30000])('keeps the answer and sparse partner, not the letter writer, at %i', async continuityTarget => {
	const ctx = coast();
	const names = ['Mara', 'Lenna', 'Serra', 'Taric', 'Rhea', 'Orven'];
	const cast = names.map(name => ({ ...ctx.entities[2], name, description: name, id: name.toLowerCase(),
		visibility: 'public' as const, state: { present: name !== 'Orven',
			...(name === 'Rhea' ? { goals: ['Protect the ferryman'] } : { speechStyle: `VOICE_${name}` }) } }));
	ctx.entities.splice(2, 1, ...cast);
	ctx.beliefs.push({ ...ctx.beliefs[0], id: 'hidden', believerEntityId: 'orven', visibility: 'secret', belief: 'PRIVATE_ORVEN' });
	const facts = (ctx.story.metadata as { campaignState: { statement: string; evidence: string }[] }).campaignState;
	facts[0].statement = facts[0].evidence = 'Orven commands the eastern fleet.';
	const tail = ctx.recentEntries.slice(-12);
	for (const row of tail) if (row.type === 'narration') row.content = `Ledger ${row.position}.` + ' copper'.repeat(315);
	tail.at(-3)!.content = 'Rhea asks, “Will you identify him?”';
	tail.at(-2)!.content = 'I refuse to name him.';
	tail.at(-1)!.content = '[North Quay]\nA letter from Orven says, “Report.” Rhea folds it.';
	const action = 'I ask Rhea about Mara, Lenna, Serra, Taric and Orven.';
	const pinned = 'Pinned' + ' rule'.repeat(4000);
	const options = { continuityTarget, continuityInputRoom: 32000, recentDialogueTurns: 6, presentNpcIds: cast.map(row => row.id),
		authoredContext: { fingerprint: 'joined', records: [{ id: 'rule', mode: 'pinned' as const, title: 'Rules', text: pinned, tokens: 4001 }] } };
	const { packet, text, tokens, breakdown } = await capture(ctx, options, action);
	const messages: { role: string; content: string }[] = JSON.parse(text).messages;
	const dialogue = messages.filter(m => ['user', 'assistant'].includes(m.role));
	const current = dialogue.pop();
	let pairs = 0;
	for (let n = 2; n <= tail.length; n += 2) {
		if (![0, 1].every(j => dialogue.at(j - n)?.role === (j ? 'assistant' : 'user') && dialogue.at(j - n)?.content === tail.at(j - n)?.content)) break;
		pairs++;
	}
	const cards = packet.dialogueActorCards;
	const draft = 'A letter from Orven says, “Report.” Rhea says, “Why?”';
	const spans = npcDialogueSpans(draft, action, cards);
	const rewrite = buildNpcDialoguePrompt({ draft, spans, playerAction: action, context: packet.prompt,
		contextRecords: packet.contextRecords, actorCards: cards, messages: packet.messages, gmToolObservations: '' });
	const cue = '[Play]: Protect the ferryman';
	const actions = text.split(action).length - 1;
	if (process.env.NPC_CAPTURE) process.stdout.write(JSON.stringify({ continuityTarget, tokens, dialogue: breakdown.dialogue, pairs, actions,
		lead: cards[0]?.id, cue: text.includes(cue), rewriteCue: rewrite.includes(cue), publicFact: text.includes('eastern fleet'),
		senderVoice: text.includes('VOICE_Orven'), privateBelief: text.includes('PRIVATE_ORVEN') }) + '\n');
	expect(current?.role).toBe('user');
	expect(current?.content.includes(action)).toBe(true);
	expect(actions).toBe(1);
	expect(tokens).toBeLessThanOrEqual(32000);
	expect(text.includes(pinned) && text.includes('eastern fleet')).toBe(true);
	expect(pairs).toBeGreaterThanOrEqual(2);
	if (continuityTarget >= 8000) expect(pairs).toBe(6);
	expect(cards[0].id).toBe('rhea');
	expect(cards.map(c => c.id)).not.toContain('orven');
	expect(spans.map(s => s.speakerId)).toEqual(['rhea']);
	for (const surface of [text, cards[0].text, rewrite]) {
		expect(surface.includes(cue)).toBe(true);
		expect(/VOICE_Orven|PRIVATE_ORVEN/.test(surface)).toBe(false);
	}
});
