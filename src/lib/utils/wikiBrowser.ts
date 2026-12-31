/**
 * Pure link, search and graph helpers used by the Explore wiki browser.
 */

export interface WikiBrowserPage {
	path: string;
	title: string;
	layer: string;
	type?: string | null;
	tags?: string[];
	headings?: string[];
	links?: string[];
	backlinks?: string[];
	excerpt?: string;
	textChars?: number;
}

export interface WikiBrowserEdge {
	from: string;
	to: string;
}

export type WikiLayerFilter = 'all' | 'wiki' | 'sources' | string;

export function filterWikiPages<T extends WikiBrowserPage>(
	pages: readonly T[],
	options: { query?: string | null; layer?: WikiLayerFilter | null } = {},
): T[] {
	const layer = (options.layer ?? 'all').trim().toLowerCase();
	const query = (options.query ?? '').trim().toLowerCase();
	const tokens = query.split(/\s+/).filter(Boolean);
	return pages.filter((page) => {
		if (!layer || layer === 'all') {
			// No layer filter.
		} else if (layer === 'sources') {
			if (page.layer !== 'raw') return false;
		} else if (layer === 'wiki') {
			if (page.layer !== 'wiki') return false;
		} else if (page.layer !== layer) {
			return false;
		}
		if (tokens.length === 0) return true;
		const haystack = [
			page.title,
			page.path,
			page.layer,
			page.type ?? '',
			...(page.tags ?? []),
			...(page.headings ?? []),
			page.excerpt ?? '',
		].join('\n').toLowerCase();
		return tokens.every((token) => haystack.includes(token));
	}).sort((a, b) => {
		if (tokens.length > 0) {
			const titleA = a.title.toLowerCase();
			const titleB = b.title.toLowerCase();
			const startsA = tokens.every((token) => titleA.includes(token));
			const startsB = tokens.every((token) => titleB.includes(token));
			if (startsA !== startsB) return startsA ? -1 : 1;
		}
		return a.title.localeCompare(b.title) || a.path.localeCompare(b.path);
	});
}

/** Prefer the vault index, then synthesis, then the first available page. */
export function defaultWikiPagePath(pages: readonly WikiBrowserPage[]): string | null {
	if (pages.length === 0) return null;
	const index = pages.find((page) => page.path === 'index.md')
		?? pages.find((page) => page.title.trim().toLowerCase() === 'index');
	if (index) return index.path;
	const synthesis = pages.find((page) => page.path === 'synthesis.md')
		?? pages.find((page) => page.title.trim().toLowerCase() === 'synthesis');
	if (synthesis) return synthesis.path;
	return pages[0]?.path ?? null;
}

export { buildLocalWikiGraph, type WikiGraph, type WikiGraphNode } from './wikiGraph';
