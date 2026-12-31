import fs from 'node:fs/promises';
import path from 'node:path';
import { toWellFormedText } from './wellFormedText';
import type { TurnRequest } from '$lib/contracts/memory';
import { contextWiki } from '$lib/server/wiki/wikiCore';
import { buildEngineCacheKey, engineCacheDependencyHash, readEngineCacheSegment, recordEngineCacheSegment, type EngineCacheRepository } from '$lib/server/engine/cache';
import type { TurnContext } from './context';
import { ensureFreshStoryVault, readStoryVaultManifest, resolveWikiTarget } from '$lib/server/wiki/storyVault';
import { getMtheriosAppConfig } from '$lib/server/app/config';
import { hashText, asRecord, asStringArray, asNumber } from './turnValues';
import { WIKI_PREFETCH_PATTERN, KNOWLEDGE_ACTION_PATTERN, isOutOfCharacterTurn, uniqueStrings } from './turnSignals';
import { parseCuratedMarkdown, pruneStoryMarkdownCache, readStoryMarkdown } from '../../../../scripts/wiki-core/lib/markdownCache.mjs';
import { effectiveHistoryFlags } from './continuityWindow';
import { isOpenParallelPov, isParallelPovEntry, parseParallelPovCommand } from '$lib/services/ai/context/parallelPov';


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
	topic?: { action: string; setting: string };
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
			...(graphKey ? ['curated-graph-v4', graphKey] : []),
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

