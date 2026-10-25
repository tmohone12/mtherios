import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/services/storySync', () => ({ downloadStoryAsJson: vi.fn() }));
vi.mock('$lib/services/wikiExport', () => ({ downloadStoryAsWiki: vi.fn() }));
vi.mock('$lib/services/storyVault', () => ({ downloadStoryVaultArchive: vi.fn() }));
vi.mock('$lib/services/database', () => ({ getChapters: vi.fn(async () => []), getArcs: vi.fn(async () => []), getSagas: vi.fn(async () => []) }));
import { downloadStoryVaultArchive } from '$lib/services/storyVault';
import { downloadStoryAsWiki } from '$lib/services/wikiExport';
import { chapterMemoryExport, exportChapterMemory, exportWikiVault, storySlug } from './storyExports';
import type { Arc, Chapter, Saga } from '$lib/types';

describe('story export file names', () => {
	it.each([
		['The Song of Ice & Fire: 297 AC', 'the-song-of-ice-fire-297-ac'],
		['  --Torren Sand--  ', 'torren-sand'],
		['Ünïcode Ŝtory', 'n-code-tory'],
		['A very long title that keeps going past the limit', 'a-very-long-title-that-keeps-g'],
		['Ends on a break at thirty chars here', 'ends-on-a-break-at-thirty-char'],
		['Trailing hyphen cut at twenty-9 x', 'trailing-hyphen-cut-at-twenty'],
		['', 'story'],
		['!!!', 'story'],
		[null, 'story'],
		[undefined, 'story'],
	])('slugs %j as %j', (title, slug) => {
		expect(storySlug(title)).toBe(slug);
	});

	it('respects a custom length', () => {
		expect(storySlug('Night chronicle', 5)).toBe('night');
		expect(storySlug('Night chronicle', 6)).toBe('night');
	});
});

describe('story exports', () => {
	it('exports the server vault for a server story and the browser wiki otherwise', async () => {
		await exportWikiVault({ id: 'local_1', serverStoryId: 'story_1' });
		expect(downloadStoryVaultArchive).toHaveBeenCalledWith('story_1');
		await exportWikiVault({ id: 'local_2', serverStoryId: undefined });
		expect(downloadStoryAsWiki).toHaveBeenCalledWith('local_2');
	});

	it('refuses to export chapters and arcs before there are arcs', async () => {
		await expect(exportChapterMemory({ id: 'local_1', title: 'A story' })).rejects.toThrow('no arcs');
	});

	it('writes the same sagas, arcs and chapters shape the World drawer wrote', () => {
		const arc = { id: 'arc_1', arcNumber: 1, title: 'Arrival', chapterRange: '1-2', chapterIds: ['ch_2', 'ch_1'], summary: 'S', keyPlotPoints: ['k'], characterArcs: ['c'], unresolvedThreads: ['u'], emotionalProgression: 'e' } as unknown as Arc;
		const saga = { id: 'saga_1', sagaNumber: 1, title: 'Saga', arcIds: ['arc_1'], arcRange: 'Arc 1', summary: 'Long' } as unknown as Saga;
		const chapter = (number: number) => ({ id: `ch_${number}`, number, title: `C${number}`, summary: 's', characters: [], locations: [], emotionalTone: 't', keywords: [], entryCount: 3 }) as unknown as Chapter;
		const data = chapterMemoryExport({ title: 'Night', sagas: [saga], arcs: [arc], chapters: [chapter(2), chapter(1)], exportedAt: new Date('2026-10-22T00:00:00.000Z') });
		expect(Object.keys(data)).toEqual(['storyTitle', 'exportedAt', 'sagas', 'arcs', 'chapters']);
		expect(data.storyTitle).toBe('Night');
		expect(data.exportedAt).toBe('2026-10-22T00:00:00.000Z');
		expect(data.sagas).toEqual([{ sagaNumber: 1, title: 'Saga', span: 'Arc 1 · Chapters 1–2', summary: 'Long' }]);
		expect(Object.keys(data.arcs[0])).toEqual(['arcNumber', 'title', 'chapterRange', 'summary', 'keyPlotPoints', 'characterArcs', 'unresolvedThreads', 'emotionalProgression']);
		expect(data.chapters.map(c => c.number)).toEqual([1, 2]);
		expect(Object.keys(data.chapters[0])).toEqual(['number', 'title', 'summary', 'characters', 'locations', 'emotionalTone', 'keywords', 'entryCount']);
	});
});
