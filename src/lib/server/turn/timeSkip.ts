import { isParallelPovEntry } from '$lib/services/ai/context/parallelPov';

/**
 * A time skip the narrator has not yet played past. When the World Chronicle or a parallel-POV scene
 * advances the clock, the player character's scene ended at the old time; until a primary narration
 * is written after the change, every turn tells the narrator how much time passed and that the scene
 * must reopen after the gap.
 */
export interface PendingTimeSkip {
	changeId: string;
	/** The chronicle job that advanced the clock, for the happenings written in the gap. */
	jobId: string | null;
	span: string | null;
	days: number | null;
	appliedMinutes: number;
	beforeLabel: string | null;
	afterLabel: string | null;
	reason: string;
	createdAt: string;
	/** A parallel-POV scene moved the clock during this gap. */
	byParallelPov?: boolean;
}

/** Clock proposers whose advances leave the player character's scene behind. */
export const TIME_SKIP_PROPOSERS = ['world_chronicle', 'parallel_pov'] as const;

export interface ClockChangeRow {
	id: string;
	status: string;
	proposer: string;
	opKey: string;
	appliedMinutes: number | null;
	beforeLabel: string | null;
	afterLabel: string | null;
	reason: string;
	metadata: Record<string, unknown> | null;
	createdAt: string;
}

interface EntryRow { type: string; metadata?: Record<string, unknown> | null; createdAt: string }
interface EventRow { type: string; status: string; visibility: string; title: string; body: string; worldTime: string | null; metadata: Record<string, unknown> | null }

const CHRONICLE_OP_PREFIX = 'world-chronicle:';
const MINUTES_PER_DAY = 24 * 60;
const HAPPENING_LIMIT = 6;

/** A narration of the player character's own scene: in character, and not a parallel-POV interlude. */
function isPrimaryNarration(entry: EntryRow): boolean {
	if (entry.type !== 'narration') return false;
	const metadata = entry.metadata ?? {};
	return metadata.nonCanon !== true && metadata.actionType !== 'ooc' && metadata.narrativeMode !== 'ooc' && !isParallelPovEntry(entry);
}

/**
 * The clock advances (chronicle and parallel-POV) made since the player character's last narrated
 * scene, joined into one gap; null once a primary narration has followed them. A POV interlude does
 * not close the gap: the player character still has to catch up to the new time.
 */
export function pendingTimeSkip(changes: ClockChangeRow | ClockChangeRow[] | null | undefined, entries: EntryRow[]): PendingTimeSkip | null {
	const lastPrimary = Math.max(-Infinity, ...entries.filter(isPrimaryNarration).map(entry => Date.parse(entry.createdAt)).filter(Number.isFinite));
	const gap = (Array.isArray(changes) ? changes : changes ? [changes] : [])
		.filter(change => change.status === 'applied' && (TIME_SKIP_PROPOSERS as readonly string[]).includes(change.proposer) && (change.appliedMinutes ?? 0) > 0)
		.filter(change => Number.isFinite(Date.parse(change.createdAt)) && Date.parse(change.createdAt) >= lastPrimary)
		.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
	const latest = gap.at(-1);
	if (!latest) return null;
	const chronicle = gap.findLast(change => change.opKey.startsWith(CHRONICLE_OP_PREFIX));
	const metadata = gap.length === 1 ? latest.metadata ?? {} : {};
	return {
		changeId: latest.id,
		jobId: chronicle ? chronicle.opKey.slice(CHRONICLE_OP_PREFIX.length) : null,
		span: typeof metadata.span === 'string' ? metadata.span : null,
		days: typeof metadata.days === 'number' && Number.isFinite(metadata.days) ? metadata.days : null,
		appliedMinutes: gap.reduce((total, change) => total + (change.appliedMinutes ?? 0), 0),
		beforeLabel: gap[0].beforeLabel,
		afterLabel: latest.afterLabel,
		reason: latest.reason,
		createdAt: latest.createdAt,
		...(gap.some(change => change.proposer === 'parallel_pov') ? { byParallelPov: true } : {}),
	};
}

/** "one week (7 days)", or the day count when the span was not recorded. */
export function timeSkipLength(skip: Pick<PendingTimeSkip, 'span' | 'days' | 'appliedMinutes'>): string {
	if (skip.span === 'day') return 'one day';
	if (skip.span === 'week') return 'one week (7 days)';
	if (skip.span === 'season') return 'one season (90 days)';
	const days = skip.days ?? Math.round(skip.appliedMinutes / MINUTES_PER_DAY);
	return days === 1 ? 'one day' : `${days} days`;
}

/**
 * The narrator's time-skip notice: how long passed, the clock labels, how to reopen the scene,
 * and the gap's accepted public happenings as news the character may have heard.
 */
export function renderTimeSkipNotice(skip: PendingTimeSkip, events: EventRow[], capture?: (kind: string, id: string, text: string) => string): string {
	const news = events.filter(event => event.type === 'world_happening' && event.status === 'committed' && event.visibility === 'public'
		&& skip.jobId !== null && (event.metadata ?? {}).chronicleJobId === skip.jobId).slice(0, HAPPENING_LIMIT);
	const text = [
		`Time skip: ${timeSkipLength(skip)} passed off-screen since the player character's last narrated scene${skip.beforeLabel || skip.afterLabel ? ` (the clock moved from ${skip.beforeLabel ?? 'the previous time'} to ${skip.afterLabel ?? 'now'})` : ''}.`,
		skip.byParallelPov ? 'A parallel POV scene carried the world forward to this time; the world clock is the one time for every character, so the player character has lived through the same interval.' : '',
		'That scene is over. Do not resume its last moment or answer as if no time had passed. Open this turn after the gap: in a sentence or two, establish the new time, where the player character now is, and what changed for them in the interval (journeys completed, wounds healed or not, waits ended), then let the player action happen in that new moment. Keep everyone\'s plans, injuries and whereabouts consistent with the time elapsed. What happened during the gap stays unnarrated except as consequence or news.',
		news.length ? `Public happenings of the gap that may have reached the character as news (report or consequence, never witnessed):\n${news.map(event =>
			`- ${event.title}: ${event.body}${event.worldTime ? ` (${event.worldTime})` : ''}`).join('\n')}` : '',
	].filter(Boolean).join('\n');
	return capture?.('requiredScene', `timeskip:${skip.changeId}`, text) ?? text;
}
