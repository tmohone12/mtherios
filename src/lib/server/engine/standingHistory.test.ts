import { expect, it } from 'vitest';
import { resolveRevisions, type Revision } from './standingHistory';

function event(id: string, order: number, targets: string[], dependencies: string[] = []): Revision {
	return { id, kind: 'event', order, targets, dependencies };
}

it('resolves reversals by turn, not input order or the original event occurrence time', () => {
	const a = event('a', 1, ['favor']);
	const b = event('b', 2, ['a']);
	const c = event('c', 3, ['b']);
	for (const rows of [[a, b, c], [c, a, b], [b, c, a]]) {
		expect(resolveRevisions(rows).has('favor')).toBe(true);
		expect(resolveRevisions(rows.filter(row => row !== c)).has('favor')).toBe(false);
	}
	expect(resolveRevisions([a, event('old', 0, ['a'])]).has('favor')).toBe(true);
});

it('keeps every peer veto, even on overlapping evidence or a same-turn counterclaim', () => {
	const a = event('a', 1, ['x'], ['x']);
	const b = event('b', 1, ['x', 'y'], ['x', 'y']);
	const c = event('c', 1, ['y', 'z', 'a'], ['y', 'z']);
	for (const rows of [[a,b,c], [a,c,b], [b,a,c], [b,c,a], [c,a,b], [c,b,a]]) {
		const retired = resolveRevisions(rows);
		for (const id of ['x', 'y', 'z']) expect(retired.has(id)).toBe(true);
		expect(retired.has('sibling')).toBe(false);
	}
});

it('follows mixed links without treating transcript positions as event turns', () => {
	const old = event('old', 1, ['favor'], ['patch']);
	const transcript = { ...event('n', 800, ['old'], ['parent']), kind: 'entry' as const };
	const later = { ...event('later', 820, ['n']), kind: 'entry' as const };
	expect(resolveRevisions([old, transcript]).has('favor')).toBe(false);
	expect(resolveRevisions([old, transcript, later]).has('favor')).toBe(true);
	expect(resolveRevisions([old, transcript, event('undo', 2, ['parent'])]).has('favor')).toBe(true);
	expect(resolveRevisions([old, event('undo', 2, ['patch'])]).has('favor')).toBe(false);
});
