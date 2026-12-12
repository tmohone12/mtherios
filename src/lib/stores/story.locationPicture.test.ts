import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Location, Story } from '$lib/types';
import { story } from './story.svelte';

describe('location picture projection', () => {
	const internal = story as unknown as { serverEntityToLocation(row: Record<string, unknown>, currentLocationId: string | null): Location | null };
	beforeEach(() => { story.clear(); story.currentStory = { id: 'story', serverStoryId: 'server_story', serverVersion: 1 } as Story; });
	afterEach(() => { story.clear(); });

	it('carries the picture address from the projected location row, so no second request is needed', () => {
		const url = '/api/assets/11111111-2222-4333-8444-555555555555?projectId=shelf&gameId=server_story';
		const place = internal.serverEntityToLocation({ id: 'harbor', type: 'location', name: 'Storm Harbor', state: { locationKind: 'district', picture: url, visitCount: 2 } }, null);
		expect(place).toMatchObject({ id: 'harbor', visited: true, picture: url });
	});
	it('reports no picture for a place without one, and never passes stored bytes to the browser lists', () => {
		expect(internal.serverEntityToLocation({ id: 'well', type: 'location', name: 'Old Well', state: {} }, null)?.picture).toBe(null);
		expect(internal.serverEntityToLocation({ id: 'well', type: 'location', name: 'Old Well', state: { picture: 'data:image/png;base64,AAAA' } }, null)?.picture).toBe(null);
	});
});
