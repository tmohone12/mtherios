import { CHECK_TIER_LABELS, CHECK_TIERS, ODDS_MARKER_PATTERN, type CheckTier } from './dice';

export type DialogueSpeakerInput =
	| string
	| {
		name?: string | null;
		aliases?: readonly (string | null | undefined)[];
	};

interface SpeakerCandidate {
	displayName: string;
	cuePatterns: string[];
	/** Per cue pattern, its longest word in lower case: every match of the pattern contains it. */
	cueKeys: string[];
}

const HONORIFICS = new Set([
	'captain',
	'commander',
	'father',
	'king',
	'lady',
	'lord',
	'maester',
	'master',
	'mistress',
	'mother',
	'prince',
	'princess',
	'queen',
	'septa',
	'septon',
	'ser',
	'sir',
]);

const SPEECH_VERB_PATTERN = [
	'add(?:s|ed)?',
	'answer(?:s|ed)?',
	'ask(?:s|ed)?',
	'call(?:s|ed)?',
	'continu(?:es|ed)?',
	'declar(?:es|ed)?',
	'demand(?:s|ed)?',
	'growl(?:s|ed)?',
	'hiss(?:es|ed)?',
	'murmur(?:s|ed)?',
	'mutter(?:s|ed)?',
	'repeat(?:s|ed)?',
	'repl(?:y|ies|ied)',
	'respond(?:s|ed)?',
	'retort(?:s|ed)?',
	'say|says|said',
	'shout(?:s|ed)?',
	'snap(?:s|ped)?',
	'whisper(?:s|ed)?',
].join('|');

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function escapeHtmlAttribute(str: string): string {
	return escapeHtml(str).replace(/"/g, '&quot;');
}

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The longest word of a name in lower case. A cue matches only text holding every word of the name, so text without
 * this word cannot match; the longest word is the rarest, where a leading title such as "Lord" is everywhere.
 */
function cueKeyForName(name: string): string {
	const words = name.trim().match(/[\p{L}\p{N}'-]+/gu) ?? [];
	return words.reduce((longest, word) => word.length > longest.length ? word : longest, '').toLowerCase();
}

function cuePatternForName(name: string): string | null {
	const words = name
		.trim()
		.match(/[\p{L}\p{N}'-]+/gu);

	if (!words?.length) return null;

	const inner = words.map(escapeRegExp).join(String.raw`\s+`);
	return String.raw`(?<![\p{L}\p{N}_])${inner}(?![\p{L}\p{N}_])`;
}

function nameVariants(name: string): string[] {
	const variants = new Set<string>();
	const trimmed = name.trim();
	if (!trimmed) return [];

	variants.add(trimmed);

	const words = trimmed.match(/[\p{L}\p{N}'-]+/gu) ?? [];
	const coreWords = words.filter((word) => !HONORIFICS.has(word.toLowerCase()));
	const coreName = coreWords.join(' ');

	if (coreName && coreName !== trimmed) variants.add(coreName);
	if (coreWords[0] && coreWords[0].length >= 3) variants.add(coreWords[0]);

	return [...variants];
}

function speakerName(input: DialogueSpeakerInput): string {
	return typeof input === 'string' ? input : input.name ?? '';
}

function speakerAliases(input: DialogueSpeakerInput): readonly (string | null | undefined)[] {
	return typeof input === 'string' ? [] : input.aliases ?? [];
}

function buildSpeakerCandidates(speakers: readonly DialogueSpeakerInput[]): SpeakerCandidate[] {
	const seenNames = new Set<string>();
	const claimedCues = new Set<string>();
	const candidates: SpeakerCandidate[] = [];

	for (const input of speakers) {
		const displayName = speakerName(input).trim();
		const normalizedDisplayName = displayName.toLowerCase();
		if (!displayName || seenNames.has(normalizedDisplayName)) continue;

		const cuePatterns: string[] = [];
		const cueKeys: string[] = [];
		for (const rawCue of [displayName, ...speakerAliases(input)]) {
			if (!rawCue?.trim()) continue;
			for (const variant of nameVariants(rawCue)) {
				const normalizedCue = variant.toLowerCase();
				if (claimedCues.has(normalizedCue)) continue;

				const pattern = cuePatternForName(variant);
				if (!pattern) continue;

				claimedCues.add(normalizedCue);
				cuePatterns.push(pattern);
				cueKeys.push(cueKeyForName(variant));
			}
		}

		if (cuePatterns.length === 0) continue;

		seenNames.add(normalizedDisplayName);
		candidates.push({
			displayName,
			cuePatterns,
			cueKeys,
		});
	}

	return candidates;
}

interface CueRegExps { beforeSpeakerLabel: RegExp; beforeSpeechVerb: RegExp; afterSpeechVerb: RegExp; beforePlainSpeaker: RegExp }

/**
 * Compiled cue expressions by pattern. Formatting used to compile four expressions for every name at every quotation:
 * with a story's whole cast as speakers that was about 35 ms a passage, and opening a long story froze the page for
 * over a second. None of these expressions keeps state between tests (no g or y flag), so one compiled copy serves all.
 */
const cueRegExpCache = new Map<string, CueRegExps>();

function cueRegExps(cuePattern: string): CueRegExps {
	let compiled = cueRegExpCache.get(cuePattern);
	if (!compiled) {
		compiled = {
			beforeSpeakerLabel: new RegExp(`${cuePattern}\\s*(?::|[-\\u2014\\u2013])\\s*$`, 'iu'),
			beforeSpeechVerb: new RegExp(`${cuePattern}.{0,56}\\b(?:${SPEECH_VERB_PATTERN})\\b\\s*[,;:\\u2014\\u2013-]?\\s*$`, 'isu'),
			afterSpeechVerb: new RegExp(
				`^\\s*[,.!?;:\\u2014\\u2013-]*\\s*(?:\\b(?:${SPEECH_VERB_PATTERN})\\b\\s+${cuePattern}|${cuePattern}\\s+\\b(?:${SPEECH_VERB_PATTERN})\\b)`,
				'iu',
			),
			beforePlainSpeaker: new RegExp(`${cuePattern}\\s*[,;:\\u2014\\u2013-]?\\s*$`, 'iu'),
		};
		cueRegExpCache.set(cuePattern, compiled);
	}
	return compiled;
}

function scoreSpeakerCue(beforeQuote: string, afterQuote: string, cuePattern: string): number | null {
	const { beforeSpeakerLabel, beforeSpeechVerb, afterSpeechVerb, beforePlainSpeaker } = cueRegExps(cuePattern);
	if (beforeSpeakerLabel.test(beforeQuote)) return 0;
	if (beforeSpeechVerb.test(beforeQuote)) return 1;
	if (afterSpeechVerb.test(afterQuote)) return 1;
	if (beforePlainSpeaker.test(beforeQuote)) return 3;
	return null;
}

function inferSpeaker(
	paragraph: string,
	quoteStart: number,
	quoteEnd: number,
	candidates: readonly SpeakerCandidate[],
): SpeakerCandidate | null {
	const beforeQuote = paragraph.slice(Math.max(0, quoteStart - 140), quoteStart);
	const afterQuote = paragraph.slice(quoteEnd, Math.min(paragraph.length, quoteEnd + 140));
	// A name absent from both windows cannot be the cue, so most of a large cast is skipped without a regular expression.
	const nearby = `${beforeQuote}\n${afterQuote}`.toLowerCase();
	let best: { candidate: SpeakerCandidate; score: number } | null = null;

	for (const candidate of candidates) {
		for (const [index, cuePattern] of candidate.cuePatterns.entries()) {
			const key = candidate.cueKeys[index];
			if (key && !nearby.includes(key)) continue;
			const score = scoreSpeakerCue(beforeQuote, afterQuote, cuePattern);
			if (score === null) continue;
			if (!best || score < best.score) {
				best = { candidate, score };
			}
		}
	}

	return best?.candidate ?? null;
}

function renderTextWithBreaks(text: string): string {
	return escapeHtml(text).replace(/\n/g, '<br/>');
}

/**
 * Inline *emphasis*: a pair of single asterisks around non-space text on one line. It runs on
 * already-escaped text, one run at a time between dialogue spans, so emphasis never crosses a
 * dialogue span or a paragraph. '**' and an unmatched '*' stay literal.
 */
const EMPHASIS_PATTERN = /(?<!\*)\*(?![\s*])([^*\n]*[^\s*])\*(?!\*)/g;

function renderNarrativeText(text: string): string {
	return escapeHtml(text).replace(EMPHASIS_PATTERN, '<em>$1</em>').replace(/\n/g, '<br/>');
}

/** A whole paragraph wrapped in single asterisks (a letter, a sign, an inner voice) and holding no other '*'. */
function asideText(paragraph: string): string | null {
	if (paragraph.length < 3 || !paragraph.startsWith('*') || !paragraph.endsWith('*')) return null;
	const inner = paragraph.slice(1, -1);
	return inner.includes('*') || !inner.trim() ? null : inner.trim();
}

/** The size the reader reserves for a speaker portrait, in CSS pixels at the default text size (the style scales it in em). */
const SPEAKER_PORTRAIT_SIZE = 56;

export interface FormatNarrativeOptions {
	/**
	 * Asked once per speaker per passage, at that speaker's first attributed line. A string is the portrait's
	 * address, null shows initials, undefined shows nothing (a speaker the reader may not put a face to).
	 */
	speakerPortrait?: (speaker: string) => string | null | undefined;
}

/** One passage's portrait state: the lookup and reusable markup per speaker. */
interface PassagePortraits {
	lookup: (speaker: string) => string | null | undefined;
	markup: Map<string, string>;
}

function speakerInitials(name: string): string {
	return name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(part => [...part][0]?.toUpperCase() ?? '').join('') || '?';
}

/**
 * The portrait that sits before each attributed quote. The initials are always there, under the
 * image, and the box has a fixed size in the reader's style, so a slow or failed image moves nothing.
 * A word joiner follows it so a line never breaks between the face and the opening quotation mark.
 */
function renderSpeakerPortrait(speaker: SpeakerCandidate, portraits: PassagePortraits): string {
	const key = speaker.displayName;
	const cached = portraits.markup.get(key);
	if (cached !== undefined) return cached;
	const html = portraitMarkup(key, portraits.lookup(key));
	portraits.markup.set(key, html);
	return html;
}

function portraitMarkup(displayName: string, src: string | null | undefined): string {
	if (src === undefined) return '';
	const name = escapeHtmlAttribute(displayName);
	const initials = `<span class="speaker-initials" aria-hidden="true">${escapeHtml(speakerInitials(displayName))}</span>`;
	if (!src) return `<span class="speaker-portrait" role="img" aria-label="${name}">${initials}</span>&#8288;`;
	return `<span class="speaker-portrait">${initials}<img src="${escapeHtmlAttribute(src)}" alt="${name}" width="${SPEAKER_PORTRAIT_SIZE}" height="${SPEAKER_PORTRAIT_SIZE}" loading="lazy" decoding="async"/></span>&#8288;`;
}

function renderDialogueSpan(quote: string, speaker: SpeakerCandidate | null, portraits: PassagePortraits | null, marks: { open?: boolean; close?: boolean } = {}): string {
	const speakerAttrs = speaker
		? ` data-speaker="${escapeHtmlAttribute(speaker.displayName)}" title="${escapeHtmlAttribute(speaker.displayName)}"`
		: '';
	const portrait = speaker && portraits && marks.open !== false ? renderSpeakerPortrait(speaker, portraits) : '';
	const open = marks.open === false ? '' : '&ldquo;';
	const close = marks.close === false ? '' : '&rdquo;';

	return `${portrait}<span class="dialogue"${speakerAttrs}>${open}${escapeHtml(quote)}${close}</span>`;
}

const QUOTE_ENTITY = '&quot;';

/** Straight quotes open after a break, including Markdown markers, and never after a digit (12"). */
function straightQuoteOpens(text: string, index: number): boolean {
	if (index === 0) return true;
	const prev = text[index - 1] ?? '';
	if (/\d/.test(prev)) return false;
	return /\s/.test(prev) || /[([{<*_>:;\u2014\u2013-]/.test(prev);
}

function quoteMarkAt(text: string, index: number): { length: number; curlyOpen: boolean; curlyClose: boolean; straight: boolean } | null {
	if (text.startsWith(QUOTE_ENTITY, index)) return { length: QUOTE_ENTITY.length, curlyOpen: false, curlyClose: false, straight: true };
	const ch = text[index];
	if (ch === '\u201c') return { length: 1, curlyOpen: true, curlyClose: false, straight: false };
	if (ch === '\u201d') return { length: 1, curlyOpen: false, curlyClose: true, straight: false };
	if (ch === '"') return { length: 1, curlyOpen: false, curlyClose: false, straight: true };
	return null;
}

type QuoteSpan = { start: number; end: number; open: boolean; close: boolean; inner: string };

/**
 * Finds spoken lines in one paragraph. A speech may start in an earlier paragraph
 * (`startsInside`) or continue past this one. Curly quotes, straight quotes, and a
 * curly line closed by a straight quote all count. Apostrophes and inch marks do not.
 */
function scanParagraphQuotes(paragraph: string, startsInside: boolean): { spans: QuoteSpan[]; endsInside: boolean } {
	const spans: QuoteSpan[] = [];
	let index = 0;
	let openAt = startsInside ? 0 : -1;
	let innerStart = startsInside ? 0 : -1;
	let openedHere = !startsInside;

	while (index < paragraph.length) {
		const mark = quoteMarkAt(paragraph, index);
		if (!mark) {
			index += 1;
			continue;
		}
		if (openAt >= 0) {
			const closes = mark.curlyClose || mark.straight;
			if (closes) {
				spans.push({
					start: openAt,
					end: index + mark.length,
					open: openedHere,
					close: true,
					inner: paragraph.slice(innerStart, index),
				});
				openAt = -1;
				innerStart = -1;
				openedHere = false;
			}
			index += mark.length;
			continue;
		}
		const opens = mark.curlyOpen || (mark.straight && straightQuoteOpens(paragraph, index));
		if (opens) {
			openAt = index;
			innerStart = index + mark.length;
			openedHere = true;
		}
		index += mark.length;
	}

	if (openAt >= 0) {
		spans.push({
			start: openAt,
			end: paragraph.length,
			open: openedHere,
			close: false,
			inner: paragraph.slice(innerStart),
		});
	}
	return { spans, endsInside: openAt >= 0 };
}

const pronounTag = new RegExp(String.raw`^\s*[,;:—–-]*\s*(?:she|he|they)\s+(?:${SPEECH_VERB_PATTERN})\b`, 'iu');
const namedFocusPatterns = new Map<string, RegExp>();

/** Only look back one unquoted beat. Never infer a speaker from a list of people. */
function singleFocus(text: string, speakers: readonly SpeakerCandidate[], leading = false): SpeakerCandidate | null {
	if (!text || /[“”"\n]|&quot;/.test(text) || text.startsWith('{{') || asideText(text)) return null;
	const lower = text.toLowerCase();
	let focus: SpeakerCandidate | null = null;
	for (const speaker of speakers) {
		for (const [i, pattern] of speaker.cuePatterns.entries()) {
			if (!lower.includes(speaker.cueKeys[i])) continue;
			let match = namedFocusPatterns.get(pattern);
			if (!match) {
				match = new RegExp(pattern, 'iu');
				namedFocusPatterns.set(pattern, match);
			}
			const hit = match.exec(text);
			if (!hit) continue;
			if (leading && hit.index !== 0) return null;
			if (focus) return null;
			focus = speaker;
			break;
		}
	}
	return focus;
}

function renderParagraphWithDialogue(
	paragraph: string,
	speakers: readonly SpeakerCandidate[],
	portraits: PassagePortraits | null,
	previous = '',
	startsInside = false,
	carriedSpeaker: SpeakerCandidate | null = null,
): { html: string; endsInside: boolean; speaker: SpeakerCandidate | null } {
	let continuation: SpeakerCandidate | null = carriedSpeaker;
	const { spans, endsInside } = scanParagraphQuotes(paragraph, startsInside);
	let html = '';
	let lastIndex = 0;

	for (const [spanIndex, span] of spans.entries()) {
		const quoteStart = span.start;
		const quoteEnd = span.end;
		const between = paragraph.slice(lastIndex, quoteStart);
		const after = paragraph.slice(quoteEnd);
		const tagged = pronounTag.test(after);
		let speaker = span.open ? inferSpeaker(paragraph, quoteStart, quoteEnd, speakers) : carriedSpeaker;
		if (!speaker && tagged && lastIndex === 0) {
			speaker = singleFocus(between.trim() || previous, speakers);
		}
		// A named action beat or a continuation of the same attributed speech.
		// Never carry across a newline, or over another speaker's tag.
		if (!speaker && !tagged && !between.includes('\n') && !/^\s*\p{Lu}/u.test(after)) {
			if (lastIndex === 0 && /[.!?]\s*$/.test(between)) {
				speaker = singleFocus(between.trim(), speakers, true);
			} else if (continuation && !between.trim()) {
				speaker = continuation;
			} else if (continuation && (pronounTag.test(between) || continuation.cuePatterns.some(pattern => cueRegExps(pattern).afterSpeechVerb.test(between)))) {
				speaker = continuation;
			}
		}
		if (!speaker && !span.open) speaker = carriedSpeaker;
		continuation = speaker;

		html += renderNarrativeText(paragraph.slice(lastIndex, quoteStart));
		html += renderDialogueSpan(span.inner, speaker, portraits, { open: span.open, close: span.close });
		lastIndex = quoteEnd;
		if (spanIndex === spans.length - 1 && !span.close) continuation = speaker;
	}

	html += renderNarrativeText(paragraph.slice(lastIndex));
	return { html, endsInside, speaker: continuation };
}

/** Lucide 'dices', inline because narrative HTML is a string. */
const DICE_ICON = '<svg class="dice-roll-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="12" height="12" x="2" y="10" rx="2" ry="2"/><path d="m17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6"/><path d="M6 18h.01"/><path d="M10 14h.01"/><path d="M15 6h.01"/><path d="M18 9h.01"/></svg>';

/**
 * Render a {{dice:...}} marker as a styled dice roll card.
 * Format: {{dice:notation|natural|total|dc|pass/fail|ability|description[|crit-success/crit-failure]}}
 */
function renderDiceCard(marker: string): string {
	const match = marker.match(
		/\{\{dice:([^|]+)\|(\d+)\|(\d+)\|(\d+)\|(pass|fail)\|([^|]*)\|([^|}]*)(?:\|(crit-success|crit-failure))?\}\}/,
	);
	if (!match) return `<p>${renderTextWithBreaks(marker)}</p>`;

	const [, notation, natural, total, dc, result, ability, description, critical] = match;
	const isPass = result === 'pass';
	const isCrit = !!critical;
	const nat = parseInt(natural);
	const tot = parseInt(total);
	const mod = tot - nat;
	const modStr = mod !== 0 ? ` (${nat}${mod > 0 ? '+' : ''}${mod})` : '';

	const outcomeClass = isCrit
		? (critical === 'crit-success' ? 'dice-crit-success' : 'dice-crit-failure')
		: (isPass ? 'dice-pass' : 'dice-fail');
	const outcomeText = isCrit
		? (critical === 'crit-success' ? 'Critical success' : 'Critical failure')
		: (isPass ? 'Success' : 'Failure');
	const label = ability ? `${escapeHtml(ability)} check` : 'Roll';

	return `<div class="dice-card ${outcomeClass}">
		<div class="dice-card-header">
			${DICE_ICON}
			<span class="dice-card-label">${label}</span>
		</div>
		<div class="dice-card-body">
			<span class="dice-card-total">${escapeHtml(total)}</span>
			<span class="dice-card-detail">${escapeHtml(notation)}${escapeHtml(modStr)} vs DC ${escapeHtml(dc)}</span>
		</div>
		<div class="dice-card-outcome">${outcomeText}</div>
		${description ? `<div class="dice-card-desc">${escapeHtml(description)}</div>` : ''}
	</div>`;
}

const ODDS_OUTCOME_CLASS: Readonly<Record<CheckTier, string>> = Object.freeze({
	success: 'dice-pass', success_cost: 'dice-pass', failure: 'dice-fail', failure_complication: 'dice-crit-failure',
});

/**
 * Render a {{odds:...}} marker (a check weighed by the Decisions model, or its d20 fallback) as a card.
 * Format: {{odds:ability|description|tier|success,cost,failure,complication percentages|source}}
 */
function renderOddsCard(marker: string): string {
	const match = marker.match(ODDS_MARKER_PATTERN);
	if (!match) return `<p>${renderTextWithBreaks(marker)}</p>`;
	const [, ability, description, tier, percentages, source] = match;
	const outcome = tier as CheckTier;
	const values = percentages ? percentages.split(',').map(Number) : [];
	const odds = values.length === CHECK_TIERS.length
		? CHECK_TIERS.map((item, index) => `${escapeHtml(CHECK_TIER_LABELS[item])} ${values[index]}%`).join(' · ')
		: '';
	const detail = odds || (source.startsWith('d20:') ? escapeHtml(source.slice(4)) : '');
	const label = ability ? `${escapeHtml(ability)} check` : 'Check';
	return `<div class="dice-card ${ODDS_OUTCOME_CLASS[outcome]}">
		<div class="dice-card-header">
			${DICE_ICON}
			<span class="dice-card-label">${label}</span>
		</div>
		${detail ? `<div class="dice-card-body"><span class="dice-card-detail">${detail}</span></div>` : ''}
		<div class="dice-card-outcome">${escapeHtml(CHECK_TIER_LABELS[outcome])}</div>
		${description ? `<div class="dice-card-desc">${escapeHtml(description)}</div>` : ''}
	</div>`;
}

/**
 * Format narrative text as bare paragraphs for .prose-mtherios: dialogue spans, *emphasis*,
 * whole-paragraph asides and legacy dice cards. Every text run is escaped before markup is added.
 * With `options.speakerPortrait`, each attributed line is preceded by their
 * portrait or initials; it reuses the attribution already made for data-speaker and adds one cache lookup a quote.
 */
/** Candidates per speaker list: the story view passes the same list for every passage it renders. */
const speakerCandidateCache = new WeakMap<readonly DialogueSpeakerInput[], SpeakerCandidate[]>();

export function formatNarrative(text: string, speakers: readonly DialogueSpeakerInput[] = [], options: FormatNarrativeOptions = {}): string {
	let speakerCandidates = speakerCandidateCache.get(speakers);
	if (!speakerCandidates) {
		speakerCandidates = buildSpeakerCandidates(speakers);
		speakerCandidateCache.set(speakers, speakerCandidates);
	}
	const portraits: PassagePortraits | null = options.speakerPortrait ? { lookup: options.speakerPortrait, markup: new Map() } : null;
	let speechOpen = false;
	let speechSpeaker: SpeakerCandidate | null = null;

	return text
		.split(/\n{2,}/)
		.map((paragraph, index, paragraphs) => {
			const trimmed = paragraph.trim();
			if (!trimmed) return '';

			if (trimmed.startsWith('{{dice:')) {
				speechOpen = false;
				speechSpeaker = null;
				return renderDiceCard(trimmed);
			}
			if (trimmed.startsWith('{{odds:')) {
				speechOpen = false;
				speechSpeaker = null;
				return renderOddsCard(trimmed);
			}

			const aside = asideText(trimmed);
			if (aside !== null) {
				speechOpen = false;
				speechSpeaker = null;
				return `<p class="aside">${renderParagraphWithDialogue(aside, speakerCandidates, portraits).html}</p>`;
			}

			const rendered = renderParagraphWithDialogue(trimmed, speakerCandidates, portraits, paragraphs[index - 1]?.trim(), speechOpen, speechSpeaker);
			speechOpen = rendered.endsInside;
			speechSpeaker = rendered.endsInside ? rendered.speaker : null;
			return `<p>${rendered.html}</p>`;
		})
		.join('');
}