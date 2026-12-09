import { isNarrativeControlInput } from '$lib/services/ai/context/controlInput';
import { slashTurnText } from './slashCommands';

export type ActionType = 'do' | 'say' | 'think' | 'story' | 'pov' | 'free';

export interface ActionDraft {
	text: string;
	actionType: ActionType;
}

const ACTION_TYPES = new Set<ActionType>(['do', 'say', 'think', 'story', 'pov', 'free']);

export function turnActionTypeForInput(rawInput: string, selectedActionType: ActionType): ActionType | 'ooc' {
	if (isNarrativeControlInput(rawInput)) return 'ooc';
	// /continue and /improvise always go out as Story direction (no check, floor or actor decision).
	return slashTurnText(rawInput) !== null ? 'story' : selectedActionType;
}

/** The composer status line: shown only while a turn is in progress. Completed runs have no line; failed and stopped runs show as notices. */
export type TurnStatusKind = 'restoring' | 'starting' | 'running' | 'awaiting_input' | 'committing';

export function turnStatusKind(input: { restoring: boolean; starting: boolean; runStatus: string | null | undefined }): TurnStatusKind | null {
	if (input.restoring) return 'restoring';
	if (input.runStatus === 'running' || input.runStatus === 'awaiting_input' || input.runStatus === 'committing') return input.runStatus;
	return input.starting ? 'starting' : null;
}

/** One persisted run activity event as a short line for the status line and Run activity. */
export function agentActivityLabel(event: { event_type: string; data: Record<string, unknown> }): string {
	const tool = typeof event.data.tool === 'string' ? event.data.tool : 'tool';
	if (event.event_type === 'tool.reserved') return `Running ${tool}`;
	if (event.event_type === 'tool.completed') return `Finished ${tool}`;
	if (event.event_type === 'provider.requested') return `Model request ${event.data.index ?? ''} · ${event.data.model ?? 'configured model'}`;
	if (event.event_type === 'context.compacted') return `Context compacted · ${event.data.omittedCount ?? (Array.isArray(event.data.omitted) ? event.data.omitted.length : 0)} older results omitted`;
	if (event.event_type === 'runtime.checkpoint') return `Saved ${event.data.stage ?? 'agent'} progress`;
	if (event.event_type === 'runtime.handoff') return 'Investigation finished · reserved budget for narration';
	return event.event_type.replaceAll('.', ' ');
}

export type ComposerNoticeTone = 'danger' | 'warning' | 'info';

const NOTICE_TONE_ORDER: Record<ComposerNoticeTone, number> = { danger: 0, warning: 1, info: 2 };

/**
 * The composer's one notice stack: danger, then warning, then info, keeping the given order
 * within a tone. At most `limit` show until the reader asks for the rest.
 */
export function stackComposerNotices<Notice extends { tone: ComposerNoticeTone }>(notices: readonly Notice[], limit = 2, expanded = false): { visible: Notice[]; hidden: number } {
	const ordered = notices
		.map((notice, index) => ({ notice, index }))
		.sort((a, b) => NOTICE_TONE_ORDER[a.notice.tone] - NOTICE_TONE_ORDER[b.notice.tone] || a.index - b.index)
		.map(item => item.notice);
	const visible = expanded ? ordered : ordered.slice(0, Math.max(0, limit));
	return { visible, hidden: ordered.length - visible.length };
}

export function encodeActionDraft(draft: ActionDraft): string {
	return JSON.stringify(draft);
}

export function decodeActionDraft(value: string | null | undefined): ActionDraft {
	if (!value) return { text: '', actionType: 'do' };
	try {
		const parsed = JSON.parse(value) as Partial<ActionDraft>;
		if (parsed && typeof parsed.text === 'string' && ACTION_TYPES.has(parsed.actionType as ActionType)) {
			return { text: parsed.text, actionType: parsed.actionType as ActionType };
		}
	} catch {
		// Legacy drafts were stored as plain text.
	}
	return { text: value, actionType: 'do' };
}

