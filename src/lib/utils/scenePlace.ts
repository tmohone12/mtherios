/**
 * Whether two place names are the same room or ground. Shared by the server's scene cast (which characters get a
 * card in the narrator prompt, src/lib/server/turn/sceneCast.ts) and the story reader's "In this scene" strip
 * (src/lib/components/story/sceneCast.ts), so both read a recorded location the same way.
 */

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Place words too common to tell two places apart. */
const PLACE_STOPWORDS = new Set(['the', 'and', 'below', 'above', 'before', 'behind', 'beside', 'near', 'over', 'under', 'with', 'from', 'into',
	'inside', 'outside', 'between', 'toward', 'towards', 'beyond', 'that', 'this', 'its', 'their']);

const placeTokens = (text: string): Set<string> => new Set(normalize(text).split(' ').filter(token => token.length >= 3 && !PLACE_STOPWORDS.has(token)));

function overlapShare(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	return shared / Math.min(a.size, b.size);
}

/** "Region - Place, spot": the region before the first " - ", and the place within it. A bare name is all place. */
function splitPlace(name: string): { region: string; place: string } {
	const index = name.search(/\s[-\u2013\u2014]\s/);
	return index < 0 ? { region: '', place: name } : { region: name.slice(0, index), place: name.slice(index).replace(/^\s[-\u2013\u2014]\s/, '') };
}

/**
 * Whether two place names are the same room or ground. Scene headers add a spot to a known place ("The Triarchs'
 * Stair, the upper flight"), so equal names are not required: the specific parts must share most of their words,
 * and when both name a region the regions must agree ("Winterfell - The Great Hall" is not "Dragonstone - The Great
 * Hall"). A bare region ("Dragonstone") is too coarse to place anyone in a particular room.
 */
export function sameScenePlace(left: string, right: string): boolean {
	const a = splitPlace(left), b = splitPlace(right);
	if (normalize(left) && normalize(left) === normalize(right)) return true;
	if (a.region && b.region && overlapShare(placeTokens(a.region), placeTokens(b.region)) < 0.6) return false;
	return overlapShare(placeTokens(a.place), placeTokens(b.place)) >= 0.6;
}
