import { randomUUID } from 'node:crypto';
import { MEMORY_SUPERSESSION_KEYS } from '../memory/ranking';

const revisionKeys = new Set<string>(MEMORY_SUPERSESSION_KEYS);
// Canonical bundle and manual checkpoint table names, respectively.
const revisionTables = new Set(['entries', 'events', 'storyEntries', 'storyEvents']);

type JsonRecord = Record<string, unknown>;

/** Copy record identities, not provider/template IDs or arbitrary metadata identities. */
export function remapImportedRecordIds<T extends object>(bundle: T, destination?: { storyId:string; ids:Map<string,string> }): T {
	const source = bundle as JsonRecord;
	const story = (source.story ?? {}) as JsonRecord;
	const storyId = destination?.storyId ?? `story_${randomUUID()}`;
	const ids = destination?.ids ?? new Map<string, string>();
	if (typeof story.id === 'string') ids.set(story.id, storyId);
	for (const rows of Object.values(source)) {
		if (!Array.isArray(rows)) continue;
		for (const row of rows) {
			if (row && typeof row.id === 'string' && row.id && !ids.has(row.id)) {
				ids.set(row.id, `import_${randomUUID()}`);
			}
		}
	}

	// standingHistory resolves trimmed strings in revision links. Parent links
	// and event source arrays, in contrast, use exact identities.
	const target = (value: unknown) => typeof value === 'string' && value.trim()
		? ids.get(value.trim()) ?? value : value;
	type Scope = 'bundle' | 'row' | 'revision';
	const remap = (value: unknown, key = '', scope?: Scope): unknown => {
		if (key === 'serverStoryId' || key === 'clientStoryId') return null;
		if (key === 'syncStatus') return 'syncing';
		if (key === 'storyId') return storyId;
		if (Array.isArray(value)) return value.map((item) => remap(item, key, scope));
		if (value && typeof value === 'object') {
			return Object.fromEntries(Object.entries(value).map(([field, item]) => {
				if (scope === 'revision' && revisionKeys.has(field)) {
					return [field, Array.isArray(item) ? item.map(target) : target(item)];
				}
				if ((scope === 'revision' || scope === 'row') && (field === 'clientTurnId' || field === 'branchId')) {
					return [field, item];
				}
				let child: Scope | undefined;
				if (scope === 'bundle' && revisionTables.has(field)) child = 'row';
				if ((scope === 'row' && field === 'metadata') || (scope === 'revision' && field === 'originalMetadata')) child = 'revision';
				return [field, remap(item, field, child)];
			}));
		}
		if (typeof value === 'string' && (key === 'id' || key.endsWith('Id') || key.endsWith('Ids') || key === 'parties' || key === 'knownBy' || key === 'mergedInto')) {
			return ids.get(value) ?? value;
		}
		return value;
	};
	return { ...remap(source, '', destination ? 'bundle' : undefined) as JsonRecord, story: { ...remap(story) as JsonRecord, id: storyId } } as T;
}
