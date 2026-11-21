import { describe, expect, it } from 'vitest';
import { liveThreadRelevance, selectLiveThreads, type LiveThread, type LiveThreadScene } from './liveThreads';

const thread = (id: string, description: string, patch: Partial<LiveThread> = {}): LiveThread =>
	({ id, description, status: 'open', significance: 'major', relatedEntityIds: [], updatedAt: '2026-11-15T00:00:00.000Z', ...patch });
const scene = (patch: Partial<LiveThreadScene> = {}): LiveThreadScene => ({
	askedThreadIds: new Set(), sceneLocationId: 'loc_barrowton', locationIds: new Set(['loc_barrowton', 'loc_north']), sceneEntityIds: new Set(['jaime']),
	sceneNames: ['Jaime Lannister', 'Lady Barbrey Dustin'], scenePlace: 'The North - Barrowton, the Royal Camp below the Great Barrow', playerAction: 'I continue.', ...patch,
});

describe('threads that touch the scene', () => {
	const threads = [
		thread('fleet', 'The Expansion of the Volantene Royal Fleet: Aegon ordered 75 war galleys laid down in Volantis.', { status: 'stalled' }),
		thread('jaime', 'The Ultimate Fate and Judgment of Jaime Lannister: Jaime is held in unchained custody at the officers\' fire.'),
		thread('box', 'The Weirwood Box of Barrowton: Lady Barbrey Dustin presented an iron-bound weirwood box.', { significance: 'moderate' }),
		thread('rift', 'Rift between Aegon and Daenerys over Monogamy and Authority.', { updatedAt: '2026-11-14T00:00:00.000Z' }),
		thread('winterfell', 'The Battle under Winterfell against Ramsay Bolton: Jon Snow is locked in an undecided battle.', { significance: 'critical' }),
		thread('linked', 'An old matter with no names in it.', { significance: 'minor', relatedEntityIds: ['loc_north'] }),
	];

	it('ranks a thread by what ties it to the scene, with or without record links', () => {
		expect(liveThreadRelevance(threads[1], scene())).toBe(2);
		expect(liveThreadRelevance(threads[2], scene())).toBe(2);
		expect(liveThreadRelevance(threads[5], scene())).toBe(3);
		expect(liveThreadRelevance(threads[0], scene())).toBe(0);
		expect(liveThreadRelevance(threads[0], scene({ askedThreadIds: new Set(['fleet']) }))).toBe(5);
		expect(liveThreadRelevance(threads[0], scene({ playerAction: 'I ask Saera how the Volantene fleet is coming along' }))).toBe(2);
		// A surname shared with someone present is no tie: this thread is about Ashara, not Jaime.
		expect(liveThreadRelevance(thread('ashara', 'The Rehabilitation of Ashara Dayne: Tywin Lannister falsely reported that she died.'), scene())).toBe(0);
		// A place word alone ("Barrowton") is the weakest tie, and a common word ("great", "camp") is none.
		expect(liveThreadRelevance(thread('place', 'Grain convoys for Barrowton before the snows.'), scene({ sceneNames: [] }))).toBe(1);
		expect(liveThreadRelevance(thread('common', 'A great camp of sellswords gathers in the Disputed Lands.'), scene({ sceneNames: [] }))).toBe(0);
	});

	it('orders threads scene-relevant first, then significant and recent, stalled last', () => {
		expect(selectLiveThreads(threads, scene(), 10).map(item => item.thread.id)).toEqual(['linked', 'jaime', 'box', 'winterfell', 'rift', 'fleet']);
		expect(selectLiveThreads(threads, scene(), 3).map(item => item.thread.id)).toEqual(['linked', 'jaime', 'box']);
		// Nothing ties these to a scene in Qarth: all have relevance 0, which the prompt leaves out.
		const elsewhere = scene({ sceneLocationId: 'loc_x', locationIds: new Set(['loc_x']), sceneEntityIds: new Set(), sceneNames: [], scenePlace: 'Qarth - The Garden of Gehane' });
		expect(selectLiveThreads(threads, elsewhere, 3).map(item => item.thread.id)).toEqual(['winterfell', 'jaime', 'rift']);
		expect(selectLiveThreads(threads, elsewhere, 10).every(item => item.relevance === 0)).toBe(true);
		expect(selectLiveThreads(threads, scene(), 0)).toEqual([]);
	});
});
