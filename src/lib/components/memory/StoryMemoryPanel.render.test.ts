import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'svelte/server';
import StoryMemoryPanel from './StoryMemoryPanel.svelte';

// Server render of the first paint before chapter data arrives.
describe('Chapters tab', () => {
	it('keeps search, view switching and tools beside the illustrated chronicle', () => {
		const { body } = render(StoryMemoryPanel, { props: { storyId: 'story_a' } });
		expect(body).toMatch(/<h2[^>]*>Chronicle<\/h2>/);
		expect(body).toContain('chronicle-cover');
		expect(body).toContain('aria-label="Search chapters, arcs and sagas"');
		expect(body).toContain('aria-label="Chapter tools"');
		for (const view of ['Chapters', 'Arcs', 'Sagas']) expect(body).toContain(`<span>${view}</span>`);
		expect(body).not.toContain('Ledger');
	});

	it('owns Write arc now and drops the unfiltered Ledger loads', () => {
		const source = readFileSync(resolve('src/lib/components/memory/StoryMemoryPanel.svelte'), 'utf8');
		expect(source).toContain('runBackendArcRollup');
		expect(source).toContain("'Write arc now'");
		expect(source).toContain('Checkpoints & sync…');
		expect(source).toContain('deleteCanonicalChapter');
		expect(source).toContain('revertToContextCheckpoint');
		for (const removed of ["'ledger'", 'getAgreements', 'getFactionActions', 'getConversationMemory', 'confirm(']) expect(source).not.toContain(removed);
		expect(readFileSync(resolve('src/lib/components/story/WorldDrawer.svelte'), 'utf8')).not.toContain('runBackendArcRollup');
	});
});
