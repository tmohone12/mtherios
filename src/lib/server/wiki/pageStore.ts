import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PAGE_STORE_SCHEMA_VERSION = 1;
export const PAGE_STORE_PATH = '.mtherios/pages.json';
export const PAGE_HISTORY_PATH = '.mtherios/history';
export const USER_EDITS_PATH = '.mtherios/user-edits';

export interface StoredPageRecord {
	path: string;
	identity: string | null;
	kind: string;
	title: string | null;
	contentHash: string;
	serverVersion: number;
	generatedAt: string;
	citations?: string[];
	/** Hash of the generator inputs that produced this page; absent for untracked pages. */
	dependencyHash?: string;
}

export interface PageSummaryRecord {
	title: string;
	summary: string;
	citations?: string[];
	kind?: string;
}

export interface PageStoreLogEntry {
	serverVersion: number;
	at: string;
	added: string[];
	updated: string[];
	unchanged: string[];
	removed: string[];
	preserved: string[];
}

export interface PageStoreState {
	schemaVersion: 1;
	storyId: string | null;
	serverVersion: number;
	pages: Record<string, StoredPageRecord>;
	identities: Record<string, string>;
	summaries: Record<string, PageSummaryRecord>;
	log: PageStoreLogEntry[];
}

export interface WriteGeneratedPagesOptions {
	storyId: string;
	serverVersion: number;
	generatedAt?: string;
	summaries?: Record<string, PageSummaryRecord>;
	/** Optional per-page input fingerprints, keyed by desired page path. */
	dependencies?: Record<string, string>;
}

export interface WriteGeneratedPagesResult {
	files: string[];
	contents: Map<string, string>;
	created: string[];
	updated: string[];
	unchanged: string[];
	removed: string[];
	preserved: string[];
	history: string[];
	state: PageStoreState;
}

/** True when the stored page was generated from the same inputs and its file has not changed since. */
export function isStoredPageCurrent(
	state: PageStoreState | null,
	input: { relPath: string; dependencyHash: string; existingContent: string | null },
): boolean {
	if (!state || input.existingContent === null) return false;
	const record = state.pages[input.relPath];
	if (!record || !record.dependencyHash) return false;
	if (record.dependencyHash !== input.dependencyHash) return false;
	return record.contentHash === hashContent(input.existingContent);
}

type HistoryReason = 'updated' | 'user-edit' | 'removed';

const HUMAN_EDIT_BLOCKS = [
	{
		start: '<!-- character-human-edits:start -->',
		end: '<!-- character-human-edits:end -->',
	},
	{
		start: '<!-- mtherios-human-edits:start -->',
		end: '<!-- mtherios-human-edits:end -->',
	},
	{
		start: '<!-- human-edits:start -->',
		end: '<!-- human-edits:end -->',
	},
] as const;

export async function readPageStore(vaultPath: string): Promise<PageStoreState | null> {
	const storePath = path.join(vaultPath, PAGE_STORE_PATH);
	let raw: string;
	try {
		raw = await fs.readFile(storePath, 'utf8');
	} catch (error) {
		if (errorCode(error) === 'ENOENT') return null;
		throw error;
	}
	const parsed = JSON.parse(raw) as Partial<PageStoreState>;
	if (!parsed || parsed.schemaVersion !== PAGE_STORE_SCHEMA_VERSION) {
		throw new Error(`Unsupported page store schema in ${storePath}`);
	}
	return {
		schemaVersion: PAGE_STORE_SCHEMA_VERSION,
		storyId: typeof parsed.storyId === 'string' ? parsed.storyId : null,
		serverVersion: typeof parsed.serverVersion === 'number' ? parsed.serverVersion : 0,
		pages: parsed.pages && typeof parsed.pages === 'object' ? parsed.pages : {},
		identities: parsed.identities && typeof parsed.identities === 'object' ? parsed.identities : {},
		summaries: parsed.summaries && typeof parsed.summaries === 'object' ? parsed.summaries : {},
		log: Array.isArray(parsed.log) ? parsed.log : [],
	};
}

export interface ParsedPage {
	frontmatter: Record<string, unknown>;
	body: string;
}

