import { expect, it } from 'vitest';
import { capture, coast, compact } from '../evals/gmContinuity';
import { buildNpcDialogueRequest, npcDialogueSpans } from './dialoguePass';

const playerAction = 'I ask Mara and Maran to answer.';
async function exchange(owners: string[]) {
	const ctx = coast();
	const mara = ctx.entities[2];
	ctx.entities.push({ ...mara, id: 'maran', name: 'Maran', description: 'Maran' });
	ctx.beliefs = owners.map(id => ({ ...ctx.beliefs[0], id: `note-${id}`, believerEntityId: id,
		belief: `PRIVATE_${id.toUpperCase()}`, visibility: 'secret' }));
	const { packet, text } = await capture(ctx, { ...compact, presentNpcIds: ['mara', 'maran'] }, playerAction);
	for (const id of owners) expect(text.includes(`PRIVATE_${id.toUpperCase()}`)).toBe(true);
	return { playerAction, context: packet.prompt, contextRecords: packet.contextRecords,
		actorCards: packet.dialogueActorCards, messages: packet.messages, gmToolObservations: '' };
}

it.each(['Mara', 'Maran'])('serializes and receipts only the exact beliefs of %s', async name => {
	const id = name.toLowerCase();
	const other = id === 'mara' ? 'maran' : 'mara';
	for (const owners of [[other], [other, id]]) {
		const input = await exchange(owners);
		const draft = `“Why?” ${name} asks.`;
		const spans = npcDialogueSpans(draft, playerAction, input.actorCards);
		expect(spans.map(s => s.speakerId)).toEqual([id]);
		const { prompt, sources } = buildNpcDialogueRequest({ ...input, draft, spans });
		expect.soft(prompt.match(/PRIVATE_\w+/g) ?? []).toEqual(owners.includes(id) ? [`PRIVATE_${id.toUpperCase()}`] : []);
		expect.soft(sources.sourceIds.filter(key => key.startsWith('beliefs:'))).toEqual(owners.includes(id) ? [`beliefs:note-${id}`] : []);
		expect.soft(sources.omittedSourceIds).toContain(`beliefs:note-${other}`);
		expect.soft(sources.partialSourceIds).not.toContain(`beliefs:note-${other}`);
	}
});

it('counts only the speaker’s own long beliefs as partial and applies the four-record limit after filtering', async () => {
	const input = await exchange(['maran', 'mara']);
	const draft = '“Why?” Mara asks.';
	const spans = npcDialogueSpans(draft, playerAction, input.actorCards);
	let context = '';
	const contextRecords = ['maran', 'mara', 'mara', 'mara', 'mara', 'mara'].map((believerEntityId, i) => {
		const start = context.length;
		context += `- Mara: PRIVATE_${i} ` + 'x'.repeat(300);
		return { kind: 'beliefs', id: `b${i}`, believerEntityId, start, end: context.length };
	});
	const { prompt, sources } = buildNpcDialogueRequest({ ...input, context, contextRecords, draft, spans });
	expect(prompt.match(/PRIVATE_\d/g)).toEqual(['PRIVATE_1', 'PRIVATE_2', 'PRIVATE_3', 'PRIVATE_4']);
	expect(sources.partialSourceIds).toEqual(['beliefs:b1', 'beliefs:b2', 'beliefs:b3', 'beliefs:b4']);
	expect(sources.omittedSourceIds).toEqual(expect.arrayContaining(['beliefs:b0', 'beliefs:b5']));
});

it('does not infer an owner from a shared name, even with a resolved speaker ID', async () => {
	const input = await exchange(['mara', 'maran']);
	const draft = '“Why?” Mara asks.';
	const spans = npcDialogueSpans(draft, playerAction, input.actorCards);
	const actorCards = input.actorCards.map(row => ({ ...row, name: 'Mara' }));
	expect(npcDialogueSpans(draft, playerAction, actorCards)).toEqual([]);
	const shared = { ...input, draft, actorCards, spans, context: input.context.replaceAll('Maran', 'Mara ') };
	const { prompt, sources } = buildNpcDialogueRequest(shared);
	expect(prompt.match(/PRIVATE_\w+/g)).toEqual(['PRIVATE_MARA']);
	expect(sources.sourceIds).toContain('beliefs:note-mara');
	expect(sources.sourceIds).not.toContain('beliefs:note-maran');
	const unresolved = buildNpcDialogueRequest({ ...shared, spans: spans.map(span => ({ ...span, speakerId: undefined })) });
	expect(unresolved.prompt.includes('PRIVATE_')).toBe(false);
	expect(unresolved.sources.sourceIds.some(key => key.startsWith('beliefs:'))).toBe(false);
	const unknown = buildNpcDialogueRequest({ ...shared, contextRecords: input.contextRecords.map(({ kind, id, start, end }) => ({ kind, id, start, end })) });
	expect.soft(unknown.prompt.includes('PRIVATE_')).toBe(false);
	expect.soft(unknown.sources.sourceIds.some(key => key.startsWith('beliefs:'))).toBe(false);
});
