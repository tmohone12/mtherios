import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { journalIllustrationsSchema } from '$lib/contracts/worldDatabase';
import { playerTranscriptCondition } from '$lib/server/memory/retrieval';
import { importImageAsset, readImageAsset } from './imageAssets';

type Tx = Parameters<typeof importImageAsset>[0];
type Scope = { projectId: string; gameId: string };

/** Preserve the current visible picture for each passage. Previous drafts belong to
 * the original library and can never be restarted by importing a book. */
export async function exportJournalIllustrations(tx: Tx, scope: Scope) {
	const rows = await tx.execute(sql`select distinct on (d.entry_id) d.entry_id,d.asset_id
		from dreamina_scenes d join story_entries on story_entries.id=d.entry_id and story_entries.story_id=d.story_id
		where d.story_id=${scope.gameId} and d.state='complete' and d.asset_id is not null
		and story_entries.type='narration' and ${playerTranscriptCondition()}
		order by d.entry_id,d.created_at desc,d.id desc`);
	if (rows.length > 5000) throw new Error('Too many illustrations for a story file. Use a server backup.');
	const pictures = [];
	for (const row of rows) {
		const { asset, bytes } = await readImageAsset({ ...scope, assetId: String(row.asset_id) });
		if (asset.visibility !== 'public') throw new Error('The illustration is no longer public.');
		pictures.push({ entryId: row.entry_id, asset: { id: asset.id, visibility: 'public', mediaType: asset.media_type,
			sha256: asset.sha256, bytesBase64: Buffer.from(bytes).toString('base64') } });
	}
	return journalIllustrationsSchema.parse(pictures);
}

export async function importJournalIllustrations(tx: Tx, scope: Scope, input: unknown,
	entryIds: ReadonlyMap<string, string>, createdKeys: string[]) {
	const pictures = journalIllustrationsSchema.parse(input);
	const seen = new Set<string>();
	for (const picture of pictures) {
		const entry = entryIds.get(picture.entryId);
		if (!entry || seen.has(entry)) throw new Error('This illustration has a missing or duplicate passage.');
		seen.add(entry);
		const [visible] = await tx.execute(sql`select id from story_entries where story_id=${scope.gameId}
			and id=${entry} and type='narration' and ${playerTranscriptCondition()}`);
		if (!visible) throw new Error('Illustrations need a visible narration.');
		const { mediaType, sha256, bytesBase64 } = picture.asset;
		const asset = await importImageAsset(tx, { ...scope, mediaType, sha256, bytesBase64, visibility: 'public', createdKeys });
		// An imported row has no usable account, canvas link or quote. Only complete assets travel.
		await tx.execute(sql`insert into dreamina_scenes (id,story_id,entry_id,asset_id,state,account_hash,prompt,model,canvas_id)
			values (${randomUUID()},${scope.gameId},${entry},${asset},'complete','import','','import',${randomUUID()})`);
	}
	return pictures.length;
}
