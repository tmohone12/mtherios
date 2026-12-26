export type DialogueSpan = { index: number; start: number; end: number; text: string; quote: '"' | '“'; speakerId?: string; speakerName?: string };

// Shared NPC speech attribution only. The optional second model-driven speech rewrite pass was retired:
// the GameMaster writes accepted NPC speech directly, and this helper keeps speaker ownership for the
// scene floor, actor decision candidates and the narrator prompt packet.

type DialogueActor = { id: string; name: string; requiresLiveChannel?: boolean };

// Require a named subject of the speech verb, not the nearest name before a quotation.
// A channel must belong to this attribution, never to a previous sentence or the quote itself.
const speechVerb = /\b(?:says?|said|asks?|asked|replies|reply|replied|answers?|answered|whispers?|murmurs?|shouts?|calls?|tells?|repeats?|repeated)\b/iu;
const liveChannel = /\b(?:over|on|through|via) (?:the |a )?(?:radio|phone|telephone|intercom|comms|video call)\b/iu;

function speechSubject(clause: string, actors: DialogueActor[], following = false): DialogueActor | undefined {
	const channel = liveChannel.test(clause);
	const attribution = clause.replace(liveChannel, '').trim();
	const verb = speechVerb.exec(attribution);
	if (!verb || !/^[\s,:—-]*$/u.test(attribution.slice(verb.index + verb[0].length))) return;
	const subject = attribution.slice(0, verb.index).trimEnd().replace(/(?:,?\s+who|\s+\p{L}+ly)$/iu, '').trimEnd().toLowerCase();
	const candidates = actors.filter(actor => {
		if (!actor.name || !subject.endsWith(actor.name.toLowerCase())) return false;
		const prefix = subject.slice(0, -actor.name.length);
		if (/[\p{L}\p{N}]$/u.test(prefix) || /\b(?:from|by|of)\s+$/u.test(prefix)) return false;
		if (actor.requiresLiveChannel && !channel) return false;
		return (!following && !actor.requiresLiveChannel) || /^[\s,:]*$/u.test(prefix);
	});
	return candidates.length === 1 ? candidates[0] : undefined;
}

function attributedSpeaker(before: string, after: string, actors: DialogueActor[]): DialogueActor | undefined {
	const lead = before.slice(-200).split(/[.!?;\n“”"]/u).at(-1) ?? '';
	// Only a completed tag after the quote, not the introduction to the next quote.
	const tag = /^[^.!?;\n“”"]+(?=[.!?;]|$)/u.exec(after)?.[0];
	const direct = speechSubject(lead, actors) ?? (tag ? speechSubject(tag, actors, true) : undefined);
	if (direct) return direct;
	// Preserve the established action-paragraph convention for local actors only.
	const paragraphs = before.split(/\n\s*\n/);
	const previous = paragraphs.at(-2)?.trim() ?? '';
	if (paragraphs.at(-1)?.trim() || /\b(?:reads?|quotes?|recites?|shows?|inscription|label|title)\b/i.test(previous)) return;
	const candidates = actors.filter(actor => !actor.requiresLiveChannel && actor.name && previous.toLowerCase().startsWith(actor.name.toLowerCase()));
	return candidates.length === 1 ? candidates[0] : undefined;
}

// Keep the GM's scene and turn mechanics byte-for-byte; only attribute quoted speech to known actors.
export function npcDialogueSpans(draft: string, playerText: string, actors: DialogueActor[] = []): DialogueSpan[] {
	const spans: DialogueSpan[] = [];
	const playerWords = playerText.toLowerCase();
	for (const match of draft.matchAll(/“([^”\n]{1,1200})”|"([^"\n]{1,1200})"/g)) {
		const speech = match[1] ?? match[2];
		if (playerWords && playerWords.includes(speech.trim().toLowerCase())) continue;
		const before = draft.slice(Math.max(0, match.index - 900), match.index);
		const after = draft.slice(match.index + match[0].length, match.index + match[0].length + 100);
		const speaker = actors.length ? attributedSpeaker(before, after, actors) : undefined;
		if (actors.length && !speaker) continue;
		spans.push({ index: spans.length, start: match.index, end: match.index + match[0].length, text: speech,
			quote: match[1] === undefined ? '"' : '“', ...(speaker ? { speakerId: speaker.id, speakerName: speaker.name } : {}) });
	}
	return spans.length <= 12 ? spans : [];
}
