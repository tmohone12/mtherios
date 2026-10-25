/**
 * The one import path for the Library and the onboarding wizard: a story file (.json), a world
 * database bundle (.json with worldDatabase or backendCanon, reviewed before import) or a wiki
 * archive (.zip). This module is pure apart from the injected fetch; ImportDialog runs the imports
 * through the existing services (importStoryFromJson, importStoryFromWiki).
 */

import { parseStoryExportBundle } from '$lib/contracts/worldDatabase';

export type ImportKind = 'story' | 'campaign' | 'wiki';

/** The file picker's accept list. */
export const IMPORT_ACCEPT = '.json,.zip,application/json,application/zip';

/** The server's answer to /api/database/import/preview. */
export type CampaignImportReview = {
	ready: boolean;
	mode: 'copy' | 'merge';
	sourceProjectId: string;
	sourceProjectName: string;
	destinationProjectId: string | null;
	destinationProjectName: string | null;
	storyTitle: string;
	content: { typeCount: number; itemCount: number; reusedTypes: number; newTypes: number } | null;
	conflicts: { kind: string; message: string; sourceId: string; destinationId?: string }[];
};

type FileLike = { name: string; type?: string };

function extensionOf(name: string): string {
	const match = /\.([a-z0-9]+)$/i.exec(name.trim());
	return match ? match[1].toLowerCase() : '';
}

function isZip(file: FileLike): boolean {
	return extensionOf(file.name) === 'zip' || /zip/i.test(file.type ?? '');
}

function isJson(file: FileLike): boolean {
	return extensionOf(file.name) === 'json' || /json/i.test(file.type ?? '');
}

export function unsupportedFileMessage(name: string): string {
	const label = name.trim() ? `“${name.trim()}”` : 'This file';
	return `${label} can’t be imported. Choose a story or world database file (.json) or a wiki archive (.zip).`;
}

/**
 * What a chosen file is. A .zip is a wiki archive. JSON with worldDatabase or backendCanon is a
 * world database bundle that needs review; any other JSON object is a plain story file.
 * Throws a readable error for anything else.
 */
export function detectImportKind(file: FileLike, parsed?: unknown): ImportKind {
	if (isZip(file)) return 'wiki';
	if (parsed !== undefined) {
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('This file does not contain a MythEngine story.');
		}
		const bundle = parsed as Record<string, unknown>;
		return bundle.worldDatabase || bundle.backendCanon ? 'campaign' : 'story';
	}
	if (isJson(file)) return 'story';
	throw new Error(unsupportedFileMessage(file.name));
}

export type ReadImport = { kind: 'wiki' } | { kind: 'story' | 'campaign'; bundle: unknown; title: string | null };

/** Reads and validates a chosen file. A wiki archive is read later by the wiki importer itself. */
export async function readImportFile(file: FileLike & { text: () => Promise<string> }): Promise<ReadImport> {
	if (isZip(file)) return { kind: 'wiki' };
	if (!isJson(file)) throw new Error(unsupportedFileMessage(file.name));
	let raw: unknown;
	try {
		raw = JSON.parse(await file.text());
	} catch {
		throw new Error('This file is not valid JSON, so it can’t be a MythEngine story.');
	}
	const bundle = parseStoryExportBundle(raw);
	const kind = detectImportKind(file, bundle);
	if (kind === 'wiki') return { kind };
	return { kind, bundle, title: bundleTitle(bundle) };
}

/** The story title inside a bundle, if it has one. */
export function bundleTitle(bundle: unknown): string | null {
	const story = bundle && typeof bundle === 'object' ? (bundle as { story?: unknown }).story : null;
	const title = story && typeof story === 'object' ? (story as { title?: unknown }).title : null;
	return typeof title === 'string' && title.trim() ? title.trim() : null;
}

/** The merge pair sent with a reviewed import, or undefined for a new shelf. */
export function mergeTarget(destinationShelfId: string, sourceShelfId: string): { sourceProjectId: string; destinationProjectId: string } | undefined {
	return destinationShelfId ? { sourceProjectId: sourceShelfId, destinationProjectId: destinationShelfId } : undefined;
}

/** Asks the server to review a world database bundle against a destination. Nothing is imported. */
export async function requestCampaignReview(
	input: { bundle: unknown; destinationShelfId: string; sourceShelfId: string },
	fetchImpl: typeof fetch = fetch,
): Promise<CampaignImportReview> {
	const options = { preserveIds: false, replaceExisting: false, syncWiki: true,
		...(input.destinationShelfId ? { sourceProjectId: input.sourceShelfId, destinationProjectId: input.destinationShelfId } : {}) };
	const response = await fetchImpl('/api/database/import/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bundle: input.bundle, options }) });
	const body = await response.json();
	if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'Import review failed.');
	return body as CampaignImportReview;
}

/** A confirmed import must match the review the person saw; any change sends them back to review. */
export function sameReview(a: CampaignImportReview | null, b: CampaignImportReview | null): boolean {
	return Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);
}

/** The counts ReviewPanel shows for a world database review. */
export function reviewCounts(review: CampaignImportReview): Array<{ label: string; value: number }> {
	if (!review.content) return [];
	return [
		{ label: 'Documents', value: review.content.itemCount },
		{ label: 'New types', value: review.content.newTypes },
		{ label: 'Existing types', value: review.content.reusedTypes },
	];
}
