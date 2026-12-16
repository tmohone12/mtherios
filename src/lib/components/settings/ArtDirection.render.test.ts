import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import ArtDirection from './ArtDirection.svelte';
import { artStyles } from '$lib/services/imageDirection';

it('directs users to a saved story without showing unrelated campaign controls', () => {
	const body = render(ArtDirection, { props: { storyId: '' } }).body;
	expect(body).toContain('Open a saved story');
	expect(body).not.toContain('Save direction');
});

it('offers the six named presets and custom direction', () => {
	expect(Object.values(artStyles)).toEqual(['Cinematic realism', 'Dark fantasy', 'Classical oil', 'Anime', 'Graphic novel', 'Photorealism', 'Custom']);
});
