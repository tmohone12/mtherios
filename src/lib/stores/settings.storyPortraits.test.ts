import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ setSetting: vi.fn(async (_key: string, _value: string) => undefined) }));
vi.mock('$lib/services/database', async original => ({ ...await original<typeof import('$lib/services/database')>(), setSetting: mocks.setSetting }));

import { settings } from './settings.svelte';

/** Read before any test touches it: the value a fresh install starts with. */
const initialValue = settings.uiSettings.storyPortraits;

const savedUiSettings = () => JSON.parse(mocks.setSetting.mock.calls.findLast(call => call[0] === 'uiSettings')![1]) as { storyPortraits?: boolean };

describe('Portraits in the story preference', () => {
	beforeEach(() => {
		mocks.setSetting.mockClear();
		settings.uiSettings.storyPortraits = true;
	});

	it('is on by default', () => {
		expect(initialValue).toBe(true);
	});

	it('is saved with the other interface settings, the way reader focus is', async () => {
		settings.uiSettings.storyPortraits = false;
		await settings.saveUISettings();
		expect(savedUiSettings().storyPortraits).toBe(false);

		settings.uiSettings.storyPortraits = true;
		await settings.saveUISettings();
		expect(savedUiSettings().storyPortraits).toBe(true);
	});

	it('stays on for settings saved before the preference existed', async () => {
		// An older saved uiSettings blob has no such key; Object.assign leaves the field as loaded.
		(settings.uiSettings as { storyPortraits?: boolean }).storyPortraits = undefined;
		await settings.saveUISettings();
		expect(settings.uiSettings.storyPortraits).toBe(true);
		expect(savedUiSettings().storyPortraits).toBe(true);
	});
});
