import { expect, it } from 'vitest';
import { capture, compact } from '../evals/gmContinuity';
import { feast } from '../evals/jadeCup';
import { compileDocument, projectScene } from '../scene/projection';

it('omits missing player fields and keeps authored traits and bio without dot placeholders', async () => {
	const {ctx, memory} = feast();
	const pc = ctx.entities.find(row => row.id === 'aureon')!;
	const identity = async () => (await capture(ctx, {}, 'I wait.', memory('I wait.'))).packet.stableReferenceContext;
	expect(await identity()).not.toMatch(/\[(Appearance|Personality|bio)\]:/);
	pc.description = '.';
	pc.state = {...pc.state, background: 'A trained sailor.', appearance: '.', personality: '.', bio: '.', playerPrompt: ' . '};
	pc.metadata = {originalMetadata: {appearance: 'Copper curls', traits: ['Patient']}};
	const result = await identity();
	expect(result).toContain('[Appearance]: Copper curls');
	expect(result).toContain('[Personality]: Patient');
	expect(result.split('\n').filter(line => line.startsWith('[bio]'))).toEqual(['[bio]: A trained sailor.']);
});

it('caches only active public player labels once and retains the complete actor card', async () => {
	const {ctx, library, memory} = feast();
	const document = compileDocument({...library, bindings: [{entityId: 'aureon', reviewed: true, refs: [
		{kind: 'ancestry', ref: 'anc.high_valyrian'}, {kind: 'bloodline', ref: 'blood.dragonlord'},
		{kind: 'culture', ref: 'culture.valyrian.straits', role: 'upbringing'},
		{kind: 'culture', ref: 'culture.leng_court', role: 'household'},
		{kind: 'culture', ref: 'culture.valyrian', role: 'adopted', visibility: 'holder_only'},
		{kind: 'culture', ref: 'culture.leng_court', role: 'adopted', from: 710},
	]}]}, ctx.story.id, ctx.story.serverVersion);
	for (const options of [{}, compact]) {
		let previous: string | undefined;
		for (const action of ['I ask Mhea about genealogy.', 'I ask Mhea about the wedding.']) {
			const scene = projectScene({ctx, action, position: 709, document});
			const card = scene.view.cards.find(row => row.id === 'aureon')!;
			const wire = await capture(scene.ctx, options, action, memory(action));
			const stable = wire.packet.stableReferenceContext;
			for (const label of ['High Valyrian', 'Dragonlord', 'Valyrian of the Saffron Straits', 'Court of Leng']) {
				expect(card.text).toContain(label);
				expect(stable).toContain(label);
				expect(wire.text.split(label)).toHaveLength(2);
			}
			expect(wire.text).not.toContain('Culture (adopted)');
			expect(stable).not.toMatch(/Optional \[|Only Aureon|Injured left eye/);
			expect(wire.packet.dynamicPrompt).toContain(action.includes('wedding') ? 'culture.leng_court/wedding' : 'old_descent');
			if (previous) expect(stable).toBe(previous);
			previous = stable;
		}
	}
});