export function buildSceneLoreQuery(ctx: Pick<TurnContext, 'story' | 'sceneLocationId' | 'entities' | 'locationLore'>, playerText: string) {
	const locationId = ctx.sceneLocationId === undefined ? ctx.story.currentLocationId : ctx.sceneLocationId;
	const places = uniqueStrings([
		ctx.entities.find(entity => entity.id === locationId)?.name,
		...(ctx.locationLore?.chain.map(place => place.name) ?? []),
	]);
	const action = playerText.slice(0, 1200);
	const setting = places.join('; ');
	return { action, setting, query: [action, setting && `Scene setting: ${setting}`].filter(Boolean).join('\n') };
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

function curatedAnchorScore(page: CuratedWikiPage, sets: ReturnType<typeof anchorIdSets>, actionMode: boolean): number {
	const actor = page.sourceIds.some(id => sets.actors.has(id));
	const location = Boolean(sets.location) && page.sourceIds.includes(sets.location);
	const direct = page.sourceIds.some(id => sets.direct.has(id) && !sets.actors.has(id) && id !== sets.location);
	return actionMode
		? (actor ? 6 : 0) + (location ? 2 : 0) + (direct ? 7 : 0)
		: (actor ? 10 : 0) + (location ? 7 : 0) + (direct ? 5 : 0);
}

const CURATED_ACTION_NOISE = new Set([
	'ask', 'asks', 'asked', 'tell', 'tells', 'told', 'say', 'says', 'said', 'look', 'looks', 'see', 'sees',
	'walk', 'walks', 'enter', 'enters', 'leave', 'leaves', 'take', 'takes', 'give', 'gives', 'get', 'gets',
	'know', 'knows', 'think', 'thinks', 'want', 'wants', 'need', 'needs', 'try', 'tries', 'wait', 'waits',
]);

// Keep the strongest local cluster of action terms, not just the opening of a long chronicle.
function wikiExcerpt(body: string, limit: number, terms: string[]): string {
	if (body.length <= limit) return body;
	const marker = '[truncated]';
	const width = limit - 2 * (marker.length + 1);
	let start = 0;
	if (terms.length) {
		const wanted = new Set(terms);
		const recent = new Map<string, number>();
		let best = 0;
		for (const match of body.matchAll(/[\p{L}\p{N}]+/gu)) {
			const word = match[0].toLowerCase();
			if (!wanted.has(word)) continue;
			const end = match.index + word.length;
			for (const [key, at] of recent) if (end - at > width / 2) recent.delete(key);
			recent.set(word, match.index);
			if (recent.size <= best) continue;
			best = recent.size;
			start = Math.max(0, Math.min(body.length - width, Math.floor((Math.min(...recent.values()) + end - width) / 2)));
		}
	}
	const end = start + width;
	return (start ? `${marker}\n` : '') + toWellFormedText(body.slice(start, end)).trim() + (end < body.length ? `\n${marker}` : '');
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
	const topic = input.anchors?.topic;
	const actionTokens = curatedTokens(topic?.action ?? '').filter(token => !CURATED_ACTION_NOISE.has(token));
	const sceneTokens = curatedTokens(topic?.setting ?? query).filter(token => !actionTokens.includes(token));
	const actionMode = actionTokens.length > 0;
	const scored = [...pages.values()].map((page) => {
		const titleTokens = new Set(curatedTokens(page.title));
		const bodyTokens = new Set(curatedTokens(page.text || page.body));
		const hits = (tokens: string[], titleWeight: number, bodyWeight: number, cap: number) => {
			let score = 0;
			for (const token of tokens) {
				score += titleTokens.has(token) ? titleWeight : bodyTokens.has(token) ? bodyWeight : 0;
			}
			return Math.min(score, cap);
		};
		const anchor = curatedAnchorScore(page, anchors, actionMode);
		const actionScore = hits(actionTokens, 8, 3, 40);
		const base = actionMode ? actionScore * 3 + anchor * 2 + hits(sceneTokens, 3, 1, 12)
			: anchor * 10 + hits(sceneTokens, 4, 1, 24);
		const topic = titleTokens.values().next().value ?? page.path;
		return { page, anchor, actionScore, base, topic };
	});
	const byPath = new Map(scored.map((item) => [item.page.path, item]));
	const isAtlas = (page: CuratedWikiPage) => path.posix.basename(page.path).toLowerCase() === 'atlas.md';
	const distances = new Map<string, number>();
	const sharedCounts = new Map<string, number>();
	const seeds = scored
		.filter((item) => !isAtlas(item.page) && (item.anchor > 0 || (actionMode && item.actionScore > 0)))
		.sort((a, b) => b.base - a.base || b.page.revision - a.page.revision || a.page.path.localeCompare(b.page.path));
	for (const item of seeds) distances.set(item.page.path, 0);
	let frontier = seeds.map((item) => item.page.path);
	for (let depth = 1; depth <= followDepth && frontier.length; depth++) {
		const next: string[] = [];
		for (const sourcePath of frontier) {
			const source = pages.get(sourcePath);
			if (!source || isAtlas(source)) continue;
			const ranked = [...new Set([...source.links, ...source.backlinks])].flatMap((key) => {
				const item = byPath.get(key);
				if (!item || isAtlas(item.page) || distances.has(key)) return [];
				const shared = item.page.sourceIds.filter((id) => source.sourceIds.includes(id)).length;
				return [{ item, shared, score: item.base + 1 + Math.min(shared, 4) * 2 }];
			}).sort((a, b) => b.score - a.score || b.item.page.revision - a.item.page.revision
				|| a.item.page.path.localeCompare(b.item.page.path)).slice(0, 6);
			for (const entry of ranked) {
				distances.set(entry.item.page.path, depth);
				sharedCounts.set(entry.item.page.path, entry.shared);
				next.push(entry.item.page.path);
			}
		}
		frontier = next;
	}
	const fallbackDepth = Math.max(1, followDepth + 1);
	const remaining = scored.map((item) => {
		const distance = distances.get(item.page.path);
		const shared = sharedCounts.get(item.page.path) ?? 0;
		const base = item.base + (distance !== undefined && distance > 0 ? 1 + Math.min(shared, 4) * 2 : 0);
		return { ...item, base, distance: distance ?? fallbackDepth };
	}).filter((entry) => entry.base > 0 && !isAtlas(entry.page));
	const diversityCounts = new Map<string, number>();
	const diversityKeys = (entry: (typeof remaining)[number]) => entry.page.sourceIds.length
		? entry.page.sourceIds.map((id) => `source:${id}`)
		: [`topic:${entry.topic}`];
	const diversityPenalty = (entry: (typeof remaining)[number]) => Math.max(
		0, ...diversityKeys(entry).map((key) => diversityCounts.get(key) ?? 0)) * 7;
	const ordered: Array<{ page: CuratedWikiPage; distance: number }> = [];
	while (ordered.length < pageLimit && remaining.length) {
		remaining.sort((a, b) => a.distance - b.distance
			|| (b.base - diversityPenalty(b)) - (a.base - diversityPenalty(a))
			|| b.base - a.base || b.page.revision - a.page.revision || a.page.path.localeCompare(b.page.path));
		const chosen = remaining.shift()!;
		ordered.push({ page: chosen.page, distance: chosen.distance });
		for (const key of diversityKeys(chosen)) {
			diversityCounts.set(key, (diversityCounts.get(key) ?? 0) + 1);
		}
	}
	// Never count an index entry as evidence. Fit body and citation together before accepting a page.
	const pageLimited: Array<{page: CuratedWikiPage; distance: number; sourceIds: string[]}> = [];
	let contextMarkdown = '# Wiki Context\nGM-only synthesis leads (curated), not authoritative. Verify against canon and the exact transcript.';
	for (const {page, distance} of ordered) {
		const header = `\n\n## [${pageLimited.length + 1}] ${page.title}\nSource: ${page.path}\n`;
		const available = Math.min(pageChars, maxChars - contextMarkdown.length - header.length);
		const body = page.body.split('<!-- curator:end -->')[0].trim();
		if (!body || available < Math.min(120, body.length)) continue;
		const text = wikiExcerpt(body, available, actionTokens);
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
		topic: anchors?.topic,
		location: sets.location,
		direct: [...sets.direct].sort(),
		storyRevision: storyRevision ?? null,
		excludedSourceIds: [...new Set(excludedSourceIds ?? [])].sort(),
	});
}

