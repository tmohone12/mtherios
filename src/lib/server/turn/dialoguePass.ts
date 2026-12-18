import { z } from 'zod';

export type DialogueSpan = { index: number; start: number; end: number; text: string; quote: '"' | '“'; speakerId?: string; speakerName?: string };

/** Only skip unmistakably routine greetings; uncertain exchanges keep the configured dialogue pass. */
export function selectNpcDialogueSpans(spans: DialogueSpan[], input: {
	mode: 'all' | 'important'; playerAction: string; consequentialActorIds: ReadonlySet<string>;
}): DialogueSpan[] {
	if (input.mode === 'all') return spans;
	const routine = /^(?:hi|hello|hey|greetings|good morning|good afternoon|good evening|how are you|nice to meet you)[!.,? ]*$/i;
	if (!routine.test(input.playerAction.trim())) return spans;
	return spans.filter(span => (span.speakerId && input.consequentialActorIds.has(span.speakerId)) || !routine.test(span.text.trim()))
		.map((span, index) => ({ ...span, index }));
}

/** A speech editor only needs the nearby scene, present actors, and recent exchanges. */
export function buildNpcDialogueRequest(input: {
	draft: string;
	spans: DialogueSpan[];
	playerAction: string;
	context: string;
	contextRecords: Array<{ kind: string; id?: string; start: number; end: number; believerEntityId?: string }>;
	actorCards?: Array<{ id: string; name: string; text: string }>;
	messages: Array<{ role: string; content: string }>;
	gmToolObservations: string;
	speakerDecision?: { psychology?: import('$lib/contracts/actorPsychology').ActorPsychology; immediateAction: string | null; sourceIds: string[]; selectedMemory?: { id: string; text: string } | null;
		recentOffer?: { sourceEntryId: string; speech: string } } | null;
}) {
	const relevantSpeech = input.spans.map(span => input.draft.slice(Math.max(0, span.start - 140), Math.min(input.draft.length, span.end + 140))).join(' ');
	const cards = input.actorCards ?? input.contextRecords.filter(record => record.kind === 'requiredActors').map(record => {
		const text = input.context.slice(record.start, record.end);
		const name = /^Character\s+\S+\s*\/\s*([^\n]+)/m.exec(text)?.[1]?.trim() ?? '';
		return { id: record.id ?? '', name, text };
	});
	const actors = cards.filter(actor => actor.id && input.spans.some(span => span.speakerId === actor.id))
		.sort((a, b) => Number(Boolean(b.name && relevantSpeech.includes(b.name))) - Number(Boolean(a.name && relevantSpeech.includes(a.name))))
		.slice(0, 8);
	// Share one selection with the receipt. Never infer ownership from a display name.
	const scene = input.contextRecords.filter(record => record.kind === 'requiredScene').slice(0, 1);
	const beliefs = actors.flatMap(actor => input.contextRecords.filter(record =>
		record.kind === 'beliefs' && record.believerEntityId === actor.id).slice(0, 4));
	const actorContext = [
		...scene.map(record => `requiredScene: ${input.context.slice(record.start, record.end).slice(0, 1_600)}`),
		...actors.map(actor => `requiredActors [${actor.id}]: ${actor.text.length <= 2_200
			? actor.text : `${actor.text.slice(0, 1_700)}\n[Actor card middle omitted]\n${actor.text.slice(-300)}`}`),
		...beliefs.map(record => `beliefs [${record.believerEntityId}]: ${input.context.slice(record.start, record.end).slice(0, 260)}`),
	];
	const prompt = JSON.stringify({
		playerAction: input.playerAction.slice(0, 1_200),
		actorContext,
		gmToolObservations: input.gmToolObservations.slice(0, 2_500),
		speakerDecision: input.speakerDecision ?? null,
		psychologyDirection: input.speakerDecision?.psychology ? 'Let the evaluated psychology influence word choice, restraint and observable expression. A null immediateAction means no action was chosen; do not invent a decision from psychology alone. Keep private judgments private; no internal monologue, spoken scores or automatic relationship updates. Do not turn a confrontational style into unsupported violence or reopen accepted terms.' : null,
		recentExchanges: input.messages.filter(message => !message.content.startsWith('[PRIVATE THOUGHT'))
			.slice(-4).map(message => ({ role: message.role, content: message.content.slice(-1_200) })),
		utterances: input.spans.map(span => ({
			index: span.index,
			speakerId: span.speakerId ?? null,
			speakerName: span.speakerName ?? null,
			speech: span.text,
			sceneExcerpt: input.draft.slice(Math.max(0, span.start - 180), Math.min(input.draft.length, span.end + 180)),
		})),
	});
	const speakerRecords = [...scene, ...beliefs];
	const sourceIds = [...speakerRecords.map(record => `${record.kind}:${record.id}`),
		...actors.map(actor => `requiredActors:${actor.id}`)];
	const partialSourceIds = speakerRecords.filter(record =>
		record.end - record.start > (record.kind === 'requiredScene' ? 1_600 : 260))
		.map(record => `${record.kind}:${record.id}`);
	for (const actor of actors) if (actor.text.length > 2_200) partialSourceIds.push(`requiredActors:${actor.id}`);
	const omittedSourceIds = [
		...input.contextRecords.filter(record => ['requiredScene', 'beliefs'].includes(record.kind)
			&& !sourceIds.includes(`${record.kind}:${record.id}`)).map(record => `${record.kind}:${record.id}`),
		...cards.filter(card => !sourceIds.includes(`requiredActors:${card.id}`)).map(card => `requiredActors:${card.id}`),
	];
	return { prompt, sources: { sourceIds: [...new Set(sourceIds)], partialSourceIds: [...new Set(partialSourceIds)],
		omittedSourceIds: [...new Set(omittedSourceIds)] } };
}

