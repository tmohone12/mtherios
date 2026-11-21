/**
 * Which unresolved threads touch the current scene.
 *
 * The narrator is given only threads that bear on the scene, so a quiet scene is not handed remote plots. A thread
 * used to count only when it was linked by id to a place or character in the scene. Threads written by the chapter
 * summarizer carry no such links, so a long campaign's narrator saw none of its live plot on nearly every turn, even
 * a thread about the person standing in front of the player. Relevance now also reads the thread's own words: it
 * names a character in the scene, the place, or what the player's action is about. The caller sends those with a
 * relevance above zero.
 */

export interface LiveThread {
	id: string;
	description: string;
	status: string;
	significance: string;
	relatedEntityIds: string[];
	updatedAt?: string | Date | null;
}

export interface LiveThreadScene {
	/** Threads the player's question asks about. */
	askedThreadIds: ReadonlySet<string>;
	sceneLocationId?: string | null;
	/** The scene's place and the places that contain it. */
	locationIds: ReadonlySet<string>;
	/** Characters and other records in the scene. */
	sceneEntityIds: ReadonlySet<string>;
	/** Names of the scene's characters, as written in their records. */
	sceneNames: readonly string[];
	/** The scene's place name. */
	scenePlace: string;
	playerAction: string;
}

const SIGNIFICANCE: Record<string, number> = { critical: 3, major: 2, moderate: 1, minor: 0 };
const STATUS: Record<string, number> = { imminent: 2, open: 1, stalled: 0 };
const NAME_STOPWORDS = new Set(['lord', 'lady', 'king', 'queen', 'prince', 'princess', 'maester', 'archmaester', 'magister', 'triarch', 'captain',
	'commander', 'master', 'house', 'young']);
const COMMON_WORDS = new Set(['about', 'after', 'again', 'against', 'before', 'being', 'below', 'above', 'between', 'could', 'every', 'first',
	'from', 'have', 'into', 'just', 'like', 'make', 'more', 'most', 'over', 'that', 'their', 'them', 'then', 'there', 'they', 'this', 'what',
	'when', 'where', 'which', 'while', 'will', 'with', 'would', 'your', 'tell', 'asks', 'says', 'said', 'continue', 'north', 'south', 'east',
	'west', 'great', 'royal', 'upper', 'lower', 'palace', 'castle', 'tower', 'court', 'gate', 'gates', 'hall', 'camp', 'room', 'chamber', 'city']);

const words = (text: string): string[] => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
const keywords = (text: string, minimum: number, stop: ReadonlySet<string>): string[] =>
	[...new Set(words(text).filter(word => word.length >= minimum && !stop.has(word) && !COMMON_WORDS.has(word)))];

/** How strongly a thread bears on this scene: 0 when nothing ties it to the place, the people or the action. */
export function liveThreadRelevance(thread: LiveThread, scene: LiveThreadScene): number {
	if (scene.askedThreadIds.has(thread.id)) return 5;
	if (scene.sceneLocationId && thread.relatedEntityIds.includes(scene.sceneLocationId)) return 4;
	if (thread.relatedEntityIds.some(id => scene.locationIds.has(id))) return 3;
	if (thread.relatedEntityIds.some(id => scene.sceneEntityIds.has(id))) return 2;
	const text = new Set(words(thread.description));
	const has = (candidates: string[]) => candidates.filter(word => text.has(word)).length;
	// A character ties a thread to the scene by their first name or by two parts of their name; a shared surname
	// alone ("Lannister") would tie every family matter to whoever of that house is present.
	if (scene.sceneNames.some(name => { const parts = keywords(name, 4, NAME_STOPWORDS); return parts.length > 0 && (text.has(parts[0]) || has(parts) >= 2); })) return 2;
	if (has(keywords(scene.playerAction, 4, NAME_STOPWORDS)) >= 2) return 2;
	if (has(keywords(scene.scenePlace, 5, NAME_STOPWORDS)) >= 1) return 1;
	return 0;
}

/** Live threads ordered for the narrator: relevant ones first, then by standing, significance and how recently they moved. */
export function selectLiveThreads<T extends LiveThread>(threads: readonly T[], scene: LiveThreadScene, limit: number): Array<{ thread: T; relevance: number }> {
	const moved = (thread: LiveThread) => thread.updatedAt ? new Date(thread.updatedAt).getTime() || 0 : 0;
	return threads
		.map((thread, index) => ({ thread, index, relevance: liveThreadRelevance(thread, scene) }))
		.sort((a, b) => b.relevance - a.relevance
			|| (STATUS[b.thread.status] ?? 1) - (STATUS[a.thread.status] ?? 1)
			|| (SIGNIFICANCE[b.thread.significance] ?? 1) - (SIGNIFICANCE[a.thread.significance] ?? 1)
			|| moved(b.thread) - moved(a.thread)
			|| a.index - b.index)
		.slice(0, Math.max(0, limit))
		.map(({ thread, relevance }) => ({ thread, relevance }));
}
