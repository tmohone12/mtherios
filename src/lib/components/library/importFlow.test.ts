import { describe, expect, it, vi } from 'vitest';
import { bundleTitle, detectImportKind, mergeTarget, readImportFile, requestCampaignReview, reviewCounts, sameReview, type CampaignImportReview } from './importFlow';

const storyBundle = { version: 1, exportedAt: 1, story: { id: 's1', title: 'Ashfall' }, storyEntries: [], characters: [] };

function fileOf(name: string, text = '', type = '') {
	return { name, type, text: async () => text };
}

describe('detectImportKind', () => {
	it('treats a plain story export as a story file', () => {
		expect(detectImportKind({ name: 'ashfall-2026-10-22.mythengine.json' }, storyBundle)).toBe('story');
		expect(detectImportKind({ name: 'legacy.mtherios.json' })).toBe('story');
	});

	it('treats worldDatabase and backendCanon bundles as world databases that need review', () => {
		expect(detectImportKind({ name: 'realm.world-db.json' }, { ...storyBundle, worldDatabase: { story: {} } })).toBe('campaign');
		expect(detectImportKind({ name: 'realm.json' }, { ...storyBundle, backendCanon: { stories: [] } })).toBe('campaign');
	});

	it('treats a .zip as a wiki archive', () => {
		expect(detectImportKind({ name: 'ashfall-wiki.zip' })).toBe('wiki');
		expect(detectImportKind({ name: 'export', type: 'application/zip' })).toBe('wiki');
	});

	it('rejects other files with a readable message', () => {
		expect(() => detectImportKind({ name: 'notes.txt' })).toThrow('“notes.txt” can’t be imported. Choose a story or world database file (.json) or a wiki archive (.zip).');
		expect(() => detectImportKind({ name: 'list.json' }, [1, 2])).toThrow('This file does not contain a MythEngine story.');
	});
});

describe('readImportFile', () => {
	it('hands a wiki archive to the wiki importer without reading it', async () => {
		const file = { name: 'wiki.zip', type: 'application/zip', text: vi.fn(async () => '') };
		await expect(readImportFile(file)).resolves.toEqual({ kind: 'wiki' });
		expect(file.text).not.toHaveBeenCalled();
	});

	it('rejects unknown files and invalid JSON with readable messages', async () => {
		await expect(readImportFile(fileOf('cover.png', '', 'image/png'))).rejects.toThrow('“cover.png” can’t be imported.');
		await expect(readImportFile(fileOf('story.json', '{ not json'))).rejects.toThrow('This file is not valid JSON, so it can’t be a MythEngine story.');
	});

	it('keeps the export validator message for unsupported versions', async () => {
		await expect(readImportFile(fileOf('story.json', JSON.stringify({ ...storyBundle, version: 99 })))).rejects.toThrow('Unsupported export version: 99');
	});
});

describe('campaign review', () => {
	const review: CampaignImportReview = {
		ready: true,
		mode: 'merge',
		sourceProjectId: 'shelf_source',
		sourceProjectName: 'Source',
		destinationProjectId: 'shelf_dest',
		destinationProjectName: 'Destination',
		storyTitle: 'Ashfall',
		content: { typeCount: 3, itemCount: 12, reusedTypes: 2, newTypes: 1 },
		conflicts: [],
	};

	it('posts the same preview payload as before, with the merge pair only when a shelf is chosen', async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify(review), { status: 200 }));
		await expect(requestCampaignReview({ bundle: storyBundle, destinationShelfId: '', sourceShelfId: '' }, fetchImpl)).resolves.toEqual(review);
		await requestCampaignReview({ bundle: storyBundle, destinationShelfId: 'shelf_dest', sourceShelfId: 'shelf_source' }, fetchImpl);

		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('/api/database/import/preview');
		expect(init.method).toBe('POST');
		expect(JSON.parse(String(init.body))).toEqual({ bundle: storyBundle, options: { preserveIds: false, replaceExisting: false, syncWiki: true } });
		const merged = JSON.parse(String((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body));
		expect(merged.options).toEqual({ preserveIds: false, replaceExisting: false, syncWiki: true, sourceProjectId: 'shelf_source', destinationProjectId: 'shelf_dest' });
	});

	it("reports the server's refusal", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'Bundle too large.' }), { status: 413 }));
		await expect(requestCampaignReview({ bundle: storyBundle, destinationShelfId: '', sourceShelfId: '' }, fetchImpl)).rejects.toThrow('Bundle too large.');
	});

	it('only confirms an unchanged review and builds the merge pair', () => {
		expect(sameReview(review, { ...review })).toBe(true);
		expect(sameReview(review, { ...review, conflicts: [{ kind: 'path', message: 'Taken', sourceId: 'a' }] })).toBe(false);
		expect(sameReview(null, review)).toBe(false);
		expect(mergeTarget('', 'shelf_source')).toBeUndefined();
		expect(mergeTarget('shelf_dest', 'shelf_source')).toEqual({ sourceProjectId: 'shelf_source', destinationProjectId: 'shelf_dest' });
		expect(reviewCounts(review)).toEqual([{ label: 'Documents', value: 12 }, { label: 'New types', value: 1 }, { label: 'Existing types', value: 2 }]);
		expect(bundleTitle(storyBundle)).toBe('Ashfall');
		expect(bundleTitle({})).toBeNull();
	});
});
