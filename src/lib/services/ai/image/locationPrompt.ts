export type LocationPictureLore = {
	title?: string | null;
	statement: string;
	category?: string | null;
	/** Canonical visibility when the caller has it. Anything other than public or player_known is left out. */
	visibility?: string | null;
	secret?: boolean;
	/** True when the detail belongs to a containing place rather than this one. */
	inherited?: boolean;
};
export type LocationPictureSubject = {
	name: string;
	kind?: string | null;
	description?: string | null;
	/** Containing places, outermost first. */
	containedIn?: string[];
	lore?: LocationPictureLore[];
};

const OPEN_VISIBILITIES = new Set(['public', 'player_known']);
/** What a place looks like first; rules about who may enter or who governs rarely show in a picture. */
const CATEGORY_ORDER = ['geography', 'identity', 'religion', 'custom', 'history', 'economy', 'access', 'governance', 'law'];
const MAX_DESCRIPTION = 900;
const MAX_STATEMENT = 240;
const MAX_OWN = 6;
const MAX_INHERITED = 4;
// Leave room for the journal style within Dreamina's editable 1800-character field.
const MAX_PROMPT = 1700;

/** The part of authored text that is not a GM note: everything before the first [gm-only], [hidden] or [secret] marker. */
function openText(value: string | null | undefined): string {
	return (value ?? '').replace(/\\n/g, '\n').split(/\[(?:gm[- ]?only|hidden|secret)[^\]]*\]/i)[0].replace(/\s+/g, ' ').trim();
}

/** Whole sentences up to the limit; a single over-long sentence is cut at a word. */
function bounded(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const head = text.slice(0, limit);
	const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
	if (sentence > limit * 0.4) return head.slice(0, sentence + 1);
	const word = head.lastIndexOf(' ');
	return `${head.slice(0, word > 0 ? word : limit).replace(/[,;:\s]+$/, '')}.`;
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}

function rank(lore: LocationPictureLore): number {
	const index = CATEGORY_ORDER.indexOf(lore.category ?? '');
	return index === -1 ? CATEGORY_ORDER.length : index;
}

/**
 * The image request for one place, built only from that place's own record: its name, kind, containing
 * places, description and lore. Secret and GM-only lore never reaches the image service, whatever the caller passes.
 */
export function buildLocationPicturePrompt(location: LocationPictureSubject): string {
	const kind = location.kind && location.kind !== 'other' ? location.kind : '';
	const parents = (location.containedIn ?? []).map(name => name.trim()).filter(Boolean);
	const subject = `Create an illustration of ${location.name.trim()}${kind ? `, a ${kind}` : ''}${parents.length ? ` in ${[...parents].reverse().join(', ')}` : ''}.`;
	const description = bounded(openText(location.description), MAX_DESCRIPTION);
	const open = (location.lore ?? [])
		.filter(lore => lore.secret !== true && (lore.visibility == null || OPEN_VISIBILITIES.has(lore.visibility)))
		.map(lore => ({ lore, text: bounded(openText(lore.statement), MAX_STATEMENT) }))
		.filter(item => item.text)
		.sort((a, b) => rank(a.lore) - rank(b.lore));
	const own = open.filter(item => !item.lore.inherited).slice(0, MAX_OWN).map(item => item.text);
	const inherited = open.filter(item => item.lore.inherited).slice(0, MAX_INHERITED).map(item => item.text);
	const closing = 'A wide landscape view that establishes the place itself, its architecture, terrain and light. No people in the foreground. No text, captions, borders or map symbols.';
	const parts = [subject];
	const seen = new Set<string>();
	// The place itself comes first; what it inherits is dropped first when the request would run long.
	for (const detail of [description, ...own, ...inherited]) {
		const text = detail ? sentence(detail) : '';
		if (!text || seen.has(text.toLowerCase())) continue;
		if ([...parts, text, closing].join(' ').length > MAX_PROMPT) continue;
		seen.add(text.toLowerCase());
		parts.push(text);
	}
	return [...parts, closing].join(' ');
}
