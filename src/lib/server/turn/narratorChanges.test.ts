import { afterEach, describe, expect, it } from 'vitest';
import { createNarratorChangesStream, narratorChangesEnabled, narratorChangesFromMetadata, NARRATOR_CHANGES_INSTRUCTION,
	renderNarratorChangesForExtraction, splitNarratorChanges } from './narratorChanges';
import { buildStateExtractionPrompt } from './promptPacket';
import { buildStateExtractionRepairPrompt, narratorChangesInstruction } from './orchestrator';
import { buildDeferredStateExtractionPrompt } from '$lib/server/jobs/processor';

const passage = '[ 🕰️ 09:50 | 🗓️ Day 3 | 📍 Volantis - the Red Temple ]\nKinvara presses the sealed letter into his hand. "From Malaquo," she says.';

describe('narrator change list', () => {
	afterEach(() => { delete process.env.MTHERIOS_NARRATOR_CHANGES; });

	it('cuts the block out of the story text and keeps its lines', () => {
		const reply = `${passage}\n\n<state_changes>\n- Aurion Maegyr received a sealed letter from Malaquo Maegyr.\n* Kinvara, a red priestess, was named for the first time.\n2. Aurion Maegyr went to the Red Temple.\n</state_changes>`;
		expect(splitNarratorChanges(reply)).toEqual({ narration: passage, status: 'declared', changes: [
			'Aurion Maegyr received a sealed letter from Malaquo Maegyr.',
			'Kinvara, a red priestess, was named for the first time.',
			'Aurion Maegyr went to the Red Temple.',
		] });
	});

	it('reads none, a missing block and a block cut off by the output limit', () => {
		expect(splitNarratorChanges(`${passage}\n<state_changes>none</state_changes>`)).toEqual({ narration: passage, status: 'none', changes: [] });
		expect(splitNarratorChanges(`${passage}\n<State_Changes>\n- Nothing.\n</State_Changes>`)).toEqual({ narration: passage, status: 'none', changes: [] });
		expect(splitNarratorChanges(passage)).toEqual({ narration: passage, status: 'missing', changes: [] });
		expect(splitNarratorChanges(`${passage}\n<state_changes>\n- Aurion Maegyr went to the Red Temple.\n- Kinvara lear`)).toEqual({
			narration: passage, status: 'incomplete', changes: ['Aurion Maegyr went to the Red Temple.', 'Kinvara lear'] });
	});

	it('never leaves machine text in the story: fences, late prose and long lists', () => {
		const fenced = splitNarratorChanges(`${passage}\n\n\`\`\`xml\n<state_changes>\n- Aurion Maegyr went to the Red Temple.\n</state_changes>\n\`\`\``);
		expect(fenced).toEqual({ narration: passage, status: 'declared', changes: ['Aurion Maegyr went to the Red Temple.'] });
		const late = splitNarratorChanges(`${passage}\n<state_changes>none</state_changes>\nThe bells begin.`);
		expect(late.narration).toBe(`${passage}\n\nThe bells begin.`);
		const long = splitNarratorChanges(`${passage}\n<state_changes>\n${Array.from({ length: 20 }, (_, index) => `- Change ${index} ${'x'.repeat(400)}`).join('\n')}\n</state_changes>`);
		expect(long.changes).toHaveLength(12);
		expect(long.changes.every(line => line.length <= 300)).toBe(true);
	});

	it('streams the narration and stops at the block however the chunks fall', async () => {
		const reply = `${passage}\n\n<state_changes>\n- Aurion Maegyr went to the Red Temple.\n</state_changes>`;
		for (const size of [1, 3, 7, 40, 500]) {
			let seen = '';
			const stream = createNarratorChangesStream(chunk => { seen += chunk; });
			for (let index = 0; index < reply.length; index += size) await stream.push(reply.slice(index, index + size));
			await stream.finish();
			expect(seen.trim()).toBe(passage);
		}
		let whole = '';
		const plain = createNarratorChangesStream(chunk => { whole += chunk; });
		await plain.push(passage);
		await plain.finish();
		expect(whole).toBe(passage);
	});

	it('asks in-world turns only, and can be switched off', () => {
		expect(narratorChangesInstruction({ oocMode: false })).toBe(NARRATOR_CHANGES_INSTRUCTION);
		expect(narratorChangesInstruction({ oocMode: true })).toBe('');
		process.env.MTHERIOS_NARRATOR_CHANGES = '0';
		expect(narratorChangesEnabled()).toBe(false);
		expect(narratorChangesInstruction({ oocMode: false })).toBe('');
	});

	it('reads the saved list back from the narration entry', () => {
		expect(narratorChangesFromMetadata({ narratorChanges: { status: 'declared', changes: ['Aurion went north.', '', 7] } })).toEqual(['Aurion went north.']);
		for (const metadata of [null, {}, { narratorChanges: null }, { narratorChanges: { status: 'none', changes: [] } }, { narratorChanges: 'x' }]) {
			expect(narratorChangesFromMetadata(metadata)).toEqual([]);
		}
	});

	it('hands the list to extraction as claims to check against the narration', () => {
		const changes = ['Aurion Maegyr received a sealed letter from Malaquo Maegyr.'];
		const block = renderNarratorChangesForExtraction(changes);
		expect(block).toContain('- Aurion Maegyr received a sealed letter from Malaquo Maegyr.');
		expect(block).toContain('claims to check, not evidence');
		expect(renderNarratorChangesForExtraction([])).toBe('');
		const prompts = [
			buildStateExtractionPrompt('I take the letter.', passage, undefined, [], [], [], [], undefined, [], [], changes),
			buildStateExtractionRepairPrompt({ playerText: 'I take the letter.', narration: passage, narratorChanges: changes }),
			...[1, 2].map(attemptCount => buildDeferredStateExtractionPrompt({ playerText: 'I take the letter.', narration: passage,
				responseSchema: {}, attemptCount, narratorChanges: changes }).prompt),
		];
		for (const prompt of prompts) {
			expect(prompt).toContain(block);
			// The notes come before the narration, which stays the last thing the Classifier reads.
			expect(prompt.indexOf(block)).toBeLessThan(prompt.lastIndexOf('Narration:'));
		}
		expect(buildStateExtractionPrompt('I take the letter.', passage)).not.toContain('Narrator\'s notes');
	});
});
