/**
 * Merges records a projection refresh sent into a loaded list in one pass: each record with a matching id is replaced
 * in place, and the rest are appended in the order they came. A later duplicate in `incoming` wins, in the position of
 * its first appearance. Returns `current` itself when there is nothing to merge, so reactive state is not reassigned.
 */
export function mergeProjectedById<T extends { id: string }>(current: readonly T[], incoming: readonly T[]): T[] {
	if (incoming.length === 0) return current as T[];
	const byId = new Map<string, T>();
	for (const record of incoming) byId.set(record.id, record);
	const present = new Set<string>();
	const merged = current.map((record) => {
		present.add(record.id);
		return byId.get(record.id) ?? record;
	});
	for (const [id, record] of byId) if (!present.has(id)) merged.push(record);
	return merged;
}
