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
 * Loaded passages the server no longer has: deleted on another device, or taken back by a rewrite there.
 * A refresh returns the newest passages as a window, so only that window is judged; older loaded passages
 * are left alone unless the projection holds the whole transcript.
 *
 * Passages newer than the window are removed only when the projection is at least as new as everything this
 * browser has applied (`projectionIsCurrent`): a refresh read just before a turn was saved must not take away
 * the passage the composer added in the meantime. Nothing is removed while local edits wait to be sent.
 */
export function staleWindowEntryIds(
	localRows: readonly PositionedRecord[],
	projectedRows: readonly PositionedRecord[],
	options: { totalCount: number | null | undefined; projectionIsCurrent: boolean; hasPendingLocalOps: boolean },
): string[] {
	if (options.hasPendingLocalOps || localRows.length === 0) return [];
	const total = typeof options.totalCount === 'number' && Number.isFinite(options.totalCount) ? Math.max(0, Math.trunc(options.totalCount)) : null;
	// An empty projection proves nothing unless the server also says the story has no passages.
	if (projectedRows.length === 0 && total !== 0) return [];
	const projectedIds = new Set(projectedRows.map((row) => row.id));
	const wholeTranscript = total !== null && projectedRows.length >= total;
	let oldest = Number.POSITIVE_INFINITY;
	let newest = Number.NEGATIVE_INFINITY;
	for (const row of projectedRows) {
		if (row.position < oldest) oldest = row.position;
		if (row.position > newest) newest = row.position;
	}
	return localRows
		.filter((row) => {
			if (!row.id || projectedIds.has(row.id)) return false;
			if (row.position > newest) return options.projectionIsCurrent;
			return wholeTranscript || row.position >= oldest;
		})
		.map((row) => row.id);
}

