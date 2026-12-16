import { render } from 'svelte/server';
import { afterEach, expect, it, vi } from 'vitest';
import IllustrationSheet from './IllustrationSheet.svelte';
import ImageDefaults from '../settings/ImageDefaults.svelte';
import { saveImagePreference } from '$lib/stores/imagePreference';

it('keeps the reload warning when reopening Settings with storage blocked', () => {
	vi.stubGlobal('localStorage', { setItem: () => { throw new Error('blocked'); } });
	expect(saveImagePreference({ provider: 'openai', model: 'gpt-image-2' })).toBe(false);
	const body = render(ImageDefaults).body;
	vi.stubGlobal('localStorage', { setItem: vi.fn() });
	saveImagePreference({ provider: 'dreamina', model: 'seedream_5.0_flash' });
	expect(body.includes('until you reload')).toBe(true);
});

const media = vi.hoisted(() => ({ phone: false, coarse: false, reducedMotion: true }));
vi.mock('$lib/components/ui/media.svelte', () => ({ media }));
const props = { storyId: 'game', entryId: 'entry', passage: 'The harbor', onUpdate: vi.fn(), onClose: vi.fn() };

afterEach(() => vi.unstubAllGlobals());
it('renders the stored Settings selection without credentials', () => {
	vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ provider: 'openai', model: 'gpt-image-1.5' }) });
	const body = render(ImageDefaults).body;
	for (const label of ['this browser', 'Image provider', 'Image model', 'GPT Image 2.5 Flare', 'GPT Image 1.5', 'gpt-image-1.5']) expect(body).toContain(label);
	expect(body).not.toContain('FLUX.2');
});
it.each(['scene', 'portrait', 'location'] as const)('uses browser defaults only for new %s requests', kind => {
	const model = 'google/gemini-3.1-flash-image';
	vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ provider: 'openrouter', model }) });
	const target = kind === 'scene' ? undefined : { kind, entityId: props.entryId };
	const body = render(IllustrationSheet, { props: { ...props, target } }).body;
	expect(body).not.toContain('Painterly fantasy');
	if (!target) expect(body).not.toContain(props.passage);
	for (const label of ['Image model', model, 'FLUX.2 Max', 'OPENROUTER_API_KEY', 'Connections', 'Review image']) expect(body.includes(label), label).toBe(true);
	const initial = { id: crypto.randomUUID(), entryId: props.entryId, kind, state: 'quoted' as const,
		provider: 'openai' as const, model: 'gpt-image-2', prompt: 'saved prompt', review: 'a'.repeat(64) };
	const saved = render(IllustrationSheet, { props: { ...props, target, initial } }).body;
	expect(saved).toContain(initial.model);
	expect(saved).not.toContain(model);
});
it.each(['scene', 'portrait', 'location'] as const)('offers a separate review after restoring a disconnected Dreamina %s', kind => {
	const target = kind === 'scene' ? undefined : { kind, entityId: props.entryId };
	const initial = { id: crypto.randomUUID(), entryId: props.entryId, kind, state: 'running' as const,
		message: kind === 'scene' ? 'Dreamina CLI unavailable' : 'Reconnect your Dreamina account' };
	const body = render(IllustrationSheet, { props: { ...props, target, initial } }).body;
	for (const text of ['Check request', initial.message, 'may already have been charged', 'separate review', 'OpenAI Images', 'OpenRouter Images']) expect(body).toContain(text);
	expect(body).not.toMatch(/Approve|Get price|Review image/);
	const active = render(IllustrationSheet, { props: { ...props, target, initial: { ...initial, message: undefined } } }).body;
	expect(active).not.toContain('Image provider');
});
it.each([true, false])('shows the provider chooser and separate API review (phone=%s)', phone => {
	media.phone = media.coarse = phone;
	const editor = render(IllustrationSheet, { props }).body;
	expect(editor).toContain(phone ? 'sheet--bottom' : 'sheet--center');
	for (const label of ['Image provider', 'Dreamina', 'OpenAI Images', 'OpenRouter Images', 'Get price']) expect(editor).toContain(label);
	for (const provider of ['openai', 'openrouter'] as const) {
		const model = provider === 'openai' ? 'gpt-image-2.5-flare' : 'black-forest-labs/flux.2-pro';
		const review = render(IllustrationSheet, { props: { ...props, target: { kind: 'portrait', entityId: 'entry' },
			initial: { provider, model, id: 'request', entryId: 'entry', state: 'quoted', prompt: 'Approved portrait', review: 'a'.repeat(64) } } }).body;
		for (const label of [model, 'One image', 'Approved portrait', 'billed', 'Approve', 'Edit prompt']) expect(review).toContain(label);
		expect(review).not.toMatch(/credits|Dreamina account|Get price/);
	}
});
