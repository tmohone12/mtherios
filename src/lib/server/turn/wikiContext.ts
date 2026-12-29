import fs from 'node:fs/promises';
import path from 'node:path';
import type { TurnRequest } from '$lib/contracts/memory';
import { contextWiki } from '$lib/server/wiki/wikiCore';
import { buildEngineCacheKey, engineCacheDependencyHash, readEngineCacheSegment, recordEngineCacheSegment, type EngineCacheRepository } from '$lib/server/engine/cache';
import type { TurnContext } from './context';
import { ensureFreshStoryVault, readStoryVaultManifest, resolveWikiTarget } from '$lib/server/wiki/storyVault';
import { getMtheriosAppConfig } from '$lib/server/app/config';
import { hashText, asRecord, asStringArray, asNumber } from './turnValues';
import { WIKI_PREFETCH_PATTERN, KNOWLEDGE_ACTION_PATTERN, SCENE_CHECK_PATTERN, isOutOfCharacterTurn, textReferencesName, entityAliases, uniqueStrings } from './turnSignals';
import { parseCuratedMarkdown, pruneStoryMarkdownCache, readStoryMarkdown } from '../../../../scripts/wiki-core/lib/markdownCache.mjs';


export interface WikiPrefetchSignals {
	retrievedNodeCount?: number;
	retrievalTrace?: Array<{ included: boolean; signals: string[] }>;
	mentionedWorldEntityCount?: number;
}

export function shouldPrefetchWikiContext(
	request: Pick<TurnRequest, 'playerText' | 'actionType' | 'clientContext'>,
	signals?: WikiPrefetchSignals,
): boolean {
	if (isOutOfCharacterTurn(request)) return false;
	// Economy keeps the canonical timeline and local recall. Save the optional wiki
	// lookup for a lore or research question, leaving explicit tool use available.
	if (request.clientContext?.economyMode && !WIKI_PREFETCH_PATTERN.test(request.playerText)
		&& !KNOWLEDGE_ACTION_PATTERN.test(request.playerText)) return false;
	// Ordinary scenes need setting context too, even without an explicit lore question.
	if (!signals) return true;
	if (WIKI_PREFETCH_PATTERN.test(request.playerText)) return true;
	if (!KNOWLEDGE_ACTION_PATTERN.test(request.playerText)) return false;
	const retrievalFoundRelevantEvidence = (signals.retrievalTrace ?? []).some((item) => item.included
		&& item.signals.some((signal) => /^(?:keyword|vector)\b/i.test(signal)));
	return (signals.mentionedWorldEntityCount ?? 0) > 0
		|| retrievalFoundRelevantEvidence
		|| signals.retrievedNodeCount === 0;
}

export function wikiContextMaxChars(request: Pick<TurnRequest, 'playerText' | 'actionType'>): number {
	return WIKI_PREFETCH_PATTERN.test(request.playerText) || KNOWLEDGE_ACTION_PATTERN.test(request.playerText)
		? WIKI_CONTEXT_MAX_CHARS
		: WIKI_SCENE_CONTEXT_MAX_CHARS;
}


export interface CuratedWikiAnchors {
	/** Actors selected for this scene, including Decisions route selections when available. */
	selectedActorIds?: string[];
	/** Current scene location canonical ID. */
	locationId?: string | null;
	/** Direct entities referenced by the action or scene selection. */
	directEntityIds?: string[];
}

export interface CuratedWikiPage {
	path: string;
	title: string;
	body: string;
	text: string;
	sourceIds: string[];
	links: string[];
	backlinks: string[];
	revision: number;
}

export interface CuratedWikiGraphResult {
	hasCorpus: boolean;
	query: string;
	contextMarkdown: string;
	citations: string[];
	pageCount: number;
	seedCount: number;
	pages: Array<{ path: string; title: string; distance: number; sourceIds: string[] }>;
	excluded: Record<string, number>;
}

export interface ServerWikiContext {
	markdown: string;
	citations: string[];
	pageCount: number;
	seedCount: number;
	semanticError?: string | null;
	sourcePaths: string[];
	cacheHit?: boolean;
	vaultUnavailable?: boolean;
	/** True when curated GM synthesis pages were used as leads. */
	curatedGraph?: boolean;
}

type WikiContextLoader = () => Promise<unknown>;
type WikiContextSourceHasher = (sourcePaths: string[]) => Promise<string[]>;

