/**
 * Read-only browser data for a generated story wiki vault.
 *
 * The only vault this module will read is the story-scoped directory derived from a validated
 * story id. It never accepts a filesystem path, never materializes or edits files, and only
 * returns relative paths inside that vault. The API that serves this data stays behind the
 * GM-only Explore surface; the player views never import it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getMtheriosAppConfig, type MtheriosAppConfig } from '$lib/server/app/config';
import { getDb } from '$lib/server/db/client';
import { stories } from '$lib/server/db/schema';
import { storyScopedSegment } from './storyIdentity';
import { loadVault, stripMarkdown, type VaultPage as RawVaultPage } from '../../../../scripts/wiki-core/lib/vault.mjs';

export class StoryWikiNotFoundError extends Error {
	override name = 'StoryWikiNotFoundError';
}

export class StoryWikiRequestError extends Error {
	override name = 'StoryWikiRequestError';
}

export interface WikiLinkEntry {
	title: string;
	/** Resolved relative page path, or null when the link has no matching page. */
	path: string | null;
}

export interface WikiPageReference {
	path: string;
	title: string;
}

export interface WikiSourceReference {
	id: string;
	path: string;
	title: string;
}

export interface WikiPageSummary {
	path: string;
	title: string;
	layer: string;
	type: string | null;
	tags: string[];
	headings: string[];
	links: string[];
	backlinks: string[];
	unresolvedLinkCount: number;
	excerpt: string;
	textChars: number;
	updatedAt: string;
}

export interface WikiPageDetail extends Omit<WikiPageSummary, 'links'> {
	markdown: string;
	links: WikiLinkEntry[];
	backlinkPages: WikiPageReference[];
	sources: WikiSourceReference[];
}

export interface WikiGraphEdge {
	from: string;
	to: string;
}

export interface StoryWikiBrowserResponse {
	storyId: string;
	storyTitle: string;
	exists: boolean;
	pages: WikiPageSummary[];
	edges: WikiGraphEdge[];
	layerCounts: Record<string, number>;
	page: WikiPageDetail | null;
	meta: {
		title: string | null;
		generatedAt: string | null;
		serverVersion: number | null;
	};
}

function isEnoent(error: unknown): boolean {
	return (error as { code?: string } | null)?.code === 'ENOENT';
}

