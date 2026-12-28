/** A quote is evidence only in its source sentence. A clipped lead-in, question mark
 * or second occurrence can change what the quoted words establish. */
export function sourceSentence(prose: string, quote: string | null | undefined): string | null {
	if (!quote?.trim()) return null;
	const at = prose.indexOf(quote);
	if (at < 0 || prose.indexOf(quote, at + 1) >= 0) return null;
	const left = prose.slice(0, at).split(boundary).at(-1) ?? '';
	const right = prose.slice(at + quote.length);
	const whole = left + quote + right;
	const sentence = whole.split(boundary, 1)[0];
	return sentence.includes(quote) ? sentence.trim() : null;
}

const boundary = /\n+|(?<=[.!?]["”’)]?)\s+/;
export function sourceSentences(prose: string) {
	return prose.split(boundary).map(sentence => sentence.trim()).filter(Boolean);
}

// Fields with no evidence key on the wire can still be verified against a
// unique matching sentence. An explicitly supplied quote may never fall back.
export function supportingSentence(prose: string, quote: string | null | undefined, matches: (sentence: string) => boolean) {
	if (quote != null) return sourceSentence(prose, quote) && matches(quote) ? quote : null;
	const found = sourceSentences(prose).filter(matches);
	return found.length === 1 ? found[0] : null;
}
const uncertain = /\?|\b(?:whether|suppose|wonder(?:s|ed)?|suspect(?:s|ed)?|hypothetically|perhaps|maybe|allegedly|apparently|unconfirmed|if|unless|might|would|could|mightn['’]t|rumou?red|pretend(?:s|ed)?|den(?:y|ies|ied)|imagin(?:e|es|ed))\b/i;
const negative = /\b(?:did not|does not|do not|is not|are not|was not|were not|not yet|never|nobody|no one|cannot|refus(?:e|es|ed)|fail(?:s|ed)? to|tries to|tried to)\b|n['’]t\b/i;
const prospective = /\b(?:plans? to|intends? to|will|shall|tomorrow|offers? to|attempts? to|hopes? to|promise[sd]? to|vow(?:s|ed)? to|agree[sd]? to|about to|going to)\b/i;
const reported = /["“”]|\b(?:ask(?:s|ed)?|says?|said|tells?|told|whispers?|whispered|reports?|reported|claims?|claimed|alleges?|alleged|rumou?rs?|recalls?|recalled|remembers?|remembered|dreams?|dreamt)\b/i;

export function assertedSentence(prose: string, quote: string | null | undefined): string | null {
	const sentence = sourceSentence(prose, quote);
	return sentence && !uncertain.test(sentence) && !reported.test(sentence.slice(0, sentence.indexOf(quote!))) ? sentence : null;
}

export function directEvidence(prose: string, quote: string | null | undefined): string | null {
	const sentence = assertedSentence(prose, quote);
	return sentence && !reported.test(sentence) ? sentence : null;
}

export function completedAction(prose: string, quote: string | null | undefined): string | null {
	const sentence = directEvidence(prose, quote);
	return sentence && !negative.test(sentence) && !prospective.test(sentence) ? sentence : null;
}

export function proposition(text: string): string {
	return text.normalize('NFC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '');
}

export function identityKey(name: string): string {
	return name.normalize('NFC').toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
}

export function named(text: string, name: string): boolean {
	const key = identityKey(name);
	return Boolean(key) && (' ' + identityKey(text) + ' ').includes(' ' + key + ' ');
}

type Perception = 'learned' | 'shared' | 'witnessed' | 'did' | 'knew';
const receives = /\b(hear|hears|heard|overhear|overhears|overheard|learn|learns|learned|learnt|read|reads|knows?|knew|sees?|saw|witness(?:es|ed)?|watch(?:es|ed)?|notic(?:e|es|ed)|(?:is|are|was|were) (?:told|informed|shown))\b/i;
const observes = /^(?:sees?|saw|witness(?:es|ed)?|watch(?:es|ed)?|notic(?:e|es|ed))$/i;
const sends = /\b(?:tells?|told|informs?|informed|shows?|showed|(?:says?|said|speaks?|spoke|whispers?|whispered|announces?|announced|reveals?|revealed|writes?|wrote|declares?|declared|admits?|admitted|reports?|reported) to|(?:shares?|shared) with)\s+/i;
const participates = /\b(?:agree[sd]?|swear[s]?|swore|sign(?:s|ed)?|join(?:s|ed)?|pledge[sd]?|accept(?:s|ed)?|confirm(?:s|ed)?|vow(?:s|ed)?|promise[sd]?|ratif(?:y|ies|ied)|renounce[sd]?|breaks?|broke|return(?:s|ed)?|release[sd]?|revoke[sd]?)\b/i;
const binding = /\b(?:agree[sd]?|swears?|swore|sworn|sign(?:s|ed)?|pledge[sd]?|accept(?:s|ed)?|confirm(?:s|ed)?|vow(?:s|ed)?|promise[sd]?|ratif(?:y|ies|ied)|amend(?:s|ed)?|renew(?:s|ed)?|commit(?:s|ted)?|binds?|bound|seal(?:s|ed)?|marr(?:y|ies|ied)|weds?|consent(?:s|ed)?|owes?|incurs?|incurred)\b/i;
const conditional = /\b(?:if|unless)\b/i;

/** A promise may be binding while its performance remains conditional. Never
 * clip the condition, or treat an offer to make the promise as acceptance. */
export function bindingAgreement(prose: string, change: { action: string; terms?: string | null; evidence?: string }) {
	const quote = change.evidence ?? change.terms;
	const sentence = sourceSentence(prose, quote);
	if (!sentence || !quote || sentence.includes('?')) return false;
	if (change.action !== 'create' && change.action !== 'update') return Boolean(completedAction(prose, quote));
	const verb = binding.exec(quote);
	if (!verb) return false;
	const before = sentence.slice(0, sentence.indexOf(quote) + verb.index);
	if (uncertain.test(before) || negative.test(before) || prospective.test(before) || reported.test(before)) return false;
	const condition = conditional.exec(sentence);
	return !condition || proposition(change.terms ?? '').includes(proposition(sentence.slice(condition.index)));
}

function inAudience(list: string, holder: string, identify: (name: string) => string | undefined) {
	const recipients = list.trim().replace(/^(?:both|first)\s+/i, '').split(/\s*,\s*(?:and\s+)?|\s+and\s+/i);
	return recipients.some(name => identify(name) === holder);
}

/** Signing or witnessing a change can establish receipt. Being named as a
 * counterparty, which may be absent or unaware of a breach, cannot by itself. */
export function partyReceipt(evidence: string, holder: string, identify: (name: string) => string | undefined) {
	if (negative.test(evidence) || evidence.includes('?') || uncertain.test(evidence.split(conditional, 1)[0])) return false;
	const verb = [receives.exec(evidence), participates.exec(evidence)].filter(value => value !== null)
		.sort((left, right) => left.index - right.index)[0];
	return !!verb && inAudience(evidence.slice(0, verb.index), holder, identify);
}

/** Require a grammatical recipient or direct witness, not a name elsewhere in a
 * paragraph. Resolve every member of a coordinated list independently. Unknown
 * syntax is left for review rather than granting knowledge by proximity. */
export function hasReceipt(input: {
	prose: string; evidence: string; text: string; holder: string; kind: Perception;
	identify: (name: string) => string | undefined;
}): boolean {
	const { prose, evidence, text, holder, kind, identify } = input;
	const sentence = sourceSentence(prose, evidence);
	if (!sentence || reported.test(sentence.slice(0, sentence.indexOf(evidence))) || !text.trim() || !evidence.includes(text)) return false;
	const at = evidence.indexOf(text);
	if (evidence.indexOf(text, at + 1) >= 0) return false;
	const prefix = evidence.slice(0, at);
	const start = sentence.indexOf(evidence) + at;
	const before = sentence.slice(0, start);
	// Direct quotation followed by an explicit attribution. Require the closing
	// quote immediately after the claim so a clipped qualification cannot pass.
	if (kind !== 'witnessed' && kind !== 'did' && kind !== 'knew' && !sentence.includes('?')
		&& /^["“]$/.test(before.trim())) {
		const rest = evidence.slice(at + text.length).match(/^[,.!]?[”"]\s+(.+?)\.?$/);
		const sent = rest && sends.exec(rest[1]);
		if (!sent || !rest || !identify(rest[1].slice(0, sent.index).trim())) return false;
		return inAudience(rest[1].slice(sent.index + sent[0].length), holder, identify);
	}
	// A hedge or correction *inside* what was reported survives verbatim. A
	// condition, negation or question outside it makes the clipped span unsafe.
	if (sentence.includes('?') || negative.test(before) || uncertain.test(before) || prospective.test(before)
		|| /[\p{L}\p{N}]/u.test(sentence.slice(start + text.length))) return false;
	// Do not promote an embedded clause of a witnessed reaction into the
	// information that provoked it. Require the actual words after the verb.
	const whole = proposition(evidence) === proposition(text);
	const clause = whole ? evidence : prefix;
	const clean = (s: string) => s.trim().replace(/[,:"“”‘’\s]+$/u, '').replace(/(?:^|\s+)(?:that|about|of)$/i, '').trim();
	const received = receives.exec(clause);
	const recipient = received && inAudience(clause.slice(0, received.index), holder, identify);
	if (kind === 'did') {
		if (recipient || negative.test(sentence) || uncertain.test(sentence) || prospective.test(sentence)) return false;
		const subject = whole ? evidence : prefix;
		return subject.trim().split(/\s+/).some((_, i, words) =>
			i < 10 && (whole ? i + 1 < words.length : i + 1 === words.length) && identify(words.slice(0, i + 1).join(' ')) === holder);
	}
	if (received && recipient) {
		if (observes.test(received[0]) && kind !== 'witnessed') return false;
		const after = clean(clause.slice(received.index + received[0].length));
		if (whole && (/\b(?:nothing|unaware|while|whereas|secretly|without knowing|unbeknownst|out of earshot)\b/i.test(after)
			|| sends.test(after) || (observes.test(received[0]) && receives.test(after)))) return false;
		if (!whole && after && !/^(?:[\p{L}’'-]+ ){1,5}(?:say|says|said|declare|read|report|admit)$/iu.test(after)) return false;
		return true;
	}
	const sent = sends.exec(clause);
	if (!sent || kind === 'witnessed' || whole || negative.test(clause) || reported.test(clause.slice(0, sent.index))) return false;
	return inAudience(clean(clause.slice(sent.index + sent[0].length)), holder, identify);
}

/** A reference, outfit or remembered injury is not an inventory or condition
 * transition. The gameplay writer still resolves the target and records refusals. */
export function sceneEffectRefusal(prose: string, effect: Record<string, unknown>, quote: string): string | null {
	const sentence = completedAction(prose, quote);
	if (!sentence) return 'No unambiguous, exact statement of the consequence in the finalized narration.';
	if (effect.op === 'item_acquire') {
		const verb = /\b(?:takes?|took|taken|accepts?|accepted|receives?|received|gets?|got|obtains?|obtained|gains?|gained|buys?|bought|picks? up|picked up|acquires?|acquired|pockets?|pocketed|collects?|collected|is given|was given|gives?|gave|hands?|handed|passes?|passed|wins?|won)\b/i.exec(quote);
		const object = verb && quote.slice(verb.index + verb[0].length).split(/[,;]|\b(?:and|but|while|then|as)\b/i, 1)[0];
		if (!object || !named(object, String(effect.item ?? ''))) return 'The quote does not show acquisition of this item.';
	}
	if (effect.op === 'item_transfer' && (!named(quote, String(effect.item ?? ''))
		|| !/\b(?:gives?|gave|hands?|handed|passes?|passed|returns?|returned|transfers?|transferred|sends?|sent|trades?|traded|tosses|tossed|offers? up|receives?|received|takes?|took|steals?|stole)\b/i.test(quote)))
		return 'The quote does not show a change of possession.';
	if (effect.op === 'condition_add' && /\b(?:sees?|saw|notic(?:e|es|ed)|observes?|observed|old wound|still injured)\b/i.test(quote))
		return 'An observation alone does not establish a new condition.';
	if (effect.op === 'condition_remove' && !/\b(?:heal(?:s|ed)?|cur(?:e|es|ed)|restor(?:e|es|ed)|recover(?:s|ed)?|mend(?:s|ed)?|end(?:s|ed)?|clear(?:s|ed)?|lift(?:s|ed)?|remov(?:e|es|ed)|gone|no longer|wears? off|wore off|subsides?|subsided|fades?|faded|poison leaves)\b/i.test(quote))
		return 'The quote does not show the condition ending.';
	return null;
}
