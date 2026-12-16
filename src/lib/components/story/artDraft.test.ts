import { beforeEach, expect, it, vi } from 'vitest';
import { postEngineCommand } from '$lib/services/backendMemory';
import { ArtDraft } from './artDraft.svelte';

vi.mock('$lib/services/backendMemory', () => ({ postEngineCommand: vi.fn() }));
const post = vi.mocked(postEngineCommand);
const templates = { scene: '', portrait: '', location: '' };
const profile = { id: 'one', label: 'Text · one', binding: '0123456789abcdef' };
const config = { settings: { style: 'anime', custom: '', templates, profileId: profile.id }, defaults: templates, profiles: [profile] };
const target = { entryId: 'entry' };
beforeEach(() => { post.mockReset(); });

it('never replaces a manual edit, even clearing the prompt while loading', async () => {
	const draft = new ArtDraft('a', target);
	post.mockResolvedValueOnce({ prompt: 'Directed picture' });
	const pending = draft.prefill();
	draft.edit('Something else');
	draft.edit('');
	await pending;
	expect(draft.prompt).toBe('');
	expect(post.mock.calls).toEqual([['a', 'image.direction.draft', { mode: 'local', target }]]);
});
it('keeps the original and the editable proposal separate until accepted, including failed retries', async () => {
	const draft = new ArtDraft('a', target);
	post.mockResolvedValueOnce(config).mockResolvedValueOnce({ prompt: 'Directed picture' });
	await draft.loadProfile();
	await draft.prefill();
	expect(draft.prompt).toBe('Directed picture');
	post.mockResolvedValueOnce(config).mockResolvedValueOnce({ prompt: 'New draft' });
	const pending = draft.generate();
	draft.edit('Manual changes');
	await draft.generate();
	await pending;
	expect(post).toHaveBeenCalledTimes(4);
	expect(post).toHaveBeenLastCalledWith('a', 'image.direction.draft', { target, mode: 'ai', expectedProfile: profile.binding, previous: 'Directed picture' });
	expect(draft.prompt).toBe('Manual changes');
	expect(draft.preview).toBe('New draft');
	draft.preview = 'My variation';
	post.mockResolvedValueOnce(config).mockRejectedValueOnce(new Error('private'));
	await draft.generate();
	expect(post).toHaveBeenLastCalledWith('a', 'image.direction.draft', { target, mode: 'ai', expectedProfile: profile.binding, previous: 'My variation' });
	expect(draft.error).not.toContain('private');
	expect(draft.prompt).toBe('Manual changes');
	draft.accept();
	expect(draft.prompt).toBe('My variation');
});
it('isolates interrupted edits by story and target and ignores a late preflight after switching', async () => {
	const original = new ArtDraft('a', target);
	post.mockResolvedValueOnce(config).mockResolvedValueOnce(config);
	await original.loadProfile();
	original.edit('Interrupted manual edit');
	const pending = original.generate();
	original.close(true);
	await pending;
	expect(post).toHaveBeenCalledTimes(2);
	for (const other of [new ArtDraft('b', target), new ArtDraft('a', { entryId: 'other' })]) {
		post.mockRejectedValueOnce(new Error('private'));
		await other.prefill();
		expect(other.prompt).toBe('');
		expect(other.error).toContain('Write your own');
	}
	const reopened = new ArtDraft('a', target);
	await reopened.prefill();
	expect(reopened.prompt).toBe('Interrupted manual edit');
});

it('can continue manually without waiting for an AI reply or accepting it later', async () => {
	const draft = new ArtDraft('a', target);
	const reply = Promise.withResolvers<unknown>();
	post.mockResolvedValueOnce(config).mockResolvedValueOnce(config).mockReturnValueOnce(reply.promise);
	await draft.loadProfile();
	const pending = draft.generate();
	await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
	draft.edit('Manual direction');
	draft.ignoreReply();
	expect(draft.busy).toBe(false);
	reply.resolve({ prompt: 'Late text' });
	await pending;
	expect(draft.prompt).toBe('Manual direction');
	expect(draft.preview).toBeUndefined();
});

const quote = { id: 'q1', entryId: 'entry', state: 'quoted', prompt: 'Original quoted text' } as const;

const failed = { id: 'f1', entryId: 'entry', state: 'failed', message: 'Failed' } as const;