export function parsePageFrontmatter(markdown: string): ParsedPage {
	const text = markdown.replace(/^\uFEFF/, '');
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!match) return { frontmatter: {}, body: text };
	const frontmatter: Record<string, unknown> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const colon = line.indexOf(':');
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		const raw = line.slice(colon + 1).trim();
		if (!key || raw === '') continue;
		try {
			frontmatter[key] = JSON.parse(raw);
		} catch {
			frontmatter[key] = raw.replace(/^["']|["']$/g, '');
		}
	}
	return { frontmatter, body: text.slice(match[0].length) };
}

export function pageIdentityFromFrontmatter(frontmatter: Record<string, unknown>): string | null {
	const read = (key: string): string | null => {
		const value = frontmatter[key];
		return typeof value === 'string' && value.trim() ? value.trim() : null;
	};
	const entryId = read('entryId');
	if (entryId) return `entry:${entryId}`;
	const eventId = read('eventId');
	if (eventId) return `event:${eventId}`;
	const chapterId = read('chapterId');
	if (chapterId) return `chapter:${chapterId}`;
	const arcId = read('arcId');
	if (arcId) return `arc:${arcId}`;
	const sagaId = read('sagaId');
	if (sagaId) return `saga:${sagaId}`;
	const memoryNodeId = read('memoryNodeId');
	if (memoryNodeId) return `memory:${memoryNodeId}`;
	const factionId = read('factionId');
	if (factionId) return `faction:${factionId}`;
	const entityId = read('entityId');
	if (entityId) return `entity:${entityId}`;
	const id = read('id');
	if (id) return `entity:${id}`;
	return null;
}

