/**
 * Reference pages sent once.
 *
 * A narrator request ends with the turn's own context: the player's sheet, the cards of the people in the scene,
 * the place, excerpts of earlier scenes, recalled memory, faction canon. Almost all of it is the same text as on the
 * turn before, and because it sits after the dialogue it was never read from the provider's prompt cache: about a
 * quarter of every request was billed in full on every turn (The Dragon Behind the Black Walls, 2026-12-08:
 * 41,000 of 220,000 characters, of which 4,000 were new).
 *
 * With the carry, each of those pages is sent in full the first time and afterwards only the lines that are new or
 * changed. What a turn sent is kept with that turn (contextCarryStore.ts) and replayed at the head of the same
 * player message in later requests, so it becomes part of the dialogue the provider has already cached. The
 * narrator still has every page: the first copy is in an earlier message, later changes follow it in order.
 *
 * Nothing here is canon. A lost record only means the lines are sent again.
 */

export const CONTEXT_CARRY_VERSION = 1;

/** The line the provider puts before a turn's context (provider.ts); a replayed page block follows the same line. */
export const TURN_CONTEXT_PREFIX = 'Current turn context (newer than the dialogue above; apply source priority when details conflict):\n';

export interface ContextCarryRecord {
	v: typeof CONTEXT_CARRY_VERSION;
	/**
	 * The lines this turn sent, per page, in order, headings included. `retired` lists earlier lines (heading, line)
	 * that stopped holding on this turn: replaced by a line with the same label, or gone from the page. They are
	 * sent again if the page ever shows them again.
	 */
	parts: Array<{ key: string; lines: string[]; retired?: Array<[string, string]> }>;
}

const CARRY_OPEN = '<reference_pages>';
const CARRY_CLOSE = '</reference_pages>';
const CARRY_NOTE = 'Reference pages for the scene. A page or line given with an earlier turn still holds and is not repeated; only what is new or changed is listed here. A line under the same heading with the same label replaces the earlier one, and the latest one given is the current one. A label marked no longer listed has been removed.';
const NOTICE_OPEN = '(no longer listed: ';
/**
 * Pages that state how things are now: a line that leaves one of them no longer holds. The other pages (scene
 * excerpts, the timeline brief, the wiki block) are selections that rotate, and a line they stop showing is still true.
 */
const STATE_PAGES = new Set(['player', 'characters', 'campaignRecent', 'factionCanon', 'beliefPackets', 'beliefLimits', 'locationLore']);
/** Pages shown whole every turn, where a label that disappears is worth saying so. */
const NOTICE_PAGES = new Set(['player']);
/** How a page's lines are tracked, by its key. */
export function carryPageOptions(key: string): { state: boolean; notices: boolean } {
	return { state: STATE_PAGES.has(key), notices: NOTICE_PAGES.has(key) };
}
/** "[Inventory]", "  Current goal", "- The Tigers of Volantis": what a line is about, when it says so. */
const lineLabel = (line: string) => /^(\s*(?:- )?[^:]{1,60}):(?:\s|$)/.exec(line)?.[1] ?? '';

