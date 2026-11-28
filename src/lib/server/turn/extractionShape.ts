/**
 * Field-name and option slips a Classifier makes when it writes the turn's state update, corrected in
 * place before validation.
 *
 * Measured on a week of calls (2026-11-24): 158 of 393 first answers failed validation and each cost a
 * second "repair" call, which is given less instruction and sometimes dropped whole sections. Nearly
 * all of the failures were the right content under the wrong name: a timeline event without a title, a
 * story beat written as a sentence, `evidence` for `evidenceSpan`, `status` for an agreement's `action`.
 * Only a slip with one sensible reading is corrected here; anything else still goes to repair.
 */

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The first of `keys` that holds text. */
function firstText(record: Json, keys: readonly string[]): string {
	for (const key of keys) {
		const value = text(record[key]);
		if (value) return value;
	}
	return '';
}

/** A short label cut at a word, for a title the model left out. */
function headline(value: string, max = 90): string {
	const flat = value.replace(/\s+/g, ' ').replace(/^["'“‘]+/, '').trim();
	const sentence = flat.match(/^.{12,}?[.!?](?=\s|$)/)?.[0] ?? flat;
	if (sentence.length <= max) return sentence.replace(/[.,;:]+$/, '');
	const cut = sentence.slice(0, max);
	const at = cut.lastIndexOf(' ');
	return `${(at > 40 ? cut.slice(0, at) : cut).replace(/[.,;:]+$/, '')}…`;
}

/** Cuts a quote to its limit. A prefix of an exact narration quote is still an exact quote. */
function clip(record: Json, key: string, max: number, fixes: string[], label: string): void {
	const value = record[key];
	if (typeof value !== 'string' || value.trim().length <= max) return;
	record[key] = value.trim().slice(0, max).trimEnd();
	fixes.push(`${label}.${key} cut to ${max} characters`);
}

function move(record: Json, to: string, from: readonly string[], fixes: string[], label: string): void {
	if (text(record[to])) return;
	for (const key of from) {
		if (!text(record[key])) continue;
		record[to] = record[key];
		delete record[key];
		fixes.push(`${label}.${key} read as ${to}`);
		return;
	}
}

const STORY_BEAT_TEXT = ['description', 'text', 'beat', 'summary', 'content'] as const;

function fixStoryBeats(update: Json, fixes: string[]): void {
	if (!Array.isArray(update.story_beats)) return;
	update.story_beats = update.story_beats.map((item) => {
		if (typeof item === 'string' && item.trim()) {
			fixes.push('story_beats sentence read as a beat');
			return { title: headline(item), description: item.trim() };
		}
		if (!isRecord(item) || text(item.title)) return item;
		const beat = { ...item };
		move(beat, 'title', ['name', 'headline'], fixes, 'story_beats');
		move(beat, 'description', STORY_BEAT_TEXT.slice(1), fixes, 'story_beats');
		if (!text(beat.title) && text(beat.description)) {
			beat.title = headline(text(beat.description));
			fixes.push('story_beats title taken from its description');
		}
		return beat;
	});
}

const EVENT_STATUS: Record<string, string> = {
	pending: 'scheduled', active: 'scheduled', planned: 'scheduled', upcoming: 'scheduled', open: 'scheduled',
	occurred: 'committed', happened: 'committed', done: 'committed', complete: 'committed', completed: 'committed', resolved: 'committed',
	canceled: 'cancelled',
};
const EVENT_STATUSES = new Set(['proposed', 'scheduled', 'due', 'committed', 'cancelled']);

function fixTimelineEvents(update: Json, fixes: string[]): void {
	// A lone event keyed by its fields (no title) is left as an object by the singleton step.
	if (isRecord(update.timeline_events) && (Array.isArray(update.timeline_events.actor_claims) || text(update.timeline_events.description))) {
		update.timeline_events = [update.timeline_events];
		fixes.push('timeline_events object read as one event');
	}
	if (!Array.isArray(update.timeline_events)) return;
	update.timeline_events = update.timeline_events.map((item) => {
		if (!isRecord(item)) return item;
		const event = { ...item };
		const claims = Array.isArray(event.actor_claims) ? event.actor_claims.filter(isRecord).map(claim => ({ ...claim })) : null;
		if (claims) {
			for (const claim of claims) {
				clip(claim, 'text', 360, fixes, 'timeline_events.actor_claims');
				clip(claim, 'evidence', 1200, fixes, 'timeline_events.actor_claims');
				for (const key of Object.keys(claim)) {
					if (!['text', 'known_by', 'kind', 'evidence'].includes(key)) delete claim[key];
				}
			}
			event.actor_claims = claims;
		}
		if (!text(event.title)) {
			move(event, 'title', ['name', 'headline'], fixes, 'timeline_events');
			move(event, 'description', ['event', 'entry', 'summary', 'text', 'body'], fixes, 'timeline_events');
			const source = text(event.description) || text(claims?.[0]?.text);
			if (!text(event.title) && source) {
				event.title = headline(source);
				fixes.push('timeline_events title taken from its content');
				// An event that only records what someone learned has happened; "scheduled" is for the future.
				if (event.status == null && claims?.length && event.delay_turns == null && event.due_turn == null && !text(event.world_time))
					event.status = 'committed';
			}
		}
		if (!text(event.world_time)) move(event, 'world_time', ['due', 'due_sim_date', 'due_date', 'when'], fixes, 'timeline_events');
		if (typeof event.status === 'string' && !EVENT_STATUSES.has(event.status)) {
			const mapped = EVENT_STATUS[event.status.trim().toLowerCase()];
			if (mapped) event.status = mapped;
			else delete event.status;
			fixes.push('timeline_events.status corrected');
		}
		return event;
	});
}

const AGREEMENT_ACTIONS = new Set(['create', 'update', 'break', 'fulfill', 'expire', 'annul', 'supersede']);
const AGREEMENT_STATUS_ACTION: Record<string, string> = {
	fulfilled: 'fulfill', fulfill: 'fulfill', completed: 'fulfill', kept: 'fulfill',
	broken: 'break', breached: 'break', violated: 'break',
	expired: 'expire', lapsed: 'expire', annulled: 'annul', void: 'annul', voided: 'annul', superseded: 'supersede', replaced: 'supersede',
	created: 'create', new: 'create', proposed: 'create', updated: 'update', amended: 'update',
};
const AGREEMENT_CATEGORIES = ['treaty', 'pact', 'alliance', 'oath', 'debt', 'promise', 'marriage', 'bond', 'contract', 'vassalage', 'bargain-with-entity'] as const;
const AGREEMENT_CATEGORY_WORDS: ReadonlyArray<[RegExp, string]> = [
	[/betroth|wedding|marri/, 'marriage'], [/commerc|trade|purchase|sale|hire|payment|lease/, 'contract'],
	[/fealty|vassal|homage/, 'vassalage'], [/loan|owed|owes/, 'debt'], [/vow|sworn|swear/, 'oath'], [/truce|peace/, 'treaty'],
];
const SECRECY: Record<string, string> = { private: 'secret', confidential: 'secret', hidden: 'secret', open: 'public', 'player_known': 'known' };

function fixAgreements(update: Json, fixes: string[]): void {
	// The singleton step keys a lone agreement on `action`; one written without it is still an object.
	if (isRecord(update.agreements) && (text(update.agreements.terms) || Array.isArray(update.agreements.parties))) update.agreements = [update.agreements];
	if (!Array.isArray(update.agreements)) return;
	update.agreements = update.agreements.map((item) => {
		if (!isRecord(item)) return item;
		const agreement = { ...item };
		const action = text(agreement.action).toLowerCase();
		if (!AGREEMENT_ACTIONS.has(action)) {
			const status = text(agreement.status).toLowerCase();
			// A known id means the agreement already exists; a new one has no id yet.
			agreement.action = AGREEMENT_STATUS_ACTION[action] ?? AGREEMENT_STATUS_ACTION[status] ?? (text(agreement.id) ? 'update' : 'create');
			fixes.push(`agreements.action set to ${agreement.action}`);
		} else if (agreement.action !== action) agreement.action = action;
		if (typeof agreement.category === 'string' && !(AGREEMENT_CATEGORIES as readonly string[]).includes(agreement.category)) {
			const category = agreement.category.toLowerCase();
			const mapped = AGREEMENT_CATEGORIES.find(name => category.includes(name)) ?? AGREEMENT_CATEGORY_WORDS.find(([pattern]) => pattern.test(category))?.[1];
			if (mapped) agreement.category = mapped;
			else delete agreement.category;
			fixes.push('agreements.category corrected');
		}
		if (typeof agreement.secrecy === 'string' && !['public', 'known', 'secret'].includes(agreement.secrecy)) {
			const mapped = SECRECY[agreement.secrecy.trim().toLowerCase()];
			if (mapped) agreement.secrecy = mapped;
			else delete agreement.secrecy;
			fixes.push('agreements.secrecy corrected');
		}
		return agreement;
	});
}

const TIME_UNITS = ['years', 'months', 'weeks', 'days', 'hours', 'minutes'] as const;

function fixTimeDelta(update: Json, fixes: string[]): void {
	if (typeof update.time_delta === 'number' && Number.isFinite(update.time_delta) && update.time_delta > 0) {
		update.time_delta = `${update.time_delta} minutes`;
		fixes.push('time_delta number read as minutes');
		return;
	}
	if (!isRecord(update.time_delta)) return;
	const parts = TIME_UNITS.flatMap((unit) => {
		const amount = update.time_delta && (update.time_delta as Json)[unit];
		return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? [`${amount} ${amount === 1 ? unit.slice(0, -1) : unit}`] : [];
	});
	if (parts.length) update.time_delta = parts.join(' ');
	else delete update.time_delta;
	fixes.push('time_delta object read as a duration');
}

const MEMORY_KEYS = ['did', 'saw', 'knew', 'knows'] as const;
const CHARACTER_STATUSES = new Set(['active', 'departed', 'deceased', 'inactive']);
const CHARACTER_STRING_LIST_KEYS = ['developments', 'goals', 'aliases', 'traits', 'pressures', 'faction_tags'] as const;

function fixCharacters(update: Json, fixes: string[]): void {
	if (!Array.isArray(update.characters)) return;
	for (const character of update.characters) {
		if (!isRecord(character)) continue;
		for (const field of CHARACTER_STRING_LIST_KEYS) {
			const value = character[field];
			if (value === null) {
				delete character[field];
				continue;
			}
			if (typeof value === 'string') {
				const trimmed = value.trim();
				if (trimmed) {
					character[field] = [trimmed];
					fixes.push(`characters.${field} string read as a list`);
				} else {
					delete character[field];
				}
			} else if (Array.isArray(value)) {
				const cleaned = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim());
				if (cleaned.length !== value.length) {
					character[field] = cleaned;
					fixes.push(`characters.${field} non-text items removed`);
				}
			}
		}
		if (typeof character.present === 'string') {
			const lowered = character.present.trim().toLowerCase();
			if (lowered === 'true' || lowered === 'false') {
				character.present = lowered === 'true';
				fixes.push('characters.present string read as boolean');
			}
		}
		if (Array.isArray(character.eventMemory)) {
			const memory: Record<string, string[]> = {};
			for (const entry of character.eventMemory) {
				if (typeof entry === 'string' && entry.trim()) (memory.did ??= []).push(entry.trim());
				if (!isRecord(entry)) continue;
				const kind = text(entry.kind).toLowerCase();
				let placed = false;
				for (const key of MEMORY_KEYS) {
					if (!text(entry[key])) continue;
					(memory[key] ??= []).push(text(entry[key]));
					placed = true;
				}
				const loose = firstText(entry, ['text', 'memory', 'event', 'description']);
				if (!placed && loose) (memory[(MEMORY_KEYS as readonly string[]).includes(kind) ? kind : 'did'] ??= []).push(loose);
			}
			character.eventMemory = memory;
			fixes.push('characters.eventMemory list read as did/saw/knew/knows');
		}
		if (typeof character.status === 'string' && !CHARACTER_STATUSES.has(character.status)) {
			// "missing", "captured", "asleep": the person is still in the story, so the status stays as it was.
			delete character.status;
			fixes.push('characters.status left unchanged');
		}
		if (typeof character.affinity_delta === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(character.affinity_delta.trim())) {
			character.affinity_delta = Number(character.affinity_delta.trim());
			fixes.push('characters.affinity_delta string read as number');
		}
		if (typeof character.affinity_delta === 'number' && Number.isFinite(character.affinity_delta)) {
			const clamped = Math.max(-20, Math.min(20, Math.round(character.affinity_delta)));
			if (clamped !== character.affinity_delta) {
				character.affinity_delta = clamped;
				fixes.push('characters.affinity_delta rounded to integer range');
			}
		}
		// A blank reason reads as no reason. The change itself is kept: the answer then fails validation and the
		// Decisions model picks the narration sentence that shows it, or drops it (classifierDecisions.ts).
		// Dropping it here skipped that step for every such answer from 2026-11-24 to 2026-11-27.
		if (character.affinity_reason !== undefined && text(character.affinity_reason).length < 3) {
			delete character.affinity_reason;
			fixes.push('characters.affinity_reason blank read as missing');
		}
	}
}

const FEEDBACK_OUTCOMES = new Set(['realized', 'signal', 'deferred', 'uncertain']);
const FEEDBACK_OUTCOME_KEYS = ['outcome', 'status', 'result', 'verdict'] as const;
const FEEDBACK_EVIDENCE_KEYS = ['evidenceSpan', 'evidence', 'supporting_evidence', 'supportingEvidence', 'citation', 'quote',
	'supporting_quote', 'supportingQuote', 'supportingSpan', 'supporting_span', 'realizedEvidence', 'span', 'evidence_span'] as const;

function fixDueEventFeedback(root: Json, fixes: string[]): void {
	if (root.dueEventFeedback === null) {
		root.dueEventFeedback = [];
		return;
	}
	if (!Array.isArray(root.dueEventFeedback)) return;
	root.dueEventFeedback = root.dueEventFeedback.map((item) => {
		if (!isRecord(item)) return item;
		const outcome = FEEDBACK_OUTCOME_KEYS.map(key => text(item[key]).toLowerCase()).find(value => FEEDBACK_OUTCOMES.has(value));
		const id = text(item.id) || text(item.eventId) || text(item.event_id);
		if (!outcome || !id) return item;
		const evidenceSpan = firstText(item, FEEDBACK_EVIDENCE_KEYS).slice(0, 500).trimEnd();
		// "realized" and "signal" must quote the narration: without a quote the answer stays invalid and is asked again.
		const fixed: Json = evidenceSpan || outcome === 'deferred' || outcome === 'uncertain' ? { id, outcome, evidenceSpan } : { id, outcome };
		if (Object.keys(item).some(key => !(key in fixed))) fixes.push('dueEventFeedback fields renamed');
		return fixed;
	});
}

function fixCampaignState(update: Json, fixes: string[]): void {
	if (!Array.isArray(update.campaign_state)) return;
	// A fact needs its key to be found again; without one it cannot be stored.
	const kept = update.campaign_state.filter(item => !isRecord(item) || text(item.key));
	if (kept.length === update.campaign_state.length) return;
	fixes.push('campaign_state entries without a key dropped');
	update.campaign_state = kept;
}

/**
 * Corrects the known slips in a parsed Classifier answer, in place, and returns one line per correction.
 * `raw` is the answer after its collections were made arrays: either `{update, dueEventFeedback}` or a bare update.
 */
export function repairExtractionAliases(raw: unknown): string[] {
	if (!isRecord(raw)) return [];
	const fixes: string[] = [];
	const wrapped = Object.prototype.hasOwnProperty.call(raw, 'update');
	// Collections written beside "update" instead of inside it.
	if (wrapped && isRecord(raw.update)) {
		for (const key of Object.keys(raw)) {
			if (key === 'update' || key === 'dueEventFeedback' || raw.update[key] !== undefined) continue;
			if (!UPDATE_KEYS.has(key)) continue;
			raw.update[key] = raw[key];
			delete raw[key];
			fixes.push(`${key} moved into update`);
		}
	}
	const update = wrapped ? raw.update : raw;
	if (isRecord(update)) {
		fixStoryBeats(update, fixes);
		fixTimelineEvents(update, fixes);
		fixAgreements(update, fixes);
		fixTimeDelta(update, fixes);
		fixCharacters(update, fixes);
		fixCampaignState(update, fixes);
	}
	fixDueEventFeedback(raw, fixes);
	return [...new Set(fixes)];
}

const UPDATE_KEYS = new Set(['characters', 'locations', 'items', 'effects', 'conversations', 'relationships', 'story_beats',
	'timeline_events', 'agreements', 'lorebook_entries', 'campaign_state', 'threads', 'faction_standing', 'meter_changes', 'time_delta', 'mood']);

/**
 * The shapes a Classifier most often guesses wrong, stated once in its prompt. Providers that are not sent
 * the JSON schema (json_object mode) otherwise see field names only where an instruction happens to mention them.
 */
export const EXTRACTION_SHAPE_INSTRUCTION = [
	'Exact shapes; use only these field names and options:',
	'story_beats: [{"title","description","significance":"minor"|"moderate"|"major"|"critical"}], never a bare sentence.',
	'timeline_events: [{"title" (required),"description","type","status":"proposed"|"scheduled"|"due"|"committed"|"cancelled","world_time","actor_claims":[]}]. actor_claims sits inside an event with its own title.',
	'agreements: [{"action" (required):"create"|"update"|"break"|"fulfill"|"expire"|"annul"|"supersede","id" when changing a listed one,"parties":[],"category":"treaty"|"pact"|"alliance"|"oath"|"debt"|"promise"|"marriage"|"bond"|"contract"|"vassalage"|"bargain-with-entity","terms","secrecy":"public"|"known"|"secret"}]. No "status" field.',
	'characters[].eventMemory: {"did":[],"saw":[],"knew":[],"knows":[]}. time_delta: one string such as "20 minutes".',
	'dueEventFeedback: [{"id","outcome":"realized"|"signal"|"deferred"|"uncertain","evidenceSpan": exact narration quote, "" when deferred or uncertain}].',
].join('\n');