export const POV_WIKI_MAX_CHARS = 4000;
export const POV_WIKI_PAGE_LIMIT = 6;
export const POV_WIKI_PAGE_CHARS = 700;
export const POV_WIKI_BUDGET_MS = 1_500;

const normalizePovWikiSourceName = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const POV_PRIVATE_FLAG_KEYS = ['private', 'hidden', 'sealed', 'secret', 'nonCanon', 'non_canon', 'noncanon'];

function povMetaFlag(value: unknown): boolean {
	return value === true || value === 1
		|| (typeof value === 'string' && ['true', '1', 'yes'].includes(value.trim().toLowerCase()));
}

function povMetadataLayers(meta: Record<string, unknown>): Record<string, unknown>[] {
	const layers: Record<string, unknown>[] = [];
	const seen = new Set<Record<string, unknown>>();
	let current: Record<string, unknown> | undefined = meta;
	while (current && !seen.has(current)) {
		seen.add(current);
		layers.push(current);
		const next = asRecord(current.originalMetadata);
		current = Object.keys(next).length ? next : undefined;
	}
	return layers;
}

function povRestrictedAudience(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	if (typeof value === 'string') {
		const normalized = value.trim().toLowerCase();
		return Boolean(normalized) && normalized !== 'public';
	}
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
	return Boolean(value);
}

function povLayerPrivate(layer: Record<string, unknown>, actorSelf = false): boolean {
	if (POV_PRIVATE_FLAG_KEYS.some((key) => povMetaFlag(layer[key]))) return true;
	if ('visibility' in layer && layer.visibility !== undefined && layer.visibility !== null && layer.visibility !== '') {
		const value = typeof layer.visibility === 'string' ? layer.visibility.trim().toLowerCase() : '';
		if (!value || !(value === 'public' || (actorSelf && value === 'player_known'))) return true;
	}
	if ('secrecy' in layer && layer.secrecy !== undefined && layer.secrecy !== null && layer.secrecy !== '') {
		const value = typeof layer.secrecy === 'string' ? layer.secrecy.trim().toLowerCase() : '';
		if (!value || value !== 'public') return true;
	}
	for (const key of ['audience', 'audienceIds']) {
		if (key in layer && povRestrictedAudience(layer[key])) return true;
	}
	return false;
}

function povMetadataPrivate(meta: Record<string, unknown>, actorSelf = false): boolean {
	return povMetadataLayers(meta).some((layer) => povLayerPrivate(layer, actorSelf));
}

function povParallelCharacters(layers: Record<string, unknown>[]): string[] {
	const characters: string[] = [];
	for (const layer of layers) {
		const saved = asRecord(layer.parallelPov);
		if (typeof saved.character === 'string' && saved.character.trim()) characters.push(saved.character);
	}
	return characters;
}

function povParallelMetadata(layers: Record<string, unknown>[]): boolean {
	return layers.some((layer) => layer.narrativeMode === 'parallel_pov'
		|| layer.narrative_mode === 'parallel_pov'
		|| layer.actionType === 'pov'
		|| layer.action_type === 'pov'
		|| typeof asRecord(layer.parallelPov).character === 'string');
}

/**
 * Source ids that must not feed an actor-scoped wiki summary for a parallel
 * POV: retracted material, private/primary-player evidence and other POVs.
 */
export function povWikiExcludedSourceIds(input: {
	actor?: { id?: string; name?: string | null; aliases?: string[] } | null;
	recentEntries?: Array<{ id: string; type?: string; content?: string; metadata?: unknown }>;
	retractedSourceIds?: Iterable<string>;
	currentTurn?: number;
}): string[] {
	const excluded = new Set<string>(input.retractedSourceIds ?? []);
	const actorNames = new Set<string>();
	const addActorName = (value: unknown) => {
		const normalized = normalizePovWikiSourceName(value);
		if (normalized) actorNames.add(normalized);
	};
	addActorName(input.actor?.id);
	addActorName(input.actor?.name);
	for (const alias of input.actor?.aliases ?? []) addActorName(alias);
	for (const entry of input.recentEntries ?? []) {
		if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
		const meta = asRecord(entry.metadata);
		if (!effectiveHistoryFlags(meta, input.currentTurn ?? 0)) {
			excluded.add(entry.id);
			continue;
		}
		const layers = povMetadataLayers(meta);
		const commandCharacter = entry.type === 'user_action'
			? parseParallelPovCommand(String(entry.content ?? ''))?.character ?? ''
			: '';
		const characters = [...povParallelCharacters(layers), ...(commandCharacter ? [commandCharacter] : [])];
		const parallel = isParallelPovEntry(entry) || povParallelMetadata(layers) || characters.length > 0;
		if (parallel) {
			const otherPov = !characters.length
				|| characters.some((character) => !actorNames.has(normalizePovWikiSourceName(character))
					|| isOpenParallelPov({ character }));
			if (otherPov || povMetadataPrivate(meta)) excluded.add(entry.id);
			continue;
		}
		const privatePrimary = povMetadataPrivate(meta) || layers.some((layer) => {
			const action = String(layer.actionType ?? layer.action_type ?? '').toLowerCase();
			return layer.ooc === true || ['ooc', 'think', 'pov'].includes(action);
		});
		if (privatePrimary) excluded.add(entry.id);
	}
	return [...excluded].sort();
}

