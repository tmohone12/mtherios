import { sql, eq } from 'drizzle-orm';
import { contextCheckpoints } from '../db/schema';
import { remapImportedRecordIds } from '../db/importIds';
import type { getDb } from '../db/client';
import { history, type Acts } from './standing';

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
type Destination = { storyId: string; ids: Map<string, string> };

// Never join private rows onto the checkpoint returned by browser commands.
export async function archiveCheckpoints(tx: Tx, storyId: string) {
	const rows = await tx.select().from(contextCheckpoints).where(eq(contextCheckpoints.storyId, storyId));
	const snapshots = await tx.execute(
		sql`select checkpoint_id,acts from standing_checkpoints where story_id=${storyId}`
	);
	const byId = new Map(snapshots.map((row) => [String(row.checkpoint_id), history.parse(row.acts)]));
	return rows.map((row) => ({ row, acts: byId.get(row.id) ?? [] }));
}

export function translateActs(acts: Acts, destination?: Destination) {
	if (!destination) return acts;
	const map = (id: string) => {
		const value = destination.ids.get(id);
		if (!value) throw Error('Unmapped private reference');
		return value;
	};
	return acts.map((a) => ({
		...a,
		entryId: map(a.entryId),
		parentId: map(a.parentId),
		agentId: map(a.agentId),
		targetId: map(a.targetId),
		placeId: map(a.placeId),
		access: a.access && { ...a.access, observerId: map(a.access.observerId) },
	}));
}

export async function installCheckpoints(
	tx: Tx,
	archive: Awaited<ReturnType<typeof archiveCheckpoints>>,
	destination?: Destination
) {
	for (const { row, acts } of archive) {
		let copy = row;
		if (destination) {
			// A historical checkpoint can reference rows no longer in the current bundle.
			// Extend the same ID map, never choose a second identity for a surviving actor.
			const { snapshot, ...header } = row;
			const { story, tables, ...extra } = snapshot;
			const mapped = remapImportedRecordIds(
				{ story, ...(tables as Record<string, unknown>), headers: [header] },
				destination
			);
			const { story: mappedStory, headers, ...mappedTables } = mapped;
			copy = { ...headers[0], snapshot: { ...extra, story: mappedStory, tables: mappedTables } };
		}
		await tx.insert(contextCheckpoints).values(copy);
		const translated = translateActs(history.parse(acts), destination);
		await tx.execute(sql`insert into standing_checkpoints(checkpoint_id,story_id,acts)
   values(${copy.id},${copy.storyId},${JSON.stringify(translated)}::jsonb)`);
	}
}
