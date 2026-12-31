import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import WorldExplorer from './WorldExplorer.svelte';

// Server render of the first paint (no onMount, no effects): the chrome differs by scope.
describe('WorldExplorer layout by scope', () => {
	it('opens global Lore with a page header, the story picker and quick create', () => {
		const { body } = render(WorldExplorer, { props: { title: 'Lore' } });
		expect(body).toMatch(/<h1[^>]*>Lore/);
		expect(body).toContain('aria-haspopup="menu"');
		expect(body).toContain('Story: ');
		expect(body).toContain('Loading characters…');
		expect(body).not.toContain('GM Toolkit');
		expect(body).toContain('aria-label="People and places categories"');
		expect(body).toContain('aria-expanded="false"');
	});

	it('drops the page header in story scope and leads with the toolbar', () => {
		const { body } = render(WorldExplorer, { props: { storyId: 'story_a', title: 'Lore' } });
		expect(body).not.toMatch(/<h1[^>]*>/);
		expect(body).not.toContain('Story: ');
		expect(body).toContain('Loading characters…');
		expect(body).toMatch(/<h2 class="sr-only[^"]*">Lore/);
		expect(body.indexOf('lore-toolbar')).toBeGreaterThan(-1);
		expect(body.indexOf('lore-toolbar')).toBeLessThan(body.indexOf('lore-body'));
		expect(body).not.toContain('GM Toolkit');
		expect(body).toContain('Story records');
	});
});
