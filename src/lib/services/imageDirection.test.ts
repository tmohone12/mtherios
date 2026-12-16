import { beforeEach, expect, it, vi } from 'vitest';
import { postEngineCommand } from './backendMemory';
import { getDirection, saveDirection, draftPrompt } from './imageDirection';

vi.mock('./backendMemory', () => ({ postEngineCommand: vi.fn() }));
const post = vi.mocked(postEngineCommand);
const settings = { style: 'oil' as const, custom: '', templates: { scene: 'Mist', portrait: '', location: '' }, profileId: 'text' };
const expectedProfile = '0123456789abcdef';
const response = { settings, profiles: [{ id: 'text', label: 'Text · model', binding: expectedProfile }], defaults: { scene: 'Wide', portrait: 'Close', location: 'Far' } };
beforeEach(() => post.mockReset());

it('loads and saves only campaign settings', async () => {
	post.mockResolvedValue(response);
	expect(await getDirection('a')).toEqual(response);
	expect(await saveDirection('b', settings)).toEqual(response);
	expect(post.mock.calls).toEqual([['a', 'image.direction.get', {}], ['b', 'image.direction.save', { settings }]]);
});
it.each([{ entryId: 'entry' }, { kind: 'portrait' as const, entityId: 'cast' }, { kind: 'location' as const, entityId: 'place' }])('uses only the target for local drafting: %o', async target => {
	post.mockResolvedValue({ prompt: 'Light over water' });
	expect(await draftPrompt('a', target)).toBe('Light over water');
	await draftPrompt('a', target, { expectedProfile, previous: 'Last draft' });
	expect(post.mock.calls).toEqual([['a', 'image.direction.draft', { target, mode: 'local' }], ['a', 'image.direction.draft', { target, mode: 'ai', expectedProfile, previous: 'Last draft' }]]);
});
it('rejects malformed responses and overlong prompts', async () => {
	for (const invalid of [{ profiles: [{}] }, { defaults: {} }, { settings: { ...settings, style: 'other' } }]) {
		post.mockResolvedValueOnce({ ...response, ...invalid });
		await expect(getDirection('a')).rejects.toThrow();
	}
	post.mockResolvedValueOnce({ prompt: 'a'.repeat(1801) });
	await expect(draftPrompt('a', { entryId: 'e' })).rejects.toThrow();
});
