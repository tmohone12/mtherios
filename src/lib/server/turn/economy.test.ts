import { describe, expect, it } from 'vitest';
import { buildBackendClientContext } from '$lib/services/backendClientContext';
import { effectiveTurnRequest, shouldPrefetchWikiContext } from './orchestrator';

const turn = { storyId: 'harbor', clientTurnId: 'move', playerText: 'I open the door.' };

describe('economy settings in preview and submission', () => {
	it('applies the same caps on the server even for a direct API turn', () => {
		const clientContext = buildBackendClientContext({ characters: [], locations: [], economyMode: true });
		const direct = effectiveTurnRequest({ ...turn, clientContext: { economyMode: true } });
		expect(direct.clientContext).toMatchObject({ recentDialogueTurns: 6, memoryTokenBudget: 680, contextBudget: 8000 });
		expect(clientContext).toMatchObject(direct.clientContext!);
		expect(shouldPrefetchWikiContext(direct)).toBe(false);
		expect(shouldPrefetchWikiContext({ ...direct, playerText: 'What do I remember about the harbor?' })).toBe(true);
	});
	it('keeps smaller custom limits and the older token-based input', () => {
		const limits = { recentDialogueTurns: 2, memoryTokenBudget: 220, contextBudget: 2000 };
		expect(effectiveTurnRequest({ ...turn, clientContext: { ...limits, economyMode: true } }).clientContext).toMatchObject(limits);
		const older = effectiveTurnRequest({ ...turn, clientContext: { recentDialogueTokens: 5500, economyMode: true } });
		expect(older.clientContext?.recentDialogueTokens).toBe(4000);
		expect(older.clientContext?.recentDialogueTurns).toBeUndefined();
	});
	it('preserves full custom settings and scene lookup when disabled', () => {
		const limits = { recentDialogueTurns: 20, contextBudget: 0, memoryTokenBudget: 1800 };
		const direct = effectiveTurnRequest({ ...turn, clientContext: { ...limits, economyMode: false } });
		expect(direct.clientContext).toMatchObject(limits);
		expect(shouldPrefetchWikiContext(direct)).toBe(true);
	});
});
