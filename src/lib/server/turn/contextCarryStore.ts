/**
 * Where each turn's context carry (contextCarry.ts) is kept: in memory, and in one small file per story under the
 * data folder so a restart does not cost a resend. It is a derived cache keyed by the player entry's id, never
 * canon and never sent to the browser: a deleted or missing record only means its lines are sent again.
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONTEXT_CARRY_VERSION, type ContextCarryRecord } from './contextCarry';

/** A chapter window is at most 20 turns; keep a few windows so a rewind or deletion still finds its records. */
const KEPT_PER_STORY = 80;

const stories = new Map<string, Map<string, ContextCarryRecord>>();
/** One write at a time per file, off the turn's path. */
const writes = new Map<string, Promise<void>>();

function storeFile(storyId: string): string | null {
	const root = process.env.MTHERIOS_DATA_ROOT?.trim();
	return root ? path.join(root, 'cache', 'context-carry', `${storyId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`) : null;
}

function load(storyId: string): Map<string, ContextCarryRecord> {
	const known = stories.get(storyId);
	if (known) return known;
	const records = new Map<string, ContextCarryRecord>();
	const file = storeFile(storyId);
	try {
		if (file && existsSync(file)) {
			const saved = JSON.parse(readFileSync(file, 'utf8')) as { v?: number; records?: Array<[string, ContextCarryRecord]> };
			if (saved.v === CONTEXT_CARRY_VERSION) for (const [entryId, record] of saved.records ?? []) records.set(entryId, record);
		}
	} catch {
		// An unreadable file is the same as none.
	}
	stories.set(storyId, records);
	return records;
}

/** What the turn that began with this player entry sent, if it is still known. */
export function readContextCarry(storyId: string, entryId: string): ContextCarryRecord | undefined {
	return load(storyId).get(entryId);
}

/** Keeps what a committed turn sent. Failing to write the file never fails the turn. */
export function saveContextCarry(storyId: string, entryId: string, record: ContextCarryRecord | undefined): void {
	if (!record?.parts.length) return;
	const records = load(storyId);
	records.delete(entryId);
	records.set(entryId, record);
	while (records.size > KEPT_PER_STORY) records.delete(records.keys().next().value as string);
	const file = storeFile(storyId);
	if (!file) return;
	const payload = JSON.stringify({ v: CONTEXT_CARRY_VERSION, records: [...records] });
	const temporary = `${file}.${process.pid}.tmp`;
	writes.set(file, (writes.get(file) ?? Promise.resolve()).then(async () => {
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(temporary, payload);
		await rename(temporary, file);
	}).catch(() => {
		// Memory still holds it until the next restart.
	}));
}

/** For tests. */
export function clearContextCarryStore(): void {
	stories.clear();
}
