import { sql } from 'drizzle-orm';
import type { getDb } from './client';

// Neither portable bundles nor manual checkpoints can carry private receipts.
// Even closed agreements retain retry keys. Never serialize them into shared data.
export async function requireDeliveryFreeSnapshot(
	tx: Pick<ReturnType<typeof getDb>, 'execute'>,
	storyId: string,
	mode: 'repeatable-read-export' | 'lock-story',
) {
	// Same lock as world.delivery. A separate statement after any wait sees
	// the winner's journal under READ COMMITTED, before destructive work.
	const [locked] = mode === 'lock-story'
		? await tx.execute(sql`select id, server_version from stories where id=${storyId} for update`)
		: [];
	const [receipt] = await tx.execute(sql`select 1 from delivery_agreements where story_id=${storyId} limit 1`);
	if (receipt) throw new Error('Snapshot incompatible with this story. Use a full PostgreSQL backup.');
	return locked;
}
