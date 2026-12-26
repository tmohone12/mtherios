import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'node_modules' || entry.name === '.svelte-kit') continue;
			found.push(...sourceFiles(full));
		} else if (/\.(?:ts|js|mjs|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
			found.push(full);
		}
	}
	return found;
}

const read = (relativePath: string) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('retired standalone lorebook file importer', () => {
	it('removes the importer module, component, dead logger and buffered wizard path', () => {
		for (const removed of [
			'src/lib/components/lorebook/LorebookImport.svelte',
			'src/lib/services/lorebookImporter.ts',
			'src/lib/services/ai/core/config.ts',
		]) {
			expect(fs.existsSync(path.join(root, removed)), removed).toBe(false);
		}
		expect(fs.existsSync(path.join(root, 'src/lib/components/lorebook'))).toBe(false);

		const forbidden = /\b(?:lorebookImporter|LorebookImport|parseLorebook|parseAventuraLorebook|convertToEntries|getImportSummary|previewLorebook|groupEntriesByType|extractEmbeddedLorebook|createLogger|importedFileEntries)\b/;
		const staleCopy = ['Import a lorebook', 'SillyTavern and Aventura', 'storyId="buffer"', 'buffered lorebook'];
		const offenders = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'scripts'))]
			.filter((file) => {
				const source = fs.readFileSync(file, 'utf8');
				return forbidden.test(source) || staleCopy.some(text => source.includes(text));
			})
			.map((file) => path.relative(root, file));
		expect(offenders).toEqual([]);
	});

	it('keeps manual starting lore, Import instead and the shared save portability owners', () => {
		const wizard = read('src/lib/components/wizard/OnboardingWizard.svelte');
		for (const kept of [
			'Import instead', '<ImportDialog', 'onImported={handleImported}', 'Add lore entry',
			'bind:value={entry.name}', 'bind:value={entry.content}', 'bind:value={entry.keywords}',
			'addManualLoreDraft', 'removeManualLoreDraft', 'buildManualLoreEntries', 'saveCanonicalLorebookEntry',
		]) {
			expect(wizard, kept).toContain(kept);
		}
		expect(wizard).not.toContain('Import a lorebook');
		expect(wizard).toContain('Optional. Add entries the story should remember.');

		for (const kept of [
			'src/lib/components/library/ImportDialog.svelte',
			'src/lib/components/library/importFlow.ts',
			'src/lib/components/database/LoreEntryPreview.svelte',
			'src/lib/components/story/WorldSheet.svelte',
			'src/lib/components/story/WorldDrawer.svelte',
			'src/lib/components/story/MemoryProcessingStatus.svelte',
			'src/lib/contracts/worldSeed.ts',
			'src/lib/services/canonicalWrites.ts',
			'src/lib/services/storySync.ts',
			'src/lib/services/wikiImport.ts',
		]) {
			expect(fs.existsSync(path.join(root, kept)), kept).toBe(true);
		}

		const dialog = read('src/lib/components/library/ImportDialog.svelte');
		expect(dialog).toContain('A story or world database (.json), or a wiki archive (.zip).');
		expect(dialog).toContain('importStoryFromJson');
		expect(dialog).toContain('importStoryFromWiki');
		expect(dialog).toContain('requestCampaignReview');
		expect(dialog).not.toMatch(/lorebook/i);

		const flow = read('src/lib/components/library/importFlow.ts');
		expect(flow).toContain('export function detectImportKind');
		expect(flow).toContain('export async function readImportFile');

		const seed = read('src/lib/contracts/worldSeed.ts');
		expect(seed).toContain('export function previewWorldSeedSource');
		expect(seed).toContain("sourceType: 'sillytavern_lorebook'");
		expect(seed).toContain('function parseSillyTavernLorebook');

		const recovery = read('src/lib/components/story/MemoryProcessingStatus.svelte');
		expect(recovery).toContain('function recoverMissingSource');
		expect(recovery).toContain('Recover 3 recent turns');
		expect(recovery).toContain('Queueing recovery');

		expect(read('src/lib/services/canonicalWrites.ts')).toContain('export async function saveCanonicalLorebookEntry');
	});
});
