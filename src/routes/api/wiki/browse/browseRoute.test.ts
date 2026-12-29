import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readMock, NotFoundError, RequestError } = vi.hoisted(() => {
	class NotFoundError extends Error {
		override name = 'StoryWikiNotFoundError';
	}
	class RequestError extends Error {
		override name = 'StoryWikiRequestError';
	}
	return {
		readMock: vi.fn(),
		NotFoundError,
		RequestError,
	};
});

vi.mock('$lib/server/wiki/wikiBrowser', () => ({
	readStoryWikiBrowser: readMock,
	StoryWikiNotFoundError: NotFoundError,
	StoryWikiRequestError: RequestError,
}));

const { GET } = await import('./+server');

function request(url: string) {
	return GET({ url: new URL(url), request: new Request(url), getClientAddress: () => '127.0.0.1' } as Parameters<typeof GET>[0]);
}

beforeEach(() => {
	readMock.mockReset();
});

describe('GET /api/wiki/browse', () => {
	it('rejects remote access before reading private pages', async () => {
		const url = new URL('https://example.org/api/wiki/browse?storyId=s');
		const response = await GET({url, request: new Request(url), getClientAddress: () => '192.0.2.1'} as Parameters<typeof GET>[0]);
		expect(response.status).toBe(403);
		expect(readMock).not.toHaveBeenCalled();
	});
	it('requires a story id', async () => {
		const response = await request('http://localhost/api/wiki/browse');
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({ error: 'storyId is required.' });
		expect(readMock).not.toHaveBeenCalled();
	});

	it.each(['vaultPath=/tmp/other', 'path=/etc/passwd', 'collection=other', 'vault=x', 'root=/'])('refuses arbitrary path parameters: %s', async (query) => {
		const response = await request(`http://localhost/api/wiki/browse?storyId=story_1&${query}`);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({ error: 'This route reads only the selected story vault.' });
		expect(readMock).not.toHaveBeenCalled();
	});

	it('reads only the selected story vault and page path', async () => {
		readMock.mockResolvedValue({ storyId: 'story_1', exists: true, pages: [], page: null });
		const response = await request('http://localhost/api/wiki/browse?storyId=story_1&page=wiki%2Fmira.md');
		expect(response.status).toBe(200);
		expect(readMock).toHaveBeenCalledWith('story_1', { page: 'wiki/mira.md' });
		await expect(response.json()).resolves.toMatchObject({ storyId: 'story_1', exists: true });
	});

	it('maps missing stories and pages to 404 and bad ids to 400', async () => {
		readMock.mockRejectedValueOnce(new NotFoundError('Story not found: missing'));
		expect((await request('http://localhost/api/wiki/browse?storyId=missing')).status).toBe(404);
		readMock.mockRejectedValueOnce(new NotFoundError('Wiki page not found: nope.md'));
		expect((await request('http://localhost/api/wiki/browse?storyId=story_1&page=nope.md')).status).toBe(404);
		readMock.mockRejectedValueOnce(new RequestError('storyId is invalid.'));
		expect((await request('http://localhost/api/wiki/browse?storyId=bad')).status).toBe(400);
	});
});