/**
 * Where a draft goes after its send failed. The composer gets it back only while it
 * still shows the submitting story and nothing new was typed; after a story switch
 * the draft returns to that story's saved slot unless a newer draft is already there.
 */
export function failedDraftRestoreTarget(input: {
	submittedStoryId: string;
	submittedRevision: number;
	currentStoryId: string;
	currentRevision: number;
	storedDraftForSubmittedStory: string | null | undefined;
}): 'composer' | 'storage' | 'none' {
	if (input.currentStoryId === input.submittedStoryId) {
		return input.currentRevision === input.submittedRevision ? 'composer' : 'none';
	}
	return decodeActionDraft(input.storedDraftForSubmittedStory).text ? 'none' : 'storage';
}

type ServerRunSnapshot = { clientTurnId: string; status: string };

export type ServerTurnStart<Run extends ServerRunSnapshot> =
	| { kind: 'run'; run: Run; restoreDraft: boolean; storyChanged: boolean }
	| { kind: 'failed'; error: unknown; storyChanged: boolean; /** The move was sent and the server could not be asked whether it arrived. */ unconfirmed: boolean };

/**
 * Starts one server turn and decides what the composer should do with the result.
 * A request that fails after the server accepted it is recovered by its client turn
 * ID instead of being sent again. `storyChanged` tells the caller not to show the run
 * in a composer that now belongs to another story.
 */
export async function startServerTurn<Run extends ServerRunSnapshot>(input: {
	serverStoryId: string;
	clientTurnId: string;
	stillSelected: () => boolean;
	prepare: () => Promise<{ serverStoryId: string; serverVersion: number }>;
	start: (request: { storyId: string; localVersion: number; clientTurnId: string }) => Promise<Run>;
	current: (serverStoryId: string) => Promise<Run | null>;
}): Promise<ServerTurnStart<Run>> {
	let sent = false;
	try {
		const prepared = await input.prepare();
		sent = true;
		const run = await input.start({ storyId: prepared.serverStoryId, localVersion: prepared.serverVersion, clientTurnId: input.clientTurnId });
		return { kind: 'run', run, restoreDraft: run.status === 'failed' || run.status === 'cancelled', storyChanged: !input.stillSelected() };
	} catch (error) {
		let asked = true;
		const recovered = await input.current(input.serverStoryId).catch(() => { asked = false; return null; });
		if (recovered?.clientTurnId === input.clientTurnId) {
			return { kind: 'run', run: recovered, restoreDraft: recovered.status === 'failed' || recovered.status === 'cancelled', storyChanged: !input.stillSelected() };
		}
		return { kind: 'failed', error, storyChanged: !input.stillSelected(), unconfirmed: sent && !asked };
	}
}

/**
 * A move that was sent while the connection dropped: the server may be playing it. Until that is known the
 * composer keeps the text and refuses to send, so the same move is never played twice.
 */
export interface UnconfirmedTurn {
	clientTurnId: string;
	text: string;
	actionType: ActionType;
	/**
	 * The turn request exactly as it was sent. The server accepts a client turn ID a second time only with the
	 * same input, so "Send again" repeats this request and can never start a second, different turn.
	 */
	request?: Record<string, unknown>;
}

function sentRequestFor(clientTurnId: string, value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const request = value as Record<string, unknown>;
	return request.clientTurnId === clientTurnId ? request : undefined;
}

export function encodeUnconfirmedTurn(turn: UnconfirmedTurn): string {
	const request = sentRequestFor(turn.clientTurnId, turn.request);
	return JSON.stringify({ clientTurnId: turn.clientTurnId, text: turn.text, actionType: turn.actionType, ...(request ? { request } : {}) });
}

