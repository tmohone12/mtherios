import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ projection: vi.fn(), cache: vi.fn() }));
vi.mock('$lib/server/engine/projections', () => ({ getCampaignProjection: mocks.projection }));
vi.mock('$lib/server/engine/cache', () => ({ getEngineCacheStatus: mocks.cache }));

import { publishEngineEvent, resetEngineEventsForTest } from '$lib/server/engine/events';
import { GET } from './+server';

type Sent = { type: string; data: Record<string, unknown> };

/** Opens the stream and reads it until the server says it is ready. */
async function connect(query = 'storyId=story_a'): Promise<Sent[]> {
	const controller = new AbortController();
	const url = new URL(`http://local.test/api/engine/stream?${query}`);
	const response = await GET({ request: new Request(url, { signal: controller.signal }), url } as Parameters<typeof GET>[0]);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = '';
	while (!text.includes('event: engine.ready')) {
		const { value, done } = await reader.read();
		if (done) break;
		text += decoder.decode(value, { stream: true });
	}
	controller.abort();
	await reader.cancel().catch(() => {});
	return text.split('\n\n').filter(Boolean).map(block => JSON.parse(block.slice(block.indexOf('data: ') + 6)) as Sent);
}

describe('GET /api/engine/stream', () => {
	beforeEach(() => {
		resetEngineEventsForTest();
		mocks.projection.mockResolvedValue({ mode: 'control_surface', story: { id: 'story_a', serverVersion: 12 }, counts: { entries: 4 }, vault: null, cache: null });
		mocks.cache.mockResolvedValue({ storyId: 'story_a' });
	});

	it('tells a connecting client the story version, so an edit that changed no count is still noticed', async () => {
		const sent = await connect();
		const status = sent.find(event => event.type === 'campaign.status');
		expect(status?.data).toMatchObject({ counts: { entries: 4 }, serverVersion: 12 });
	});

	it('replays what changed, not the heartbeats and hellos of other connections', async () => {
		publishEngineEvent({ storyId: 'story_a', type: 'state.changed', data: { marker: 'edit' } });
		for (let beat = 0; beat < 60; beat += 1) {
			publishEngineEvent({ storyId: 'story_a', type: 'engine.heartbeat', data: {} });
			publishEngineEvent({ storyId: 'story_a', type: 'engine.connected', data: {} });
			publishEngineEvent({ storyId: 'story_a', type: 'campaign.status', data: { counts: { entries: 3 } } });
			publishEngineEvent({ storyId: 'story_a', type: 'cache.status', data: {} });
			publishEngineEvent({ storyId: 'story_a', type: 'engine.ready', data: {} });
		}
		const sent = await connect('storyId=story_a&replay=25');
		expect(sent.filter(event => event.type === 'state.changed').map(event => event.data.marker)).toEqual(['edit']);
		expect(sent.filter(event => event.type === 'engine.heartbeat')).toHaveLength(0);
		// One hello of its own: connected, status, cache, ready.
		expect(sent.filter(event => event.type === 'engine.connected')).toHaveLength(1);
		expect(sent.filter(event => event.type === 'campaign.status')).toHaveLength(1);
	});

	it('does not replay the start of commands, only what they changed', async () => {
		publishEngineEvent({ storyId: 'story_a', type: 'state.changed', data: { marker: 'edit' } });
		// Every command publishes "received" and "running" before its result; a turn's tool calls alone fill the window.
		for (let call = 0; call < 40; call += 1) {
			publishEngineEvent({ storyId: 'story_a', type: 'command.received', data: { command: 'world.actor.brief' } });
			publishEngineEvent({ storyId: 'story_a', type: 'command.running', data: { command: 'world.actor.brief' } });
		}
		publishEngineEvent({ storyId: 'story_a', type: 'command.succeeded', data: { command: 'timeline.schedule', projectionChanges: { counts: { events: 3 } } } });
		const sent = await connect('storyId=story_a&replay=25');
		expect(sent.filter(event => event.type === 'command.received' || event.type === 'command.running')).toHaveLength(0);
		expect(sent.filter(event => event.type === 'state.changed').map(event => event.data.marker)).toEqual(['edit']);
		expect(sent.filter(event => event.type === 'command.succeeded')).toHaveLength(1);
	});

	it('replays nothing when asked for none', async () => {
		publishEngineEvent({ storyId: 'story_a', type: 'state.changed', data: { marker: 'edit' } });
		const sent = await connect('storyId=story_a&replay=0');
		expect(sent.filter(event => event.type === 'state.changed')).toHaveLength(0);
	});
});
