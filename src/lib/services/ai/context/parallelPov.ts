export interface ParallelPovRequest {
	character: string;
	direction: string | null;
}

/** "/pov Continue", "/pov How has Westeros fared" and god's-eye requests name nobody; the GM picks. */
export const OPEN_POV_CHARACTER = "GM's choice";
const CONTINUE_POV = /^(?:continue|carry\s+on|keep\s+going|resume|go\s+on)\b/i;
const OPEN_POV_OPENER = /^(?:continue|carry\s+on|keep\s+going|resume|go\s+on|how|what|why|where|when|which|who|meanwhile|elsewhere|show|tell|give|describe|(?:a\s+|the\s+)?gods?['’]?s?[\s-]+eyes?)\b/i;

/** A rendered heading identifies a narrative thread, never a database actor. */
export function parallelPovHeading(text: string): string | undefined {
	return /^(?:\s*\[[^\]\r\n]+\])?\s*###\s*Parallel POV[ \t]*[—–:-][ \t]*([^\r\n]{1,140})/iu.exec(text)?.[1].trim().replace(/\s+/g, ' ');
}

export function assertPovContinuation(prior: string | undefined, result: string) {
	if (!prior) throw new Error('No eligible parallel scene to continue. Use /pov followed by the character and scene.');
	const expected = parallelPovHeading(prior);
	if (expected && parallelPovHeading(result)?.normalize('NFKC').toLowerCase() !== expected.normalize('NFKC').toLowerCase()) {
		throw new Error('The GM changed or omitted the requested viewpoint. This continuation was not saved. Retry or name the viewpoint with /pov.');
	}
}

export function continuesParallelPov(request?: ParallelPovRequest | null): boolean {
	return request?.character === OPEN_POV_CHARACTER && !!request.direction?.startsWith('continue the latest parallel POV');
}

export function isOpenParallelPov(request: Pick<ParallelPovRequest, 'character'> | null | undefined): boolean {
	return request?.character === OPEN_POV_CHARACTER;
}

/** Source metadata survives immediate and deferred extraction; scene prose is not a mode switch. */
export function isParallelPovEntry(entry: { type?: string; content?: string; metadata?: unknown }): boolean {
	const metadata = entry.metadata && typeof entry.metadata === 'object'
		? entry.metadata as Record<string, unknown> : {};
	const request = metadata.parallelPov;
	return metadata.narrativeMode === 'parallel_pov'
		|| metadata.actionType === 'pov'
		|| Boolean(request && typeof request === 'object' && typeof (request as Record<string, unknown>).character === 'string')
		|| (['player', 'user_action'].includes(entry.type ?? '') && Boolean(parseParallelPovCommand(entry.content ?? '')));
}

export function latestNarrationForPov<T extends { id: string; type: string; content: string; parentId?: string | null; metadata?: unknown }>(entries: T[], pov?: ParallelPovRequest | null, sources: T[] = entries): T | undefined {
	const byId = new Map(sources.map(entry => [entry.id, entry]));
	return entries.findLast(entry => {
		if (entry.type !== 'narration') return false;
		const parent = entry.parentId ? byId.get(entry.parentId) : undefined;
		const parallel = isParallelPovEntry(entry) || Boolean(parent && isParallelPovEntry(parent));
		if (!pov) return !parallel;
		if (!parallel) return false;
		// "/pov Continue" carries on the latest cutaway, whoever it followed.
		if (isOpenParallelPov(pov)) return true;
		for (const source of [entry, parent]) {
			const meta = source?.metadata as Record<string, unknown> | undefined;
			const saved = meta?.parallelPov as ParallelPovRequest | undefined;
			const request = saved ?? (source?.type === 'user_action' ? parseParallelPovCommand(source.content) : null);
			if (request?.character?.trim().toLowerCase() === pov.character.trim().toLowerCase()) return true;
		}
		return false;
	});
}

function compact(value: string, limit: number): string {
	return value.replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function parseParallelPovCommand(input: string): ParallelPovRequest | null {
	const slash = input.match(/^\s*\/pov(?:\s+|:\s*)([\s\S]+?)\s*$/i);
	const legacy = input.match(/^\s*parallel\s+write\s+for\s+this\s+character\s*:\s*([\s\S]+?)\s*$/i);
	// "/pov POV Tyrion watching" saved "POV Tyrion" as the character (2026-11 Silver Tiger).
	const body = (slash?.[1] ?? legacy?.[1] ?? '').trim().replace(/^(?:pov|point\s+of\s+view)(?:\s+of)?\s*[:,-]?\s+/i, '');
	if (!body) return null;
	if (/^(?:gm|game\s+master|narrator)\b/i.test(body)) return null;
	if (OPEN_POV_OPENER.test(body) || /^in\b/i.test(body) || /^[Tt]he\s+\p{Ll}/u.test(body)) {
		if (!CONTINUE_POV.test(body)) return { character: OPEN_POV_CHARACTER, direction: compact(body, 600) };
		const rest = compact(body.replace(CONTINUE_POV, '').replace(/^[\s,.:;-]+/, ''), 580);
		return { character: OPEN_POV_CHARACTER, direction: rest ? `continue the latest parallel POV: ${rest}` : 'continue the latest parallel POV' };
	}

	const separator = body.match(/\s*(?:\||—|–|:|\r?\n)\s*/);
	// A verb deep in a sentence ("Tyrion with some dornish, ... came to volantis to speak") made the whole
	// lead the name; only a short, unpunctuated lead before the verb is one.
	const verbMatch = !separator ? body.match(/^(.+?)\s+(asks?|does?|doing|talks?|speaks?|meets?|visits?|goes?|thinks?|reacts?|watches?|finds?|continues?)\b/i) : null;
	const action = verbMatch && !/[,.;!?]/.test(verbMatch[1]) && verbMatch[1].trim().split(/\s+/).length <= 4 ? verbMatch : null;
	// Any other verb ("Daenerys takes the cylinder") made the whole sentence the character name, so the
	// leading capitalized name is the character and the rest is the focus (2026-11 Silver Tiger POVs).
	const named = !separator && !action ? body.match(/^((?:Ser|Lady|Lord|Prince|Princess|King|Queen)\s+)?\p{Lu}[\p{L}'’-]*(?:\s+(?:(?:of|the|mo|zo|na|vel|du)\s+)?\p{Lu}[\p{L}'’-]*)*/u) : null;
	const leading = action?.[1] ?? (named && named[0].length < body.length ? named[0] : null);
	const character = compact(separator ? body.slice(0, separator.index) : leading ?? body, 120);
	const direction = separator
		? compact(body.slice((separator.index ?? 0) + separator[0].length), 600)
		: leading ? compact(body.slice(leading.length).replace(/^[\s,]+/, ''), 600) : '';
	if (!character) return null;

	return { character, direction: direction || null };
}

export function renderParallelPovDirective(input: string): string {
	const request = parseParallelPovCommand(input);
	if (!request) return '';

	return [
		'PARALLEL WRITE COMMAND — ONE TURN ONLY:',
		continuesParallelPov(request)
			? 'Requested POV character: none named. Repeat the exact prior Parallel POV heading and resume that scene from its last beat. Do not change viewpoint or restart. If no prior scene is supplied, ask which scene to resume instead of inventing one.'
			: isOpenParallelPov(request)
			? 'Requested POV character: none named. Choose the character, or a wider god\'s-eye view across several, that best serves the requested focus; when asked to continue, keep the latest parallel POV character and scene.'
			: `Requested POV character: ${request.character}.`,
		request.direction ? `Requested focus: ${request.direction}` : '',
		'This is an explicit OOC exception to normal player authority. For this response, the GM fully controls the requested character: their actions, dialogue, choices, perceptions, thoughts, fears, and mistakes. The player still controls only the primary player character.',
		'Write a secondary arc in close third-person limited through the requested character, parallel to the last two primary turns. Match the story tone and tense. After the mandatory time/location header, add the line "### Parallel POV — [character name]".',
		'Ground the scene in that character\'s canon, affiliations, current state, location, goals, event memory, retrieved memory, wiki context, and recent history. Their knowledge remains local, delayed, and fallible; narrator-only facts may shape events but cannot enter their thoughts unless they plausibly know them.',
		'Do not advance, decide, narrate, or reveal the primary player character\'s private actions, dialogue, decisions, or thoughts. Keep them off-stage unless the POV character can directly observe their outward behavior.',
		'Resolve NPC uncertainty as the GM; never request a player-character dice roll or emit a player roll marker during this interlude. Developments in this scene are real canon and should flow through normal world-state extraction.',
		'If natural, end with a possible connecting point to the primary arc: a clue, messenger, rumor, arrival, object, overheard line, political consequence, or scene pressure. Do not force a connection merely to make the interlude feel important.',
		'This authority expires after this response. The next ordinary player input resumes the primary player-character POV.',
		'The output is GM narration prose, not analysis, a checklist, JSON, or an OOC explanation.',
	].filter(Boolean).join('\n');
}
