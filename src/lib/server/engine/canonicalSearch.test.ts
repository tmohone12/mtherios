import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getDb: vi.fn(),
	memoryEmbeddingConfig: vi.fn(),
	embedMemoryText: vi.fn(),
	validateMemoryEmbeddingVector: vi.fn(),
}));

vi.mock('$lib/server/db/client', () => ({
	getDb: mocks.getDb,
}));

vi.mock('$lib/server/memory/embeddings', () => ({
	embedMemoryText: mocks.embedMemoryText,
	memoryEmbeddingConfig: mocks.memoryEmbeddingConfig,
	validateMemoryEmbeddingVector: mocks.validateMemoryEmbeddingVector,
}));

import {
	INDEXABLE_TYPES,
	attachEntityAliasesForCanonicalSearch,
	canonicalSearchCollection,
	canonicalSearchEmbeddingText,
	canonicalSearchIndexRecordId,
	canonicalSearchRecordIsUsable,
	canonicalSearchRecordText,
	canonicalSearchRecordVisibility,
	ensureCanonicalSearchCollection,
	indexCanonicalRecords,
	markPairedTranscriptControlResponses,
	searchCanonicalWorld,
	searchRelevantCharacters,
} from './canonicalSearch';

beforeEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	mocks.memoryEmbeddingConfig.mockReturnValue(null);
	mocks.validateMemoryEmbeddingVector.mockImplementation((value) => value);
});

/** No stored index markers (the marker lookup used when embeddings are off). */
const noMarkers = (markers: unknown[] = []) => ({ from: () => ({ where: async () => markers }) });
const markerLookup = (markers: unknown[] = []) => ({
	from: () => ({ where: () => ({ limit: async () => markers }) }),
});

function captureInserts() {
	const inserted: Array<Record<string, unknown>> = [];
	const insert = vi.fn(() => ({
		values: (value: Record<string, unknown>) => {
			inserted.push(value);
			return { onConflictDoUpdate: vi.fn().mockResolvedValue(undefined) };
		},
	}));
	return { inserted, insert };
}

