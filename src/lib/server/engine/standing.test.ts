import { describe, expect, it } from 'vitest';
import { fold, history, type Acts } from './standing';

function act(ordinal: number, kind: Acts[number]['kind'], changes: Partial<Acts[number]> = {}): Acts[number] {
	const occurrence = crypto.randomUUID();
	return {
		op: 'establish',
		entryId: 'reply',
		parentId: 'move',
		branchId: 'main',
		ordinal,
		agentId: 'actor',
		targetId: 'witness',
		placeId: 'hall',
		kind,
		severity: 4,
		rolesEligibleAtEvent: true,
		sourceDigest: '0'.repeat(64),
		occurrence,
		position: 4,
		revoked: false,
		withdrawn: false,
		access: {
			op: 'observe',
			occurrence,
			observerId: 'witness',
			eligibleAtEvent: true,
			directAtEvent: true,
			identityKnownAtEvent: true,
		},
		...changes,
	};
}
describe('operator-attested directed standing', () => {
	it('does not promote a fact, hearsay, a revoked access grant or retired narration', () => {
		expect(
			fold([
				act(1, 'help', { access: null }),
				act(2, 'betrayal', { revoked: true }),
				act(3, 'threat', { withdrawn: true }),
			])
		).toEqual([]);
		const heard = act(0, 'help');
		expect(fold([{ ...heard, access: act(1, 'help').access }])).toEqual([]);
		expect(fold([{ ...heard, targetId: 'unrelated' }])).toEqual([]);
		expect(history.safeParse([{ ...heard, access: { ...heard.access, directAtEvent: false } }]).success).toBe(false);
		for (const id of ['reply', 'move']) expect(fold([heard], new Set([id]))).toEqual([]);
	});
	it('keeps obligations separate by direction, even after numerical recovery', () => {
		const first = act(1, 'betrayal');
		const pair = fold([
			act(2, 'support'),
			first,
			act(3, 'help'),
			act(4, 'forgive', { agentId: 'other', settles: first.occurrence }),
		]);
		expect(pair).toHaveLength(1);
		expect(pair[0]).toMatchObject({ owner: 'witness', subject: 'actor', axes: { trust: 0, obligation: 16 } });
		expect(pair[0].open.map((c) => c.type)).toEqual(['grievance', 'favor']);
	});
	it('refolds surviving claims after saturation rather than undoing a clamped delta', () => {
		const favors = Array.from({ length: 8 }, (_, i) => act(i, 'help'));
		const release = act(9, 'release', { settles: favors[0].occurrence });
		expect(fold([release, ...favors])[0].axes.obligation).toBe(100);
		expect(fold([release, ...favors.slice(0, 7)])[0].axes.obligation).toBe(96);
		expect(fold([...favors.slice(0, 7), { ...release, withdrawn: true }])[0].axes.obligation).toBe(100);
	});
});
