import { describe, expect, it } from 'vitest';
import { effectiveTurnRequest, shouldPrefetchWikiContext } from './orchestrator';

const turn = { storyId: 'harbor', clientTurnId: 'move', playerText: 'I open the door.' };

describe('legacy economy mode requests', () => {
	it('are accepted but do not cap custom limits or reactivate the retired mode', () => {
		const request = effectiveTurnRequest({
			...turn,
			clientContext: {
				economyMode: true,
				memoryTokenBudget: 1800,
				contextBudget: 32000,
				recentDialogueTurns: 20,
			},
		});

		expect(request.clientContext).toMatchObject({
			memoryTokenBudget: 1800,
			contextBudget: 32000,
			recentDialogueTurns: 20,
		});
		expect(request.clientContext).not.toHaveProperty('economyMode');
		expect(shouldPrefetchWikiContext(request)).toBe(true);
	});

	it('do not inject economy defaults when no limits were supplied', () => {
		const request = effectiveTurnRequest({ ...turn, clientContext: { economyMode: true } });

		expect(request.clientContext).not.toHaveProperty('economyMode');
		expect(request.clientContext).not.toHaveProperty('recentDialogueTurns');
		expect(request.clientContext).not.toHaveProperty('memoryTokenBudget');
		expect(request.clientContext).not.toHaveProperty('contextBudget');
	});
});