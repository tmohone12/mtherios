import { exactSearch, followGraph, stripMarkdown } from './vault.mjs';

function pageText(page) {
	if (!page) return '';
	if (typeof page.text === 'string') return page.text.replace(/\s+/g, ' ').slice(0, 800);
	return stripMarkdown(page.body ?? '').replace(/\s+/g, ' ').slice(0, 800);
}

/**
 * Local Markdown-first search. No vector store or embedding provider is consulted;
 * ranking comes from titles, aliases, paths, headings and page text.
 */
export async function searchVault(vault, query, {
	limit = 8,
	followDepth = 1,
	exact = false,
	layer = null,
} = {}) {
	const searchPages = layer ? (vault.pages ?? []).filter((page) => page.layer === layer) : (vault.pages ?? []);
	const searchView = layer
		? { ...vault, pages: searchPages, byPath: new Map(searchPages.map((page) => [page.relPath, page])) }
		: vault;
	const exactRows = exactSearch(searchView, query, limit, { exact });
	const merged = mergeResults(searchView, [], exactRows, limit);
	const results = merged.map((row) => {
		const graph = followGraph(vault, row.path, followDepth);
		const page = vault.byPath?.get(row.path);
		return {
			path: row.path,
			title: row.title,
			score: row.score,
			semanticScore: 0,
			exactScore: row.exactScore,
			layer: row.layer,
			visibility: page?.visibility ?? 'public',
			gmOnly: Boolean(page?.gmOnly),
			aliases: page?.aliases ?? [],
			links: graph.start?.resolvedLinks ?? page?.resolvedLinks ?? [],
			backlinks: graph.start?.backlinks ?? page?.backlinks ?? [],
			neighbors: graph.nodes
				.filter((node) => node.page.relPath !== row.path)
				.map((node) => ({ path: node.page.relPath, title: node.page.title, distance: node.distance })),
			text: row.text || pageText(page),
		};
	});

	return {
		query,
		semanticError: null,
		searchMode: 'local-lexical',
		results,
	};
}

export function mergeResults(vault, semanticRows, exactRows, limit) {
	const byPath = new Map();

	for (const row of semanticRows ?? []) {
		const payload = row.payload ?? {};
		const relPath = payload.path;
		if (!relPath) continue;
		if (!vault.byPath.has(relPath)) continue;
		const current = byPath.get(relPath) ?? {
			path: relPath,
			title: payload.title ?? relPath,
			layer: payload.layer ?? 'unknown',
			text: payload.text ?? '',
			semanticScore: 0,
			exactScore: 0,
		};
		current.semanticScore = Math.max(current.semanticScore, row.score ?? 0);
		if (!current.text && payload.text) current.text = payload.text;
		byPath.set(relPath, current);
	}

	for (const row of exactRows ?? []) {
		const page = row.page;
		const relPath = page.relPath;
		const current = byPath.get(relPath) ?? {
			path: relPath,
			title: page.title,
			layer: page.layer,
			text: '',
			semanticScore: 0,
			exactScore: 0,
		};
		current.exactScore = Math.max(current.exactScore, row.score / 20);
		if (!current.text) current.text = pageText(page);
		byPath.set(relPath, current);
	}

	return [...byPath.values()]
		.map((row) => {
			const page = vault.byPath.get(row.path);
			return {
				...row,
				title: page?.title ?? row.title,
				layer: page?.layer ?? row.layer,
				text: page ? pageText(page) : row.text,
				score: row.semanticScore + row.exactScore,
			};
		})
		.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
		.slice(0, limit);
}