export function buildNpcDialoguePrompt(input: Parameters<typeof buildNpcDialogueRequest>[0]): string {
	return buildNpcDialogueRequest(input).prompt;
}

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

// Keep the GM's scene and turn mechanics byte-for-byte; the second model only fills quoted speech.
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

const responseSchema = z.object({ lines: z.array(z.object({
	index: z.number().int().min(0),
	text: z.string().trim().min(1).max(1200).refine(value => !/[\n\r"“”]|\{\{|\}\}/.test(value)),
}).strict()).max(12) }).strict();

export function validatedNpcDialogueLines(spans: DialogueSpan[], raw: unknown): string[] {
	const { lines } = responseSchema.parse(raw);
	if (lines.length !== spans.length || lines.some((line, index) => line.index !== index)) throw new Error('Dialogue model did not return one ordered line per NPC utterance.');
	for (const [index, span] of spans.entries()) {
		if (span.text.endsWith(',') && !lines[index].text.endsWith(',')) throw new Error('Dialogue model changed punctuation needed by the GM attribution.');
		const numbers = (value: string) => value.match(/\b\d+(?:[.,]\d+)?\b/g) ?? [];
		if (JSON.stringify(numbers(span.text)) !== JSON.stringify(numbers(lines[index].text))) throw new Error('Dialogue model changed a stated number.');
		const commitments = /\b(?:accept|agree|promise|swear|refuse|decline|deny|never|cannot|can't|won't|will not)\b/gi;
		const commitmentWords = (value: string) => (value.match(commitments) ?? []).map(word => word.toLowerCase()).sort();
		if (JSON.stringify(commitmentWords(span.text)) !== JSON.stringify(commitmentWords(lines[index].text))) throw new Error('Dialogue model changed an agreement or refusal.');
		const internalNames = (value: string) => [...value.matchAll(/(?<![\p{L}\p{M}])\p{Lu}[\p{L}\p{M}'’-]*/gu)]
			.filter(match => match[0] !== 'I' && match.index > 0 && !/[.!?]\s*$/.test(value.slice(0, match.index)))
			.map(match => match[0]).sort();
		if (JSON.stringify(internalNames(span.text)) !== JSON.stringify(internalNames(lines[index].text))) throw new Error('Dialogue model changed a named person or place.');
	}
	return lines.map(line => line.text);
}

export function applyNpcDialogue(draft: string, spans: DialogueSpan[], raw: unknown): string {
	const lines = validatedNpcDialogueLines(spans, raw);
	let result = draft;
	for (let index = spans.length - 1; index >= 0; index -= 1) {
		const span = spans[index];
		const close = span.quote === '“' ? '”' : '"';
		result = result.slice(0, span.start) + span.quote + lines[index] + close + result.slice(span.end);
	}
	return result;
}
