import { afterEach, expect, test, vi } from 'vitest';

vi.mock('$service-worker', () => ({
	build: ['/_app/immutable/app.js'],
	files: ['/favicon.svg', '/journal/salt-coast/harbor.webp', '/journal/salt-coast/preset.json', '/maps/known-world.webp', '/maps/westeros.webp', '/maps/nested/essos.webp'],
	prerendered: ['/about'],
	version: 'test',
}));

afterEach(() => vi.unstubAllGlobals());

test('installs the app shell without fetching any atlases', async () => {
	type Listener = (event: { waitUntil: (work: Promise<unknown>) => void }) => void;
	const listeners = new Map<string, Listener>();
	const addAll = vi.fn(async () => {});
	vi.stubGlobal('self', { addEventListener: (name: string, callback: Listener) => listeners.set(name, callback) });
	vi.stubGlobal('caches', { open: async () => ({ addAll }) });
	await import('./service-worker');
	let work: Promise<unknown> | undefined;
	listeners.get('install')!({ waitUntil: promise => { work = promise; } });
	await work;
	expect(addAll).toHaveBeenCalledExactlyOnceWith(['/', '/_app/immutable/app.js', '/favicon.svg', '/about']);
});