/** Applies generated markdown to a vault incrementally, keeping generated pages, history, and user edits. */
export async function writeGeneratedPages(
	vaultPath: string,
	input: Map<string, string> | Record<string, string>,
	options: WriteGeneratedPagesOptions,
): Promise<WriteGeneratedPagesResult> {
	const root = path.resolve(vaultPath);
	const generatedAt = options.generatedAt ?? new Date().toISOString();
	const desiredEntries = [...(input instanceof Map ? input.entries() : Object.entries(input))]
		.map(([relPath, content]) => {
			const resolved = resolveInsideVault(root, relPath);
			return { relPath: resolved.relPath, absPath: resolved.absPath, content: normalizeContent(content) };
		})
		.sort((a, b) => a.relPath.localeCompare(b.relPath));
	const desiredByPath = new Map<string, { relPath: string; absPath: string; content: string }>();
	for (const entry of desiredEntries) {
		if (desiredByPath.has(entry.relPath)) throw new Error(`Duplicate generated page path: ${entry.relPath}`);
		desiredByPath.set(entry.relPath, entry);
	}

	const previous = await readPageStore(root);
	const state: PageStoreState = previous
		? {
			schemaVersion: PAGE_STORE_SCHEMA_VERSION,
			storyId: options.storyId,
			serverVersion: previous.serverVersion,
			pages: { ...previous.pages },
			identities: { ...previous.identities },
			summaries: { ...previous.summaries },
			log: previous.log.map((entry) => ({ ...entry })),
		}
		: {
			schemaVersion: PAGE_STORE_SCHEMA_VERSION,
			storyId: options.storyId,
			serverVersion: 0,
			pages: {},
			identities: {},
			summaries: {},
			log: [],
		};

	const desiredPaths = new Set(desiredEntries.map((entry) => entry.relPath));
	const scanned = previous
		? { identities: new Map<string, string>(), ownedPaths: new Set<string>() }
		: await scanGeneratedPages(root, desiredPaths);

	// Resolve each desired page to a stable path using its frontmatter identity.
	interface PlannedPage {
		desired: { relPath: string; absPath: string; content: string };
		relPath: string;
		absPath: string;
		identity: string | null;
		kind: string;
		title: string | null;
	}
	const planned: PlannedPage[] = [];
	const usedPaths = new Set<string>();
	for (const desired of desiredEntries) {
		const parsed = parsePageFrontmatter(desired.content);
		const identity = pageIdentityFromFrontmatter(parsed.frontmatter);
		const kind = stringValue(parsed.frontmatter.type) ?? 'page';
		const title = stringValue(parsed.frontmatter.title)
			?? stringValue(parsed.frontmatter.canonical_name)
			?? stringValue(parsed.frontmatter.name)
			?? null;
		const priorPath = identity && !identity.startsWith('entry:')
			? state.identities[identity] ?? scanned.identities.get(identity) ?? null
			: null;
		let targetRel = priorPath && !usedPaths.has(priorPath) ? priorPath : desired.relPath;
		if (
			usedPaths.has(targetRel)
			|| !(await canWriteGeneratedPath(root, targetRel, state, scanned.ownedPaths))
		) {
			targetRel = await uniqueAvailablePath(
				root,
				targetRel,
				identity ?? desired.relPath,
				usedPaths,
				state,
				scanned.ownedPaths,
			);
		}
		usedPaths.add(targetRel);
		const resolved = resolveInsideVault(root, targetRel);
		planned.push({
			desired,
			relPath: resolved.relPath,
			absPath: resolved.absPath,
			identity,
			kind,
			title,
		});
	}

	const created: string[] = [];
	const updated: string[] = [];
	const unchanged: string[] = [];
	const preserved: string[] = [];
	const history: string[] = [];
	const nextPages: Record<string, StoredPageRecord> = {};
	const nextIdentities: Record<string, string> = {};
	const contents = new Map<string, string>();

	for (const page of planned) {
		const previousRecord = state.pages[page.relPath]
			?? (page.identity ? state.pages[state.identities[page.identity] ?? ''] : undefined);
		const existing = await readText(page.absPath);
		const merged = mergeHumanEdits(page.desired.content, existing);
		const existingHash = existing === null ? null : hashContent(existing);
		const wasUserEdited = existing !== null
			&& existing !== merged
			&& (previousRecord ? existingHash !== previousRecord.contentHash : true);
		let changed = existing !== merged;

		if (changed) {
			if (existing !== null && existing.length > 0) {
				const reason: HistoryReason = wasUserEdited ? 'user-edit' : 'updated';
				const snapshot = await archiveHistory(root, page.relPath, existing, {
					version: previousRecord?.serverVersion ?? Math.max(1, options.serverVersion - 1),
					reason,
				});
				if (snapshot) history.push(snapshot);
			}
			if (wasUserEdited && existing !== null) {
				await preserveUserEdit(root, page.relPath, existing);
				preserved.push(page.relPath);
			}
			await writeTextAtomic(page.absPath, merged);
			changed = true;
		}
		if (existing === null) created.push(page.relPath);
		else if (changed) updated.push(page.relPath);
		else unchanged.push(page.relPath);

		contents.set(page.relPath, merged);
		const dependencyHash = options.dependencies
			? options.dependencies[page.desired.relPath] ?? options.dependencies[page.relPath]
			: previousRecord?.dependencyHash;
		const record: StoredPageRecord = {
			path: page.relPath,
			identity: page.identity,
			kind: page.kind,
			title: page.title,
			contentHash: hashContent(merged),
			serverVersion: options.serverVersion,
			generatedAt: unchanged.includes(page.relPath) && previousRecord
				? previousRecord.generatedAt
				: generatedAt,
		};
		if (dependencyHash) record.dependencyHash = dependencyHash;
		nextPages[page.relPath] = record;
		if (page.identity) nextIdentities[page.identity] = page.relPath;
	}

	// Correct stale or removed generated pages. Pages never owned by the generator are never touched.
	const plannedPaths = new Set(planned.map((page) => page.relPath));
	const removed: string[] = [];
	for (const previousPath of Object.keys(state.pages).sort((a, b) => a.localeCompare(b))) {
		if (plannedPaths.has(previousPath)) continue;
		const record = state.pages[previousPath];
		if (!record) continue;
		const resolved = resolveInsideVault(root, previousPath);
		const existing = await readText(resolved.absPath);
		if (existing !== null) {
			const snapshot = await archiveHistory(root, previousPath, existing, {
				version: record.serverVersion,
				reason: 'removed',
			});
			if (snapshot) history.push(snapshot);
			if (hashContent(existing) !== record.contentHash) {
				await preserveUserEdit(root, previousPath, existing);
				preserved.push(previousPath);
			}
			await fs.rm(resolved.absPath, { force: true });
			await removeEmptyParents(root, resolved.absPath);
			removed.push(previousPath);
		} else {
			removed.push(previousPath);
		}
		if (record.identity && state.identities[record.identity] === previousPath) {
			delete state.identities[record.identity];
		}
		delete state.pages[previousPath];
	}

	state.serverVersion = options.serverVersion;
	state.pages = sortRecord(nextPages);
	state.identities = sortRecord(nextIdentities);
	if (options.summaries) {
		state.summaries = sortRecord(options.summaries);
	} else {
		const retained: Record<string, PageSummaryRecord> = {};
		for (const [key, summary] of Object.entries(state.summaries)) {
			if (nextIdentities[key] || plannedPaths.has(key)) retained[key] = summary;
		}
		state.summaries = sortRecord(retained);
	}

	const logEntry = buildLogEntry({
		previousLog: state.log,
		serverVersion: options.serverVersion,
		at: generatedAt,
		added: created,
		updated,
		unchanged,
		removed,
		preserved,
	});
	state.log = [...state.log.filter((entry) => entry.serverVersion !== options.serverVersion), logEntry]
		.sort((a, b) => a.serverVersion - b.serverVersion);

	await writeJsonAtomic(path.join(root, PAGE_STORE_PATH), state);

	return {
		files: [...contents.keys()].sort((a, b) => a.localeCompare(b)),
		contents,
		created: sortStrings(created),
		updated: sortStrings(updated),
		unchanged: sortStrings(unchanged),
		removed: sortStrings(removed),
		preserved: sortStrings(preserved),
		history: sortStrings(history),
		state,
	};
}

