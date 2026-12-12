export interface ProjectionRecord {
	id: string;
}

export interface ProjectionReconciliationPlan<T extends ProjectionRecord> {
	upserts: T[];
	deleteIds: string[];
	hasFullCoverage: boolean;
}

export function projectionReconciliationPlan<T extends ProjectionRecord>(
	localRows: ProjectionRecord[],
	projectedRows: T[],
	totalCount: number | null | undefined,
): ProjectionReconciliationPlan<T> {
	const count = typeof totalCount === 'number' && Number.isFinite(totalCount)
		? Math.max(0, Math.trunc(totalCount))
		: projectedRows.length;
	const hasFullCoverage = projectedRows.length >= count;
	const projectedIds = new Set(projectedRows.map((row) => row.id).filter(Boolean));
	return {
		upserts: projectedRows,
		deleteIds: hasFullCoverage
			? localRows.map((row) => row.id).filter((id) => id && !projectedIds.has(id))
			: [],
		hasFullCoverage,
	};
}

export interface PositionedRecord extends ProjectionRecord {
	position: number;
}

/**
 * Whether a refreshed window is the story's whole transcript, judged from the row query alone: it asked for
 * `rowLimit` passages and got fewer back, so there are none behind them. The projection's entry count is read by
 * a separate query (a passage saved between the two makes them disagree), so it is never used for this. A full
 * window, or a projection whose limit is unknown (one carried by a stream event), proves nothing.
 */
export function windowHoldsWholeTranscript(rowsReturned: number, rowLimit: number | null | undefined): boolean {
	return typeof rowLimit === 'number' && Number.isFinite(rowLimit) && rowLimit > 0 && rowsReturned < rowLimit;
}

/**
 * Loaded passages the server no longer has: deleted on another device, or taken back by a rewrite there.
 * A refresh returns the newest passages as a window, so only that window and what is newer than it are judged;
 * older loaded passages are left alone unless the window is the whole transcript (`windowHoldsWholeTranscript`).
 *
 * Nothing is removed unless the projection is at least as new as everything this browser has applied
 * (`projectionIsCurrent`): a refresh read just before a turn was saved must not take away the passage the composer
 * added in the meantime, wherever in the window it sits. Nothing is removed while local edits wait to be sent.
 */
export function staleWindowEntryIds(
	localRows: readonly PositionedRecord[],
	projectedRows: readonly PositionedRecord[],
	options: { windowIsWholeTranscript: boolean; projectionIsCurrent: boolean; hasPendingLocalOps: boolean },
): string[] {
	if (options.hasPendingLocalOps || !options.projectionIsCurrent || localRows.length === 0) return [];
	// An empty projection proves nothing unless the row query is known to have returned the whole story.
	if (projectedRows.length === 0 && !options.windowIsWholeTranscript) return [];
	const projectedIds = new Set(projectedRows.map((row) => row.id));
	let oldest = Number.POSITIVE_INFINITY;
	for (const row of projectedRows) {
		if (row.position < oldest) oldest = row.position;
	}
	return localRows
		.filter((row) => {
			if (!row.id || projectedIds.has(row.id)) return false;
			return options.windowIsWholeTranscript || row.position >= oldest;
		})
		.map((row) => row.id);
}