describe('canonical search indexing', () => {
	it('rejects non-canon, merged, and terminally unusable records', () => {
		const unusable: Array<[string, Record<string, unknown>]> = [
			['transcript', { metadata: { nonCanon: true } }],
			['transcript', { metadata: { actionType: 'ooc' } }],
			['transcript', { metadata: { narrativeMode: 'ooc' } }],
			['transcript', { content: '> Game Master: reset to the emperor\'s offer.', metadata: {} }],
			['transcript', { content: '/pov God-Emperor Bu Gai | weighs the marriage offer.', metadata: {} }],
			['memoryNodes', { content: 'Narrator: correct the location.', metadata: {} }],
			['entities', { status: 'active', metadata: { mergedInto: 'entity_keep' } }],
			['entities', { status: 'inactive' }],
			['entities', { status: 'archived' }],
			['events', { status: 'cancelled' }],
			['agreements', { status: 'archived' }],
			['agreements', { status: 'deleted' }],
			['memoryNodes', { metadata: { playerDeleted: true } }],
			['patches', { status: 'rejected' }],
			['threads', { status: 'closed' }],
		];

		for (const [type, row] of unusable) expect(canonicalSearchRecordIsUsable(type, row)).toBe(false);
		expect(canonicalSearchRecordIsUsable('events', { status: 'committed', metadata: {} })).toBe(true);
		expect(canonicalSearchRecordIsUsable('transcript', {
			content: 'I tell the GM of the merchant guild that the levy is late.', metadata: {},
		})).toBe(true);
	});

	it('normalizes record privacy, including metadata visibility and deletion', () => {
		expect(canonicalSearchRecordVisibility({ visibility: 'secret' })).toBe('secret');
		expect(canonicalSearchRecordVisibility({ metadata: { visibility: 'gm' } })).toBe('secret');
		expect(canonicalSearchRecordVisibility({ secrecy: 'private' })).toBe('secret');
		expect(canonicalSearchRecordVisibility({ visibility: 'public' })).toBe('public');
		expect(canonicalSearchRecordVisibility({ metadata: { visibility: 'player_known' } })).toBe('player_known');
	});

	it('rejects historical narration paired to a control prefix but keeps slash-command narration', () => {
		const rows = markPairedTranscriptControlResponses([
			{ id: 'gm_reply', type: 'narration', parent_id: 'gm_control', content: 'I will reset the harbor.' },
			{ id: 'pov_reply', type: 'narration', parent_id: 'pov_command', content: 'The veiled daughter studies the offer.' },
		], [
			{ id: 'gm_control', type: 'user_action', content: 'GM: reset to the emperor\'s offer.', metadata: {} },
			{ id: 'pov_command', type: 'user_action', content: '/pov The Veiled Daughter | studies the offer.', metadata: {} },
		]);

		expect(canonicalSearchRecordIsUsable('transcript', rows[0])).toBe(false);
		expect(canonicalSearchRecordIsUsable('transcript', rows[1])).toBe(true);
	});

	it('retires a historical paired control reply during transcript index rebuild', async () => {
		const deleteWhere = vi.fn().mockResolvedValue(undefined);
		const insert = vi.fn();
		const execute = vi.fn()
			.mockResolvedValueOnce([{
				id: 'gm_reply', story_id: 'story_veil', type: 'narration', parent_id: 'gm_control',
				content: 'I will reset the harbor.', metadata: {},
			}])
			.mockResolvedValueOnce([{
				id: 'gm_control', story_id: 'story_veil', type: 'user_action',
				content: 'GM: reset to the emperor\'s offer.', metadata: {},
			}]);
		mocks.getDb.mockReturnValue({
			select: () => noMarkers(),
			execute,
			delete: vi.fn(() => ({ where: deleteWhere })),
			insert,
		});

		const result = await indexCanonicalRecords({ storyId: 'story_veil', recordTypes: ['transcript'] });

		expect(result).toMatchObject({ indexed: 0, skipped: 0, retired: 1 });
		expect(execute).toHaveBeenCalledTimes(2);
		expect(deleteWhere).toHaveBeenCalledOnce();
		expect(insert).not.toHaveBeenCalled();
	});

	it('keeps long readable record ids collision-resistant within the storage cap', () => {
		const sharedPrefix = `event_world_tick_${'faction_project_'.repeat(16)}`;
		const first = canonicalSearchIndexRecordId('story_1', 'events', `${sharedPrefix}alpha`, 'mtherios_wiki_story_1');
		const second = canonicalSearchIndexRecordId('story_1', 'events', `${sharedPrefix}beta`, 'mtherios_wiki_story_1');

		expect(first).toHaveLength(220);
		expect(second).toHaveLength(220);
		expect(first).not.toBe(second);
		expect(first).toMatch(/^search_story_1_events_event_world_tick_/);
		expect(first).toMatch(/_[a-f0-9]{16}$/);
		expect(canonicalSearchIndexRecordId('story_1', 'events', 'event_1', 'collection_1'))
			.toBe('search_story_1_events_event_1_collection_1');
	});

	it('derives a stable story-scoped index collection without remote configuration', async () => {
		expect(canonicalSearchCollection('story_1')).toBe(canonicalSearchCollection('story_1'));
		expect(canonicalSearchCollection('story_1')).not.toBe(canonicalSearchCollection('story_2'));
		expect(canonicalSearchCollection('story_1')).toMatch(/^canonical_story_1_[a-f0-9]{16}$/);
		await expect(ensureCanonicalSearchCollection('canonical_story_1_x', 384)).resolves.toBe(false);
	});

	it('writes PostgreSQL full-text index rows with no embedding when embeddings are off', async () => {
		const { inserted, insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			select: () => noMarkers(),
			execute: vi.fn().mockResolvedValue([
				{ id: 'event_keep', story_id: 'story_1', title: 'Harbor bargain', status: 'committed', metadata: {} },
			]),
			insert,
		});

		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'] });

		expect(result).toMatchObject({ indexed: 0, skipped: 1, reason: 'embeddings_not_configured' });
		expect(inserted).toHaveLength(1);
		expect(inserted[0]).toMatchObject({
			storyId: 'story_1',
			recordType: 'events',
			recordId: 'event_keep',
			title: 'Harbor bargain',
			visibility: 'player_known',
			status: 'skipped',
			embedding: null,
			metadata: { payloadVersion: 2, status: 'committed' },
		});
		expect(String(inserted[0]?.content)).toContain('Harbor bargain');
	});

	it('keeps entity kind and privacy on indexed rows for scoped filtering', async () => {
		const { inserted, insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			select: () => noMarkers(),
			execute: vi.fn()
				.mockResolvedValueOnce([{
					id: 'entity_mira', story_id: 'story_1', type: 'character', name: 'Mira',
					status: 'active', visibility: 'secret', state: {}, metadata: {},
				}])
				.mockResolvedValueOnce([]),
			insert,
		});

		await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['entities'] });

		expect(inserted[0]).toMatchObject({
			recordType: 'entities',
			entityType: 'character',
			visibility: 'secret',
		});
	});

	it('checks freshness once per page, including the final partial page', async () => {
		const rows = Array.from({ length: 501 }, (_, i) => ({ id: `e_${i}`, title: 'Event' }));
		const select = vi.fn(() => markerLookup([]));
		const { insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			select,
			execute: vi.fn().mockResolvedValueOnce(rows.slice(0, 500)).mockResolvedValueOnce(rows.slice(500)),
			insert,
		});
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test', dimensions: 1 });
		mocks.embedMemoryText.mockResolvedValue([1]);
		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'], maxRecords: 501 });
		expect(result.indexed).toBe(501);
		expect(select).toHaveBeenCalledTimes(2);
	});

	it('skips an unchanged embedded row when the stored vector is fresh', async () => {
		const row = { id: 'event_keep', story_id: 'story_1', title: 'Stable event', status: 'committed', metadata: {} };
		const text = canonicalSearchRecordText('events', row);
		const contentHash = (await import('node:crypto')).createHash('sha256').update(text).digest('hex');
		const collection = canonicalSearchCollection('story_1');
		const id = canonicalSearchIndexRecordId('story_1', 'events', 'event_keep', collection);
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.getDb.mockReturnValue({
			select: () => markerLookup([{
				id, contentHash, model: 'test-embed', status: 'indexed', hasEmbedding: true,
				metadata: { payloadVersion: 2 },
			}]),
			execute: vi.fn().mockResolvedValue([row]),
			insert: vi.fn(),
		});

		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'] });

		expect(result).toMatchObject({ indexed: 0, failed: 0, skipped: 1 });
		expect(mocks.embedMemoryText).not.toHaveBeenCalled();
	});

	it('stores embeddings in PostgreSQL and never performs remote index requests', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const { inserted, insert } = captureInserts();
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'local-hash-768', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([{
				id: 'event_indexed', story_id: 'story_1', title: 'Indexed event', status: 'committed', metadata: {},
			}]),
			select: () => markerLookup([]),
			insert,
		});

		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'], maxRecords: 1 });

		expect(result).toMatchObject({ indexed: 1, failed: 0, partial: false });
		expect(fetchMock).not.toHaveBeenCalled();
		expect(inserted[0]).toMatchObject({
			status: 'indexed',
			model: 'local-hash-768',
			embedding: [0.1, 0.2, 0.3],
			title: 'Indexed event',
		});
		expect(String(inserted[0]?.content)).toContain('Indexed event');
	});

	it('records a failed embedding marker without a stale vector', async () => {
		const { inserted, insert } = captureInserts();
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockRejectedValue(new Error('embedding down'));
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([{ id: 'event_fail', story_id: 'story_1', title: 'Event', metadata: {} }]),
			select: () => markerLookup([]),
			insert,
		});

		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'] });

		expect(result).toMatchObject({ indexed: 0, failed: 1 });
		expect(inserted[0]).toMatchObject({ status: 'failed', error: 'embedding down', embedding: null });
	});

	it('retires a legacy truncated index row while reindexing a long record id', async () => {
		const { inserted, insert } = captureInserts();
		const deleteRow = vi.fn().mockResolvedValue(undefined);
		const db = {
			execute: vi.fn().mockResolvedValue([{
				id: `event_world_tick_${'faction_project_'.repeat(16)}alpha`,
				story_id: 'story_1',
				title: 'A long-running faction project advances',
			}]),
			select: vi.fn(() => markerLookup([])),
			delete: vi.fn(() => ({ where: deleteRow })),
			insert,
		};
		mocks.getDb.mockReturnValue(db);
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'local-hash-768', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);

		const result = await indexCanonicalRecords({
			storyId: 'story_1',
			recordTypes: ['events'],
			maxRecords: 1,
		});

		expect(result).toMatchObject({ indexed: 1, failed: 0, partial: false });
		expect(db.delete).toHaveBeenCalledOnce();
		expect(deleteRow).toHaveBeenCalledOnce();
		expect(inserted[0]?.id).toEqual(expect.stringMatching(/_[a-f0-9]{16}$/));
		expect(String(inserted[0]?.id)).toHaveLength(220);
	});

	it('keeps repair artifacts and old memory nodes out of default indexing', () => {
		expect(INDEXABLE_TYPES).toEqual(expect.arrayContaining([
			'transcript',
			'entities',
			'events',
			'chapters',
			'arcs',
			'sagas',
		]));
		expect(INDEXABLE_TYPES).not.toEqual(expect.arrayContaining([
			'facts',
			'sourceRefs',
			'patchProposals',
			'continuityWarnings',
			'memoryNodes',
		]));
	});

	it('keeps short embedding text unchanged', () => {
		const text = 'Record type: chapters\n\nTitle: The Golden Court\n\nAurion enters Yin.';

		expect(canonicalSearchEmbeddingText(text)).toBe(text);
	});

	it('caps oversized embedding text before sending it to the embedding provider', () => {
		const text = `Record type: transcript\n\n${'silk and gold '.repeat(600)}`;
		const capped = canonicalSearchEmbeddingText(text);

		expect(capped.length).toBeLessThanOrEqual(2400);
		expect(capped).toContain('[truncated for search indexing]');
	});

	it('indexes character current state and event memory even when metadata exists', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_mira',
			type: 'character',
			name: 'Mira',
			description: 'A harbor negotiator.',
			status: 'active',
			visibility: 'player_known',
			state: {
				currentAction: 'holding the bridge bargain together',
				emotionalState: 'controlled fear under professional calm',
				goals: ['keep the bridge bargain alive'],
				eventMemory: {
					saw: ['Mira saw Valen hesitate at the bridge.'],
					knows: ['Mira knows the bridge bargain has a hidden witness.'],
				},
			},
			metadata: { entityResolver: { decision: 'update' } },
		});

		expect(text).toContain('Current action: holding the bridge bargain together');
		expect(text).toContain('Emotional state: controlled fear under professional calm');
		expect(text).toContain('Goals: keep the bridge bargain alive');
		expect(text).toContain('Memory saw: Mira saw Valen hesitate at the bridge.');
		expect(text).toContain('Memory knows: Mira knows the bridge bargain has a hidden witness.');
		expect(text).toContain('Metadata: {"entityResolver":{"decision":"update"}}');
	});

	it('promotes metadata character event memory into search text', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_mira',
			type: 'character',
			name: 'Mira',
			state: {},
			metadata: {
				eventMemory: {
					knows: ['Mira knows the ledger names Zhen.'],
				},
			},
		});

		expect(text).toContain('Memory knows: Mira knows the ledger names Zhen.');
	});

	it('promotes metadata character current state into search text', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_mira',
			type: 'character',
			name: 'Mira',
			state: {
				goals: ['protect Aurion'],
			},
			metadata: {
				status: 'wanted by the guard captain',
				currentAction: 'guarding the ledger room',
				emotionalState: 'controlled fear under court composure',
				relationship: { status: 'reluctant ally', level: 62 },
				goals: ['expose the harbor witness'],
				pressures: ['the guard captain is searching for the ledger'],
			},
		});

		expect(text).toContain('Character status: wanted by the guard captain');
		expect(text).toContain('Current action: guarding the ledger room');
		expect(text).toContain('Emotional state: controlled fear under court composure');
		expect(text).toContain('Relationship: reluctant ally, level 62');
		expect(text).toContain('Goals: protect Aurion; expose the harbor witness');
		expect(text).toContain('Pressures: the guard captain is searching for the ledger');
	});

	it('adds entity alias rows to character search text', () => {
		const [row] = attachEntityAliasesForCanonicalSearch([{
			id: 'entity_zhen',
			type: 'character',
			name: 'Vermillion Zhen Lian',
			state: { aliases: ['Empress Zhen'] },
			metadata: {},
		}], [
			{ entity_id: 'entity_zhen', alias: 'Zhen Lian' },
			{ entity_id: 'entity_zhen', alias: 'The Vermillion Empress' },
		]);

		const text = canonicalSearchRecordText('entities', row);

		expect(text).toContain('Aliases: Empress Zhen; Zhen Lian; The Vermillion Empress');
	});

	it('promotes metadata character aliases into search text', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_aurion',
			type: 'character',
			name: 'Aurion Balaerys',
			state: {},
			metadata: { aliases: ['Aegon Targaryen', 'Golden Dragon'] },
		});

		expect(text).toContain('Aliases: Aegon Targaryen; Golden Dragon');
	});

	it('promotes snake_case character faction tags into search text', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_aurion',
			type: 'character',
			name: 'Aurion Balaerys',
			state: { faction_tags: ['Hidden Dragon Claim'] },
			metadata: {},
		});

		expect(text).toContain('Faction tags: Hidden Dragon Claim');
	});

	it('promotes metadata character faction tags into search text', () => {
		const text = canonicalSearchRecordText('entities', {
			id: 'entity_aurion',
			type: 'character',
			name: 'Aurion Balaerys',
			state: {},
			metadata: {
				factionTags: ['House Balaerys'],
				faction_tags: ['Hidden Dragon Claim'],
			},
		});

		expect(text).toContain('Faction tags: House Balaerys; Hidden Dragon Claim');
	});

	it('targets a requested record id during manual reindex jobs', async () => {
		const { inserted, insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			select: () => noMarkers(),
			execute: vi.fn().mockResolvedValue([
				{ id: 'entity_old', story_id: 'story_1', type: 'character', name: 'Old' },
				{ id: 'entity_keep', story_id: 'story_1', type: 'character', name: 'Keep' },
			]),
			insert,
		});

		const result = await indexCanonicalRecords({
			storyId: 'story_1',
			recordTypes: ['entities'],
			recordId: 'entity_keep',
		});

		expect(result).toMatchObject({ indexed: 0, skipped: 1 });
		expect(inserted).toHaveLength(1);
		expect(inserted[0]).toMatchObject({
			storyId: 'story_1',
			recordType: 'entities',
			recordId: 'entity_keep',
			status: 'skipped',
			metadata: { payloadVersion: 2 },
		});
	});

	it('repairs migrated empty text once and finds non-adjacent words without embeddings', async () => {
		const { inserted, insert } = captureInserts();
		const event = { id: 'e1', story_id: 'story_1', title: 'Harbor customs ledger', status: 'committed' };
		const input = { storyId: 'story_1', recordTypes: ['events'] };
		const execute = vi.fn().mockResolvedValue([event]);
		const markers: Record<string, unknown>[] = [];
		mocks.getDb.mockReturnValue({ insert, execute, select: () => noMarkers(markers) });
		await indexCanonicalRecords(input);
		markers.push({ ...inserted.pop(), title: '', content: '', hasContent: false });
		await indexCanonicalRecords(input);
		expect(inserted).toHaveLength(1);
		const row = inserted[0];
		const words = 'harbor ledger';
		expect(String(row.content).toLowerCase()).not.toContain(words);
		const matches = words.split(' ').every(word => String(row.content).toLowerCase().includes(word));
		execute.mockResolvedValueOnce([]).mockResolvedValueOnce(matches ? [{
			...row, story_id: input.storyId, record_type: row.recordType, record_id: row.recordId, score: 0.5,
		}] : []);
		const hits = await searchCanonicalWorld({ storyId: input.storyId, type: 'events', query: words });
		expect(hits.results).toMatchObject([{ recordId: event.id, source: 'keyword' }]);
		markers[0] = { ...row, hasContent: true };
		await expect(indexCanonicalRecords(input)).resolves.toMatchObject({ unchanged: 1 });
		expect(inserted).toHaveLength(1);
		expect(mocks.embedMemoryText).not.toHaveBeenCalled();
	});

	it('leaves an unchanged skipped marker alone when embeddings are off', async () => {
		const { inserted, insert } = captureInserts();
		const rows = [{ id: 'entity_keep', story_id: 'story_1', type: 'character', name: 'Keep' }];
		const db = (markers: unknown[]) => ({
			select: () => noMarkers(markers),
			execute: vi.fn().mockResolvedValue(rows),
			delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
			insert,
		});
		mocks.getDb.mockReturnValue(db([]));
		await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['entities'] });
		expect(inserted).toHaveLength(1);
		const marker = { recordType: 'entities', recordId: 'entity_keep', contentHash: inserted[0].contentHash, status: 'skipped', hasContent: true };
		inserted.length = 0;
		mocks.getDb.mockReturnValue(db([marker]));
		await expect(indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['entities'] })).resolves.toMatchObject({ skipped: 0, unchanged: 1 });
		expect(inserted).toHaveLength(0);
	});

	it('paginates through canonical tables instead of dropping records after the old 2000-row ceiling', async () => {
		let page = 0;
		const { insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			select: () => noMarkers(),
			execute: vi.fn().mockImplementation(async () => {
				const current = page++;
				if (current < 4) return Array.from({ length: 500 }, (_, index) => ({
					id: `event_${current * 500 + index}`,
					title: 'Indexed event',
				}));
				return current === 4 ? [{ id: 'event_2000', title: 'The formerly unreachable event' }] : [];
			}),
			insert,
		});

		const result = await indexCanonicalRecords({ storyId: 'story_1', recordTypes: ['events'] });

		expect(result).toMatchObject({ indexed: 0, skipped: 2001 });
		expect(insert).toHaveBeenCalledTimes(2001);
		expect(page).toBe(5);
	});

	it('clears scoped SQL index markers before recreating canonical records', async () => {
		const deleteWhere = vi.fn().mockResolvedValue(undefined);
		const { inserted, insert } = captureInserts();
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([{ id: 'event_1', title: 'Freshly rebuilt event' }]),
			delete: vi.fn(() => ({ where: deleteWhere })),
			insert,
		});
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);

		const result = await indexCanonicalRecords({
			storyId: 'story_1',
			recordTypes: ['events'],
			recreate: true,
			maxRecords: 1,
		});

		expect(result).toMatchObject({ indexed: 1, failed: 0, partial: false });
		expect(deleteWhere).toHaveBeenCalledOnce();
		expect(insert).toHaveBeenCalledOnce();
		expect(inserted[0]).toMatchObject({ status: 'indexed', embedding: [0.1, 0.2, 0.3] });
	});

	it('retires the stale marker when targeted canon becomes unusable', async () => {
		const deleteWhere = vi.fn().mockResolvedValue(undefined);
		const db = {
			execute: vi.fn().mockResolvedValue([{
				id: 'event_rejected_harbor',
				title: 'Rejected harbor correction',
				status: 'cancelled',
				metadata: { nonCanon: true },
			}]),
			delete: vi.fn(() => ({ where: deleteWhere })),
			insert: vi.fn(),
		};
		mocks.getDb.mockReturnValue(db);
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });

		const result = await indexCanonicalRecords({
			storyId: 'story_1',
			recordTypes: ['events'],
			recordId: 'event_rejected_harbor',
		});

		expect(result).toMatchObject({ indexed: 0, failed: 0, retired: 1, partial: false });
		expect(db.insert).not.toHaveBeenCalled();
		expect(db.delete).toHaveBeenCalledOnce();
		expect(deleteWhere).toHaveBeenCalledOnce();
	});
});

