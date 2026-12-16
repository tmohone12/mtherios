import { afterEach, expect, it, vi } from 'vitest';
import { imagePreference, saveImagePreference } from './imagePreference';

const choice = { provider: 'openai', model: 'gpt-image-2' } as const;
afterEach(() => vi.unstubAllGlobals());
it('restores a valid pair and discards malformed or mismatched browser data', async () => {
	let data = 'bad json';
	vi.stubGlobal('localStorage', { getItem: () => data, setItem: (_: string, value: string) => { data = value; } });
	expect(imagePreference().provider).toBe('dreamina');
	data = JSON.stringify({ provider: 'openrouter', model: choice.model });
	expect(imagePreference()).toEqual({ provider: 'openrouter', model: 'black-forest-labs/flux.2-pro' });
	expect(saveImagePreference(choice)).toBe(true);
	vi.resetModules();
	expect((await import('./imagePreference')).imagePreference()).toEqual(choice);
});
it('keeps the selection in memory and reports blocked persistence', () => {
	const blocked = () => { throw new Error('blocked'); };
	vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
	expect(saveImagePreference(choice)).toBe(false);
	expect(imagePreference()).toEqual(choice);
});
