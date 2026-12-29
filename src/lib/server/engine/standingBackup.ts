import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { archiveWikiNotes, restoreWikiNotes, wikiNotes } from '../wiki/standingNotes';
import { adjudicate, authorize, history, readHistory } from './standing';
import { archiveCheckpoints, installCheckpoints, translateActs } from './standingCheckpoints';

export type Recovery = {
	storyId: string;
	version: number;
	revision: string;
	ids: Map<string, string>;
	install(tx: Parameters<typeof installCheckpoints>[0], id: string): Promise<void>;
};
const sealed = z.strictObject({
	format: z.literal('standing-v1'),
	nonce: z.hex().length(24),
	tag: z.hex().length(32),
	data: z.base64().min(1),
});
const restore = z.strictObject({
	op: z.literal('restore'),
	sourceId: z.string().min(1),
	remap: z.boolean(),
	backup: sealed,
});
const domain = Buffer.from('MythEngine:standing-v1:main');

// In-process service only. Credentials are supplied separately, never via engine args.
export async function executeLocalStandingCommand(storyId: string, input: unknown, token: Buffer, key?: Buffer) {
	authorize(storyId, token);
	const op = z.object({ op: z.string() }).parse(input).op;
	if (op !== 'backup' && op !== 'restore') return adjudicate(storyId, input, token);
	if (!Buffer.isBuffer(key) || key.length !== 32 || key.equals(token)) throw Error('Separate backup key required');
	if (op === 'backup') {
		const { exportBackendStorySnapshot } = await import('../memory/canonical');
		const payload = await getDb().transaction(
			async (tx) => {
				const state = await readHistory(tx, storyId);
				if (!state) throw Error('Not a protected story');
				return {
					state,
					bundle: await exportBackendStorySnapshot(storyId, tx),
					checkpoints: await archiveCheckpoints(tx, storyId),
				};
			},
			{ isolationLevel: 'repeatable read', accessMode: 'read only' }
		);
		const nonce = randomBytes(12),
			cipher = createCipheriv('aes-256-gcm', key, nonce);
		cipher.setAAD(domain);
		const notes = await archiveWikiNotes(storyId);
		const data = Buffer.concat([cipher.update(JSON.stringify({ ...payload, notes })), cipher.final()]);
		return {
			format: 'standing-v1',
			nonce: nonce.toString('hex'),
			tag: cipher.getAuthTag().toString('hex'),
			data: data.toString('base64'),
		};
	}
	const { backup, sourceId, remap } = restore.parse(input);
	const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(backup.nonce, 'hex'));
	cipher.setAAD(domain);
	cipher.setAuthTag(Buffer.from(backup.tag, 'hex'));
	const { bundle, state, checkpoints, notes = [] } = JSON.parse(
		Buffer.concat([cipher.update(backup.data, 'base64'), cipher.final()]).toString()
	);
	const story = bundle.worldDatabase.story;
	if (story.id !== sourceId || remap !== (sourceId !== storyId) || !Array.isArray(checkpoints))
		throw Error('Invalid source or remap');
	const pages = wikiNotes.parse(notes);
	const acts = history.parse(state.acts);
	const ids = new Map<string, string>();
	const destination = remap ? { storyId, ids } : undefined;
	const { importWorldDatabaseBundle } = await import('../db/worldDatabaseImport');
	const exists = !remap && (await getDb().execute(sql`select id from shelves where id=${bundle.shelf.id}`)).length;
	const result = await importWorldDatabaseBundle(
		{
			bundle,
			options: {
				preserveIds: !remap,
				replaceExisting: !remap,
				syncWiki: false,
				...(exists ? { sourceProjectId: bundle.shelf.id, destinationProjectId: bundle.shelf.id } : {}),
			},
		},
		{
			storyId,
			ids,
			version: story.serverVersion,
			revision: state.revision,
			async install(tx, id) {
				if (id !== storyId) throw Error('Wrong destination');
				const translated = translateActs(acts, destination);
				await tx.execute(
					sql`insert into standing_history(story_id,acts) values(${id},${JSON.stringify(translated)}::jsonb)`
				);
				await installCheckpoints(tx, checkpoints, destination);
			},
		}
	);
	if (pages.length) await restoreWikiNotes(storyId, pages, result.warnings);
	return result;
}
