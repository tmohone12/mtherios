import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { acquireDirectoryCollectionLock } from './collection-lock.mjs';
import {
	buildVaultLookups,
	loadVault,
	normalizeTitle,
	stripMarkdown,
	toSlashPath,
	walkMarkdownFiles,
} from './vault.mjs';

export const LOCAL_INDEX_SCHEMA_VERSION = 1;
export const LOCAL_INDEX_RELATIVE_PATH = '.mtherios/wiki-index.json';

export function localIndexPath(vaultPath) {
	return path.join(path.resolve(vaultPath), '.mtherios', 'wiki-index.json');
}

/** A lightweight fingerprint of every visible markdown file, used to detect stale local indexes. */
export async function vaultFingerprint(rootDir) {
	const root = path.resolve(rootDir);
	const files = await walkMarkdownFiles(root);
	const rows = [];
	for (const absPath of files) {
		try {
			const info = await stat(absPath, { bigint: true });
			rows.push(`${toSlashPath(path.relative(root, absPath))}:${info.size}:${info.mtimeNs}`);
		} catch (error) {
			if (error?.code === 'ENOENT') continue;
			throw error;
		}
	}
	return createHash('sha256').update(rows.join('\n')).digest('hex');
}

function serializePage(page) {
	return {
		path: page.relPath,
		relPath: page.relPath,
		title: page.title,
		titleKey: page.titleKey ?? normalizeTitle(page.title),
		aliases: page.aliases ?? [],
		layer: page.layer,
		type: page.type ?? (typeof page.frontmatter?.type === 'string' ? page.frontmatter.type : null),
		tags: page.tags ?? [],
		visibility: page.visibility ?? 'public',
		gmOnly: Boolean(page.gmOnly),
		curated: Boolean(page.curated),
		headings: page.headings ?? [],
		links: page.links ?? [],
		linkDetails: page.linkDetails ?? [],
		resolvedLinks: page.resolvedLinks ?? [],
		brokenLinks: page.brokenLinks ?? [],
		ambiguousLinks: page.ambiguousLinks ?? [],
		backlinks: page.backlinks ?? [],
		updatedAt: page.updatedAt ?? null,
		text: stripMarkdown(page.text ?? page.body ?? ''),
	};
}

function countBy(items, key) {
	const counts = {};
	for (const item of items) {
		const value = item[key];
		if (!value) continue;
		counts[value] = (counts[value] ?? 0) + 1;
	}
	return counts;
}

export function summarizeLocalIndex(pages) {
	const summary = {
		pages: pages.length,
		links: 0,
		resolvedLinks: 0,
		brokenLinks: 0,
		ambiguousLinks: 0,
		aliases: 0,
		gmOnly: 0,
		byLayer: countBy(pages, 'layer'),
		byType: countBy(pages, 'type'),
	};
	for (const page of pages) {
		summary.links += page.links?.length ?? 0;
		summary.resolvedLinks += page.resolvedLinks?.length ?? 0;
		summary.brokenLinks += page.brokenLinks?.length ?? 0;
		summary.ambiguousLinks += page.ambiguousLinks?.length ?? 0;
		summary.aliases += page.aliases?.length ?? 0;
		if (page.gmOnly) summary.gmOnly += 1;
	}
	return summary;
}

export function buildLocalIndex(vault, { collection = null, fingerprint = null, generatedAt = new Date().toISOString() } = {}) {
	const pages = (vault.pages ?? []).map(serializePage);
	return {
		schemaVersion: LOCAL_INDEX_SCHEMA_VERSION,
		generatedAt,
		collection: collection ?? null,
		fingerprint,
		summary: summarizeLocalIndex(pages),
		pages,
	};
}

async function withLocalIndexLock(root, run) {
	const lockPath = path.join(root, '.mtherios', 'wiki-index.lock');
	const release = await acquireDirectoryCollectionLock({
		lockPath,
		collection: 'wiki-index',
		timeoutMs: 30_000,
		pollMs: 25,
	});
	try {
		return await run();
	} finally {
		await release();
	}
}

export async function writeLocalIndex(vaultPath, { collection = null, recreate = false } = {}) {
	const root = path.resolve(vaultPath);
	return withLocalIndexLock(root, async () => {
		const vault = await loadVault(root);
		const fingerprint = await vaultFingerprint(root);
		const index = buildLocalIndex(vault, { collection, fingerprint });
		const target = localIndexPath(root);
		await mkdir(path.dirname(target), { recursive: true });
		const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
			await rename(temporary, target);
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
		return { ok: true, root, path: target, relativePath: LOCAL_INDEX_RELATIVE_PATH, collection: collection ?? null, recreate: Boolean(recreate), index, summary: index.summary };
	});
}

export async function readLocalIndex(vaultPath, { requireFresh = true } = {}) {
	const root = path.resolve(vaultPath);
	let raw;
	try {
		raw = JSON.parse(await readFile(localIndexPath(root), 'utf8'));
	} catch (error) {
		if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
		throw error;
	}
	if (!raw || raw.schemaVersion !== LOCAL_INDEX_SCHEMA_VERSION || !Array.isArray(raw.pages)) return null;
	if (requireFresh) {
		const fingerprint = await vaultFingerprint(root);
		if (raw.fingerprint && raw.fingerprint !== fingerprint) return null;
	}
	return raw;
}

function vaultFromLocalIndex(root, raw) {
	const pages = raw.pages.map((record) => {
		const relPath = record.relPath ?? record.path;
		return {
			...record,
			relPath,
			path: relPath,
			titleKey: record.titleKey ?? normalizeTitle(record.title),
			aliases: record.aliases ?? [],
			headings: record.headings ?? [],
			links: record.links ?? [],
			linkDetails: record.linkDetails ?? [],
			resolvedLinks: record.resolvedLinks ?? [],
			brokenLinks: record.brokenLinks ?? [],
			ambiguousLinks: record.ambiguousLinks ?? [],
			backlinks: record.backlinks ?? [],
			visibility: record.visibility ?? 'public',
			gmOnly: Boolean(record.gmOnly),
		};
	});
	const lookups = buildVaultLookups(pages);
	return {
		root,
		pages,
		...lookups,
		byPath: new Map(pages.map((page) => [page.relPath, page])),
		fromLocalIndex: true,
		indexMetadata: {
			schemaVersion: raw.schemaVersion,
			generatedAt: raw.generatedAt ?? null,
			collection: raw.collection ?? null,
			fingerprint: raw.fingerprint ?? null,
			summary: raw.summary ?? summarizeLocalIndex(pages),
		},
	};
}

export async function loadLocalIndex(vaultPath, { requireFresh = true } = {}) {
	const root = path.resolve(vaultPath);
	const raw = await readLocalIndex(root, { requireFresh });
	return raw ? vaultFromLocalIndex(root, raw) : null;
}

/** Search reads a fresh local index when one exists; otherwise it reads markdown directly. */
export async function loadVaultForSearch(vaultPath) {
	const indexed = await loadLocalIndex(vaultPath, { requireFresh: true });
	if (indexed) return indexed;
	return loadVault(vaultPath);
}
