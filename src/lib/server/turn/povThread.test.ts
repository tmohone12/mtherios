import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { OPEN_POV_CHARACTER } from '$lib/services/ai/context/parallelPov';
import { loadPersistedPovThread, selectPovThread } from './povThread';
import { resolvePovScene } from './sceneProjection';
import type { TurnContext } from './context';

const dbRows = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, conditions: [] as unknown[] }));

vi.mock('$lib/server/db/client', () => ({
	getDb: () => ({
		select: () => ({
			from: () => ({
				where: (condition: unknown) => {
					dbRows.conditions.push(condition);
					return Object.assign(Promise.resolve(dbRows.rows), {
					orderBy: () => ({ limit: (limit: number) => Promise.resolve(dbRows.rows.slice(0, limit)) }),
						limit: (_limit: number) => Promise.resolve(dbRows.rows),
					});
				},
			}),
		}),
	}),
}));

type Entry = TurnContext['recentEntries'][number];
let sequence = 0;
function entry(overrides: Partial<Entry> & { content: string; position: number; type?: string; metadata?: Record<string, unknown> }): Entry {
	sequence++;
	const { type = 'narration', ...rest } = overrides;
	return {
		id: `e${sequence}`,
		storyId: 'story_1',
		type,
		parentId: null,
		branchId: null,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
		serverVersion: 1,
		...rest,
	} as unknown as Entry;
}

function povEntry(position: number, character: string | null, content: string, extra: Record<string, unknown> = {}) {
	const request = character == null
		? { character: OPEN_POV_CHARACTER, direction: 'continue the latest parallel POV' }
		: { character, direction: null };
	return entry({ position, content, metadata: { narrativeMode: 'parallel_pov', parallelPov: request, ...extra } });
}

describe('selectPovThread', () => {
	it('never grants the previous named actor to an unrelated historical continuation', () => {
		const ctx = { story: {id:'test'}, entities:[{id:'a',type:'character',status:'active',name:'Rina Vale'}],
			scenePov:{character:OPEN_POV_CHARACTER,direction:'continue the latest parallel POV'},
			recentEntries:[povEntry(10,'Rina','### Parallel POV — Rina Vale\nA'),povEntry(12,null,'### Parallel POV — Orin\nB')]
		} as unknown as TurnContext;
		expect(resolvePovScene(ctx).actor).toBeUndefined();
	});
	it('does not merge two distinct headings through a shared short name', () => {
		const a = povEntry(10, 'Rina', '### Parallel POV — Rina Vale\nA');
		const b = povEntry(20, 'Rina', '### Parallel POV — Rina West\nB');
		expect(selectPovThread([a,b], {character:'Rina Vale', direction:null})).toEqual([a]);
		expect(selectPovThread([a,b], {character:'Rina', direction:null})).toEqual([]);
		expect(selectPovThread([a,b], {character:OPEN_POV_CHARACTER, direction:'continue the latest parallel POV'})).toEqual([b]);
	});
	it('returns chronological matching narrations only, bounded to the last three, with no unrelated scenes', () => {
		const older = povEntry(10, 'Rina', '[Harbor]\n### Parallel POV — Rina Vale\nRINA_ONE');
		const unrelated = povEntry(20, 'Orin', '### Parallel POV — Orin\nORIN_ONLY');
		const second = povEntry(30, 'Rina', '### Parallel POV — Rina Vale\nRINA_TWO');
		const third = povEntry(40, 'Rina Vale', '### Parallel POV — Rina Vale\nRINA_THREE');
		const fourth = povEntry(50, 'Rina', '### Parallel POV — Rina Vale\nRINA_FOUR');
		const primary = entry({ position: 60, content: 'PRIMARY_ONLY', metadata: {} });
		const result = selectPovThread([fourth, unrelated, older, third, primary, second], { character: 'Rina', direction: null });
		expect(result.map(row => row.content)).toEqual([second.content, third.content, fourth.content]);
		expect(result.every(row => row.type === 'narration')).toBe(true);
		expect(result.map(row => row.content).join('\n')).not.toMatch(/ORIN_ONLY|PRIMARY_ONLY|RINA_ONE/);
	});

	it('matches short and full unregistered names through saved metadata or the rendered heading', () => {
		const shortMetadata = povEntry(10, 'Rina', '[Harbor]\n### Parallel POV — Rina Vale\nSHORT_SAVED');
		const fullMetadata = povEntry(20, 'Rina Vale', '[Harbor]\n### Parallel POV — Rina Vale\nFULL_SAVED');
		expect(selectPovThread([shortMetadata, fullMetadata], { character: 'Rina', direction: null }).map(row => row.content))
			.toEqual([shortMetadata.content, fullMetadata.content]);
		expect(selectPovThread([shortMetadata, fullMetadata], { character: 'Rina Vale', direction: null }).map(row => row.content))
			.toEqual([shortMetadata.content, fullMetadata.content]);
	});

	it('resolves repeated Continue through its inherited specific thread instead of unrelated cutaways', () => {
		const first = povEntry(10, 'Mhea', '### Parallel POV — Mhea\nFIRST_BEAT');
		const other = povEntry(20, 'Aruaria', '### Parallel POV — Aruaria\nOTHER_BEAT');
		const continued = povEntry(30, null, '### Parallel POV — Mhea\nNEXT_BEAT');
		const result = selectPovThread([first, other, continued], {
			character: OPEN_POV_CHARACTER, direction: 'continue the latest parallel POV',
		});
		expect(result.map(row => row.content)).toEqual([first.content, continued.content]);
	});

	it('does not return any scene for an open non-continue request', () => {
		const prior = povEntry(10, 'Rina', '### Parallel POV — Rina Vale\nHARBOR_BELL');
		expect(selectPovThread([prior], { character: OPEN_POV_CHARACTER, direction: 'show the coast' })).toEqual([]);
	});

	it('skips retracted, private, superseded, future and foreign-branch entries', () => {
		const valid = povEntry(10, 'Rina', '### Parallel POV — Rina Vale\nVALID');
		const retracted = povEntry(20, 'Rina', '### Parallel POV — Rina Vale\nRETRACTED', { retracted: true });
		const privateRow = povEntry(30, 'Rina', '### Parallel POV — Rina Vale\nPRIVATE', { private: true });
		const superseded = povEntry(40, 'Rina', '### Parallel POV — Rina Vale\nSUPERSEDED', { superseded: true });
		const future = povEntry(50, 'Rina', '### Parallel POV — Rina Vale\nFUTURE', { fromPosition: 500 });
		const foreign = { ...povEntry(60, 'Rina', '### Parallel POV — Rina Vale\nFOREIGN'), branchId: 'other' };
		const result = selectPovThread([valid, retracted, privateRow, superseded, future, foreign], { character: 'Rina', direction: null });
		expect(result.map(row => row.content)).toEqual([valid.content]);
	});
});

