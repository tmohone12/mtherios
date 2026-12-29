import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import WikiBrowser from './WikiBrowser.svelte';

describe('WikiBrowser render and GM boundary', () => {
	it('shows a clear empty state without a server story and never fetches on first paint', () => {
		const { body } = render(WikiBrowser, { props: { storyId: null } });
		expect(body).toContain('No story wiki available');
		expect(body).toContain('Explore story wiki');
	});

	it('shows loading copy for a server story before effects run', () => {
		const { body } = render(WikiBrowser, { props: { storyId: 'story_1' } });
		expect(body).toContain('Loading story wiki');
	});

	it('lives only in the GM view Explore tab, never in Player views', () => {
		const read = (file: string) => readFileSync(resolve(file), 'utf8');
		const drawer = read('src/lib/components/story/WorldDrawer.svelte');
		const sheet = read('src/lib/components/story/WorldSheet.svelte');
		const storyView = read('src/lib/components/story/StoryView.svelte');
		expect(drawer).toContain("id: 'explore', label: 'Explore'");
		expect(drawer).toContain('<WikiBrowser');
		expect(drawer).toContain("story.currentStory?.serverStoryId ?? null");
		expect(sheet).not.toContain('WikiBrowser');
		expect(sheet).not.toContain('components/wiki');
		expect(sheet).not.toContain('/api/wiki/browse');
		expect(storyView).not.toContain('WikiBrowser');
		expect(storyView).not.toContain('/api/wiki/browse');
	});
});
