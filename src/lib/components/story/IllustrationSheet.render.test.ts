import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import IllustrationSheet from './IllustrationSheet.svelte';

const media = vi.hoisted(() => ({ phone: false, coarse: false, reducedMotion: true }));
vi.mock('$lib/components/ui/media.svelte', () => ({ media }));
const props = { storyId: 'game', entryId: 'entry', passage: 'The harbor', onUpdate: vi.fn(), onClose: vi.fn() };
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