describe('loadPersistedPovThread', () => {
	it('finds the latest eligible pair beyond the tail, skipping retracted and invalid rows', async () => {
		const validParent = entry({ type: 'user_action', position: 40, content: '/pov Rina', metadata: { parallelPov: { character: 'Rina', direction: null }, narrativeMode: 'parallel_pov' } });
		const valid = entry({ position: 41, parentId: validParent.id, content: '### Parallel POV — Rina Vale\nOLD_HARBOR', metadata: { parallelPov: { character: 'Rina', direction: null }, narrativeMode: 'parallel_pov' } });
		const retractedParent = entry({ type: 'user_action', position: 60, content: '/pov Rina', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' } });
		const retracted = entry({ position: 61, parentId: retractedParent.id, content: '### Parallel POV — Rina Vale\nRETRACTED_HARBOR', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov', retracted: true } });
		const foreignNarration = entry({ position: 81, parentId: foreignParent().id, content: '### Parallel POV — Rina Vale\nFOREIGN_HARBOR', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' }, branchId: 'other' });
		const foreignParentRow = foreignParent();
		dbRows.rows = [validParent, valid, retractedParent, retracted, foreignParentRow, foreignNarration].map(row => ({ ...row, branchId: row.branchId ?? null }));
		const loaded = await loadPersistedPovThread({
			storyId: 'story_1', pov: { character: 'Rina', direction: null }, knownEntries: [], retired: new Set(),
			beforePosition: 100, position: 100, turn: 5,
		});
		expect(loaded.narrations.map(row => row.id)).toEqual([valid.id]);
		expect(loaded.rows.map(row => row.id)).toEqual(expect.arrayContaining([validParent.id, valid.id]));
		expect(loaded.rows.map(row => row.content).join('\n')).not.toMatch(/RETRACTED_HARBOR|FOREIGN_HARBOR/);
	});

	it('accepts null and main branch ids in both narration and parent SQL filters while rejecting other branches', async () => {
		const parent = entry({ type: 'user_action', position: 20, content: '/pov Rina', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' }, branchId: 'main' });
		const narration = entry({ position: 21, parentId: parent.id, content: '### Parallel POV — Rina\nMAIN_HARBOR', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' }, branchId: 'main' });
		dbRows.conditions = [];
		dbRows.rows = [parent, narration];
		await loadPersistedPovThread({
			storyId: 'story_1', pov: { character: 'Rina', direction: null }, knownEntries: [], retired: new Set(),
			beforePosition: 100, position: 100, turn: 5,
		});
		const dialect = new PgDialect();
		const compiled = dbRows.conditions.map(condition => dialect.sqlToQuery(condition as never));
		const narrationQuery = compiled[0];
		expect(narrationQuery.sql).toMatch(/"story_entries"\."branch_id" is null or "story_entries"\."branch_id" = 'main'/i);
		expect(narrationQuery.sql).toMatch(/parent\.branch_id is null or parent\.branch_id = 'main'/i);
	});

	it('resolves Continue with no recent specific narration and loads only that viewpoint pair', async () => {
		const rinaParent = entry({ type: 'user_action', position: 20, content: '/pov Rina', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' } });
		const rina = entry({ position: 21, parentId: rinaParent.id, content: '### Parallel POV — Rina Vale\nRINA_HARBOR', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' } });
		const orinParent = entry({ type: 'user_action', position: 30, content: '/pov Orin', metadata: { parallelPov: { character: 'Orin' }, narrativeMode: 'parallel_pov' } });
		const orin = entry({ position: 31, parentId: orinParent.id, content: '### Parallel POV — Orin\nORIN_PRIVATE', metadata: { parallelPov: { character: 'Orin' }, narrativeMode: 'parallel_pov' } });
		dbRows.rows = [rinaParent, rina, orinParent, orin].map(row => ({ ...row, branchId: null }));
		const loaded = await loadPersistedPovThread({
			storyId: 'story_1', pov: { character: OPEN_POV_CHARACTER, direction: 'continue the latest parallel POV' },
			knownEntries: [], retired: new Set(), beforePosition: 100, position: 100, turn: 5,
		});
		expect(loaded.narrations.map(row => row.id)).toEqual([orin.id]);
		expect(loaded.rows.map(row => row.content).join('\n')).toContain('ORIN_PRIVATE');
		expect(loaded.rows.map(row => row.content).join('\n')).not.toContain('RINA_HARBOR');
	});
});

function foreignParent() {
	return entry({ type: 'user_action', position: 80, content: '/pov Rina', metadata: { parallelPov: { character: 'Rina' }, narrativeMode: 'parallel_pov' } });
}
