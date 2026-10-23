import { describe, expect, it } from 'vitest';
import { knownPlayerSchemes, playerJournalThreads } from './playerJournal';

describe('playerJournalThreads', () => {
	it('keeps only open, player-known narrative threads', () => {
		const rows = [
			{ id: 'story', description: 'Find a ship to Pentos.', status: 'open', source: 'story', visibility: 'player_known' },
			{ id: 'scheme_secret', description: 'Varys: crown Aegon', status: 'open', source: 'scheme', visibility: 'secret' },
			{ id: 'scheme_known', description: 'Tywin: hold the Riverlands', status: 'open', source: 'scheme', visibility: 'player_known' },
			{ id: 'plot_thread_story_crown', description: 'Crown the dragon: reveal\nGoal: crown Aegon', status: 'imminent', source: 'plot_card', visibility: 'gm' },
			{ id: 'untagged', description: 'Older projection row', status: 'open' },
			{ id: 'closed', description: 'Escape the dungeon', status: 'resolved', source: 'story', visibility: 'player_known' },
			{ id: 'deleted', description: 'Removed by player', status: 'open', closureReason: '[player:deleted] Removed.', source: 'story', visibility: 'player_known' },
			{ id: 'blank', description: '   ', status: 'open', source: 'story', visibility: 'player_known' },
		];
		expect(playerJournalThreads(rows).map(row => row.id)).toEqual(['story']);
		expect(playerJournalThreads(null)).toEqual([]);
	});
});

describe('knownPlayerSchemes', () => {
	const scheme = (id: string, overrides: Partial<{ secrecy: string; status: string }> = {}) => ({ id, secrecy: 'known', status: 'active', ...overrides });

	it('leaves out secret, ended and deleted schemes', () => {
		const schemes = [
			scheme('known'),
			scheme('secret', { secrecy: 'secret' }),
			scheme('foiled', { status: 'foiled' }),
			scheme('deleted_ledger'),
			scheme('deleted_thread'),
		];
		const result = knownPlayerSchemes(schemes, {
			storyMetadata: { deletedCommitments: { 'scheme:deleted_ledger': { status: 'open' } } },
			threads: [{ id: 'deleted_thread', status: 'closed', closureReason: '[player:deleted] Scheme removed by player.' }],
		});
		expect(result.map(row => row.id)).toEqual(['known']);
	});

	it('shows a restored scheme again', () => {
		expect(knownPlayerSchemes([scheme('restored')], { storyMetadata: { deletedCommitments: {} }, threads: [{ id: 'restored', status: 'open', closureReason: null }] })).toHaveLength(1);
	});
});