describe('canonical world search', () => {
	it('can search every advertised canonical type without crashing on sagas', async () => {
		const execute = vi.fn().mockResolvedValue([]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'a phrase with no matches',
			includeSemantic: false,
		});

		expect(result.results).toEqual([]);
		expect(execute).toHaveBeenCalledTimes(INDEXABLE_TYPES.length);
	});

	it('keeps broad keyword search diverse across canonical record types', async () => {
		let call = 0;
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockImplementation(async () => {
				call += 1;
				return call === 1
					? Array.from({ length: 6 }, (_, index) => ({ id: `entry_${index}`, content: 'harbor bargain' }))
					: call === 2
						? [{ id: 'entity_mira', name: 'Mira', type: 'character' }]
						: [];
			}),
		});

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor',
			limit: 4,
			includeSemantic: false,
		});

		expect(result.results.map((row) => row.recordType)).toEqual(['transcript', 'entities', 'transcript', 'transcript']);
	});

	it('filters unusable records from keyword search', async () => {
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([
				{ id: 'event_ooc', title: 'OOC harbor correction', status: 'committed', metadata: { nonCanon: true } },
				{ id: 'event_cancelled', title: 'Cancelled harbor reveal', status: 'cancelled', metadata: {} },
				{ id: 'event_live', title: 'Harbor bargain accepted', status: 'committed', metadata: {} },
			]),
		});

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor',
			type: 'events',
			includeSemantic: false,
		});

		expect(result.results.map((row) => row.recordId)).toEqual(['event_live']);
	});

	it('hides secret keyword results unless explicitly included', async () => {
		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([
				{ id: 'event_secret', title: 'Secret harbor plan', status: 'committed', visibility: 'secret', metadata: {} },
				{ id: 'event_public', title: 'Public harbor plan', status: 'committed', visibility: 'player_known', metadata: {} },
			]),
		});

		const hidden = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor',
			type: 'events',
			includeSemantic: false,
		});
		expect(hidden.results.map((row) => row.recordId)).toEqual(['event_public']);

		mocks.getDb.mockReturnValue({
			execute: vi.fn().mockResolvedValue([
				{ id: 'event_secret', title: 'Secret harbor plan', status: 'committed', visibility: 'secret', metadata: {} },
			]),
		});
		const shown = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor',
			type: 'events',
			includeSemantic: false,
			includeSecret: true,
		});
		expect(shown.results.map((row) => row.recordId)).toEqual(['event_secret']);
	});

	it('keeps semantic character search scoped to story and entity kind', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn()
			.mockResolvedValueOnce([]) // keyword page
			.mockResolvedValueOnce([
				{
					id: 'idx_unrelated', story_id: 'story_1', record_type: 'events', record_id: 'event_other',
					title: 'Unrelated event', entity_type: null, visibility: 'player_known', metadata: {}, score: 0.99,
				},
				{
					id: 'idx_mira', story_id: 'story_1', record_type: 'entities', record_id: 'entity_mira',
					title: 'Mira', entity_type: 'character', visibility: 'player_known', metadata: {}, score: 0.91,
				},
				{
					id: 'idx_yin', story_id: 'story_1', record_type: 'entities', record_id: 'entity_yin',
					title: 'Yin', entity_type: 'location', visibility: 'player_known', metadata: {}, score: 0.89,
				},
			])
			.mockResolvedValueOnce([{ id: 'entity_mira', story_id: 'story_1', type: 'character', name: 'Mira' }]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'bridge bargain',
			type: 'characters',
			includeSemantic: true,
		});

		expect(result.results).toEqual([expect.objectContaining({
			source: 'semantic',
			recordType: 'characters',
			recordId: 'entity_mira',
			title: 'Mira',
		})]);
		expect(execute).toHaveBeenCalledTimes(3);
	});

	it('hides private semantic rows before validation', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{
				id: 'idx_secret', story_id: 'story_1', record_type: 'events', record_id: 'event_secret',
				title: 'Secret event', visibility: 'secret', metadata: {}, score: 0.95,
			}]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({ storyId: 'story_1', query: 'secret event', type: 'events' });

		expect(result.results).toEqual([]);
		expect(execute).toHaveBeenCalledTimes(2);
	});

	it('does not return deleted canon left in the PostgreSQL index', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{
				id: 'idx_deleted', story_id: 'story_1', record_type: 'factions', record_id: 'faction_deleted',
				title: 'Deleted Faction', visibility: 'player_known', metadata: {}, score: 0.99,
			}])
			.mockResolvedValueOnce([]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'deleted faction',
			type: 'factions',
		});

		expect(result.results).toEqual([]);
		expect(result.warnings).toContain('Ignored 1 deleted or stale semantic result.');
	});

	it('does not return live-but-unusable canon left in the PostgreSQL index', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					id: 'idx_ooc', story_id: 'story_1', record_type: 'events', record_id: 'event_ooc',
					title: 'OOC event', visibility: 'player_known', metadata: {}, score: 0.99,
				},
				{
					id: 'idx_live', story_id: 'story_1', record_type: 'events', record_id: 'event_live',
					title: 'Live event', visibility: 'player_known', metadata: {}, score: 0.91,
				},
			])
			.mockResolvedValueOnce([{ id: 'event_ooc', status: 'committed', metadata: { actionType: 'ooc' } }])
			.mockResolvedValueOnce([{ id: 'event_live', status: 'committed', metadata: {} }]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor event',
			type: 'events',
		});

		expect(result.results.map((row) => row.recordId)).toEqual(['event_live']);
		expect(result.warnings).toContain('Ignored 1 deleted or stale semantic result.');
	});

	it('falls back to PostgreSQL full-text search when embeddings are off', async () => {
		const execute = vi.fn()
			.mockResolvedValueOnce([]) // keyword page
			.mockResolvedValueOnce([{
				id: 'idx_text', story_id: 'story_1', record_type: 'events', record_id: 'event_text',
				title: 'Harbor ledger', visibility: 'player_known', metadata: {}, score: 0.42,
			}])
			.mockResolvedValueOnce([{ id: 'event_text', story_id: 'story_1', status: 'committed', metadata: {} }]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor ledger',
			type: 'events',
			includeSemantic: true,
		});

		expect(result.results).toEqual([expect.objectContaining({
			source: 'keyword',
			recordType: 'events',
			recordId: 'event_text',
			title: 'Harbor ledger',
		})]);
		expect(result.warnings).toEqual([]);
		expect(execute).toHaveBeenCalledTimes(3);
	});

	it('falls back to full-text search and warns when the vector index is unavailable', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn()
			.mockResolvedValueOnce([]) // keyword page
			.mockRejectedValueOnce(new Error('vector index unavailable'))
			.mockResolvedValueOnce([{
				id: 'idx_text', story_id: 'story_1', record_type: 'events', record_id: 'event_text',
				title: 'Harbor ledger', visibility: 'player_known', metadata: {}, score: 0.42,
			}])
			.mockResolvedValueOnce([{ id: 'event_text', story_id: 'story_1', status: 'committed', metadata: {} }]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchCanonicalWorld({
			storyId: 'story_1',
			query: 'harbor ledger',
			type: 'events',
		});

		expect(result.results.map((row) => row.recordId)).toEqual(['event_text']);
		expect(result.warnings).toEqual([expect.stringContaining('Semantic search unavailable')]);
	});

	it('returns nothing with a warning when both vector and full-text fallback fail', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockRejectedValue(new Error('embedding provider down'));
		mocks.getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([]) });

		const result = await searchCanonicalWorld({ storyId: 'story_1', query: 'missing index' });

		expect(result.results).toEqual([]);
		expect(result.warnings).toEqual([expect.stringContaining('Semantic search unavailable')]);
	});
});

