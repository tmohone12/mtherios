import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseVaultMarkdown, pruneStoryMarkdownCache, readStoryMarkdown } from './markdownCache.mjs';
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

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
const GM_ONLY_VISIBILITIES = new Set(['gm', 'gm_only', 'gmonly', 'secret', 'hidden', 'private']);

export function toSlashPath(value) {
	return String(value ?? '').replace(/\\/g, '/');
}

export function slugTitle(value) {
	return String(value ?? '')
		.toLowerCase()
		.replace(/--[a-f0-9]{8}$/i, '')
		.replace(/\.md$/i, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

export function normalizeTitle(value) {
	return String(value ?? '')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim();
}

function normalizePathKey(value) {
	const cleaned = String(value ?? '')
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\.\/+/, '')
		.replace(/^\/+/, '')
		.replace(/\/+/g, '/')
		.replace(/\/+$/, '')
		.toLowerCase();
	return cleaned;
}

function stripMarkdownExtension(value) {
	return value.replace(/\.md$/i, '');
}

export function hashToUuid(value) {
	const hex = createHash('sha1').update(value).digest('hex').slice(0, 32).split('');
	hex[12] = '5';
	hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20, 32).join('')}`;
}

export function parseFrontmatter(markdown) {
	return parseVaultMarkdown(markdown);
}

function parseStringList(value) {
	if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean);
	if (value && typeof value === 'object') return Object.values(value).map((item) => String(item ?? '').trim()).filter(Boolean);
	if (typeof value !== 'string') return [];
	let raw = value.trim();
	if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
	return raw
		.split(',')
		.map((item) => item.trim().replace(/^["']|["']$/g, '').trim())
		.filter(Boolean);
}

export function parseAliases(frontmatter, title = '') {
	if (!frontmatter || typeof frontmatter !== 'object') return [];
	const raw = frontmatter.aliases ?? frontmatter.alias ?? frontmatter.aka ?? frontmatter.also_known_as ?? frontmatter.alsoKnownAs;
	const aliases = parseStringList(raw);
	for (const key of ['canonical_name', 'canonicalName']) {
		const canonical = frontmatter[key];
		if (typeof canonical === 'string' && canonical.trim()) aliases.push(canonical.trim());
	}
	const titleKey = normalizeTitle(title);
	const seen = new Set();
	const result = [];
	for (const alias of aliases) {
		const key = normalizeTitle(alias);
		if (!key || key === titleKey || seen.has(key)) continue;
		seen.add(key);
		result.push(alias);
	}
	return result;
}

export function normalizeVisibility(value) {
	const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
	if (!raw) return '';
	if (GM_ONLY_VISIBILITIES.has(raw)) return raw === 'gm' || raw === 'gmonly' ? 'gm_only' : raw;
	return raw;
}

export function pageVisibility(relPath, frontmatter = {}) {
	const curated = /^curated\//i.test(toSlashPath(relPath));
	if (curated) return { visibility: 'gm_only', gmOnly: true, curated: true };
	if (frontmatter.gm_only === true || frontmatter.gmOnly === true) {
		return { visibility: 'gm_only', gmOnly: true, curated: false };
	}
	const visibility = normalizeVisibility(frontmatter.visibility);
	if (!visibility) return { visibility: 'public', gmOnly: false, curated: false };
	return { visibility, gmOnly: GM_ONLY_VISIBILITIES.has(visibility), curated: false };
}

export function extractWikilinks(markdown) {
	const links = [];
	const seen = new Set();
	let match;
	WIKILINK_RE.lastIndex = 0;
	while ((match = WIKILINK_RE.exec(markdown)) !== null) {
		const target = match[1].trim();
		const key = normalizeTitle(target);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		links.push(target);
	}
	return links;
}

export function extractHeadings(markdown) {
	return [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
		match[1].replace(/\s+#*$/, '').trim(),
	);
}

export function titleFromMarkdown(relPath, body, frontmatter) {
	const fmTitle = frontmatter.name ?? frontmatter.title ?? frontmatter.canonical_name;
	if (typeof fmTitle === 'string' && fmTitle.trim()) return fmTitle.trim();
	const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
	if (heading) return heading;
	return slugTitle(path.basename(relPath));
}

export function inferLayer(relPath) {
	const first = toSlashPath(relPath).split('/')[0].toLowerCase();
	if (first === 'raw') return 'raw';
	if (first === 'wiki') return 'wiki';
	if (first === 'curated') return 'wiki';
	if (first === 'chapters') return 'chapter';
	if (first === 'arcs') return 'arc';
	if (first === 'agreements') return 'agreement';
	return 'root';
}

export function stripMarkdown(markdown) {
	return String(markdown ?? '')
		.replace(FRONTMATTER_RE, '')
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
		.replace(/\[\[([^\]]+)\]\]/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/[*_>#~-]/g, ' ')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

export function chunkMarkdown(page, { maxChars = 2400, overlapChars = 280 } = {}) {
	const text = page.text ?? stripMarkdown(page.body);
	if (!text) return [];
	if (text.length <= maxChars) return [makeChunk(page, text, 0, 1)];

	const paragraphs = text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
	const chunks = [];
	let current = '';
	const overlapSize = Math.max(0, Math.min(overlapChars, maxChars - 1));
	const stepSize = Math.max(1, maxChars - overlapSize);

	for (const paragraph of paragraphs) {
		if (paragraph.length > maxChars) {
			if (current) {
				chunks.push(current);
				current = '';
			}
			for (let i = 0; i < paragraph.length; i += stepSize) {
				chunks.push(paragraph.slice(i, i + maxChars));
			}
			continue;
		}

		const next = current ? `${current}\n\n${paragraph}` : paragraph;
		if (next.length > maxChars && current) {
			chunks.push(current);
			const overlap = current.slice(Math.max(0, current.length - overlapSize));
			const overlapped = `${overlap}\n\n${paragraph}`.trim();
			current = overlapped.length <= maxChars ? overlapped : paragraph;
		} else {
			current = next;
		}
	}
	if (current) chunks.push(current);

	return chunks.map((content, index) => makeChunk(page, content, index, chunks.length));
}

function makeChunk(page, content, chunkIndex, chunkCount) {
	return {
		id: hashToUuid(`${page.relPath}:${chunkIndex}`),
		content,
		payload: {
			kind: 'wiki_chunk',
			path: page.relPath,
			title: page.title,
			layer: page.layer,
			visibility: page.visibility ?? 'public',
			gmOnly: Boolean(page.gmOnly),
			aliases: page.aliases ?? [],
			type: page.frontmatter?.type ?? page.type ?? null,
			headings: page.headings ?? [],
			links: page.links ?? [],
			backlinks: page.backlinks ?? [],
			chunkIndex,
			chunkCount,
			text: content,
			updatedAt: page.updatedAt,
		},
	};
}

export async function walkMarkdownFiles(rootDir) {
	const files = [];

	async function walk(dir) {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			// Hidden folders and files (for example curated/.history, .mtherios, .obsidian) are never vault content.
			if (entry.name.startsWith('.')) continue;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'node_modules' || entry.name === 'git') continue;
				await walk(abs);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
				files.push(abs);
			}
		}
	}

	await walk(rootDir);
	return files.sort((a, b) => a.localeCompare(b));
}

function pagePathKeys(relPath) {
	const key = normalizePathKey(relPath);
	const withoutExt = stripMarkdownExtension(key);
	const keys = new Set([key, withoutExt]);
	const stable = withoutExt.replace(/--[a-f0-9]{8}$/i, '');
	if (stable !== withoutExt) {
		keys.add(stable);
		keys.add(`${stable}.md`);
	}
	return [...keys];
}

function pageNameKeys(page) {
	const keys = new Set();
	const add = (value) => {
		const key = normalizeTitle(value);
		if (key) keys.add(key);
		const slug = normalizeTitle(slugTitle(value));
		if (slug) keys.add(slug);
	};
	add(page.title);
	add(slugTitle(path.posix.basename(page.relPath)));
	for (const alias of page.aliases ?? []) add(alias);
	return [...keys];
}

export function buildVaultLookups(pages) {
	const pathMap = new Map();
	const nameMap = new Map();
	const pathList = [];
	for (const page of pages) {
		pathList.push(page.relPath);
		for (const key of pagePathKeys(page.relPath)) {
			const paths = pathMap.get(key) ?? new Set();
			paths.add(page.relPath);
			pathMap.set(key, paths);
		}
		for (const key of pageNameKeys(page)) {
			const paths = nameMap.get(key) ?? new Set();
			paths.add(page.relPath);
			nameMap.set(key, paths);
		}
	}
	const single = (map) => {
		const result = new Map();
		for (const [key, paths] of map) {
			if (paths.size === 1) result.set(key, [...paths][0]);
		}
		return result;
	};
	return {
		pathMap,
		nameMap,
		pathList,
		// Path keys are included so existing callers that resolve links through titleToPath
		// also understand stable links such as [[wiki/characters/mara|Mara]].
		titleToPath: new Map([...single(nameMap), ...single(pathMap)]),
		aliasToPath: single(nameMap),
		pathToPath: single(pathMap),
	};
}

function asLookups(vault) {
	if (vault.pathMap && vault.nameMap && vault.pathList) return vault;
	return { ...vault, ...buildVaultLookups(vault.pages ?? []) };
}

function result(status, target, paths) {
	const candidates = [...new Set(paths)].sort();
	if (status === 'resolved') return { target, status, path: candidates[0], candidates };
	return { target, status, candidates };
}

/**
 * Resolve a wikilink target by stable vault path first, then by title/alias.
 * Path links such as [[wiki/characters/mara|Mara]] or [[events/bell]] win over duplicate titles.
 */
export function resolveLink(vaultOrLookups, targetValue) {
	const target = String(targetValue ?? '').trim();
	if (!target) return { target, status: 'broken', candidates: [] };
	const lookups = asLookups(vaultOrLookups);
	const normalizedPath = normalizePathKey(target);
	if (normalizedPath) {
		const pathKeys = [normalizedPath];
		if (/\.md$/i.test(normalizedPath)) pathKeys.push(stripMarkdownExtension(normalizedPath));
		else pathKeys.push(`${normalizedPath}.md`);
		const pathCandidates = new Set();
		for (const key of pathKeys) {
			for (const relPath of lookups.pathMap.get(key) ?? []) pathCandidates.add(relPath);
		}
		if (pathCandidates.size === 1) return result('resolved', target, [...pathCandidates]);
		if (pathCandidates.size > 1) return result('ambiguous', target, [...pathCandidates]);
	}

	if (normalizedPath.includes('/')) {
		const suffix = stripMarkdownExtension(normalizedPath);
		const suffixCandidates = lookups.pathList.filter((relPath) => {
			const key = normalizePathKey(relPath);
			const withoutExt = stripMarkdownExtension(key);
			const stable = withoutExt.replace(/--[a-f0-9]{8}$/i, '');
			return withoutExt === suffix || withoutExt.endsWith(`/${suffix}`) || stable === suffix || stable.endsWith(`/${suffix}`);
		});
		if (suffixCandidates.length === 1) return result('resolved', target, suffixCandidates);
		if (suffixCandidates.length > 1) return result('ambiguous', target, suffixCandidates);
	}

	const nameKey = normalizeTitle(target);
	const nameCandidates = new Set();
	for (const key of [nameKey, normalizeTitle(slugTitle(target))]) {
		if (!key) continue;
		for (const relPath of lookups.nameMap.get(key) ?? []) nameCandidates.add(relPath);
	}
	if (nameCandidates.size === 1) return result('resolved', target, [...nameCandidates]);
	if (nameCandidates.size > 1) return result('ambiguous', target, [...nameCandidates]);
	return { target, status: 'broken', candidates: [] };
}

function applyLinksAndBacklinks(pages, lookups) {
	const backlinkMap = new Map(pages.map((page) => [page.relPath, []]));
	for (const page of pages) {
		const resolvedLinks = [];
		const brokenLinks = [];
		const ambiguousLinks = [];
		const linkDetails = [];
		for (const target of page.links ?? []) {
			const resolution = resolveLink(lookups, target);
			linkDetails.push(resolution);
			if (resolution.status === 'resolved') {
				if (!resolvedLinks.includes(resolution.path)) resolvedLinks.push(resolution.path);
				backlinkMap.get(resolution.path)?.push(page.relPath);
			} else if (resolution.status === 'ambiguous') {
				ambiguousLinks.push({ target: resolution.target, candidates: resolution.candidates });
			} else {
				brokenLinks.push(resolution.target);
			}
		}
		page.linkDetails = linkDetails;
		page.resolvedLinks = resolvedLinks;
		page.brokenLinks = brokenLinks;
		page.ambiguousLinks = ambiguousLinks;
	}
	for (const page of pages) {
		page.backlinks = [...new Set(backlinkMap.get(page.relPath) ?? [])].sort();
	}
	return pages;
}

function buildVaultPageBase(document, relPath) {
	const { frontmatter, body } = document.vault;
	const title = titleFromMarkdown(relPath, body, frontmatter);
	const aliases = parseAliases(frontmatter, title);
	const visibility = pageVisibility(relPath, frontmatter);
	const tags = parseStringList(frontmatter.tags ?? frontmatter.tag);
	return {
		absPath: document.absPath,
		relPath,
		raw: document.raw,
		body,
		frontmatter,
		title,
		titleKey: normalizeTitle(title),
		aliases,
		aliasKeys: aliases.map(normalizeTitle),
		layer: inferLayer(relPath),
		type: typeof frontmatter.type === 'string' ? frontmatter.type : null,
		tags,
		visibility: visibility.visibility,
		gmOnly: visibility.gmOnly,
		curated: visibility.curated,
		headings: extractHeadings(body),
		links: extractWikilinks(body),
		linkDetails: [],
		resolvedLinks: [],
		brokenLinks: [],
		ambiguousLinks: [],
		backlinks: [],
		plainText: stripMarkdown(body),
		updatedAt: document.updatedAt,
	};
}

function copyVaultPageBase(base) {
	return {
		...base,
		frontmatter: { ...base.frontmatter },
		aliases: [...base.aliases],
		aliasKeys: [...base.aliasKeys],
		tags: [...base.tags],
		headings: [...base.headings],
		links: [...base.links],
		linkDetails: [],
		resolvedLinks: [],
		brokenLinks: [],
		ambiguousLinks: [],
		backlinks: [],
	};
}

export async function loadVault(rootDir) {
	const root = path.resolve(rootDir);
	const files = await walkMarkdownFiles(root);
	const relativeFiles = files.map((absPath) => toSlashPath(path.relative(root, absPath)));
	pruneStoryMarkdownCache(root, new Set(relativeFiles));
	const pages = [];

	// Bound filesystem pressure while retaining the sorted order used for links.
	for (let offset = 0; offset < files.length; offset += 16) {
		const batch = await Promise.all(files.slice(offset, offset + 16).map(async (absPath) => {
			const relPath = toSlashPath(path.relative(root, absPath));
			const document = await readStoryMarkdown(root, relPath);
			if (!document) return null;
			if (!document.vaultPage) document.vaultPage = buildVaultPageBase(document, relPath);
			return copyVaultPageBase(document.vaultPage);
		}));
		pages.push(...batch.filter(Boolean));
	}

	const lookups = buildVaultLookups(pages);
	applyLinksAndBacklinks(pages, lookups);

	return {
		root,
		pages,
		...lookups,
		byPath: new Map(pages.map((page) => [page.relPath, page])),
	};
}

export function resolvePageResult(vault, query) {
	const lookups = asLookups(vault);
	const byPath = vault.byPath ?? new Map((vault.pages ?? []).map((page) => [page.relPath, page]));
	const resolution = resolveLink(lookups, query);
	if (resolution.status === 'resolved') {
		return { ...resolution, page: byPath.get(resolution.path) ?? null };
	}
	if (resolution.status === 'ambiguous') {
		const pages = resolution.candidates.map((candidate) => byPath.get(candidate)).filter(Boolean);
		pages.sort((a, b) => a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath));
		return { ...resolution, page: pages[0] ?? null };
	}
	const normalizedQuery = normalizeTitle(query);
	if (!normalizedQuery) return { ...resolution, page: null };
	const candidates = (vault.pages ?? []).filter((page) =>
		(page.titleKey ?? normalizeTitle(page.title)).includes(normalizedQuery) ||
		page.relPath.toLowerCase().includes(String(query).toLowerCase()),
	);
	const page = candidates.sort((a, b) => (a.title?.length ?? 0) - (b.title?.length ?? 0))[0] ?? null;
	return {
		target: String(query ?? '').trim(),
		status: page ? 'resolved' : 'broken',
		path: page?.relPath,
		candidates: page ? [page.relPath] : [],
		page,
	};
}

export function resolvePage(vault, query) {
	return resolvePageResult(vault, query).page;
}

export function followGraph(vault, seed, depth = 1) {
	const start = resolvePage(vault, seed);
	if (!start) return { start: null, nodes: [], edges: [] };

	const nodes = new Map([[start.relPath, { page: start, distance: 0 }]]);
	const edges = [];
	const queue = [{ page: start, distance: 0 }];
	const byPath = vault.byPath ?? new Map((vault.pages ?? []).map((page) => [page.relPath, page]));

	while (queue.length > 0) {
		const { page, distance } = queue.shift();
		if (distance >= depth) continue;
		const neighbors = [...(page.resolvedLinks ?? []), ...(page.backlinks ?? [])];
		for (const relPath of neighbors) {
			const next = byPath.get(relPath);
			if (!next) continue;
			edges.push({ from: page.relPath, to: relPath });
			if (!nodes.has(relPath)) {
				nodes.set(relPath, { page: next, distance: distance + 1 });
				queue.push({ page: next, distance: distance + 1 });
			}
		}
	}

	return {
		start,
		nodes: [...nodes.values()].sort((a, b) => a.distance - b.distance || a.page.title.localeCompare(b.page.title)),
		edges,
	};
}

function pageText(page) {
	if (typeof page.text === 'string') return page.text;
	return typeof page.plainText === 'string' ? page.plainText : stripMarkdown(page.body ?? '');
}

export function exactSearch(vault, query, limit = 10, { exact = false } = {}) {
	const tokens = String(query ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 1);
	if (tokens.length === 0) return [];
	const phrase = normalizeTitle(query);
	const pages = vault.pages ?? [];

	return pages
		.map((page) => {
			const title = String(page.title ?? '').toLowerCase();
			const aliases = (page.aliases ?? []).join(' ').toLowerCase();
			const pathText = page.relPath.toLowerCase();
			const headings = (page.headings ?? []).join(' ').toLowerCase();
			const body = pageText(page).toLowerCase();
			let score = 0;
			for (const token of tokens) {
				if (title.includes(token)) score += 8;
				if (aliases.includes(token)) score += 6;
				if (pathText.includes(token)) score += 4;
				if (headings.includes(token)) score += 2;
				const pattern = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
				const matches = body.match(pattern);
				score += Math.min(matches?.length ?? 0, 10);
			}
			if (phrase) {
				if (title === phrase) score += 20;
				else if (title.includes(phrase)) score += exact ? 6 : 4;
				if (aliases.includes(phrase)) score += 5;
				if (!exact && body.includes(phrase)) score += 2;
			}
			return { page, score };
		})
		.filter((row) => row.score > 0)
		.sort((a, b) => b.score - a.score || a.page.title.localeCompare(b.page.title))
		.slice(0, limit);
}
