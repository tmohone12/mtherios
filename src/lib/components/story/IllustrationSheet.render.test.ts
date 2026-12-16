import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import IllustrationSheet from './IllustrationSheet.svelte';

const media = vi.hoisted(() => ({ phone: false, coarse: false, reducedMotion: true }));
vi.mock('$lib/components/ui/media.svelte', () => ({ media }));
const props = { storyId: 'game', entryId: 'entry', passage: 'The harbor', onUpdate: vi.fn(), onClose: vi.fn() };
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
