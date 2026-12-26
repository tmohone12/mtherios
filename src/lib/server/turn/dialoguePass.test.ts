import { describe, expect, it } from 'vitest';
import { npcDialogueSpans } from './dialoguePass';

describe('shared NPC speech attribution', () => {
	it('keeps multiple straight and curly quoted lines in their original positions', () => {
		const draft = 'The captain says "Hold." The scout replies, “They are here.”';
		const spans = npcDialogueSpans(draft, '');
		expect(spans.map(span => span.text)).toEqual(['Hold.', 'They are here.']);
		expect(spans.map(span => draft.slice(span.start, span.end))).toEqual(['"Hold."', '“They are here.”']);
		expect(spans.map(span => span.quote)).toEqual(['"', '“']);
	});

	it('leaves player words out of the attributed quotations', () => {
		const draft = '[ 🕰️ Time 10:00 ]\nThe guard blocks the gate. “No passage,” she says. You said “Let me through” and wait.';
		const spans = npcDialogueSpans(draft, 'Let me through');
		expect(spans.map(span => span.text)).toEqual(['No passage,']);
	});

	it('accepts a following named attribution, not the lead-in of the next line', () => {
		const actors = [{ id: 'rhea', name: 'Rhea' }, { id: 'orven', name: 'Orven', requiresLiveChannel: true }];
		const draft = '“Who sent it?” Rhea asks. “Unknown.” Rhea says, “Look.”';
		expect(npcDialogueSpans(draft, '', actors).map(row => row.text)).toEqual(['Who sent it?', 'Look.']);
		expect(npcDialogueSpans('“Report,” Orven says over the radio.', '', actors)[0]?.speakerId).toBe('orven');
		expect(npcDialogueSpans('“Report,” Orven says.', '', actors)).toEqual([]);
	});

	it('attributes speech to a known NPC and skips quoted labels or ambiguous voices', () => {
		const actors = [{ id: 'mara', name: 'Mara' }, { id: 'serra', name: 'Serra' }];
		const draft = 'Mara reads the label “Oath of Ash.” Mara says “I accept.” Serra replies “I refuse.”';
		const spans = npcDialogueSpans(draft, '', actors);
		expect(spans.map(span => [span.speakerId, span.text])).toEqual([['mara', 'I accept.'], ['serra', 'I refuse.']]);
		expect(npcDialogueSpans('A voice calls “Wait.”', '', actors)).toEqual([]);
	});

	it('recognizes a named NPC speaking after an action paragraph without voicing a read label', () => {
		const actors = [{ id: 'osho', name: 'Osho mo Xhall' }];
		const draft = 'Osho mo Xhall blinks, then lets out a breath that is almost a laugh.\n\n"Back to business. Yes."\n\nHe reaches for the ledger.';
		expect(npcDialogueSpans(draft, '', actors).map(span => [span.speakerId, span.text]))
			.toEqual([['osho', 'Back to business. Yes.']]);
		expect(npcDialogueSpans('Osho mo Xhall reads the label on the case.\n\n"Sea Green House."', '', actors)).toEqual([]);
	});

	it('attributes unnamed quotes only when no cast is supplied and keeps the span cap', () => {
		const raw = npcDialogueSpans('“Report.” Rhea says, “Look.”', '');
		expect(raw.map(span => span.text)).toEqual(['Report.', 'Look.']);
		expect(raw.every(span => span.speakerId === undefined)).toBe(true);
		const many = Array.from({ length: 13 }, () => '“Line.”').join(' ');
		expect(npcDialogueSpans(many, '')).toEqual([]);
	});
});
