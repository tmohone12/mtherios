import { afterEach, describe, expect, it, vi } from 'vitest';
import { stories, storyEntries } from '$lib/server/db/schema';
import { loadTurnContext } from './context';

const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, tail: [] as Array<Record<string, unknown>> }));

vi.mock('$lib/server/db/client', () => ({
	getDb: () => ({
		select: (columns?: Record<string, unknown>) => ({
			from: (table: unknown) => {
				if (table === stories) {
					return {
						where: () => ({
							limit: () => Promise.resolve([{
								id: 'story_pov_cursor', title: 'Cursor', currentTurn: 20, currentLocationId: 'harbor',
								serverVersion: 10, metadata: {}, settings: {},
							}]),
						}),
					};
				}
				if (table === storyEntries && columns && 'createdAt' in columns) {
					return {
						where: () => ({
							orderBy: () => ({
								limit: (limit: number) => Promise.resolve(state.tail.slice(0, limit)),
								then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(state.tail).then(resolve),
							}),
							then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(state.tail).then(resolve),
						}),
					};
				}
				if (table === storyEntries) {
					return {
						where: () => Object.assign(Promise.resolve(state.rows), {
							orderBy: () => ({
								limit: (limit: number) => Promise.resolve(state.rows.slice(0, limit)),
							}),
							limit: () => Promise.resolve(state.rows),
						}),
					};
				}
				return {
					where: () => Object.assign(Promise.resolve([]), {
						orderBy: () => ({ limit: () => Promise.resolve([]), then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve) }),
						limit: () => Promise.resolve([]),
						then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
					}),
				};
			},
		}),
	}),
}));

afterEach(() => {
	vi.unstubAllEnvs();
});

function row(id: string, type: string, position: number, content: string, metadata: Record<string, unknown> = {}, parentId: string | null = null) {
	return {
		id, storyId: 'story_pov_cursor', type, position, content, parentId, branchId: null,
		metadata, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', serverVersion: 1,
	};
}

describe('loadTurnContext persisted viewpoint cursor', () => {
	it('loads a named return beyond the tail into recentEntries and raw parent+narration sceneSourceRows', async () => {
		vi.stubEnv('MYTHENGINE_SCENE_EVIDENCE', '1');
		const oldParent = row('old_parent', 'user_action', 10, '/pov Rina: approach the harbor',
			{ parallelPov: { character: 'Rina', direction: 'approach the harbor' }, narrativeMode: 'parallel_pov' });
		const oldNarration = row('old_rina', 'narration', 11, '[Harbor]\n### Parallel POV — Rina Vale\nOLD_HARBOR',
			{ parallelPov: { character: 'Rina', direction: 'approach the harbor' }, narrativeMode: 'parallel_pov' }, oldParent.id);
		const otherParent = row('other_parent', 'user_action', 20, '/pov Orin', { parallelPov: { character: 'Orin' }, narrativeMode: 'parallel_pov' });
		const otherNarration = row('other_orin', 'narration', 21, '### Parallel POV — Orin\nUNRELATED_ORIN',
			{ parallelPov: { character: 'Orin' }, narrativeMode: 'parallel_pov' }, otherParent.id);
		const tail = Array.from({ length: 200 }, (_, index) => {
			const position = 1001 + index;
			return position % 2
				? row(`tail_n_${position}`, 'narration', position, `Primary beat ${position}.`)
				: row(`tail_p_${position}`, 'user_action', position, `I wait ${position}.`);
		}).reverse();
		state.rows = [oldParent, oldNarration, otherParent, otherNarration, ...tail];
		state.tail = tail;
		const ctx = await loadTurnContext('story_pov_cursor', [], [], '/pov Rina Vale: open the gates', true);
		expect(ctx.recentEntries.some(entry => entry.id === oldNarration.id)).toBe(true);
		expect(ctx.recentEntries.some(entry => entry.id === otherNarration.id)).toBe(false);
		expect(ctx.recentEntries.some(entry => entry.content.includes('UNRELATED_ORIN'))).toBe(false);
		expect(ctx.sceneSourceRows?.some(entry => entry.id === oldParent.id && entry.content.startsWith('/pov'))).toBe(true);
		expect(ctx.sceneSourceRows?.some(entry => entry.id === oldNarration.id)).toBe(true);
		expect(ctx.sceneSourceRows?.some(entry => entry.id === otherNarration.id)).toBe(false);
	});

	it('loads the latest specific thread for Continue beyond the tail without primary source leakage', async () => {
		vi.stubEnv('MYTHENGINE_SCENE_EVIDENCE', '1');
		const oldParent = row('old_parent_continue', 'user_action', 10, '/pov Mhea: watch the hall',
			{ parallelPov: { character: 'Mhea', direction: 'watch the hall' }, narrativeMode: 'parallel_pov' });
		const oldNarration = row('old_mhea', 'narration', 11, '[Hall]\n### Parallel POV — Mhea\nOLD_MHEA',
			{ parallelPov: { character: 'Mhea', direction: 'watch the hall' }, narrativeMode: 'parallel_pov' }, oldParent.id);
		const tail = Array.from({ length: 200 }, (_, index) => {
			const position = 2001 + index;
			return position % 2
				? row(`tail_n_${position}`, 'narration', position, `Primary beat ${position}.`)
				: row(`tail_p_${position}`, 'user_action', position, `I wait ${position}.`);
		}).reverse();
		state.rows = [oldParent, oldNarration, ...tail];
		state.tail = tail;
		const ctx = await loadTurnContext('story_pov_cursor', [], [], '/pov Continue', true);
		expect(ctx.recentEntries.some(entry => entry.id === oldNarration.id)).toBe(true);
		expect(ctx.sceneSourceRows?.some(entry => entry.id === oldParent.id)).toBe(true);
	});
});