/** A line that names what follows it: a markdown heading, a character card's title, or a short line ending in a colon. */
export function isCarryHeading(line: string): boolean {
	// "- Jorah Mormont [id]:" opens one character's belief packet; its lines repeat between characters.
	return /^(#{1,4} |Character \S+ \/ )/.test(line) || /^- [^:]{1,120}\]:$/.test(line) || (line.length <= 240 && /:$/.test(line) && !/^\s*[-[("]/.test(line));
}

/** Wiki cards are numbered by rank ("## [2] Corvus"), which moves between turns; the name is what identifies them. */
const headingKey = (heading: string) => heading.replace(/^(#{1,4} )\[\d+\] /, '$1');
const lineKey = (heading: string, line: string) => `${headingKey(heading)}\u0000${line}`;

/** Every line the given turns sent that still holds, per page, as heading and line. Records are read oldest first. */
export function sentCarryLines(records: ReadonlyArray<ContextCarryRecord | undefined>): Map<string, Set<string>> {
	const sent = new Map<string, Set<string>>();
	for (const record of records) {
		if (!record || record.v !== CONTEXT_CARRY_VERSION) continue;
		for (const part of record.parts) {
			const lines = sent.get(part.key) ?? new Set<string>();
			let heading = '';
			for (const line of part.lines) {
				if (isCarryHeading(line)) heading = line;
				else if (!line.startsWith(NOTICE_OPEN)) lines.add(lineKey(heading, line));
			}
			for (const [retiredHeading, line] of part.retired ?? []) lines.delete(lineKey(retiredHeading, line));
			sent.set(part.key, lines);
		}
	}
	return sent;
}

/**
 * The lines of one page that were not sent before, each group under the heading it belongs to. The page's first
 * line is its title and leads whatever is sent. Empty when the page holds nothing new.
 */
export function carryDelta(text: string, sent: ReadonlySet<string> | undefined): string[] {
	return carryPageDelta(text, sent).lines;
}

/**
 * `carryDelta`, and for a page that states how things are now (`state`) also the earlier lines that stopped
 * holding: those under a heading the page still shows that the page no longer lists. They are retired, so a value
 * that comes back later (10, then 8, then 10 again) is sent again instead of being taken as already known. With
 * `notices`, a retired line whose label has no line at all any more is also said to be gone.
 */
export function carryPageDelta(text: string, sent: ReadonlySet<string> | undefined,
	options: { state?: boolean; notices?: boolean } = {}): { lines: string[]; retired: Array<[string, string]> } {
	const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim());
	if (!lines.length) return { lines: [], retired: [] };
	const title = lines[0];
	const out: string[] = [];
	const current = new Map<string, { heading: string; lines: Set<string> }>();
	let heading = isCarryHeading(title) ? title : '';
	let headingSent = false;
	for (const [index, line] of lines.entries()) {
		if (isCarryHeading(line)) { heading = line; headingSent = false; continue; }
		const group = current.get(headingKey(heading)) ?? { heading, lines: new Set<string>() };
		group.lines.add(line);
		current.set(headingKey(heading), group);
		if (sent?.has(lineKey(heading, line))) continue;
		if (!out.length && index > 0 && isCarryHeading(title) && heading !== title) out.push(title);
		if (heading && !headingSent) { out.push(heading); headingSent = true; }
		out.push(line);
	}
	const retired: Array<[string, string]> = [];
	if (options.state && sent) {
		// A page cut for room says so; what it leaves out then is not gone.
		const cut = lines.some(line => /Omitted for context budget/i.test(line));
		for (const key of sent) {
			const at = key.indexOf('\u0000');
			const group = current.get(key.slice(0, at)), line = key.slice(at + 1);
			if (!group || group.lines.has(line)) continue;
			retired.push([group.heading, line]);
			const label = lineLabel(line);
			if (options.notices && !cut && label && ![...group.lines].some(other => lineLabel(other) === label)) {
				if (group.heading) out.push(group.heading);
				out.push(`${NOTICE_OPEN}${label.trim()})`);
			}
		}
	}
	return { lines: out, retired };
}

/** The block a turn's new reference lines are sent in, and replayed in, byte for byte. Empty for an empty record. */
export function renderContextCarry(record: ContextCarryRecord | undefined): string {
	if (!record || record.v !== CONTEXT_CARRY_VERSION) return '';
	const parts = record.parts.filter(part => part.lines.length).map(part => part.lines.join('\n'));
	return parts.length ? [CARRY_OPEN, CARRY_NOTE, parts.join('\n\n'), CARRY_CLOSE].join('\n') : '';
}

/** An earlier player message as later requests replay it: the pages it carried, then what the player wrote. */
export function replayWithContextCarry(record: ContextCarryRecord | undefined, playerText: string): string {
	const carried = renderContextCarry(record);
	return carried ? `${TURN_CONTEXT_PREFIX}${carried}\n\n${playerText}` : playerText;
}

/** `MTHERIOS_CONTEXT_CARRY=off` sends every page in full on every turn, as before. */
export function contextCarryEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return !/^(off|0|false|no)$/i.test(env.MTHERIOS_CONTEXT_CARRY?.trim() ?? '');
}