it.each(['failed', 'running'] as const)('prefills only once on entering the editor after %s history', async state => {
	const draft = new ArtDraft(state, target);
	post.mockResolvedValueOnce({ prompt: 'Directed retry' });
	await draft.history({ ...failed, state });
	if (state === 'running') {
		expect(post).not.toHaveBeenCalled();
		// Switch provider instead of resuming the interrupted request.
		await draft.prefill();
	}
	expect(draft.prompt).toBe('Directed retry');
	await draft.prefill();
	draft.edit('My retry');
	draft.close(true);
	const reopened = new ArtDraft(state, target);
	await reopened.history({ ...failed, state });
	if (state === 'running') await reopened.prefill();
	expect(reopened.prompt).toBe('My retry');
	expect(post.mock.calls).toEqual([[state, 'image.direction.draft', { mode: 'local', target }]]);
});

it('ignores a late retry when a new quote or manual input takes priority', async () => {
	const draft = new ArtDraft('retry', target);
	const reply = Promise.withResolvers<unknown>();
	post.mockReturnValueOnce(reply.promise);
	const pending = draft.history(failed);
	expect(post).toHaveBeenCalledTimes(1);
	draft.edit('Manual retry');
	draft.history(quote);
	reply.resolve({ prompt: 'Late reply' });
	await pending;
	expect(draft.prompt).toBe(quote.prompt);
	draft.history(failed);
	expect(draft.prompt).toBe(quote.prompt);
	expect(post).toHaveBeenCalledTimes(1);
});

it('restores interrupted quote edits only on Edit prompt, then forgets them on Cancel', async () => {
	const original = new ArtDraft('quoted', target);
	original.history(quote);
	await original.prefill();
	original.edit('Interrupted manual revision');
	original.preview = 'Edited preview';
	original.close(true);
	const other = new ArtDraft('other', target);
	post.mockResolvedValueOnce({ prompt: 'Other local draft' });
	await other.prefill();
	expect(other.prompt).toBe('Other local draft');
	const reviewOnly = new ArtDraft('quoted', target);
	reviewOnly.history(quote);
	reviewOnly.close(true);
	const returned = new ArtDraft('quoted', target);
	returned.history(quote);
	expect(returned.prompt).toBe(quote.prompt);
	expect(returned.preview).toBeUndefined();
	await returned.prefill();
	expect(returned.prompt).toBe('Interrupted manual revision');
	expect(returned.preview).toBe('Edited preview');
	expect(quote.prompt).toBe('Original quoted text');
	returned.close();
	returned.close(true);
	const fresh = new ArtDraft('quoted', target);
	post.mockResolvedValueOnce({ prompt: 'Fresh draft' });
	await fresh.prefill();
	expect(fresh.prompt).toBe('Fresh draft');
	expect(post.mock.calls.map(call => call[2])).toEqual(Array(2).fill({ mode: 'local', target }));
});

it.each(['dismiss', 'replace', 'complete', 'fresh'])('drops interrupted edits on %s before re-entering the editor', async action => {
	const original = new ArtDraft(action, target);
	original.history(quote);
	original.edit('Stale edit');
	original.close(true);
	const next = new ArtDraft(action, target);
	next.history(quote);
	if (action === 'replace') next.history({ ...quote, id: 'q2' });
	if (action === 'complete') next.history({ ...quote, state: 'complete' });
	if (action === 'fresh') {
		const fresh = new ArtDraft(action, target);
		post.mockResolvedValueOnce({ prompt: 'Local draft' });
		await fresh.prefill();
		expect(fresh.prompt).toBe('Local draft');
	} else next.close(action !== 'dismiss');
	const reopened = new ArtDraft(action, target);
	reopened.history(quote);
	await reopened.prefill();
	expect(reopened.prompt).toBe(quote.prompt);
});

it('never spends against a missing or changed profile', async () => {
	const draft = new ArtDraft('a', target);
	await draft.generate();
	post.mockResolvedValueOnce(config).mockResolvedValueOnce({ ...config, profiles: [] });
	await draft.loadProfile();
	await draft.generate();
	expect(draft.profile).toBeUndefined();
	expect(post.mock.calls.map(call => call[1])).toEqual(['image.direction.get', 'image.direction.get']);
});