export function mergeHumanEdits(desired: string, existing: string | null): string {
	if (existing === null) return desired;
	let merged = desired;
	for (const block of HUMAN_EDIT_BLOCKS) {
		const inner = extractBlock(existing, block.start, block.end);
		if (inner === null) continue;
		const startAt = merged.indexOf(block.start);
		const endAt = startAt >= 0 ? merged.indexOf(block.end, startAt + block.start.length) : -1;
		if (startAt >= 0 && endAt >= 0) {
			merged = `${merged.slice(0, startAt + block.start.length)}${inner}${merged.slice(endAt)}`;
		} else {
			merged = `${merged.trimEnd()}\n\n## Human Edits\n${block.start}${inner}${block.end}\n`;
		}
	}
	return merged;
}

interface GeneratedPageScan {
	identities: Map<string, string>;
	ownedPaths: Set<string>;
}

const GENERATED_DOCUMENT_TYPES = new Set([
	'vault_readme',
	'agent_schema',
	'wiki_log',
	'index',
	'synthesis',
	'world_database',
	'agreement_index',
	'thread_index',
	'relationship_index',
]);

const GENERATED_ENTITY_TYPES = new Set([
	'character',
	'location',
	'item',
	'faction',
	'event',
	'concept',
]);

const GENERATED_DIRECTORIES = [
	'raw/transcript/',
	'wiki/characters/',
	'wiki/locations/',
	'wiki/items/',
	'wiki/factions/',
	'wiki/events/',
	'wiki/concepts/',
	'chapters/',
	'arcs/',
	'sagas/',
	'events/',
	'memory/',
];

async function scanGeneratedPages(root: string, desiredPaths: Set<string>): Promise<GeneratedPageScan> {
	const identities = new Map<string, string>();
	const ownedPaths = new Set<string>();
	async function walk(dir: string): Promise<void> {
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (errorCode(error) === 'ENOENT') return;
			throw error;
		}
		for (const entry of entries) {
			if (entry.name.startsWith('.')) continue;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'node_modules' || entry.name === 'curated') continue;
				await walk(abs);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
				const content = await readText(abs);
				if (content === null) continue;
				const frontmatter = parsePageFrontmatter(content).frontmatter;
				const identity = pageIdentityFromFrontmatter(frontmatter);
				const relPath = toSlashPath(path.relative(root, abs));
				const stronglyGenerated = hasStrongGeneratedOwnership(frontmatter);
				const legacyGenerated = !stronglyGenerated
					&& identity !== null
					&& hasLegacyGeneratedFixtureOwnership(frontmatter, identity)
					&& hasGeneratedPathShape(relPath, identity);
				// A file sitting at a desired output path only counts as a legacy
				// generated page when its generated markers are unambiguous. Otherwise
				// it may be a manual note that happens to share the path/identity.
				if (legacyGenerated && desiredPaths.has(relPath)) continue;
				if (!stronglyGenerated && !legacyGenerated) continue;
				ownedPaths.add(relPath);
				if (identity && !identities.has(identity)) identities.set(identity, relPath);
			}
		}
	}
	await walk(root);
	return { identities, ownedPaths };
}

async function canWriteGeneratedPath(
	root: string,
	relPath: string,
	state: PageStoreState,
	scannedOwnedPaths: Set<string>,
): Promise<boolean> {
	if (state.pages[relPath] || scannedOwnedPaths.has(relPath)) return true;
	const resolved = resolveInsideVault(root, relPath);
	const existing = await readText(resolved.absPath);
	if (existing === null) return true;
	return hasStrongGeneratedOwnership(parsePageFrontmatter(existing).frontmatter);
}

