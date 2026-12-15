import { beforeEach, describe, expect, it, vi } from 'vitest';
import { postEngineCommand } from './backendMemory';
import { requestIllustration, illustrationHistory } from './dreamina';

vi.mock('./backendMemory', () => ({ postEngineCommand: vi.fn() }));
const id = '9c2ae2d0-455f-4e17-ae9f-2a7f6edc61ff';
const entryId = 'narration';
const command = vi.mocked(postEngineCommand);
beforeEach(() => command.mockReset());
describe('manual Dreamina requests', () => {
	it('requires separate price and approval actions, and never retries on a lost response', async () => {
		command.mockResolvedValueOnce({ id, entryId, state: 'quoted', creditLimit: 3, creditConfirmationToken: 'redacted' });
		const quote = await requestIllustration('game', 'quote', { id, entryId, prompt: 'Lantern light over the harbor' });
		expect(quote).not.toHaveProperty('creditConfirmationToken');
		expect(command).toHaveBeenCalledTimes(1);
		expect(command.mock.calls[0][1]).toBe('image.dreamina.quote');
		command.mockRejectedValueOnce(new Error('lost response'));
		await expect(requestIllustration('game', 'generate', { id, creditLimit: quote.creditLimit })).rejects.toThrow();
		expect(command).toHaveBeenCalledTimes(2);
		command.mockResolvedValueOnce({ id, entryId, state: 'running' });
		await requestIllustration('game', 'resume', { id });
		expect(command).toHaveBeenLastCalledWith('game', 'image.dreamina.resume', { id });
	});
	it('loads existing illustrations without starting a request', async () => {
		command.mockResolvedValueOnce({ pictures: [{ id, entryId, state: 'complete', asset: '/api/assets/asset_1' }] });
		expect(await illustrationHistory('game', [entryId])).toMatchObject([{ entryId, asset: '/api/assets/asset_1' }]);
		expect(command).toHaveBeenCalledOnce();
		expect(command).toHaveBeenCalledWith('game', 'image.dreamina.history', { entryIds: [entryId] });
	});
});
