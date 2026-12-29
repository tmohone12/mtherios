import { randomUUID } from 'node:crypto';
import { link, lstat, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { z } from 'zod';
import { checkVaultDirectories, storyVaultPath, withStoryVaultLock } from './storyVault';

// Include generated Markdown too: it can contain hand-authored Human Edits.
// Relative components keep restored paths independent of the source story ID.
const component = z.string().min(1).refine(s => s !== '.' && s !== '..' && !/[\\/\0]/.test(s)
	&& (process.platform !== 'win32' || !s.includes(':')));
export const wikiNotes = z.array(z.strictObject({
	parts: z.array(component).min(1).refine(parts => /\.(md|markdown)$/i.test(parts.at(-1) ?? '')),
	data: z.base64(),
}));
type Notes = z.infer<typeof wikiNotes>;

export function archiveWikiNotes(storyId: string) {
	return withStoryVaultLock(storyId, async () => {
		const root = storyVaultPath(storyId);
		const notes: Notes = [];
		async function visit(parts: string[]) {
			for (const entry of await readdir(join(root, ...parts), { withFileTypes: true })) {
				const child = [...parts, entry.name];
				if (entry.isDirectory()) await visit(child);
				else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
					notes.push({ parts: child, data: await readFile(join(root, ...child), 'base64') });
				}
			}
		}
		if (await checkVaultDirectories(root, [], false)) await visit([]);
		return wikiNotes.parse(notes);
	});
}

// Publish a complete file without replacing a concurrent edit. Reuse an identical
// copy on retry, even if the first conflict name was already taken.
async function recover(dir: string, name: string, bytes: Buffer) {
	const { name: stem, ext } = parse(name);
	for (let n = 0; ; n++) {
		const file = n ? `${stem}.restored-${n}${ext}` : name;
		const target = join(dir, file);
		const stat = await lstat(target).catch(error => {
			if (error.code !== 'ENOENT') throw error;
		});
		if (stat) {
			if (stat.isFile() && (await readFile(target)).equals(bytes)) return file;
			continue;
		}
		const temp = join(dir, `.restore-${randomUUID()}.tmp`);
		await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
		try {
			await link(temp, target);
			return file;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			n--;
		} finally {
			await unlink(temp);
		}
	}
}

export function restoreWikiNotes(storyId: string, notes: Notes, warnings: string[]) {
	return withStoryVaultLock(storyId, async () => {
		let root: string;
		try {
			root = storyVaultPath(storyId);
		} catch (error) {
			warnings.push(`Database restored, but the wiki vault is unavailable: ${String(error)}`);
			return;
		}
		for (const { parts, data } of notes) {
			const dirs = parts.slice(0, -1), name = parts[parts.length - 1];
			try {
				await checkVaultDirectories(root, dirs, true);
				const file = await recover(join(root, ...dirs), name, Buffer.from(data, 'base64'));
				if (file !== name) warnings.push(`Kept local wiki note; backup copy: ${join(...dirs, file)}`);
			} catch (error) {
				warnings.push(`Database restored, but wiki note ${parts.join('/')} needs recovery: ${String(error)}`);
			}
		}
	});
}