function hasStrongGeneratedOwnership(frontmatter: Record<string, unknown>): boolean {
	const type = stringValue(frontmatter.type);
	if (!type) return false;
	const storyId = stringValue(frontmatter.storyId);
	if (GENERATED_DOCUMENT_TYPES.has(type)) return true;
	if (type === 'raw_source') {
		return Boolean(stringValue(frontmatter.entryId) && storyId && typeof frontmatter.position === 'number');
	}
	if (type === 'faction') return Boolean(stringValue(frontmatter.factionId) && storyId);
	if (type === 'chapter') return Boolean(stringValue(frontmatter.chapterId) && storyId);
	if (type === 'arc') return Boolean(stringValue(frontmatter.arcId) && storyId);
	if (type === 'saga') return Boolean(stringValue(frontmatter.sagaId) && storyId);
	if (type === 'event') return Boolean(stringValue(frontmatter.eventId) && storyId && stringValue(frontmatter.eventType));
	if (type === 'memory') return Boolean(stringValue(frontmatter.memoryNodeId) && storyId && stringValue(frontmatter.memoryType));
	return typeof frontmatter.schema_version === 'number'
		&& Array.isArray(frontmatter.source_refs)
		&& Boolean(stringValue(frontmatter.canonical_name) || Array.isArray(frontmatter.aliases))
		&& Boolean(stringValue(frontmatter.id) || stringValue(frontmatter.entityId));
}

function hasLegacyGeneratedFixtureOwnership(frontmatter: Record<string, unknown>, identity: string): boolean {
	const type = stringValue(frontmatter.type);
	const storyId = stringValue(frontmatter.storyId);
	if (!type || !storyId) return false;
	const separator = identity.indexOf(':');
	const kind = identity.slice(0, separator);
	const id = identity.slice(separator + 1);
	if (!id) return false;
	switch (kind) {
		case 'entry':
			return type === 'raw_source' && stringValue(frontmatter.entryId) === id;
		case 'faction':
			return type === 'faction' && stringValue(frontmatter.factionId) === id;
		case 'chapter':
			return type === 'chapter' && stringValue(frontmatter.chapterId) === id;
		case 'arc':
			return type === 'arc' && stringValue(frontmatter.arcId) === id;
		case 'saga':
			return type === 'saga' && stringValue(frontmatter.sagaId) === id;
		case 'event':
			return type === 'event' && stringValue(frontmatter.eventId) === id;
		case 'memory':
			return type === 'memory' && stringValue(frontmatter.memoryNodeId) === id;
		case 'entity':
			return GENERATED_ENTITY_TYPES.has(type)
				&& (stringValue(frontmatter.entityId) === id || stringValue(frontmatter.id) === id);
		default:
			return false;
	}
}

function hasGeneratedPathShape(relPath: string, identity: string): boolean {
	if (GENERATED_DIRECTORIES.some((dir) => relPath.startsWith(dir))) return true;
	const separator = identity.indexOf(':');
	const id = separator >= 0 ? identity.slice(separator + 1) : '';
	if (!id) return false;
	return path.posix.parse(relPath).name.endsWith(`--${id.slice(0, 8)}`);
}

function buildLogEntry(input: {
	previousLog: PageStoreLogEntry[];
	serverVersion: number;
	at: string;
	added: string[];
	updated: string[];
	unchanged: string[];
	removed: string[];
	preserved: string[];
}): PageStoreLogEntry {
	const existing = input.previousLog.find((entry) => entry.serverVersion === input.serverVersion);
	const hasChanges = input.added.length + input.updated.length + input.removed.length > 0;
	if (existing && !hasChanges) return existing;
	return {
		serverVersion: input.serverVersion,
		at: existing?.at ?? input.at,
		added: sortStrings(input.added),
		updated: sortStrings(input.updated),
		unchanged: sortStrings(input.unchanged),
		removed: sortStrings(input.removed),
		preserved: sortStrings(input.preserved),
	};
}

