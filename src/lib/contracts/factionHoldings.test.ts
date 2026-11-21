import { describe, expect, it } from 'vitest';
import { formatFactionHoldings, holdingStrengthScore, isLegacyScoreRow, parseQuantity, readFactionHoldings, summarizeFactionHoldings, type FactionResourceLike } from './factionHoldings';

const row = (patch: Partial<FactionResourceLike>): FactionResourceLike => ({ id: patch.kind ?? 'row', kind: 'asset', name: 'Row', amount: null, status: 'available', metadata: {}, ...patch });

describe('faction holdings', () => {
	it('reads what an author types for a count', () => {
		expect(parseQuantity('20000')).toBe(20000);
		expect(parseQuantity('20,000')).toBe(20000);
		expect(parseQuantity('20 000')).toBe(20000);
		expect(parseQuantity('20k')).toBe(20000);
		expect(parseQuantity('2.5m')).toBe(2_500_000);
		expect(parseQuantity('2.5 million')).toBe(2_500_000);
		expect(parseQuantity('')).toBeNull();
		expect(parseQuantity('lots')).toBeNaN();
	});

	it('separates counted holdings, named assets and the old 0-100 scores', () => {
		const holdings = readFactionHoldings([
			row({ id: 's', kind: 'soldiers', name: 'Soldiers', amount: 20000, metadata: { holding: true, note: '8,000 Unsullied' } }),
			row({ id: 'g', kind: 'gold', name: 'Gold', amount: 2_500_000, metadata: { holding: true, unit: 'gold dragons' } }),
			row({ id: 'i', kind: 'influence', name: 'Influence', amount: 3, metadata: { holding: true } }),
			row({ id: 'm', kind: 'military', name: 'Military capacity', amount: 60, metadata: { scale: '0-100 abstract score' } }),
			row({ id: 'k', kind: 'military', name: 'The knights of the Vale', amount: null }),
			row({ id: 'x', kind: 'ships', name: 'Ships', amount: 90, status: 'retired', metadata: { holding: true } }),
		]);
		expect(holdings.soldiers).toEqual({ id: 's', amount: 20000, note: '8,000 Unsullied' });
		expect(holdings.ships).toBeNull();
		expect(holdings.gold).toMatchObject({ amount: 2_500_000, unit: 'gold dragons' });
		expect(holdings.influence).toMatchObject({ tier: 3 });
		expect(holdings.legacyScores).toEqual({ military: 60 });
		expect(holdings.assets.map(asset => asset.name)).toEqual(['The knights of the Vale']);
		expect(formatFactionHoldings(holdings)).toBe('20,000 soldiers (8,000 Unsullied); 2.5 million gold dragons; influence realm; assets: The knights of the Vale');
		expect(summarizeFactionHoldings(holdings)).toBe('20,000 soldiers · 2.5 million gold dragons · Realm influence');
		expect(holdingStrengthScore(holdings)).toBeGreaterThan(40);
	});

	it('treats only seeded capacity scores as legacy, never a counted row', () => {
		expect(isLegacyScoreRow(row({ kind: 'wealth', name: 'wealth', amount: 50 }))).toBe(true);
		expect(isLegacyScoreRow(row({ kind: 'influence', name: 'Influence', amount: 3, metadata: { holding: true } }))).toBe(false);
		expect(isLegacyScoreRow(row({ kind: 'wealth', name: 'Private treasury', amount: 22 }))).toBe(false);
	});
});
