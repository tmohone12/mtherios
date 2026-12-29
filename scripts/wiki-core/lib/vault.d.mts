export function stripMarkdown(markdown: string): string;
export interface VaultPage {
	relPath: string;
	absPath?: string;
	title: string;
	titleKey?: string;
	body: string;
	raw: string;
	layer: string;
	type?: string | null;
	frontmatter: Record<string, unknown>;
	aliases?: string[];
	aliasKeys?: string[];
	headings: string[];
	links: string[];
	tags: string[];
	visibility?: string;
	gmOnly?: boolean;
	curated?: boolean;
	linkDetails: Array<
		| { target: string; status: 'resolved'; path: string; candidates: string[] }
		| { target: string; status: 'broken' | 'ambiguous'; candidates: string[] }
	>;
	resolvedLinks: string[];
	brokenLinks?: string[];
	ambiguousLinks?: Array<{ target: string; candidates: string[] }>;
	backlinks: string[];
	plainText?: string;
	updatedAt: string;
}
export function parseFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string };
export function loadVault(rootDir: string): Promise<{
	pages: VaultPage[];
	byPath: Map<string, VaultPage>;
	titleToPath: Map<string, string>;
}>;

export {
	clearStoryMarkdownCache,
	createMarkdownCache,
	getStoryMarkdownCacheStats,
	parseCuratedMarkdown,
	parseVaultMarkdown,
	pruneStoryMarkdownCache,
	readStoryMarkdown,
	storyMarkdownCache,
} from './markdownCache.mjs';
export type {
	MarkdownCache,
	MarkdownCacheEntry,
	MarkdownCacheStats,
} from './markdownCache.mjs';
