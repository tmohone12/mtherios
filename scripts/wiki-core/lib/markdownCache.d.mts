export interface MarkdownCacheEntry {
	root: string;
	relPath: string;
	absPath: string;
	signature: string;
	size: number;
	updatedAt: string;
	raw: string;
	vault: { frontmatter: Record<string, unknown>; body: string };
	curated: { meta: Record<string, unknown>; body: string };
	vaultPage?: unknown;
}

export interface MarkdownCacheStats {
	entries: number;
	chars: number;
	maxEntries: number;
	maxChars: number;
}

export interface MarkdownCache {
	read(rootDir: string, relPath: string): Promise<MarkdownCacheEntry | null>;
	invalidate(rootDir: string, relPath?: string): void;
	clearRoot(rootDir?: string): void;
	pruneRoot(rootDir: string, activeRelPaths: Iterable<string>, options?: { prefix?: string }): void;
	stats(rootDir?: string): MarkdownCacheStats;
}

export function createMarkdownCache(options?: { maxEntries?: number; maxChars?: number }): MarkdownCache;
export const storyMarkdownCache: MarkdownCache;
export function readStoryMarkdown(rootDir: string, relPath: string): Promise<MarkdownCacheEntry | null>;
export function clearStoryMarkdownCache(rootDir?: string): void;
export function pruneStoryMarkdownCache(rootDir: string, activeRelPaths: Iterable<string>, options?: { prefix?: string }): void;
export function getStoryMarkdownCacheStats(rootDir?: string): MarkdownCacheStats;
export function parseVaultMarkdown(markdown: string): { frontmatter: Record<string, unknown>; body: string };
export function parseCuratedMarkdown(markdown: string): { meta: Record<string, unknown>; body: string };