const POV_WIKI_ENTITY_TYPES = new Set(['character', 'location', 'item', 'faction', 'concept', 'event']);
const POV_WIKI_CLOSED_STATUSES = new Set([
	'superseded', 'archived', 'retired', 'revoked', 'deleted', 'stale', 'draft', 'inactive',
	'withdrawn', 'retracted', 'removed', 'private', 'secret', 'merged', 'dead', 'deceased',
]);

export interface PovWikiEntityInput {
	id: string;
	storyId?: string | null;
	type: string;
	name: string;
	description?: string | null;
	status?: string | null;
	visibility?: string | null;
	state?: unknown;
	metadata?: unknown;
	sourceEntryIds?: string[] | null;
	sourceEventIds?: string[] | null;
	sourcePatchIds?: string[] | null;
	serverVersion?: number | null;
}

export interface PovWikiContextResult {
	markdown: string;
	citations: string[];
	pageCount: number;
	sourcePaths: string[];
	excluded: Record<string, number>;
}

export function emptyPovWikiContext(): PovWikiContextResult {
	return { markdown: '', citations: [], pageCount: 0, sourcePaths: [], excluded: {} };
}

type PovWikiCandidate = {
	id: string;
	title: string;
	type: string;
	aliases: string[];
	description: string;
	path: string;
	sourceRefs: string[];
	rawLinks: string[];
	fromVault: boolean;
	links: Set<string>;
};

function povStringList(value: unknown): string[] {
	if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
		.map((item) => item.trim()))];
}

function povNormalizeName(value: unknown): string {
	return String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function povSlug(value: string): string {
	return String(value || 'untitled')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80) || 'untitled';
}

function povEntityPath(type: string, name: string, id: string): string {
	const folder = type === 'character' ? 'characters' : type === 'location' ? 'locations'
		: type === 'item' ? 'items' : type === 'faction' ? 'factions'
			: type === 'event' ? 'events' : 'concepts';
	return `wiki/${folder}/${povSlug(name)}--${id.slice(0, 8)}.md`;
}

function povStatusActive(status: unknown): boolean {
	if (typeof status !== 'string' || !status.trim()) return true;
	return status.trim().toLowerCase() === 'active';
}

function povMetaClosed(meta: Record<string, unknown>): boolean {
	for (const layer of povMetadataLayers(meta)) {
		for (const key of ['withdrawn', 'superseded', 'retracted', 'retired', 'revoked', 'deleted',
			'removed', 'private', 'hidden', 'sealed', 'secret', 'stale', 'invalidated', 'nonCanon', 'non_canon', 'noncanon']) {
			if (povMetaFlag(layer[key])) return true;
		}
		for (const key of ['supersededBy', 'replacedBy', 'retiredBy', 'deletedBy', 'withdrawnBy', 'retractedBy',
			'supersededAtRevision', 'replacedAtRevision', 'retiredAtRevision']) {
			const value = layer[key];
			if (typeof value === 'string' ? value.trim().length > 0 : Array.isArray(value) ? value.length > 0 : Boolean(value)) return true;
		}
		for (const key of ['status', 'state', 'lifecycle']) {
			const value = layer[key];
			if (typeof value === 'string' && POV_WIKI_CLOSED_STATUSES.has(value.trim().toLowerCase())) return true;
		}
	}
	return false;
}

function povVisibilityAllowed(visibility: unknown, actorSelf: boolean, meta?: Record<string, unknown>): boolean {
	const value = typeof visibility === 'string' ? visibility.trim().toLowerCase() : '';
	if (!(value === 'public' || (actorSelf && value === 'player_known'))) return false;
	return !meta || !povMetadataPrivate(meta, actorSelf);
}

function povEntitySourceRefs(entity: Pick<PovWikiEntityInput, 'sourceEntryIds' | 'sourceEventIds' | 'sourcePatchIds'>): string[] {
	return [...new Set([
		...povStringList(entity.sourceEntryIds),
		...povStringList(entity.sourceEventIds),
		...povStringList(entity.sourcePatchIds),
	])];
}

