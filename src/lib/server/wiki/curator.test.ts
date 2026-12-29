import { expect, it, vi, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { curateStoryWiki } from './curator';
import { loadCuratedWikiGraphContext } from '../turn/wikiContext';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
 const vaultPath = await mkdtemp(join(tmpdir(), 'curator-')); roots.push(vaultPath);
 const files = new Map([['events/bell.md', '---\ntitle: "The bell"\nstoryId: "s"\neventId: "ev"\ntype: "event"\n---\n# The bell\nThe bell rang twice.\n[[Mara]]'],
 ['wiki/characters/mara.md','---\nid: "m"\ntype: "character"\ncanonical_name: "Mara"\n---\n# Mara'],
 ['events/other.md','---\nstoryId: "foreign"\ntitle: "Private"\neventId: "secret"\ntype: "event"\n---\nForeign secret.']]);
 return { vaultPath, files, storyId:'s', serverVersion:1 };
}
it('routes real curated evidence by selected actor even without a keyword match', async () => {
 const input = await fixture(); await curateStoryWiki(input);
 const graph = await loadCuratedWikiGraphContext({storyId: input.storyId,vaultPath:input.vaultPath,storyRevision:1,query:'unrelated',anchors:{selectedActorIds:['m']}});
 expect(graph.contextMarkdown).toContain('rang twice');
 expect(graph.contextMarkdown).not.toContain('Foreign secret');
});
it('maintains cited notes, keeps edits and invalidates corrected evidence', async () => {
 const input = await fixture();
 const generate = vi.fn(async (_prompt:string) => ({claims:[{sourceId:'ev',quote:'The bell rang twice.',text:'Two rings signalled the change.',kind:'development'}]}));
 await curateStoryWiki({...input,generate});
 expect(generate.mock.calls[0][0]).not.toContain('Foreign secret');
 const path = join(input.vaultPath,'curated');
 const note = join(path,(await readdir(path)).find(x => x.endsWith('.md') && x !== 'atlas.md')!);
 const body = await readFile(note,'utf8');
 expect(body).toContain('Two rings signalled'); expect(body).toContain('[[events/bell|');
 expect(body).toContain('[[wiki/characters/mara|Mara]]');
 await writeFile(note,body+'\nMy handwritten note.');
 await curateStoryWiki({...input,generate,serverVersion:2});
 expect(generate).toHaveBeenCalledTimes(1);
 input.files.set('events/bell.md',input.files.get('events/bell.md')!.replace('twice','once'));
 await curateStoryWiki({...input,serverVersion:3});
 const revised = await readFile(note,'utf8');
 expect(revised).not.toContain('Two rings'); expect(revised).toContain('rang once'); expect(revised).toContain('My handwritten note.');
 expect((await readFile(join(path,'atlas.md'),'utf8'))).not.toContain('Private');
});
it('invalidates a conflict when the earlier source it relied on is withdrawn',async () => {
 const input = await fixture();
 await curateStoryWiki({...input,generate:async()=>({claims:[{sourceId:'ev',text:'Two rings.',quote:'rang twice',kind:'development'}]})});
 input.files.set('events/later.md', '---\ntitle: "Later"\nstoryId: "s"\neventId: "later"\ntype: "event"\n---\n# Later\nOne ring.\n[[Mara]]');
 await curateStoryWiki({...input,serverVersion:2,generate:async()=>({claims:[{sourceId:'later',text:'Conflicts with two rings.',quote:'One ring.',kind:'conflict',relatedIds:['ev']}]})});
 const dir=join(input.vaultPath,'curated');
 const history=join(dir,(await readdir(dir)).find(f=>f.startsWith('topic-'))!);
 expect(await readFile(history,'utf8')).toContain('Conflicts with two rings.');
 input.files.delete('events/bell.md'); await curateStoryWiki({...input,serverVersion:3});
 expect(await readFile(history,'utf8')).not.toContain('Conflicts with two rings.');
});
it('rejects invented evidence and does not accept arbitrary model links',async () => {
 const input = await fixture();
 await expect(curateStoryWiki({...input, generate: async () => ({claims:[{sourceId:'ev',quote:'invented',text:'[[secret]]',kind:'conflict'}]})})).rejects.toThrow();
});
it('withdraws removed sources from the active wiki without erasing revision history',async () => {
 const input = await fixture(); await curateStoryWiki(input);
 input.files.delete('events/bell.md'); await curateStoryWiki({...input,serverVersion:2});
 const dir=join(input.vaultPath,'curated');
 for (const file of await readdir(dir)) if(file.endsWith('.md')) expect(await readFile(join(dir,file),'utf8')).not.toContain('rang twice');
 expect((await readdir(join(dir,'.history'))).length).toBeGreaterThan(0);
});
it('skips redundant curation for unchanged inputs while preserving edits and repairing missing notes', async () => {
 const input = await fixture();
 const generate = vi.fn(async () => ({claims:[{sourceId:'ev',quote:'The bell rang twice.',text:'Two rings signalled the change.',kind:'development'}]}));
 await curateStoryWiki({...input, generate});
 const dir = join(input.vaultPath,'curated');
 const noteName = (await readdir(dir)).find(x => x.endsWith('.md') && x !== 'atlas.md')!;
 const note = join(dir, noteName);
 const ledger = join(dir, '.ledger.json');
 const beforeNote = await stat(note);
 const beforeLedger = await stat(ledger);
 const repeat = await curateStoryWiki({...input, generate});
 expect(repeat.unchanged).toBe(true);
 expect(generate).toHaveBeenCalledTimes(1);
 expect((await stat(note)).mtimeMs).toBe(beforeNote.mtimeMs);
 expect((await stat(ledger)).mtimeMs).toBe(beforeLedger.mtimeMs);

 const original = await readFile(note,'utf8');
 await writeFile(note, original + '\nMy handwritten note.');
 const edited = await readFile(note,'utf8');
 await curateStoryWiki({...input, generate});
 expect(await readFile(note,'utf8')).toBe(edited);
 const afterEdit = await curateStoryWiki({...input, generate});
 expect(afterEdit.unchanged).toBe(true);
 expect(await readFile(note,'utf8')).toBe(edited);

 await rm(note);
 const repaired = await curateStoryWiki({...input, generate});
 expect(repaired.unchanged).toBe(false);
 expect(await readFile(note,'utf8')).toContain('Two rings signalled');
});
it('does not skip curation while generation work is still pending', async () => {
 const input = await fixture();
 const pending = await curateStoryWiki(input);
 expect(pending.pending).toBe(1);
 const generate = vi.fn(async () => ({claims:[{sourceId:'ev',quote:'The bell rang twice.',text:'Two rings.',kind:'development'}]}));
 const generated = await curateStoryWiki({...input, generate});
 expect(generate).toHaveBeenCalledTimes(1);
 expect(generated.pending).toBe(0);
 const skipped = await curateStoryWiki({...input, generate});
 expect(skipped.unchanged).toBe(true);
 expect(generate).toHaveBeenCalledTimes(1);
});