function uniqueStrings(values: Iterable<string> | null | undefined): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values ?? []) {
		if (typeof value !== 'string') continue;
		const clean = value.trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

function scalarString(value: unknown): string {
	return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function sourceIdsFromFrontmatter(frontmatter: Record<string, unknown>): string[] {
	const ids: string[] = [];
	const add = (value: unknown) => {
		if (typeof value === 'string' && value.trim()) ids.push(value.trim());
		else if (Array.isArray(value)) {
			for (const item of value) if (typeof item === 'string' && item.trim()) ids.push(item.trim());
		}
	};
	add(frontmatter.first_seen_entry_id);
	add(frontmatter.source_refs);
	add(frontmatter.source_entry_ids);
	add(frontmatter.sourceEntryIds);
	add(frontmatter.source_entries);
	add(frontmatter.entryId);
	return uniqueStrings(ids);
}

export function normalizeStoryId(value: string | null | undefined): string {
	const storyId = String(value ?? '').trim();
	if (!storyId) throw new StoryWikiRequestError('storyId is required.');
	if (storyId.length > 200 || /[\u0000-\u001f\u007f]/.test(storyId)) {
		throw new StoryWikiRequestError('storyId is invalid.');
	}
	return storyId;
}

/** The generated vault directory for a story. Never accepts a caller-supplied path. */
export function storyWikiVaultRoot(
	storyId: string,
	config: MtheriosAppConfig = getMtheriosAppConfig(),
): string {
	const cleanId = normalizeStoryId(storyId);
	const storiesRoot = path.resolve(config.vaultRoot, 'stories');
	const candidate = path.resolve(storiesRoot, storyScopedSegment(cleanId));
	const relative = path.relative(storiesRoot, candidate);
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new StoryWikiRequestError('Story vault path is outside the vault root.');
	}
	return candidate;
}

async function readManifestMeta(root: string): Promise<StoryWikiBrowserResponse['meta']> {
	try {
		const raw = await fs.readFile(path.join(root, '.mtherios', 'story-vault.json'), 'utf8');
		const record = JSON.parse(raw) as Record<string, unknown>;
		return {
			title: typeof record.storyTitle === 'string' && record.storyTitle.trim() ? record.storyTitle.trim() : null,
			generatedAt: typeof record.generatedAt === 'string' && record.generatedAt.trim() ? record.generatedAt.trim() : null,
			serverVersion: typeof record.serverVersion === 'number' && Number.isFinite(record.serverVersion) ? record.serverVersion : null,
		};
	} catch (error) {
		if (!isEnoent(error)) {
			// A malformed or unreadable manifest must not hide the markdown pages.
			console.warn('[wiki-browser] Could not read story vault manifest:', error instanceof Error ? error.message : error);
		}
		return { title: null, generatedAt: null, serverVersion: null };
	}
}

async function directoryExists(root: string): Promise<boolean> {
	try {
		const info = await fs.stat(root);
		return info.isDirectory();
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

function summaryForPage(page: RawVaultPage, byPath: Map<string, RawVaultPage>): WikiPageSummary {
	const resolvedLinks = uniqueStrings(page.resolvedLinks ?? []).filter((relPath) => byPath.has(relPath));
	const backlinks = uniqueStrings(page.backlinks ?? []).filter((relPath) => byPath.has(relPath));
	const plain = (
		typeof page.plainText === 'string' ? page.plainText : stripMarkdown(page.body ?? '')
	).replace(/\s+/g, ' ').trim();
	return {
		path: page.relPath,
		title: page.title,
		layer: page.layer,
		type: scalarString(page.frontmatter.type) || null,
		tags: page.tags,
		headings: uniqueStrings(page.headings ?? []),
		links: resolvedLinks,
		backlinks,
		unresolvedLinkCount: page.linkDetails.filter(link => link.status !== 'resolved').length,
		excerpt: plain.slice(0, 240),
		textChars: plain.length,
		updatedAt: typeof page.updatedAt === 'string' ? page.updatedAt : '',
	};
}

function pageDetail(
	page: RawVaultPage,
	byPath: Map<string, RawVaultPage>,
	summary: WikiPageSummary,
	rawSourcesByEntryId: Map<string, WikiPageReference>,
): WikiPageDetail {
	const links = page.linkDetails.map(link => ({
		title: link.target, path: link.status === 'resolved' ? link.path : null,
	}));
	const backlinkPages: WikiPageReference[] = summary.backlinks.map((relPath) => ({
		path: relPath,
		title: byPath.get(relPath)?.title ?? relPath,
	}));
	const sourceIds = sourceIdsFromFrontmatter(page.frontmatter);
	const sources: WikiSourceReference[] = [];
	const seenSources = new Set<string>();
	for (const id of sourceIds) {
		const source = rawSourcesByEntryId.get(id);
		if (!source || source.path === page.relPath || seenSources.has(source.path)) continue;
		seenSources.add(source.path);
		sources.push({ id, path: source.path, title: source.title });
	}
	return {
		...summary,
		markdown: page.body ?? page.raw ?? '',
		links,
		backlinkPages,
		sources,
	};
}

/**
 * Reads a vault directory that the caller already resolved and scoped.
 * Exported for focused filesystem tests; request handlers must use readStoryWikiBrowser.
 */
export async function readStoryWikiVault(
	root: string,
	storyId: string,
	options: { page?: string | null; storyTitle?: string | null } = {},
): Promise<StoryWikiBrowserResponse> {
	const cleanId = normalizeStoryId(storyId);
	const manifest = await readManifestMeta(root);
	const baseTitle = options.storyTitle?.trim() || manifest.title || cleanId;
	const exists = await directoryExists(root);
	if (!exists) {
		return {
			storyId: cleanId,
			storyTitle: baseTitle,
			exists: false,
			pages: [],
			edges: [],
			layerCounts: {},
			page: null,
			meta: manifest,
		};
	}

	const vault = await loadVault(root);
	const { byPath } = vault;
	const summaries = vault.pages
		.map((page) => summaryForPage(page, byPath))
		.sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));

	const edges: WikiGraphEdge[] = summaries.flatMap(page =>
		page.links.map(to => ({ from: page.path, to })));

	const layerCounts: Record<string, number> = {};
	for (const page of summaries) layerCounts[page.layer] = (layerCounts[page.layer] ?? 0) + 1;

	let detail: WikiPageDetail | null = null;
	const requestedPage = options.page?.trim();
	if (requestedPage) {
		const page = byPath.get(requestedPage);
		if (!page) throw new StoryWikiNotFoundError(`Wiki page not found: ${requestedPage}`);
		const rawSourcesByEntryId = new Map<string, WikiPageReference>();
		for (const candidate of vault.pages) {
			if (candidate.layer !== 'raw') continue;
			const entryId = scalarString(candidate.frontmatter.entryId) || scalarString(candidate.frontmatter.entry_id);
			if (entryId) rawSourcesByEntryId.set(entryId, { path: candidate.relPath, title: candidate.title });
		}
		detail = pageDetail(page, byPath, summaries.find(item => item.path === requestedPage)!, rawSourcesByEntryId);
	}

	return {
		storyId: cleanId,
		storyTitle: baseTitle,
		exists: true,
		pages: summaries,
		edges,
		layerCounts,
		page: detail,
		meta: { ...manifest, title: manifest.title ?? baseTitle },
	};
}

async function lookupStoryTitle(storyId: string): Promise<string> {
	const [story] = await getDb()
		.select({ id: stories.id, title: stories.title })
		.from(stories)
		.where(eq(stories.id, storyId))
		.limit(1);
	if (!story) throw new StoryWikiNotFoundError(`Story not found: ${storyId}`);
	return story.title?.trim() || storyId;
}

/** Read-only story-scoped wiki browser response for the GET route. */
export async function readStoryWikiBrowser(
	storyId: string,
	options: { page?: string | null } = {},
	config: MtheriosAppConfig = getMtheriosAppConfig(),
): Promise<StoryWikiBrowserResponse> {
	const cleanId = normalizeStoryId(storyId);
	const storyTitle = await lookupStoryTitle(cleanId);
	const root = storyWikiVaultRoot(cleanId, config);
	return readStoryWikiVault(root, cleanId, { page: options.page, storyTitle });
}
