import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const DEFAULT_MAX_ENTRIES = 2048;
const DEFAULT_MAX_CHARS = 8 * 1024 * 1024;

function normalizeRelative(value) {
	return String(value ?? '')
		.replace(/\\/g, '/')
		.replace(/^\.\/+/, '')
		.replace(/^\/+/, '');
}

function parseCuratedValue(raw) {
	const value = raw.trim();
	if (!value) return '';
	try {
		return JSON.parse(value);
	} catch {
		// YAML-ish scalars/lists used by hand-written vault pages.
		if (value.startsWith('[') && value.endsWith(']')) {
			return value.slice(1, -1).split(',').map((part) => part.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
		}
		return value.replace(/^["']|["']$/g, '');
	}
}

/** Browser/vault frontmatter parsing, unchanged from vault.mjs. */
export function parseVaultMarkdown(markdown) {
	const match = markdown.match(FRONTMATTER_RE);
	if (!match) return { frontmatter: {}, body: markdown.replace(/^\uFEFF/, '') };
	const frontmatter = {};
	for (const line of match[1].split(/\r?\n/)) {
		const colon = line.indexOf(':');
		if (colon === -1) continue;
		const key = line.slice(0, colon).trim();
		const raw = line.slice(colon + 1).trim();
		if (!key || raw === '') continue;
		try {
			frontmatter[key] = JSON.parse(raw);
		} catch {
			frontmatter[key] = raw.replace(/^["']|["']$/g, '');
		}
	}
	return { frontmatter, body: markdown.slice(match[0].length) };
}

/** GM curated-synthesis frontmatter parsing (keeps YAML-ish lists/empty values). */
export function parseCuratedMarkdown(markdown) {
	const match = FRONTMATTER_RE.exec(markdown);
	if (!match) return { meta: {}, body: markdown.replace(/^\uFEFF/, '') };
	const meta = {};
	for (const line of match[1].split(/\r?\n/)) {
		const colon = line.indexOf(':');
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		if (!key) continue;
		meta[key] = parseCuratedValue(line.slice(colon + 1));
	}
	return { meta, body: markdown.slice(match[0].length) };
}

function signatureOf(info) {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function updatedAtOf(info) {
	return new Date(Number(info.mtimeNs / 1_000_000n)).toISOString();
}

function isMissing(error) {
	const code = error?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

export function createMarkdownCache(options = {}) {
	const maxEntries = Math.max(0, Math.floor(Number(options.maxEntries ?? DEFAULT_MAX_ENTRIES)));
	const maxChars = Math.max(0, Math.floor(Number(options.maxChars ?? DEFAULT_MAX_CHARS)));
	// Map insertion order is the LRU order: hits are moved to the end, eviction removes the front.
	const entries = new Map();
	let totalChars = 0;

	function removeRecord(key) {
		const record = entries.get(key);
		if (!record) return;
		totalChars -= record.chars;
		entries.delete(key);
	}

	function clearRoot(rootDir) {
		if (rootDir === undefined) {
			entries.clear();
			totalChars = 0;
			return;
		}
		const root = path.resolve(rootDir);
		for (const [key, record] of [...entries]) {
			if (record.root === root) removeRecord(key);
		}
	}

	function store(key, root, relPath, signature, raw, document) {
		removeRecord(key);
		if (maxEntries <= 0 || maxChars <= 0 || raw.length > maxChars) return;
		entries.set(key, { root, relPath, signature, chars: raw.length, document });
		totalChars += raw.length;
		while (entries.size > maxEntries || totalChars > maxChars) {
			const oldestKey = entries.keys().next().value;
			if (oldestKey === undefined) break;
			removeRecord(oldestKey);
		}
	}

	async function read(rootDir, relPathValue, retries = 2) {
		const root = path.resolve(rootDir);
		const relPath = normalizeRelative(relPathValue);
		const absPath = path.resolve(root, relPath);
		const relative = normalizeRelative(path.relative(root, absPath));
		if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
			throw new Error(`Refusing to read markdown outside the story vault: ${relPathValue}`);
		}
		const key = `${root}\0${relative}`;
		let info;
		try {
			info = await stat(absPath, { bigint: true });
		} catch (error) {
			if (isMissing(error)) {
				removeRecord(key);
				return null;
			}
			throw error;
		}
		const signature = signatureOf(info);
		const existing = entries.get(key);
		// A same-size edit in the same filesystem tick may keep both timestamps.
		// Verify bytes until a read occurs outside that tick, not just until time passes.
		const settled = BigInt(Date.now() - 1000) * 1_000_000n > info.ctimeNs;
		if (existing && existing.signature === signature && existing.settled) {
			entries.delete(key);
			entries.set(key, existing);
			return existing.document;
		}

		let raw;
		try {
			raw = await readFile(absPath, 'utf8');
		} catch (error) {
			removeRecord(key);
			if (isMissing(error)) return null;
			throw error;
		}
		// Re-stat after reading so a replacement during the read is attributed to the next lookup.
		let freshInfo;
		try {
			freshInfo = await stat(absPath, { bigint: true });
		} catch (error) {
			removeRecord(key);
			if (isMissing(error)) return null;
			throw error;
		}
		const freshSignature = signatureOf(freshInfo);
		if (signature !== freshSignature) {
			removeRecord(key);
			if (retries > 0) return read(root, relative, retries - 1);
			throw new Error('Markdown changed repeatedly while being read.');
		}
		if (existing && existing.signature === signature && existing.document.raw === raw) {
			existing.settled = settled;
			if (entries.get(key) === existing) {
				entries.delete(key);
				entries.set(key, existing);
			}
			return existing.document;
		}
		const document = {
			root,
			relPath: relative,
			absPath,
			signature: freshSignature,
			size: raw.length,
			updatedAt: updatedAtOf(freshInfo),
			raw,
			vault: parseVaultMarkdown(raw),
			curated: parseCuratedMarkdown(raw),
		};
		store(key, root, relative, freshSignature, raw, document);
		const stored = entries.get(key);
		if (stored) stored.settled = settled;
		return document;
	}

	function invalidate(rootDir, relPathValue) {
		if (relPathValue === undefined) {
			clearRoot(rootDir);
			return;
		}
		const root = path.resolve(rootDir);
		const relative = normalizeRelative(relPathValue);
		removeRecord(`${root}\0${relative}`);
	}

	function pruneRoot(rootDir, activeRelPaths, { prefix = '' } = {}) {
		const root = path.resolve(rootDir);
		const active = new Set([...activeRelPaths].map(normalizeRelative));
		const cleanPrefix = normalizeRelative(prefix);
		for (const [key, record] of [...entries]) {
			if (record.root !== root) continue;
			if (cleanPrefix && !record.relPath.startsWith(cleanPrefix)) continue;
			if (!active.has(record.relPath)) removeRecord(key);
		}
	}

	function stats(rootDir) {
		if (rootDir === undefined) {
			return { entries: entries.size, chars: totalChars, maxEntries, maxChars };
		}
		const root = path.resolve(rootDir);
		let count = 0;
		let chars = 0;
		for (const record of entries.values()) {
			if (record.root !== root) continue;
			count++;
			chars += record.chars;
		}
		return { entries: count, chars, maxEntries, maxChars };
	}

	return { read, invalidate, clearRoot, pruneRoot, stats };
}

export const storyMarkdownCache = createMarkdownCache();
export function readStoryMarkdown(rootDir, relPath) {
	return storyMarkdownCache.read(rootDir, relPath);
}
export function clearStoryMarkdownCache(rootDir) {
	storyMarkdownCache.clearRoot(rootDir);
}
export function pruneStoryMarkdownCache(rootDir, activeRelPaths, options) {
	storyMarkdownCache.pruneRoot(rootDir, activeRelPaths, options);
}
export function getStoryMarkdownCacheStats(rootDir) {
	return storyMarkdownCache.stats(rootDir);
}
