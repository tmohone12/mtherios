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

export interface ServerWikiContext {
	markdown: string;
	citations: string[];
	pageCount: number;
	seedCount: number;
	semanticError?: string | null;
	sourcePaths: string[];
	cacheHit?: boolean;
	vaultUnavailable?: boolean;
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
		};
	} catch {
		return null;
	}
}

function wikiContextCacheKey(storyId: string, query: string, maxChars = WIKI_CONTEXT_MAX_CHARS, exact = false): string {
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
			const content = await fs.readFile(absolutePath, 'utf8');
			hashes.push(engineCacheDependencyHash({
				path: sourcePath,
				contentHash: hashText(content),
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
	const cacheKey = wikiContextCacheKey(storyId, query, maxChars, options.exact);
	const repository = options.repository;
	const loadContext = options.loadContext ?? (() => contextWiki({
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
	const sourceHash = options.sourceHash ?? ((sourcePaths: string[]) => hashWikiContextSourceFiles(storyId, sourcePaths));
	const refreshVault = options.inspection || existingVersion !== undefined
		? null
		: options.refreshVault ?? (!options.sourceHash ? () => ensureFreshStoryVault(storyId) : null);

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