interface LoadServerWikiContextCacheOptions {
	repository?: EngineCacheRepository;
	loadContext?: WikiContextLoader;
	sourceHash?: WikiContextSourceHasher;
	refreshVault?: () => Promise<unknown>;
	/** Use a matching existing story vault only, including on cache hits. */
	existingVersion?: number;
	exact?: boolean;
	inspection?: boolean;
	maxChars?: number;
	/** Direct story vault path for tests or explicit callers. */
	vaultPath?: string;
	/** Anchors used for graph-first curated synthesis retrieval. */
	graphAnchors?: CuratedWikiAnchors;
	storyRevision?: number;
	excludedSourceIds?: string[];
	/** When true, never fall back to legacy wiki context search. */
	curatedOnly?: boolean;
}
export const WIKI_CONTEXT_LIMIT = 8;
export const WIKI_CONTEXT_PAGE_LIMIT = 12;
export const WIKI_CONTEXT_PAGE_CHARS = 2400;
export const WIKI_CONTEXT_MAX_CHARS = 24_000;
const WIKI_SCENE_CONTEXT_MAX_CHARS = 8_000;
export const WIKI_CONTEXT_BUDGET_MS = 8_000;

export function emptyServerWikiContext(): ServerWikiContext {
	return {
		markdown: '',
		citations: [],
		pageCount: 0,
		seedCount: 0,
		sourcePaths: [],
		cacheHit: false,
	};
}

function extractServerWikiContext(result: unknown): ServerWikiContext {
	const record = asRecord(result);
	const pages = Array.isArray(record.pages)
		? record.pages
			.map((page) => asRecord(page))
			.map((page) => typeof page.path === 'string' ? page.path : '')
			.filter(Boolean)
		: [];
	return {
		markdown: typeof record.contextMarkdown === 'string' ? record.contextMarkdown : '',
		citations: asStringArray(record.citations),
		pageCount: asNumber(record.pageCount),
		seedCount: asNumber(record.seedCount),
		semanticError: typeof record.semanticError === 'string' ? record.semanticError : null,
		sourcePaths: [...new Set(pages)],
		cacheHit: false,
		...(record.curatedGraph === true ? { curatedGraph: true } : {}),
	};
}

function wikiContextCachePayload(context: ServerWikiContext): string {
	return JSON.stringify({
		markdown: context.markdown,
		citations: context.citations,
		pageCount: context.pageCount,
		seedCount: context.seedCount,
		semanticError: context.semanticError ?? null,
		sourcePaths: context.sourcePaths,
		...(context.curatedGraph ? { curatedGraph: true } : {}),
	});
}

function parseWikiContextCachePayload(value: string): ServerWikiContext | null {
	try {
		const record = asRecord(JSON.parse(value));
		const markdown = typeof record.markdown === 'string' ? record.markdown : '';
		if (!markdown.trim()) return null;
		return {
			markdown,
			citations: asStringArray(record.citations),
			pageCount: asNumber(record.pageCount),
			seedCount: asNumber(record.seedCount),
			semanticError: typeof record.semanticError === 'string' ? record.semanticError : null,
			sourcePaths: asStringArray(record.sourcePaths),
			cacheHit: true,
			...(record.curatedGraph === true ? { curatedGraph: true } : {}),
		};
	} catch {
		return null;
	}
}

function wikiContextCacheKey(storyId: string, query: string, maxChars = WIKI_CONTEXT_MAX_CHARS, exact = false,
	graphKey = ''): string {
	return buildEngineCacheKey({
		storyId,
		kind: 'wiki_context_pack',
		parts: [
			'turn-prepare',
			exact ? 'lore-seeds-exact-v1' : 'lore-seeds-v1',
			query,
			WIKI_CONTEXT_LIMIT,
			1,
			WIKI_CONTEXT_PAGE_LIMIT,
			WIKI_CONTEXT_PAGE_CHARS,
			maxChars,
			...(graphKey ? ['curated-graph-v2', graphKey] : []),
		],
	});
}

function isPathInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function hashWikiContextSourceFiles(storyId: string, sourcePaths: string[]): Promise<string[]> {
	if (sourcePaths.length === 0) return [];
	const config = getMtheriosAppConfig();
	const target = resolveWikiTarget({ storyId }, config);
	const root = path.resolve(target.vaultPath);
	const hashes: string[] = [];
	for (const sourcePath of sourcePaths) {
		const absolutePath = path.resolve(root, sourcePath);
		if (!isPathInside(root, absolutePath)) {
			hashes.push(engineCacheDependencyHash({ path: sourcePath, invalid: true }));
			continue;
		}
		try {
			const relativePath = path.relative(root, absolutePath).replace(/\\/g, '/');
			const document = await readStoryMarkdown(root, relativePath);
			if (!document) {
				hashes.push(engineCacheDependencyHash({
					path: sourcePath,
					missing: true,
					error: `ENOENT: no such file or directory, open '${absolutePath}'`,
				}));
				continue;
			}
			hashes.push(engineCacheDependencyHash({
				path: sourcePath,
				contentHash: hashText(document.raw),
			}));
		} catch (error) {
			hashes.push(engineCacheDependencyHash({
				path: sourcePath,
				missing: true,
				error: error instanceof Error ? error.message : String(error),
			}));
		}
	}
	return hashes;
}

export function buildSceneLoreQuery(ctx: Pick<TurnContext, 'story' | 'sceneLocationId' | 'entities' | 'locationLore'>, playerText: string): string {
	const locationId = ctx.sceneLocationId === undefined ? ctx.story.currentLocationId : ctx.sceneLocationId;
	const places = uniqueStrings([
		ctx.entities.find(entity => entity.id === locationId)?.name,
		...(ctx.locationLore?.chain.map(place => place.name) ?? []),
	]);
	return [playerText.slice(0, 1200), places.length ? `Scene setting: ${places.join('; ')}` : ''].filter(Boolean).join('\n');
}

export function buildAutomaticWikiQuery(ctx: Pick<TurnContext, 'story' | 'sceneLocationId' | 'entities' | 'locationLore'>, playerText: string): string {
	const setting = buildSceneLoreQuery(ctx, '');
	const namedWorldEntity = ctx.entities.some(entity => entity.type !== 'character'
		&& [entity.name, ...entityAliases(entity)].some(name => textReferencesName(playerText, name)));
	return setting && !namedWorldEntity && !WIKI_PREFETCH_PATTERN.test(playerText) && !KNOWLEDGE_ACTION_PATTERN.test(playerText) && !SCENE_CHECK_PATTERN.test(playerText)
		? setting
		: buildSceneLoreQuery(ctx, playerText);
}


const CURATED_DIR = 'curated';
const CURATED_STOP_WORDS = new Set([
	'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'to', 'of', 'in', 'on', 'at', 'by', 'with',
	'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'that', 'this', 'these', 'those', 'it', 'its',
	'he', 'she', 'they', 'them', 'his', 'her', 'their', 'you', 'your', 'i', 'me', 'my', 'we', 'our', 'not', 'no',
	'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could', 'should', 'about', 'into', 'over',
	'under', 'after', 'before', 'between', 'through', 'what', 'who', 'where', 'when', 'why', 'how', 'which',
]);
const CURATED_SUPERSEDED_STATUSES = new Set(['superseded', 'archived', 'retired', 'revoked', 'deleted', 'stale', 'draft', 'inactive']);

function curatedTokens(value: string): string[] {
	return [...new Set(String(value ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)
		.filter((token) => token.length >= 3 && !CURATED_STOP_WORDS.has(token)))];
}

export function parseCuratedFrontmatter(markdown: string): { meta: Record<string, unknown>; body: string } {
	return parseCuratedMarkdown(markdown);
}