describe('relevant character search', () => {
	it('uses the PostgreSQL vector index and respects the score floor', async () => {
		mocks.memoryEmbeddingConfig.mockReturnValue({ model: 'test-embed', dimensions: 3 });
		mocks.embedMemoryText.mockResolvedValue([0.1, 0.2, 0.3]);
		const execute = vi.fn().mockResolvedValue([
			{
				id: 'idx_mira', story_id: 'story_1', record_type: 'entities', record_id: 'entity_mira',
				title: 'Mira', entity_type: 'character', visibility: 'player_known', metadata: {}, score: 0.51,
			},
			{
				id: 'idx_low', story_id: 'story_1', record_type: 'entities', record_id: 'entity_low',
				title: 'Low', entity_type: 'character', visibility: 'player_known', metadata: {}, score: 0.1,
			},
			{
				id: 'idx_secret', story_id: 'story_1', record_type: 'entities', record_id: 'entity_secret',
				title: 'Secret', entity_type: 'character', visibility: 'secret', metadata: {}, score: 0.99,
			},
		]);
		mocks.getDb.mockReturnValue({ execute });

		const result = await searchRelevantCharacters({ storyId: 'story_1', query: 'old maester' });

		expect(result).toEqual([{ id: 'entity_mira', name: 'Mira', score: 0.51 }]);
	});

	it('returns nothing when embeddings are not configured', async () => {
		const execute = vi.fn();
		mocks.getDb.mockReturnValue({ execute });
		await expect(searchRelevantCharacters({ storyId: 'story_1', query: 'old maester' })).resolves.toEqual([]);
		expect(execute).not.toHaveBeenCalled();
	});
});