function povSanitizeSummary(raw: string, limit: number, links: string[]): string {
	const withoutBlocks = raw
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/```[\s\S]*?```/g, ' ');
	for (const match of withoutBlocks.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g)) {
		links.push((match[1] ?? '').trim());
	}
	for (const match of withoutBlocks.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
		if (match[2] && !/^https?:/i.test(match[2].trim())) links.push(match[2].trim());
	}
	const text = withoutBlocks
		.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?\|([^\]]+)\]\]/g, '$2')
		.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?\]\]/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/<[^>\n]+>/g, ' ')
		.replace(/^[\s>*_~`#.-]+/gm, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (text.length <= limit) return text;
	return text.slice(0, Math.max(0, limit)).trimEnd();
}

function povSafeVaultSummary(body: string, limit: number): { text: string; links: string[] } {
	const links: string[] = [];
	const lines = body.replace(/\r\n/g, '\n').split('\n');
	const bio = /^\s*\[bio\]:\s*(.*)$/i;
	let candidate = '';
	const bioIndex = lines.findIndex((line) => bio.test(line));
	if (bioIndex >= 0) {
		const parts = [bio.exec(lines[bioIndex])?.[1] ?? ''];
		for (let index = bioIndex + 1; index < lines.length; index++) {
			const line = lines[index];
			if (/^\s*\[[^\]]+\]:/.test(line) || /^#{1,6}\s/.test(line)) break;
			if (line.trim()) parts.push(line.trim());
		}
		candidate = parts.join(' ');
	} else {
		const descriptionIndex = lines.findIndex((line) => /^##\s+Description\s*$/i.test(line.trim()));
		if (descriptionIndex >= 0) {
			const parts: string[] = [];
			for (let index = descriptionIndex + 1; index < lines.length; index++) {
				if (/^#{1,6}\s/.test(lines[index])) break;
				parts.push(lines[index]);
			}
			candidate = parts.join('\n');
		} else {
			// Authored public pages can use an intro paragraph. Never fall through
			// into Profile, Beliefs, Canon State, Relationships or Human Edits.
			const parts: string[] = [];
			let sawTitle = false;
			for (const line of lines) {
				if (/^#\s+\S/.test(line.trim())) {
					if (!sawTitle) { sawTitle = true; continue; }
				}
				if (/^##\s+\S/.test(line.trim())) break;
				if (sawTitle) parts.push(line);
			}
			candidate = parts.join('\n');
		}
	}
	return { text: povSanitizeSummary(candidate, limit, links), links };
}

async function povListWikiMarkdown(root: string): Promise<string[]> {
	const wikiRoot = path.join(root, 'wiki');
	const out: string[] = [];
	async function walk(directory: string, relative: string, depth: number): Promise<void> {
		if (depth > 4 || out.length >= 2000) return;
		let entries;
		try {
			entries = await fs.readdir(directory, { withFileTypes: true });
		} catch (error) {
			if ((error as { code?: string }).code === 'ENOENT') return;
			throw error;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.') || /[\[\]|#\r\n]/.test(entry.name)) continue;
			const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				await walk(path.join(directory, entry.name), nextRelative, depth + 1);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
				out.push(nextRelative);
			}
			if (out.length >= 2000) return;
		}
	}
	await walk(wikiRoot, 'wiki', 0);
	return out.sort((left, right) => left.localeCompare(right));
}

function povPageMeta(document: Awaited<ReturnType<typeof readStoryMarkdown>>): Record<string, unknown> {
	if (!document) return {};
	const curated = asRecord(document.curated?.meta);
	if (Object.keys(curated).length) return curated;
	return asRecord(document.vault?.frontmatter);
}

function povMetaString(meta: Record<string, unknown>, key: string): string {
	const value = meta[key];
	return typeof value === 'string' ? value.trim() : '';
}

function povMetaRevision(meta: Record<string, unknown>, key: string): number | undefined {
	const value = meta[key];
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export interface LoadPovWikiContextInput {
	storyId: string;
	actorId: string;
	actorName?: string | null;
	actorAliases?: string[];
	vaultPath?: string;
	storyRevision?: number;
	excludedSourceIds?: string[];
	entities?: PovWikiEntityInput[];
	maxChars?: number;
	pageLimit?: number;
	pageChars?: number;
}

/**
 * Actor-scoped public wiki context for a parallel POV. It never reads curated
 * GM synthesis and never sends raw generated entity bodies: each page is
 * vetted by story, visibility, status, revision freshness and excluded source
 * ids, reduced to its public entity summary, and linked from the resolved
 * viewpoint actor.
 */
export async function loadPovWikiContext(input: LoadPovWikiContextInput): Promise<PovWikiContextResult> {
	const storyId = input.storyId;
	const actorId = input.actorId;
	const storyRevision = input.storyRevision;
	const excludedSourceIds = new Set(input.excludedSourceIds ?? []);
	const maxChars = Math.max(120, input.maxChars ?? POV_WIKI_MAX_CHARS);
	const pageLimit = Math.max(1, Math.min(16, input.pageLimit ?? POV_WIKI_PAGE_LIMIT));
	const pageChars = Math.max(80, Math.min(2000, input.pageChars ?? POV_WIKI_PAGE_CHARS));
	const excluded = { wrongStory: 0, visibility: 0, status: 0, withdrawn: 0, superseded: 0, revision: 0, excludedSource: 0, malformed: 0, outside: 0 };
	const candidates = new Map<string, PovWikiCandidate>();
	const deniedIds = new Set<string>();

	for (const entity of input.entities ?? []) {
		if (!entity || typeof entity.id !== 'string' || !entity.id.trim()) continue;
		const id = entity.id.trim();
		const storyMatches = !entity.storyId || entity.storyId === storyId;
		if (!storyMatches) { excluded.wrongStory++; deniedIds.add(id); continue; }
		const type = String(entity.type ?? '').trim().toLowerCase();
		const name = typeof entity.name === 'string' ? entity.name.trim() : '';
		if (!POV_WIKI_ENTITY_TYPES.has(type) || !name) { excluded.malformed++; deniedIds.add(id); continue; }
		const meta = asRecord(entity.metadata);
		if (!povStatusActive(entity.status) || povMetaClosed(meta) || meta.mergedInto) { excluded.status++; deniedIds.add(id); continue; }
		if (!povVisibilityAllowed(entity.visibility, id === actorId, meta)) { excluded.visibility++; deniedIds.add(id); continue; }
		const sourceRefs = povEntitySourceRefs(entity);
		if (sourceRefs.some((sourceId) => excludedSourceIds.has(sourceId))) { excluded.excludedSource++; deniedIds.add(id); continue; }
		if (typeof entity.serverVersion === 'number' && storyRevision !== undefined && entity.serverVersion > storyRevision) {
			excluded.revision++; deniedIds.add(id); continue;
		}
		const state = asRecord(entity.state);
		const aliases = [...new Set([
			...povStringList(state.aliases),
			...(entity as PovWikiEntityInput & { aliases?: unknown }).aliases ? povStringList((entity as { aliases?: unknown }).aliases) : [],
		])];
		const rawDescription = typeof entity.description === 'string' ? entity.description : '';
		const links: string[] = [];
		const description = povSanitizeSummary(rawDescription, pageChars, links);
		candidates.set(id, {
			id, title: name, type, aliases, description,
			path: povEntityPath(type, name, id), sourceRefs,
			rawLinks: links, fromVault: false, links: new Set(),
		});
	}

	if (input.vaultPath) {
		let root: string | null = null;
		try { root = path.resolve(input.vaultPath); } catch { root = null; }
		if (root) {
			const inside = (relativePath: string) => {
				const absolute = path.resolve(root, relativePath);
				const relative = path.relative(root, absolute);
				return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
			};
			let files: string[] = [];
			try { files = await povListWikiMarkdown(root); } catch { files = []; }
			for (const relativePath of files) {
				if (candidates.size >= pageLimit * 200) break;
				if (!inside(relativePath)) { excluded.outside++; continue; }
				let document;
				try { document = await readStoryMarkdown(root, relativePath); } catch { excluded.malformed++; continue; }
				if (!document) continue;
				if (document.raw.length > 512_000) { excluded.malformed++; continue; }
				const meta = povPageMeta(document);
				const type = povMetaString(meta, 'type').toLowerCase();
				if (!POV_WIKI_ENTITY_TYPES.has(type)) { excluded.malformed++; continue; }
				const pageStoryId = povMetaString(meta, 'storyId');
				if (pageStoryId !== storyId) { excluded.wrongStory++; continue; }
				const id = (povMetaString(meta, 'entityId') || povMetaString(meta, 'id'));
				if (!id) { excluded.malformed++; continue; }
				if (deniedIds.has(id)) continue;
				const actorSelf = id === actorId;
				const status = povMetaString(meta, 'status');
				if (!povStatusActive(status)) { excluded.status++; continue; }
				if (povMetaClosed(meta)) {
					if (meta.superseded !== undefined || meta.supersededBy !== undefined || meta.replacedBy !== undefined || meta.retired !== undefined) excluded.superseded++;
					else excluded.withdrawn++;
					continue;
				}
				const visibility = povMetaString(meta, 'visibility');
				if (!povVisibilityAllowed(visibility, actorSelf, meta)) { excluded.visibility++; continue; }
				const sourceRefs = [...new Set([
					...povStringList(meta.source_refs), ...povStringList(meta.sourceRefs), ...povStringList(meta.sourceIds),
					...povStringList(meta.sourceEntryIds), ...povStringList(meta.sourceEventIds), ...povStringList(meta.sourcePatchIds),
					...(povMetaString(meta, 'first_seen_entry_id') ? [povMetaString(meta, 'first_seen_entry_id')] : []),
				])];
				if (sourceRefs.some((sourceId) => excludedSourceIds.has(sourceId))) { excluded.excludedSource++; continue; }
				const pageServerVersion = povMetaRevision(meta, 'serverVersion') ?? povMetaRevision(meta, 'storyRevision');
				if (storyRevision !== undefined && pageServerVersion !== undefined && pageServerVersion > storyRevision) { excluded.revision++; continue; }
				const validFrom = povMetaRevision(meta, 'validFromRevision');
				if (storyRevision !== undefined && validFrom !== undefined && validFrom > storyRevision) { excluded.revision++; continue; }
				const validTo = povMetaRevision(meta, 'validToRevision');
				if (storyRevision !== undefined && validTo !== undefined && storyRevision >= validTo) { excluded.revision++; continue; }
				const title = povMetaString(meta, 'canonical_name') || povMetaString(meta, 'title') || povMetaString(meta, 'name')
					|| (/^#\s+(.+)$/m.exec(document.curated?.body ?? '')?.[1]?.trim() ?? '') || path.posix.basename(relativePath, '.md');
				const aliases = povStringList(meta.aliases);
				const links: string[] = [...povStringList(meta.links)];
				const safe = povSafeVaultSummary(document.curated?.body ?? document.vault?.body ?? '', pageChars);
				links.push(...safe.links);
				const existing = candidates.get(id);
				if (existing) {
					// A vault page may enrich links/path, but the current canonical
					// record wins for description, visibility and source freshness.
					existing.path = relativePath;
					existing.fromVault = true;
					existing.rawLinks = [...new Set([...existing.rawLinks, ...links])];
					existing.aliases = [...new Set([...existing.aliases, ...aliases])];
					if (!existing.description && safe.text) existing.description = safe.text;
					existing.sourceRefs = [...new Set([...existing.sourceRefs, ...sourceRefs])];
				} else {
					candidates.set(id, {
						id, title, type, aliases, description: safe.text, path: relativePath, sourceRefs,
						rawLinks: links, fromVault: true, links: new Set(),
					});
				}
			}
		}
	}

	if (!candidates.size) return { ...emptyPovWikiContext(), excluded };
	const actor = candidates.get(actorId);
	const actorNames = new Set<string>([
		...(actor ? [actor.title, ...actor.aliases] : []),
		input.actorName ?? '',
		...(input.actorAliases ?? []),
	].map(povNormalizeName).filter(Boolean));
	const byId = new Map<string, string>();
	const byPath = new Map<string, string>();
	const byPathNoExt = new Map<string, string>();
	const byBasename = new Map<string, string>();
	const byName = new Map<string, Set<string>>();
	const addName = (key: string, id: string) => {
		const normalized = povNormalizeName(key);
		if (!normalized) return;
		const set = byName.get(normalized) ?? new Set<string>();
		set.add(id);
		byName.set(normalized, set);
	};
	for (const candidate of candidates.values()) {
		byId.set(candidate.id.toLowerCase(), candidate.id);
		const normalizedPath = candidate.path.replace(/^\.?\//, '').toLowerCase();
		byPath.set(normalizedPath, candidate.id);
		byPathNoExt.set(normalizedPath.replace(/\.md$/, ''), candidate.id);
		byBasename.set(path.posix.basename(normalizedPath, '.md'), candidate.id);
		addName(candidate.title, candidate.id);
		addName(path.posix.basename(normalizedPath, '.md'), candidate.id);
		for (const alias of candidate.aliases) addName(alias, candidate.id);
	}
	const resolveToken = (token: string): string | null => {
		let value = token.trim();
		if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
		value = value.split(/[?#]/, 1)[0].replace(/\\/g, '/').replace(/^\.?\//, '');
		const lower = value.toLowerCase();
		const exact = byId.get(lower) ?? byPath.get(lower) ?? byPath.get(lower.endsWith('.md') ? lower : `${lower}.md`)
			?? byPathNoExt.get(lower.replace(/\.md$/, '')) ?? byBasename.get(path.posix.basename(lower, '.md'));
		if (exact) return exact;
		const named = byName.get(povNormalizeName(lower));
		return named && named.size === 1 ? [...named][0] : null;
	};
	const all = [...candidates.values()];
	for (const candidate of all) {
		for (const token of candidate.rawLinks) {
			const target = resolveToken(token);
			if (target && target !== candidate.id) candidate.links.add(target);
		}
	}
	// Resolve public entity-name mentions only within a bounded candidate set.
	// This is the fallback link graph when pages have no wiki links in their
	// safe summary, as generated entity pages often do not.
	const mentionPool = all.slice(0, 800);
	if (mentionPool.length > 1) {
		const namesById = new Map<string, string[]>();
		const firstTokenCounts = new Map<string, number>();
		for (const candidate of mentionPool) {
			const titleNames = [candidate.title, ...candidate.aliases].map(povNormalizeName).filter((name) => name.length >= 3);
			const first = titleNames[0]?.split(' ')[0] ?? '';
			if (first.length >= 4) firstTokenCounts.set(first, (firstTokenCounts.get(first) ?? 0) + 1);
			namesById.set(candidate.id, titleNames);
		}
		for (const candidate of mentionPool) {
			const first = namesById.get(candidate.id)?.[0]?.split(' ')[0] ?? '';
			if (first.length >= 4 && firstTokenCounts.get(first) === 1) {
				namesById.get(candidate.id)?.push(first);
			}
		}
		for (const candidate of mentionPool) {
			const padded = ` ${povNormalizeName(candidate.description)} `;
			if (!padded.trim()) continue;
			for (const target of mentionPool) {
				if (target.id === candidate.id) continue;
				if (namesById.get(target.id)?.some((name) => padded.includes(` ${name} `))) {
					candidate.links.add(target.id);
				}
			}
		}
	}
	const adjacency = new Map<string, Set<string>>();
	const addEdge = (from: string, to: string) => {
		if (from === to) return;
		const set = adjacency.get(from) ?? new Set<string>();
		set.add(to);
		adjacency.set(from, set);
	};
	for (const candidate of all) for (const target of candidate.links) { addEdge(candidate.id, target); addEdge(target, candidate.id); }
	const actorMentionedBy = (candidate: PovWikiCandidate) => {
		if (!actorNames.size) return false;
		const padded = ` ${povNormalizeName(candidate.description)} `;
		return [...actorNames].some((name) => padded.includes(` ${name} `))
			|| candidate.rawLinks.some((token) => {
				const normalized = povNormalizeName(token);
				return normalized === povNormalizeName(actorId) || actorNames.has(normalized);
			});
	};
	const selected = new Map<string, { candidate: PovWikiCandidate; distance: number }>();
	if (actor) selected.set(actor.id, { candidate: actor, distance: 0 });
	const directNeighbors = new Set<string>();
	if (actor) {
		for (const neighbor of adjacency.get(actor.id) ?? []) {
			if (candidates.has(neighbor)) directNeighbors.add(neighbor);
		}
	} else {
		for (const candidate of all) if (actorMentionedBy(candidate)) directNeighbors.add(candidate.id);
	}
	for (const id of directNeighbors) {
		if (selected.has(id)) continue;
		const candidate = candidates.get(id);
		if (candidate) selected.set(id, { candidate, distance: 1 });
	}
	const ordered = [...selected.values()].sort((left, right) => left.distance - right.distance
		|| Number(right.candidate.fromVault) - Number(left.candidate.fromVault)
		|| (right.candidate.links.size + (adjacency.get(right.candidate.id)?.size ?? 0))
			- (left.candidate.links.size + (adjacency.get(left.candidate.id)?.size ?? 0))
		|| left.candidate.title.localeCompare(right.candidate.title)
		|| left.candidate.path.localeCompare(right.candidate.path)).slice(0, pageLimit);
	const chosenIds = new Set(ordered.map((entry) => entry.candidate.id));
	const actorLabel = (input.actorName ?? actor?.title ?? actorId).trim() || 'the viewpoint';
	const header = [
		'# Actor Public Wiki Context',
		`Public, actor-scoped linked summaries for ${actorLabel}; not authoritative and not a grant of private or other-viewpoint knowledge.`,
	].join('\n');
	if (header.length > maxChars) return { ...emptyPovWikiContext(), excluded };
	let markdown = header;
	const rendered: PovWikiCandidate[] = [];
	for (const { candidate } of ordered) {
		const related = [...(adjacency.get(candidate.id) ?? [])]
			.filter((id) => chosenIds.has(id) && id !== candidate.id)
			.map((id) => candidates.get(id))
			.filter((target): target is PovWikiCandidate => Boolean(target))
			.sort((left, right) => left.title.localeCompare(right.title))
			.slice(0, 6);
		const title = candidate.title.replace(/[\[\]|\r\n]/g, ' ').trim() || candidate.id;
		const summary = candidate.description || `${title} (${candidate.type}).`;
		const lines = [
			'',
			'',
			`## [${rendered.length + 1}] ${title}`,
			`Source: ${candidate.path}`,
			summary,
		];
		if (related.length) {
			lines.push(`Related: ${related.map((target) =>
				`[[${target.path.replace(/\.md$/, '')}|${target.title.replace(/[\[\]|\r\n]/g, ' ').trim()}]]`).join(' · ')}`);
		}
		const block = lines.join('\n');
		if (markdown.length + block.length > maxChars) {
			const remaining = maxChars - markdown.length;
			if (remaining >= 60) {
				markdown += block.slice(0, remaining);
				rendered.push(candidate);
			}
			break;
		}
		markdown += block;
		rendered.push(candidate);
	}
	if (!rendered.length) return { ...emptyPovWikiContext(), excluded };
	const pagesOut = rendered.map((candidate) => ({ path: candidate.path, title: candidate.title }));
	return {
		markdown,
		citations: pagesOut.map((page, index) => `[${index + 1}] ${page.title} <${page.path}>`),
		pageCount: pagesOut.length,
		sourcePaths: [...new Set(pagesOut.map((page) => page.path))],
		excluded,
	};
}

/** Resolve the story vault only when its manifest matches the turn revision. */
export async function loadPovWikiForTurn(input: LoadPovWikiContextInput): Promise<string> {
	try {
		let vaultPath: string | undefined;
		try {
			const target = resolveWikiTarget({ storyId: input.storyId }, getMtheriosAppConfig());
			vaultPath = target.vaultPath;
			const manifest = await readStoryVaultManifest(input.storyId).catch(() => null);
			if (!manifest || manifest.storyId !== input.storyId || manifest.serverVersion !== input.storyRevision) {
				// A stale vault must not reintroduce withdrawn or superseded pages.
				vaultPath = undefined;
			}
		} catch {
			vaultPath = undefined;
		}
		const result = await loadPovWikiContext({ ...input, vaultPath });
		return result.markdown;
	} catch {
		return '';
	}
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
