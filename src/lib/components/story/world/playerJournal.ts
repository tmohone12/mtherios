import { isDeletedThread } from '$lib/contracts/plotEditing';

type Row = Record<string, unknown>;

const CLOSED_THREAD_STATUSES = ['closed', 'abandoned', 'resolved'];
const ENDED_SCHEME_STATUSES = ['resolved', 'foiled', 'abandoned'];

function record(value: unknown): Row {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

/**
 * Open story threads the player may read. The campaign projection tags each thread with `source` and
 * `visibility` (projections.ts classifyProjectedThreads). Only narrative threads (`source: 'story'`) that are
 * `player_known` qualify: scheme-linked threads carry the scheme's goal and stage hooks whatever its secrecy
 * (public schemes are listed under Known schemes instead), and plot-card threads hold the Director's plans.
 * A row without those tags is left out, so an older projection never shows GM material.
 */
export function playerJournalThreads(threads: readonly Row[] | null | undefined): Row[] {
	return (threads ?? []).filter(row => row.source === 'story'
		&& row.visibility === 'player_known'
		&& !isDeletedThread(row.closureReason)
		&& !CLOSED_THREAD_STATUSES.includes(String(row.status))
		&& typeof row.description === 'string'
		&& row.description.trim().length > 0);
}

/**
 * Schemes the player knows about: not secret, still in play, and not deleted. Deleting a scheme in GM › Plot
 * records `scheme:<id>` in the story's deletedCommitments and closes its linked thread, but leaves the scheme's
 * own status alone, so both are checked here.
 */
export function knownPlayerSchemes<T extends { id: string; secrecy: string; status: string }>(
	schemes: readonly T[],
	context: { storyMetadata?: unknown; threads?: readonly Row[] | null } = {},
): T[] {
	const deletedCommitments = record(record(context.storyMetadata).deletedCommitments);
	const deletedThreadIds = new Set((context.threads ?? []).filter(row => isDeletedThread(row.closureReason)).map(row => String(row.id ?? '')));
	return schemes.filter(scheme => scheme.secrecy !== 'secret'
		&& !ENDED_SCHEME_STATUSES.includes(scheme.status)
		&& !Object.hasOwn(deletedCommitments, `scheme:${scheme.id}`)
		&& !deletedThreadIds.has(scheme.id));
}
