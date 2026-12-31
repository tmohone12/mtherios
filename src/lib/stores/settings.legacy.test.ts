import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ setSetting: vi.fn(async (_key: string, _value: string) => undefined) }));
vi.mock('$lib/services/database', async original => ({ ...await original<typeof import('$lib/services/database')>(), setSetting: mocks.setSetting }));

import { settings } from './settings.svelte';

type LegacyUiSettings = typeof settings.uiSettings & { economyMode?: boolean };

const savedUiSettings = () => JSON.parse(mocks.setSetting.mock.calls.findLast(call => call[0] === 'uiSettings')![1]) as Record<string, unknown>;

describe('retired economy preference', () => {
	beforeEach(() => {
		mocks.setSetting.mockClear();
		settings.uiSettings.recentDialogueTurns = 20;
		settings.uiSettings.backendMemoryTokenBudget = 1200;
		settings.contextBudget = 0;
	});

	it('is absent from a fresh settings object', () => {
		expect(settings.uiSettings).not.toHaveProperty('economyMode');
	});

	it('is removed from legacy saved settings without changing other limits', async () => {
		(settings.uiSettings as LegacyUiSettings).economyMode = true;
		settings.uiSettings.recentDialogueTurns = 14;
		settings.uiSettings.backendMemoryTokenBudget = 1800;
		settings.contextBudget = 32000;

		await settings.saveUISettings();

		expect(settings.uiSettings).not.toHaveProperty('economyMode');
		const saved = savedUiSettings();
		expect(saved).not.toHaveProperty('economyMode');
		expect(saved).toMatchObject({ recentDialogueTurns: 14, backendMemoryTokenBudget: 1800 });
		expect(settings.contextBudget).toBe(32000);
	});
});