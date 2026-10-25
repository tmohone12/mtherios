type Row = Record<string, unknown>;

/** Entity visibilities the player may see. 'gm' and 'secret' records stay in the GM view. */
const PLAYER_VISIBILITIES = new Set(['public', 'player_known']);

/** Each projected entity's canonical visibility by id (campaignProjection.entities rows carry `visibility`). */
export function entityVisibilityIndex(entities: readonly Row[] | null | undefined): Map<string, string> {
	const index = new Map<string, string>();
	for (const row of entities ?? []) {
		if (typeof row.id === 'string' && typeof row.visibility === 'string' && row.visibility) index.set(row.id, row.visibility);
	}
	return index;
}

/**
 * Whether a character, place, faction or item may appear in the Player view. Server characters carry their
 * canonical visibility in metadata.canonicalVisibility, and every record is also looked up in the projection index.
 * A record with no canonical visibility at all (a browser-only story) has no GM-only tier and stays visible.
 */
export function isPlayerVisible(record: { id: string; metadata?: unknown }, index: ReadonlyMap<string, string>): boolean {
	const metadata = record.metadata && typeof record.metadata === 'object' ? record.metadata as Row : {};
	const own = typeof metadata.canonicalVisibility === 'string' ? metadata.canonicalVisibility : '';
	// Either source marking it GM-only is enough to hide it.
	return [own, index.get(record.id) ?? ''].every(visibility => !visibility || PLAYER_VISIBILITIES.has(visibility));
}
