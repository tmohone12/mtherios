import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import type { ContextSelection } from '$lib/contracts/memory';
import Receipt from './ContextSelection.svelte';

it('shows retained player and actor spans from the primary request separately from selection', () => {
	const selection: ContextSelection = {
		version: 1, sections: [], groups: [
			{ kind: 'requiredPlayer', loaded: 1, selected: 1, sent: 1, partial: 0, omitted: 0,
				sentIds: ['hero'], partialIds: [], omittedIds: [] },
			{ kind: 'requiredActors', loaded: 2, selected: 2, sent: 0, partial: 1, omitted: 1,
				sentIds: [], partialIds: ['guard'], omittedIds: ['cook'] },
		],
		requests: [
			{ id: 'primary', label: 'Primary', totalChars: 100, totalTokens: 20, sections: [], sourceSpans: [
				{ kind: 'requiredPlayer', id: 'hero', section: 'system', start: 10, end: 30 },
				{ kind: 'requiredPlayer', id: 'hero', section: 'context', start: 0, end: 5 },
				{ kind: 'requiredActors', id: 'guard', section: 'context', start: 5, end: 12 },
			] },
			{ id: 'roll_continuation', label: 'Roll', totalChars: 100, totalTokens: 20, sections: [], sourceSpans: [
				{ kind: 'requiredActors', id: 'cook', section: 'context', start: 12, end: 35 },
			] },
		],
	};
	const text = () => render(Receipt, { props: { selection } }).body.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
	expect(text()).toContain('hero · Sent · System 20 chars · Context 5 chars');
	expect(text()).toContain('guard · Partial · Context 7 chars');
	expect(text()).toContain('cook · Selected, not sent');
	expect(text()).not.toContain('Context 23 chars');
	delete selection.requests;
	expect(text()).toContain('hero · Sent · No span data');
});
