import { describe, expect, it } from 'vitest';
import type { FactionHoldings } from '$lib/contracts/factionHoldings';
import {
	legacyScoreTiles, looksLikeRecordId, monogram, pressureLabel, progressPercent, relationLabel, resolvePeople, signedStanding,
	standingPosition, standingTone, statusLabel, statusTone, strengthTiles,
} from './factionDisplay';

const holdings = (overrides: Partial<FactionHoldings> = {}): FactionHoldings => ({ soldiers: null, ships: null, gold: null, influence: null, assets: [], legacyScores: {}, ...overrides });

describe('faction display helpers', () => {
	it('labels and tones a status', () => {
		expect(statusLabel('allied')).toBe('Allied');
		expect(statusLabel('unknown')).toBe('Unknown');
		expect(statusLabel(undefined)).toBe('');
		expect(statusLabel('  ')).toBe('');
		expect(statusTone('allied')).toBe('success');
		expect(statusTone('hostile')).toBe('danger');
		expect(statusTone('neutral')).toBe('neutral');
		expect(statusTone(undefined)).toBe('neutral');
	});

	it('maps standing onto a centred track', () => {
		expect(standingPosition(-100)).toBe(0);
		expect(standingPosition(0)).toBe(50);
		expect(standingPosition(100)).toBe(100);
		expect(standingPosition(40)).toBe(70);
		expect(standingPosition(250)).toBe(100);
		expect(standingPosition(-250)).toBe(0);
		expect(standingPosition(Number.NaN)).toBe(50);
		expect(standingPosition(undefined)).toBe(50);
	});

	it('tones, signs and names a standing', () => {
		expect(standingTone(30)).toBe('success');
		expect(standingTone(29)).toBe('neutral');
		expect(standingTone(-30)).toBe('danger');
		expect(standingTone(null)).toBe('neutral');
		expect(signedStanding(40)).toBe('+40');
		expect(signedStanding(0)).toBe('0');
		expect(signedStanding(-25)).toBe('−25');
		expect(signedStanding(Number.NaN)).toBe('0');
		expect(relationLabel(45)).toBe('Allied');
		expect(relationLabel(-30)).toBe('Rival');
		expect(relationLabel(10)).toBe('Neutral');
	});

	it('builds a monogram, skipping House, The and of', () => {
		expect(monogram('House Stark')).toBe('S');
		expect(monogram('The Golden Company')).toBe('GC');
		expect(monogram('Order of the Dawn')).toBe('OD');
		expect(monogram('harbor watch')).toBe('HW');
		expect(monogram('Iron Bank of Braavos')).toBe('IB');
		expect(monogram('The House')).toBe('TH');
		expect(monogram('')).toBe('?');
		expect(monogram(undefined)).toBe('?');
	});

	it('lists strength tiles only for recorded holdings', () => {
		expect(strengthTiles(undefined)).toEqual([]);
		expect(strengthTiles(holdings())).toEqual([]);
		// Named assets alone are not counted strength.
		expect(strengthTiles(holdings({ assets: [{ id: 'a', name: 'Drogon', amount: 1, note: '' }] }))).toEqual([]);
		const tiles = strengthTiles(holdings({
			soldiers: { id: 's', amount: 20000, note: '8,000 Unsullied' },
			ships: { id: 'sh', amount: null, note: '' },
			gold: { id: 'g', amount: 2_500_000, note: '', unit: 'gold dragons' },
			influence: { id: 'i', tier: 3, note: '' },
		}));
		expect(tiles.map(tile => [tile.key, tile.label, tile.value, tile.unit])).toEqual([
			['soldiers', 'Soldiers', '20,000', ''],
			['ships', 'Ships', 'Unknown', ''],
			['gold', 'Gold', '2.5 million', 'gold dragons'],
			['influence', 'Influence', 'Realm', ''],
		]);
		expect(tiles[0].note).toBe('8,000 Unsullied');
		expect(strengthTiles(holdings({ gold: { id: 'g', amount: 140, note: '', unit: 'gold' } }))[0].unit).toBe('');
		// A zero count and no influence say nothing, so they get no tile.
		expect(strengthTiles(holdings({ soldiers: { id: 's', amount: 0, note: '' }, ships: { id: 'sh', amount: 12, note: '' }, influence: { id: 'i', tier: 0, note: '' } })).map(tile => tile.key)).toEqual(['ships']);
	});

	it('shows older scores only without counted holdings', () => {
		const resources = { military: 60, wealth: 40, influence: 50, information: 30, morale: 70 };
		expect(legacyScoreTiles(undefined, resources).map(tile => `${tile.label} ${tile.value}`)).toEqual(['Military 60', 'Wealth 40', 'Influence 50', 'Espionage 30', 'Morale 70']);
		// A server faction shows the scores it really has, not the projection's filled-in defaults.
		expect(legacyScoreTiles(holdings(), resources)).toEqual([]);
		expect(legacyScoreTiles(holdings({ legacyScores: { military: 55.4 } }), resources)).toEqual([{ key: 'military', label: 'Military', value: '55' }]);
		expect(legacyScoreTiles(holdings({ soldiers: { id: 's', amount: 5, note: '' }, legacyScores: { military: 55 } }), resources)).toEqual([]);
		expect(legacyScoreTiles(undefined, undefined)).toEqual([]);
	});

	it('words pressure and clamps progress', () => {
		expect(pressureLabel(80)).toBe('Under heavy pressure');
		expect(pressureLabel(50)).toBe('Under pressure');
		expect(pressureLabel(20)).toBe('Stirring');
		expect(pressureLabel(0)).toBe('Quiet');
		expect(progressPercent(40)).toBe(40);
		expect(progressPercent(140)).toBe(100);
		expect(progressPercent(0.65, 'fraction')).toBe(65);
		expect(progressPercent(undefined)).toBeNull();
		expect(progressPercent(Number.NaN)).toBeNull();
	});

	it('tells record ids from names', () => {
		expect(looksLikeRecordId('loc_3f9a2c')).toBe(true);
		expect(looksLikeRecordId('0b6f1c2e-7a1d-4a6e-9a55-1f2e3d4c5b6a')).toBe(true);
		expect(looksLikeRecordId('Volantis')).toBe(false);
		expect(looksLikeRecordId('Slaver\'s Bay')).toBe(false);
	});

	it('resolves members to the characters it was given', () => {
		const characters = [{ id: 'c1', name: 'Mira', portrait: '/mira.png' }, { id: 'c2', name: 'Jon' }];
		expect(resolvePeople(['c1', 'hidden', 'c1', 'c2'], characters)).toEqual([
			{ id: 'c1', name: 'Mira', portrait: '/mira.png' },
			{ id: 'c2', name: 'Jon', portrait: null },
		]);
		// A fallback name keeps an unmatched id, and finds a character by that name.
		expect(resolvePeople(['e9', 'entry_jon'], characters, id => id === 'e9' ? 'Old Nan' : 'Jon')).toEqual([
			{ id: 'e9', name: 'Old Nan', portrait: null },
			{ id: 'c2', name: 'Jon', portrait: null },
		]);
		expect(resolvePeople(undefined, characters)).toEqual([]);
	});
});
