import { expect, it } from 'vitest';
import { capture, coast, compact } from '../evals/gmContinuity';
import { npcDialogueSpans } from './dialoguePass';

const playerAction = 'I ask Mara and Maran to answer.';

it('does not infer an owner from a shared name in the captured actor cards', async () => {
	const ctx = coast();
	const mara = ctx.entities[2];
	ctx.entities.push({ ...mara, id: 'maran', name: 'Maran', description: 'Maran' });
	ctx.beliefs = ['mara', 'maran'].map(id => ({ ...ctx.beliefs[0], id: `note-${id}`, believerEntityId: id,
		belief: `PRIVATE_${id.toUpperCase()}`, visibility: 'secret' }));
	const { packet, text } = await capture(ctx, { ...compact, presentNpcIds: ['mara', 'maran'] }, playerAction);
	expect(text).toContain('PRIVATE_MARA');
	expect(text).toContain('PRIVATE_MARAN');
	const draft = '“Why?” Mara asks.';
	const actorCards = packet.dialogueActorCards;
	expect(actorCards.filter(card => card.name === 'Mara' || card.name === 'Maran').length).toBe(2);
	expect(actorCards.every(card => card.text.length > 0)).toBe(true);
	expect(npcDialogueSpans(draft, playerAction, actorCards).map(span => span.speakerId)).toEqual(['mara']);
	const sharedNameCards = actorCards.map(card => ({ ...card, name: 'Mara' }));
	expect(npcDialogueSpans(draft, playerAction, sharedNameCards)).toEqual([]);
});