export function decodeUnconfirmedTurn(value: string | null | undefined): UnconfirmedTurn | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value) as Partial<UnconfirmedTurn>;
		if (!parsed || typeof parsed.clientTurnId !== 'string' || !parsed.clientTurnId || typeof parsed.text !== 'string' || !ACTION_TYPES.has(parsed.actionType as ActionType)) return null;
		const request = sentRequestFor(parsed.clientTurnId, parsed.request);
		return { clientTurnId: parsed.clientTurnId, text: parsed.text, actionType: parsed.actionType as ActionType, ...(request ? { request } : {}) };
	} catch {
		return null;
	}
}

/** The time limit of each request that checks on a turn (status, current run, transcript). */
export const TURN_CHECK_TIMEOUT_MS = 15_000;

/**
 * Wraps a check so only one runs at a time: a call made while one is out is dropped and resolves false.
 * `onSettled` runs after every check that ran, whether it passed, failed or ran into its time limit, so the
 * caller can arm its next retry from there instead of depending on what the check happened to change.
 */
export function oneAtATime(run: () => Promise<void>, onSettled: () => void): () => Promise<boolean> {
	let running = false;
	return async () => {
		if (running) return false;
		running = true;
		try {
			await run();
		} catch {
			// The check reports its own failures; the gate only has to open again.
		} finally {
			running = false;
			onSettled();
		}
		return true;
	};
}

/** After this many checks in a row that the server answered with an error, the composer offers "Send again" and "Discard". */
export const UNCONFIRMED_ERROR_LIMIT = 5;

/**
 * The count of checks in a row that reached the server and came back as an error. A check that did not reach it
 * (no connection, a restarting server, a time limit) is the ordinary wait and starts the count again.
 */
export function nextUnconfirmedErrorCount(count: number, failure: { reachable: boolean }): number {
	return failure.reachable ? Math.max(0, Math.trunc(count)) + 1 : 0;
}

/** The composer text after a held move is discarded: the move comes back unless the player has typed something else since. */
export function draftAfterDiscardedMove(currentDraft: string, heldText: string): string {
	return currentDraft.trim() ? currentDraft : heldText;
}

export type UnconfirmedTurnResolution<Run extends ServerRunSnapshot> =
	| { kind: 'run'; run: Run }
	| { kind: 'saved' }
	| { kind: 'not_received' };

/**
 * What became of an unconfirmed move, once the server answers. `current` is the story's current run and
 * `savedEntryIds` the transcript as the server now has it: a turn saves its passage as `narration_<clientTurnId>`.
 */
export function resolveUnconfirmedTurn<Run extends ServerRunSnapshot>(input: {
	clientTurnId: string;
	current: Run | null;
	savedEntryIds: Iterable<string>;
}): UnconfirmedTurnResolution<Run> {
	if (input.current?.clientTurnId === input.clientTurnId) return { kind: 'run', run: input.current };
	const passageId = `narration_${input.clientTurnId}`;
	for (const id of input.savedEntryIds) if (id === passageId) return { kind: 'saved' };
	return { kind: 'not_received' };
}

const RUN_POLL_MS = 2_000;
const RUN_POLL_MAX_MS = 15_000;

/**
 * How long to wait before asking for a running turn's status again. `failures` counts the requests in a row that
 * did not reach the server; the wait doubles from the second one and the composer never stops asking.
 */
export function runPollDelayMs(failures: number): number {
	const count = Math.max(0, Math.trunc(failures));
	return count <= 1 ? RUN_POLL_MS : Math.min(RUN_POLL_MAX_MS, RUN_POLL_MS * 2 ** (count - 1));
}

const SHORTHAND_COMMANDS: Record<string, string> = {
	l: 'look around',
	i: 'check my inventory',
	z: 'wait',
	n: 'go north', s: 'go south', e: 'go east', w: 'go west',
	ne: 'go northeast', nw: 'go northwest', se: 'go southeast', sw: 'go southwest',
	u: 'go up', d: 'go down',
};