function markdownText(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/\[\[(?:[^\]|]+\|)?([^\]]+)\]\]/g, '$1')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/[*_>#~-]/g, ' ')
		.replace(/[ 	]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function curatedTitle(meta: Record<string, unknown>, body: string, relPath: string): string {
	const title = meta.title ?? meta.name;
	if (typeof title === 'string' && title.trim()) return title.trim();
	const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
	if (heading) return heading;
	return path.posix.basename(relPath).replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim() || relPath;
}

function strictStringArray(value: unknown): string[] | null {
	if (value === undefined || value === null || value === '') return [];
	const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null;
	if (!list) return null;
	const out: string[] = [];
	for (const item of list) {
		if (typeof item !== 'string' || !item.trim()) return null;
		out.push(item.trim());
	}
	return [...new Set(out)];
}

function curatedRawLinks(value: unknown): string[] {
	if (value === undefined || value === null || value === '') return [];
	const list = Array.isArray(value) ? value : [value];
	return list.flatMap((item) => {
		if (typeof item === 'string') return [item.trim()];
		if (item && typeof item === 'object' && !Array.isArray(item)) {
			const record = item as Record<string, unknown>;
			return [record.path, record.href, record.target, record.link]
				.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
				.map((entry) => entry.trim());
		}
		return [];
	}).filter(Boolean);
}

function isSupersededCuratedMeta(meta: Record<string, unknown>, storyRevision?: number): boolean {
	if (meta.superseded === true || meta.superseded === 'true' || meta.retired === true || meta.revoked === true) return true;
	for (const key of ['status', 'state', 'lifecycle']) {
		const value = meta[key];
		if (typeof value === 'string' && CURATED_SUPERSEDED_STATUSES.has(value.trim().toLowerCase())) return true;
	}
	for (const key of ['supersededBy', 'replacedBy', 'retiredBy', 'deletedBy']) {
		const value = meta[key];
		if (typeof value === 'string' ? value.trim().length > 0 : Array.isArray(value) ? value.length > 0 : Boolean(value)) return true;
	}
	for (const key of ['supersededAtRevision', 'replacedAtRevision', 'retiredAtRevision']) {
		if (typeof meta[key] === 'number' && Number.isFinite(meta[key] as number)
			&& (storyRevision === undefined || (meta[key] as number) <= storyRevision)) return true;
	}
	return false;
}

function safeCuratedLinkTarget(pageRelPath: string, rawLink: string, known: Set<string>): string | null {
	let link = rawLink.trim();
	if (!link || link.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(link)) return null;
	link = link.split(/[?#]/, 1)[0].replace(/\\/g, '/').trim();
	if (!link || link.startsWith('/') || link.includes('\0')) return null;
	const normalizedLink = link.endsWith('.md') ? link : `${link}.md`;
	const candidates: string[] = [];
	if (normalizedLink.startsWith(CURATED_DIR + '/')) candidates.push(path.posix.normalize(normalizedLink));
	else {
		const base = path.posix.dirname(pageRelPath);
		candidates.push(path.posix.normalize(path.posix.join(base, normalizedLink)));
		candidates.push(path.posix.normalize(path.posix.join(CURATED_DIR, normalizedLink)));
	}
	for (const candidate of candidates) {
		if (!candidate.startsWith(CURATED_DIR + '/') || candidate.split('/').includes('..') || !candidate.endsWith('.md')) continue;
		if (known.has(candidate)) return candidate;
	}
	return null;
}

function bodyCuratedLinks(body: string, pageRelPath: string, known: Set<string>, titleMap: Map<string, string>): string[] {
	const links: string[] = [];
	for (const match of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
		const target = safeCuratedLinkTarget(pageRelPath, match[1], known);
		if (target) links.push(target);
	}
	for (const match of body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
		const title = match[1].trim().toLowerCase();
		const target = titleMap.get(title) ?? safeCuratedLinkTarget(pageRelPath, match[1], known);
		if (target) links.push(target);
	}
	return [...new Set(links)];
}

interface RawCuratedFile {
	relPath: string;
	body: string;
	meta: Record<string, unknown>;
	title: string;
}

async function readCuratedFiles(vaultPath: string, storyId: string, storyRevision: number | undefined,
	excludedSourceIds: Set<string>): Promise<{ hasCorpus: boolean; pages: Map<string, CuratedWikiPage>; excluded: Record<string, number> }> {
	const excluded = { crossStory: 0, visibility: 0, superseded: 0, revision: 0, malformed: 0, excludedSource: 0 };
	const root = path.resolve(vaultPath);
	const curatedRoot = path.join(root, CURATED_DIR);
	let entries;
	try {
		entries = await fs.readdir(curatedRoot, { withFileTypes: true });
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') {
			pruneStoryMarkdownCache(root, new Set(), { prefix: 'curated/' });
			return { hasCorpus: false, pages: new Map(), excluded };
		}
		throw error;
	}
	const files = entries
		.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md') && !entry.name.startsWith('.'))
		.map((entry) => `curated/${entry.name}`)
		.sort((a, b) => a.localeCompare(b));
	pruneStoryMarkdownCache(root, new Set(files), { prefix: 'curated/' });
	if (!files.length) return { hasCorpus: false, pages: new Map(), excluded };

	const rawPages: RawCuratedFile[] = [];
	const validBeforeLinks = new Map<string, RawCuratedFile>();
	for (const relPath of files) {
		const absolute = path.resolve(root, relPath);
		if (!isPathInside(curatedRoot, absolute)) { excluded.malformed++; continue; }
		try {
			const document = await readStoryMarkdown(root, relPath);
			if (!document) continue;
			const raw = document.raw;
			if (raw.length > 512_000) { excluded.malformed++; continue; }
			const { meta, body } = document.curated;
			if (String(meta.type ?? '').trim().toLowerCase() !== 'synthesis') { excluded.malformed++; continue; }
			if (String(meta.storyId ?? '').trim() !== storyId) { excluded.crossStory++; continue; }
			if (String(meta.visibility ?? '').trim().toLowerCase() !== 'gm') { excluded.visibility++; continue; }
			const sourceIds = strictStringArray(meta.sourceIds);
			if (!sourceIds) { excluded.malformed++; continue; }
			const revisionRaw = meta.revision;
			const revision = typeof revisionRaw === 'number' ? revisionRaw : typeof revisionRaw === 'string' && revisionRaw.trim() ? Number(revisionRaw) : NaN;
			if (!Number.isSafeInteger(revision) || revision < 0) { excluded.malformed++; continue; }
			const serverVersionRaw = meta.serverVersion;
			const serverVersion = typeof serverVersionRaw === 'number' ? serverVersionRaw
				: typeof serverVersionRaw === 'string' && serverVersionRaw.trim() ? Number(serverVersionRaw) : undefined;
			if (serverVersion !== undefined && (!Number.isSafeInteger(serverVersion) || serverVersion < 0)) { excluded.malformed++; continue; }
			const effectiveStoryRevision = serverVersion ?? revision;
			if (storyRevision !== undefined && effectiveStoryRevision > storyRevision) { excluded.revision++; continue; }
			if (typeof meta.validFromRevision === 'number' && storyRevision !== undefined && meta.validFromRevision > storyRevision) { excluded.revision++; continue; }
			if (typeof meta.validToRevision === 'number' && storyRevision !== undefined && storyRevision >= meta.validToRevision) { excluded.revision++; continue; }
			if (isSupersededCuratedMeta(meta, storyRevision)) { excluded.superseded++; continue; }
			if (sourceIds.some((id) => excludedSourceIds.has(id))) { excluded.excludedSource++; continue; }
			const managedBody = body.split('\n<!-- curator:end -->')[0].trim();
			const page = { relPath, body: managedBody, meta, title: curatedTitle(meta, managedBody, relPath) };
			rawPages.push(page);
			validBeforeLinks.set(relPath, page);
		} catch (error) {
			if ((error as { code?: string }).code === 'ENOENT') continue;
			excluded.malformed++;
		}
	}
	const known = new Set(validBeforeLinks.keys());
	const titleMap = new Map<string, string>();
	for (const page of rawPages) {
		titleMap.set(page.title.toLowerCase(), page.relPath);
		const basename = path.posix.basename(page.relPath, '.md').toLowerCase();
		if (!titleMap.has(basename)) titleMap.set(basename, page.relPath);
	}
	const pages = new Map<string, CuratedWikiPage>();
	for (const page of rawPages) {
		const sourceIds = strictStringArray(page.meta.sourceIds) ?? [];
		const rawLinks = [...curatedRawLinks(page.meta.links), ...bodyCuratedLinks(page.body, page.relPath, known, titleMap)];
		const links = [...new Set(rawLinks.flatMap((link) => {
			const target = safeCuratedLinkTarget(page.relPath, link, known);
			return target && target !== page.relPath ? [target] : [];
		}))];
		pages.set(page.relPath, {
			path: page.relPath,
			title: page.title,
			body: page.body.trim(),
			text: markdownText(page.body),
			sourceIds,
			links,
			backlinks: [],
			revision: Number(page.meta.revision),
		});
	}
	for (const page of pages.values()) {
		for (const target of page.links) {
			const linked = pages.get(target);
			if (linked && !linked.backlinks.includes(page.path)) linked.backlinks.push(page.path);
		}
	}
	for (const page of pages.values()) page.backlinks.sort((a, b) => a.localeCompare(b));
	return { hasCorpus: true, pages, excluded };
}

function anchorIdSets(anchors: CuratedWikiAnchors | undefined) {
	return {
		actors: new Set((anchors?.selectedActorIds ?? []).map((id) => id.trim()).filter(Boolean)),
		location: anchors?.locationId?.trim() ?? '',
		direct: new Set((anchors?.directEntityIds ?? []).map((id) => id.trim()).filter(Boolean)),
	};
}

function curatedAnchorScore(page: CuratedWikiPage, sets: ReturnType<typeof anchorIdSets>): number {
	const actor = page.sourceIds.some(id => sets.actors.has(id));
	const location = sets.location && page.sourceIds.includes(sets.location);
	const direct = page.sourceIds.some(id => sets.direct.has(id) && !sets.actors.has(id) && id !== sets.location);
	return (actor ? 10 : 0) + (location ? 7 : 0) + (direct ? 5 : 0);
}

function curatedKeywordScore(page: CuratedWikiPage, queryTokens: string[]): number {
	if (!queryTokens.length) return 0;
	const title = page.title.toLowerCase();
	const body = (page.text || page.body).toLowerCase().slice(0, 4000);
	let score = 0;
	for (const token of queryTokens) {
		if (title.split(/[^\p{L}\p{N}]+/u).includes(token)) score += 4;
		else if (body.includes(token)) score += 1;
	}
	return Math.min(score, 24);
}

/**
 * Graph-first retrieval over curator-emitted `curated/*.md` synthesis pages.
 * Pages are GM-only leads, never authoritative. Anchored pages come first; bounded
 * links and backlinks follow, then lexical text fallback fills the remaining budget.
 */
export async function loadCuratedWikiGraphContext(input: {
	storyId: string;
	vaultPath: string;
	query: string;
	storyRevision?: number;
	anchors?: CuratedWikiAnchors;
	excludedSourceIds?: string[];
	maxChars?: number;
	pageLimit?: number;
	pageChars?: number;
	followDepth?: number;
}): Promise<CuratedWikiGraphResult> {
	const maxChars = Math.max(800, input.maxChars ?? WIKI_CONTEXT_MAX_CHARS);
	const pageLimit = Math.max(1, Math.min(40, input.pageLimit ?? WIKI_CONTEXT_PAGE_LIMIT));
	const pageChars = Math.max(200, Math.min(8000, input.pageChars ?? WIKI_CONTEXT_PAGE_CHARS));
	const followDepth = Math.max(0, Math.min(2, input.followDepth ?? 1));
	const query = input.query.trim();
	const { hasCorpus, pages, excluded } = await readCuratedFiles(
		input.vaultPath, input.storyId, input.storyRevision, new Set(input.excludedSourceIds ?? []),
	);
	const empty: CuratedWikiGraphResult = {
		hasCorpus, query, contextMarkdown: '', citations: [], pageCount: 0, seedCount: 0, pages: [], excluded,
	};
	if (!hasCorpus || !pages.size) return empty;

	const anchors = anchorIdSets(input.anchors);
	const queryTokens = curatedTokens(query);
	const scored = [...pages.values()].map((page) => {
		const anchor = curatedAnchorScore(page, anchors);
		const keyword = curatedKeywordScore(page, queryTokens);
		return { page, anchor, keyword };
	});
	const byPath = new Map(scored.map(item => [item.page.path, item]));
	const selected = new Map<string, { page: CuratedWikiPage; distance: number; score: number }>();
	const select = (page: CuratedWikiPage, distance: number, score: number) => {
		if (selected.has(page.path) || selected.size >= pageLimit) return false;
		selected.set(page.path, { page, distance, score });
		return true;
	};
	const sortCandidates = (a: { page: CuratedWikiPage; score: number }, b: { page: CuratedWikiPage; score: number }) =>
		b.score - a.score || b.page.revision - a.page.revision || a.page.path.localeCompare(b.page.path);
	const isAtlas = (page: CuratedWikiPage) => path.posix.basename(page.path).toLowerCase() === 'atlas.md';

	// 1. Anchor pages to Decisions-selected actors, the current location and direct entities.
	// The atlas is a directory hub, not a substantive anchor.
	const anchorSeeds = scored.filter((item) => item.anchor > 0 && !isAtlas(item.page))
		.sort((a, b) => sortCandidates({ page: a.page, score: a.anchor * 10 + a.keyword },
			{ page: b.page, score: b.anchor * 10 + b.keyword }));
	for (const item of anchorSeeds) select(item.page, 0, item.anchor * 10 + item.keyword);

	// 2. Follow bounded relevant links and backlinks before any text fallback.
	let frontier = [...selected.values()].map((entry) => entry.page.path);
	for (let depth = 1; depth <= followDepth && frontier.length; depth++) {
		const next: string[] = [];
		for (const sourcePath of frontier) {
			const source = pages.get(sourcePath);
			if (!source) continue;
			const sourceAnchors = new Set(source.sourceIds.filter((id) =>
				anchors.actors.has(id) || id === anchors.location || anchors.direct.has(id)));
			const neighbors = new Set([...source.links, ...source.backlinks]);
			const ranked = [...neighbors].flatMap(key => {
				const item = byPath.get(key);
				if (!item || selected.has(key) || (isAtlas(item.page) && !item.keyword)) return [];
				const shared = item.page.sourceIds.filter(id => sourceAnchors.has(id)).length;
				const score = item.anchor * 3 + item.keyword * 2 + (Math.min(shared, 4) + shared) * 2 + 1;
				return [{ page: item.page, score }];
			}).sort(sortCandidates).slice(0, 6);
			for (const {page, score} of ranked) if (select(page, depth, score)) next.push(page.path);
		}
		frontier = next;
	}

	// 3. Lexical text fallback over the remaining valid curated pages.
	if (selected.size < pageLimit) {
		const fallback = scored.filter((item) => !selected.has(item.page.path) && item.keyword > 0)
			.sort((a, b) => sortCandidates(
				{ page: a.page, score: a.keyword + a.anchor },
				{ page: b.page, score: b.keyword + b.anchor },
			));
		for (const item of fallback) select(item.page, Math.max(1, followDepth + 1), item.keyword);
	}

	const ordered = [...selected.values()].sort((a, b) => a.distance - b.distance || b.score - a.score
		|| b.page.revision - a.page.revision || a.page.path.localeCompare(b.page.path));
	// Never count an index entry as evidence. Fit body and citation together before accepting a page.
	const pageLimited: Array<{page: CuratedWikiPage; distance: number; sourceIds: string[]}> = [];
	let contextMarkdown = '# Wiki Context\nGM-only synthesis leads (curated), not authoritative. Verify against canon and the exact transcript.';
	for (const {page, distance} of ordered) {
		const header = `\n\n## [${pageLimited.length + 1}] ${page.title}\nSource: ${page.path}\n`;
		const available = Math.min(pageChars, maxChars - contextMarkdown.length - header.length);
		const body = page.body.split('<!-- curator:end -->')[0].trim();
		if (!body || available < Math.min(120, body.length)) continue;
		if (body.length > available && pageLimited.length) continue;
		const text = body.length <= available ? body : body.slice(0, available - 12).trimEnd() + '\n[truncated]';
		contextMarkdown += header + text;
		pageLimited.push({page, distance, sourceIds:page.sourceIds});
	}
	if (!pageLimited.length) contextMarkdown = '';
	const pagesOut = pageLimited.map((row) => ({
		path: row.page.path, title: row.page.title, distance: row.distance, sourceIds: row.sourceIds,
	}));
	return {
		hasCorpus,
		query,
		contextMarkdown,
		citations: pagesOut.map((page, index) => `[${index + 1}] ${page.title} <${page.path}>`),
		pageCount: pagesOut.length,
		seedCount: pagesOut.filter(page => page.distance === 0).length,
		pages: pagesOut,
		excluded,
	};
}

function curatedGraphCacheKeyPart(anchors: CuratedWikiAnchors | undefined, storyRevision: number | undefined, excludedSourceIds: string[] | undefined): string {
	const sets = anchorIdSets(anchors);
	return JSON.stringify({
		actors: [...sets.actors].sort(),
		location: sets.location,
		direct: [...sets.direct].sort(),
		storyRevision: storyRevision ?? null,
		excludedSourceIds: [...new Set(excludedSourceIds ?? [])].sort(),
	});
}

export async function loadServerWikiContextWithCache(
	storyId: string,
	query: string,
	options: LoadServerWikiContextCacheOptions = {},
): Promise<ServerWikiContext> {
	const existingVersion = options.existingVersion;
	if (existingVersion !== undefined && (await readStoryVaultManifest(storyId))?.serverVersion !== existingVersion) {
		return { ...emptyServerWikiContext(), vaultUnavailable: true };
	}
	const maxChars = options.maxChars ?? WIKI_CONTEXT_MAX_CHARS;
	const repository = options.repository;
	const graphKey = options.graphAnchors || options.curatedOnly || options.vaultPath
		? curatedGraphCacheKeyPart(options.graphAnchors, options.storyRevision ?? existingVersion, options.excludedSourceIds) : '';
	const cacheKey = wikiContextCacheKey(storyId, query, maxChars, options.exact, graphKey);
	let resolvedVaultPath: string | null = null;
	if (!options.loadContext || options.vaultPath || options.graphAnchors || options.curatedOnly) {
		try {
			resolvedVaultPath = resolveWikiTarget({ storyId, vaultPath: options.vaultPath }, getMtheriosAppConfig()).vaultPath;
		} catch {
			resolvedVaultPath = options.vaultPath ?? null;
		}
	}
	const loadLegacyContext = options.loadContext ?? (() => contextWiki({
		exact: options.exact,
		storyId,
		query,
		seedLayer: 'wiki',
		limit: WIKI_CONTEXT_LIMIT,
		followDepth: 1,
		pageLimit: WIKI_CONTEXT_PAGE_LIMIT,
		pageChars: WIKI_CONTEXT_PAGE_CHARS,
		maxChars,
	}, existingVersion));
	const loadContext = async () => {
		if (resolvedVaultPath) {
			const curated = await loadCuratedWikiGraphContext({
				storyId,
				vaultPath: resolvedVaultPath,
				query,
				storyRevision: options.storyRevision ?? existingVersion,
				anchors: options.graphAnchors,
				excludedSourceIds: options.excludedSourceIds,
				maxChars,
				pageLimit: WIKI_CONTEXT_PAGE_LIMIT,
				pageChars: WIKI_CONTEXT_PAGE_CHARS,
				followDepth: 1,
			});
			if (curated.hasCorpus) {
				// A curated corpus is self-contained GM synthesis: keep the graph-first
				// read local and never invoke Qdrant or a wiki query embedding.
				return {
					contextMarkdown: curated.contextMarkdown,
					citations: curated.citations,
					pageCount: curated.pageCount,
					seedCount: curated.seedCount,
					semanticError: null,
					pages: curated.pages.map((page) => ({ path: page.path })),
					curatedGraph: true,
				};
			}
		}
		if (options.curatedOnly) {
			return { contextMarkdown: '', citations: [], pageCount: 0, seedCount: 0, semanticError: null, pages: [] };
		}
		return loadLegacyContext();
	};
	const sourceHash = options.sourceHash ?? ((sourcePaths: string[]) => hashWikiContextSourceFiles(storyId, sourcePaths));
	const curatedVault = Boolean(resolvedVaultPath && (options.vaultPath || options.graphAnchors || options.curatedOnly));
	const refreshVault = options.inspection || existingVersion !== undefined
		? null
		: options.refreshVault ?? (!options.sourceHash ? async () => {
			if (curatedVault && resolvedVaultPath) {
				try {
					const entries = await fs.readdir(path.join(path.resolve(resolvedVaultPath), CURATED_DIR), { withFileTypes: true });
					if (entries.some((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md') && !entry.name.startsWith('.'))) return;
				} catch (error) {
					if ((error as { code?: string }).code !== 'ENOENT') throw error;
				}
			}
			await ensureFreshStoryVault(storyId);
		} : null);

	const candidate = await readEngineCacheSegment({
		storyId,
		kind: 'wiki_context_pack',
		cacheKey,
		touch: false,
	}, repository);
	const cachedContext = candidate ? parseWikiContextCachePayload(candidate.value) : null;
	if (cachedContext && cachedContext.sourcePaths.length > 0) {
		const dependencyHashes = await sourceHash(cachedContext.sourcePaths);
		const hit = await readEngineCacheSegment({
			storyId,
			kind: 'wiki_context_pack',
			cacheKey,
			dependencyHashes,
			touch: !options.inspection,
		}, repository);
		if (hit) {
			void refreshVault?.().catch((error) => {
				console.warn('[turn] background story vault refresh failed:', error);
			});
			return cachedContext;
		}
	}
	await refreshVault?.();

	const loaded = await loadContext();
	if (existingVersion !== undefined && loaded === null) return { ...emptyServerWikiContext(), vaultUnavailable: true };
	const context = extractServerWikiContext(loaded);
	if (options.inspection) return context;
	const dependencyHashes = context.sourcePaths.length > 0
		? await sourceHash(context.sourcePaths)
		: [engineCacheDependencyHash({
			queryHash: hashText(query),
			markdown: context.markdown,
			pageCount: context.pageCount,
			seedCount: context.seedCount,
		})];
	await recordEngineCacheSegment({
		storyId,
		kind: 'wiki_context_pack',
		cacheKey,
		value: wikiContextCachePayload(context),
		tokenEstimate: Math.max(1, Math.ceil(context.markdown.length / 4)),
		dependencyHashes,
		metadata: {
			queryHash: hashText(query),
			pageCount: context.pageCount,
			seedCount: context.seedCount,
			sourcePathCount: context.sourcePaths.length,
			sourcePaths: context.sourcePaths.slice(0, 20),
			hasSemanticError: Boolean(context.semanticError),
		},
	}, repository);
	return context;
}
