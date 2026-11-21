import { describe, expect, it } from 'vitest';
import { mergeProjectedById } from './projectedMerge';

const rec = (id: string, name: string) => ({ id, name });

describe('mergeProjectedById', () => {
	it('replaces matching records in place and appends new ones in arrival order', () => {
		const current = [rec('a', 'A1'), rec('b', 'B1'), rec('c', 'C1')];
		expect(mergeProjectedById(current, [rec('d', 'D'), rec('b', 'B2'), rec('e', 'E')]))
			.toEqual([rec('a', 'A1'), rec('b', 'B2'), rec('c', 'C1'), rec('d', 'D'), rec('e', 'E')]);
	});

	it('matches what upserting one record at a time produced, duplicates included', () => {
		const current = [rec('a', 'A1'), rec('b', 'B1')];
		const incoming = [rec('x', 'X1'), rec('a', 'A2'), rec('x', 'X2')];
		let oneAtATime: Array<{ id: string; name: string }> = current;
		for (const record of incoming) {
			oneAtATime = oneAtATime.some((existing) => existing.id === record.id)
				? oneAtATime.map((existing) => existing.id === record.id ? record : existing)
				: [...oneAtATime, record];
		}
		expect(mergeProjectedById(current, incoming)).toEqual(oneAtATime);
	});

	it('returns the same list when nothing came in and never changes its input', () => {
		const current = [rec('a', 'A1')];
		expect(mergeProjectedById(current, [])).toBe(current);
		mergeProjectedById(current, [rec('a', 'A2')]);
		expect(current).toEqual([rec('a', 'A1')]);
	});
});
