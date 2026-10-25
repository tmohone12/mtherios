/**
 * The three story exports behind the story ⋮ › Export group. Each function throws on failure;
 * the caller shows the message as a danger notice.
 */

import { downloadStoryAsJson } from '$lib/services/storySync';
import { downloadStoryAsWiki } from '$lib/services/wikiExport';
import { downloadStoryVaultArchive } from '$lib/services/storyVault';
import { getArcs, getChapters, getSagas } from '$lib/services/database';
import { sagaSpan } from '$lib/utils/sagaDisplay';
import type { Arc, Chapter, Saga, Story } from '$lib/types';

/** A file-name slug: lowercase letters and digits joined by single hyphens, at most `maxLength` long. */
export function storySlug(title: string | null | undefined, maxLength = 30): string {
	const slug = (title ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, maxLength)
		.replace(/-+$/, '');
	return slug || 'story';
}

/** Story file (.json): the full browser story export. */
export async function exportStoryJson(storyId: string): Promise<void> {
	await downloadStoryAsJson(storyId);
}

/** Wiki vault (.zip): the server's story vault, or the browser wiki export for a browser-only story. */
export async function exportWikiVault(story: Pick<Story, 'id' | 'serverStoryId'>): Promise<void> {
	if (story.serverStoryId) await downloadStoryVaultArchive(story.serverStoryId);
	else await downloadStoryAsWiki(story.id);
}

/** The JSON the World drawer's 'Export arcs JSON' wrote: sagas, arcs and chapters, in that shape. */
export function chapterMemoryExport(input: { title: string | null | undefined; sagas: Saga[]; arcs: Arc[]; chapters: Chapter[]; exportedAt?: Date }) {
	const chapters = [...input.chapters].sort((a, b) => a.number - b.number);
	return {
		storyTitle: input.title ?? 'Untitled',
		exportedAt: (input.exportedAt ?? new Date()).toISOString(),
		sagas: input.sagas.map(s => ({ sagaNumber: s.sagaNumber, title: s.title, span: sagaSpan(s, input.arcs, chapters), summary: s.summary })),
		arcs: input.arcs.map(a => ({
			arcNumber: a.arcNumber,
			title: a.title,
			chapterRange: a.chapterRange,
			summary: a.summary,
			keyPlotPoints: a.keyPlotPoints,
			characterArcs: a.characterArcs,
			unresolvedThreads: a.unresolvedThreads,
			emotionalProgression: a.emotionalProgression,
		})),
		chapters: chapters.map(c => ({
			number: c.number,
			title: c.title,
			summary: c.summary,
			characters: c.characters,
			locations: c.locations,
			emotionalTone: c.emotionalTone,
			keywords: c.keywords,
			entryCount: c.entryCount,
		})),
	};
}

function downloadJson(data: unknown, filename: string) {
	const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

/** Chapters & arcs (.json): loads the story's chapters, arcs and sagas and downloads them. */
export async function exportChapterMemory(story: Pick<Story, 'id' | 'title'>): Promise<void> {
	const [chapters, arcs, sagas] = await Promise.all([getChapters(story.id), getArcs(story.id), getSagas(story.id)]);
	if (arcs.length === 0) throw new Error('This story has no arcs to export yet.');
	downloadJson(chapterMemoryExport({ title: story.title, sagas, arcs, chapters }), `${storySlug(story.title)}-arcs.json`);
}