async function archiveHistory(
	root: string,
	relPath: string,
	content: string,
	input: { version: number; reason: HistoryReason },
): Promise<string | null> {
	if (!content) return null;
	const parsedPath = path.posix.parse(toSlashPath(relPath));
	const directory = path.join(root, PAGE_HISTORY_PATH, ...parsedPath.dir.split('/').filter(Boolean));
	const fileName = `${parsedPath.name}--v${input.version}-${input.reason}-${hashContent(content).slice(0, 8)}.md`;
	const absPath = path.join(directory, fileName);
	if ((await readText(absPath)) !== null) {
		return toSlashPath(path.relative(root, absPath));
	}
	await writeTextAtomic(absPath, content);
	return toSlashPath(path.relative(root, absPath));
}

async function preserveUserEdit(root: string, relPath: string, content: string): Promise<void> {
	const absPath = path.join(root, USER_EDITS_PATH, ...toSlashPath(relPath).split('/'));
	await writeTextAtomic(absPath, content);
}

function extractBlock(content: string, startMarker: string, endMarker: string): string | null {
	const startAt = content.indexOf(startMarker);
	if (startAt < 0) return null;
	const endAt = content.indexOf(endMarker, startAt + startMarker.length);
	if (endAt < 0) return null;
	return content.slice(startAt + startMarker.length, endAt);
}

async function readText(absPath: string): Promise<string | null> {
	try {
		const info = await fs.lstat(absPath);
		if (!info.isFile()) return null;
		return await fs.readFile(absPath, 'utf8');
	} catch (error) {
		if (errorCode(error) === 'ENOENT') return null;
		throw error;
	}
}

async function writeTextAtomic(absPath: string, content: string): Promise<boolean> {
	const existing = await readText(absPath);
	if (existing === content) return false;
	await fs.mkdir(path.dirname(absPath), { recursive: true });
	const temp = `${absPath}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temp, content, 'utf8');
		await fs.rename(temp, absPath);
	} finally {
		await fs.rm(temp, { force: true });
	}
	return true;
}

async function writeJsonAtomic(absPath: string, value: unknown): Promise<void> {
	await writeTextAtomic(absPath, `${JSON.stringify(value, null, 2)}\n`);
}

async function removeEmptyParents(root: string, absPath: string): Promise<void> {
	const resolvedRoot = path.resolve(root);
	let directory = path.dirname(absPath);
	while (directory.startsWith(`${resolvedRoot}${path.sep}`)) {
		try {
			const entries = await fs.readdir(directory);
			if (entries.length > 0) break;
			await fs.rmdir(directory);
		} catch {
			break;
		}
		directory = path.dirname(directory);
	}
}

function resolveInsideVault(root: string, relPath: string): { relPath: string; absPath: string } {
	const normalized = toSlashPath(String(relPath ?? '').trim()).replace(/^\.\/+/, '');
	if (!normalized || normalized.startsWith('/') || path.isAbsolute(normalized)) {
		throw new Error(`Refusing unsafe wiki page path: ${relPath}`);
	}
	const segments = normalized.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
		throw new Error(`Refusing unsafe wiki page path: ${relPath}`);
	}
	const absPath = path.resolve(root, ...segments);
	const relative = path.relative(root, absPath);
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new Error(`Refusing unsafe wiki page path: ${relPath}`);
	}
	return { relPath: toSlashPath(relative), absPath };
}

async function uniqueAvailablePath(
	root: string,
	relPath: string,
	seed: string,
	used: Set<string>,
	state: PageStoreState,
	scannedOwnedPaths: Set<string>,
): Promise<string> {
	const parsed = path.posix.parse(toSlashPath(relPath));
	for (let attempt = 1; attempt < 100; attempt += 1) {
		const suffix = hashContent(`${seed}:${attempt}`).slice(0, 8);
		const candidate = `${parsed.dir ? `${parsed.dir}/` : ''}${parsed.name}--${suffix}${parsed.ext}`;
		if (used.has(candidate)) continue;
		if (!(await canWriteGeneratedPath(root, candidate, state, scannedOwnedPaths))) continue;
		return candidate;
	}
	throw new Error(`Unable to resolve a unique page path for ${relPath}`);
}

function normalizeContent(content: string): string {
	return content.endsWith('\n') ? content : `${content}\n`;
}

function hashContent(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

function stringValue(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function sortStrings(values: string[]): string[] {
	return [...values].sort((a, b) => a.localeCompare(b));
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
	const out: Record<string, T> = {};
	for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) out[key] = record[key];
	return out;
}

function errorCode(error: unknown): string {
	return error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
}

function toSlashPath(value: string): string {
	return value.replace(/\\/g, '/');
}