function stripOuterQuotes(value: string): string {
	const text = value.trim();
	return ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('“') && text.endsWith('”')))
		? text.slice(1, -1).trim()
		: text;
}

function punctuate(value: string): string {
	const text = value.trimEnd();
	return /[.!?…]["'”’)]?$/.test(text) ? text : `${text}.`;
}

function thirdPersonVerb(value: string): string {
	const lower = value.toLowerCase();
	const irregular: Record<string, string> = {
		am: 'is', are: 'is', be: 'is', do: 'does', go: 'goes', have: 'has', say: 'says', try: 'tries',
	};
	if (irregular[lower]) return irregular[lower];
	if (/[^aeiou]y$/i.test(value)) return `${value.slice(0, -1)}ies`;
	if (/(?:s|x|z|ch|sh|o)$/i.test(value)) return `${value}es`;
	return `${value}s`;
}

function thirdPersonAction(value: string, name: string): string {
	const withoutLeadingI = value.replace(/^i\s+/i, '').trim();
	const match = withoutLeadingI.match(/^([\p{L}'-]+)([\s\S]*)$/u);
	if (!match) return `${name} ${withoutLeadingI}`.trim();
	const rest = match[2]
		.replace(/\bmyself\b/gi, 'themselves')
		.replace(/\bmy\b/gi, 'their')
		.replace(/\bme\b/gi, 'them')
		.replace(/\bi\b/gi, name)
		.replace(/\bam\b/gi, 'is');
	return `${name} ${thirdPersonVerb(match[1])}${rest}`;
}

function buildSayContent(text: string, thirdPerson: boolean, name: string): string {
	const spoken = stripOuterQuotes(text);
	const lastChar = spoken.slice(-1);
	const verb = lastChar === '?'
		? (thirdPerson ? 'asks' : 'ask')
		: lastChar === '!'
			? (thirdPerson ? 'yells' : 'yell')
			: (thirdPerson ? 'says' : 'say');
	return thirdPerson
		? `> ${name} ${verb}, "${spoken}"`
		: `> I ${verb}, "${spoken}"`;
}

export function buildActionContent(
	rawInput: string,
	type: ActionType,
	options: { thirdPerson: boolean; protagonistName: string },
): string {
	const { thirdPerson, protagonistName: name } = options;
	if (/^\/pov(?:\s|:|$)/i.test(rawInput)) return rawInput;
	const commandText = slashTurnText(rawInput);
	if (commandText !== null) return commandText;
	if (rawInput.startsWith('!')) return `> ${rawInput.slice(1).trim()}`;
	if (type === 'do' && /^["“]/.test(rawInput)) return buildSayContent(rawInput, thirdPerson, name);

	if (type === 'do') {
		const lower = rawInput.toLowerCase();
		const xMatch = lower.match(/^x\s+(.+)$/);
		if (xMatch) return `> ${punctuate(thirdPerson ? `${name} examines the ${xMatch[1]}` : `I examine the ${xMatch[1]}`)}`;

		const expanded = SHORTHAND_COMMANDS[lower] ?? rawInput;
		const isWildcard = rawInput.endsWith('*') || rawInput.endsWith(',');
		const cleanInput = isWildcard ? expanded.slice(0, -1).trim() : expanded.trim();
		const action = thirdPerson
			? thirdPersonAction(cleanInput, name)
			: `I ${cleanInput.replace(/^i\s+/i, '')}`;
		return `> ${isWildcard ? action : punctuate(action)}`;
	}

	if (type === 'say') return buildSayContent(rawInput, thirdPerson, name);
	if (type === 'think') {
		const thought = stripOuterQuotes(rawInput);
		return thirdPerson
			? `> ${name} thinks: "${thought}"`
			: `> I think to myself: "${thought}"`;
	}
	if (type === 'pov') return `/pov ${rawInput}`;
	return rawInput;
}
