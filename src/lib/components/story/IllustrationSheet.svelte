<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { ArtDraft } from './artDraft.svelte';
	import { ExternalLink, Paintbrush, RefreshCw } from 'lucide-svelte';
	import { Button, Field, Notice, Sheet } from '$lib/components/ui';
	import { DREAMINA_IMAGE, imageApis, imageModels, supportsImageModel, type ImageChoice, type DreaminaConnection, type DreaminaEntity, type DreaminaIllustration } from '$lib/contracts/dreamina';
	import { imagePreference } from '$lib/stores/imagePreference';
	import ImagePicker from '../settings/ImagePicker.svelte';
	import ImageKeys from '../settings/ImageKeys.svelte';
	import { media } from '$lib/components/ui/media.svelte';
	import { requestIllustration } from '$lib/services/dreamina';
	import DreaminaAccount from '../settings/DreaminaAccount.svelte';

	let { storyId, entryId, passage, target, initial, onUpdate, onClose } : {
		storyId: string; entryId: string; passage?: string; target?: DreaminaEntity; initial?: DreaminaIllustration;
		onUpdate: (picture: DreaminaIllustration) => void; onClose: () => void;
	} = $props();
	let connection = $state<DreaminaConnection | null>(null);
	let busy = $state(false);
	let issue = $state('');
	let picture = $state.raw<DreaminaIllustration | undefined>(untrack(() => initial));
	const portrait = $derived(target?.kind === 'portrait');
	const title = $derived(portrait ? 'Create a portrait' : target ? 'Illustrate this place' : 'Illustrate this passage');
	const draft = untrack(() => new ArtDraft(storyId, target ?? { entryId }));
	let mounted = false;
	onMount(() => {
		mounted = true;
		if (picture) void draft.history(picture);
		else void draft.prefill();
		void draft.loadProfile();
		return () => {
			mounted = false;
			draft.close(true);
		};
	});
	function close() {
		draft.close();
		onClose();
	}
	let choice = $state.raw<ImageChoice>(untrack(() => {
		if (!initial) return imagePreference();
		const provider = initial.provider ?? 'dreamina';
		return { provider, model: initial.model ?? imageModels[provider][0].model };
	}));
	const provider = $derived(choice.provider);
	function changeChoice(next: ImageChoice) {
		if (waiting) void draft.prefill();
		if (next.provider !== provider) {
			configured = false;
			connection = null;
		}
		choice = next;
		issue = '';
		picture = undefined;
	}
	let configured = $state(false);
	const api = $derived(provider === 'dreamina' ? null : imageApis[provider]);
	const ready = $derived(supportsImageModel(provider, choice.model) && (api ? configured : connection?.state === 'connected'));
	const subtitle = $derived(api ? `One image · ${api.name} · ${portrait ? api.portrait : api.landscape}`
		: `One image · Dreamina · ${DREAMINA_IMAGE.name} · ${DREAMINA_IMAGE.resolution} · ${portrait ? '3:4' : DREAMINA_IMAGE.ratio}`);
	const waiting = $derived(picture?.state === 'running' || picture?.state === 'checking' || picture?.state === 'draft');
	const interrupted = $derived(provider === 'dreamina' && picture?.state === 'running' && !!(picture.message || issue));

	async function submit(action: 'quote' | 'generate' | 'resume' | 'check') {
		if (busy) return;
		if (action === 'quote' && (draft.busy || draft.preview !== undefined)) return;
		const args = action === 'quote' ? { id: crypto.randomUUID(), ...choice, prompt: draft.prompt, ...(target ?? { entryId }) }
			: action === 'generate' ? { id: picture!.id, provider, ...(api ? { review: picture!.review } : { creditLimit: picture!.creditLimit }) }
			: { id: picture!.id };
		busy = true;
		issue = '';
		try {
			const result = await requestIllustration(storyId, action, args);
			if (!mounted) return;
			picture = result;
			void draft.history(result);
			if (picture.provider && picture.model) choice = { provider: picture.provider, model: picture.model };
			onUpdate(picture);
			if (picture.state === 'complete') close();
		} catch {
			issue = action === 'quote' ? 'Could not prepare the request. Check the selected account in Image generation settings.'
				: api && action === 'generate' ? 'Approval was not confirmed. Check this request first. If still a draft, verify the server key and edit the prompt to start a new review.'
				: 'The server did not confirm the result. Check the existing request before starting another.';
		} finally {
			busy = false;
		}
	}

	$effect(() => {
		if (!waiting || picture?.message || busy || issue) return;
		const timer = setTimeout(() => void submit('check'), 3500);
		return () => clearTimeout(timer);
	});
</script>

<Sheet open {title} {subtitle} side={media.phone ? 'bottom' : 'center'} size="md" onClose={close} beforeClose={() => !busy}>
	<div class="scene-brief">
		{#if interrupted}
			<Notice tone="warning">You may already have been charged. Check the Dreamina request below or choose another provider for a separate review. This won’t cancel the original request.</Notice>
		{/if}
		{#if interrupted || (!waiting && picture?.state !== 'quoted')}
			<ImagePicker {choice} disabled={busy} onchange={changeChoice} />
		{/if}
		{#if provider === 'dreamina'}
			<DreaminaAccount compact bind:connection />
		{:else if !waiting}
			<ImageKeys {provider} bind:configured />
		{/if}
		{#if target && !waiting}
			<p class="ui-hint">This will set the {portrait ? 'portrait' : 'picture'} for {passage}. A newer edit always takes priority.</p>
		{/if}
		{#if picture?.state === 'quoted'}
			<p class="prompt">{picture.prompt}</p>
			<div class="quote">
				{#if api}
					<strong>{choice.model}</strong>
					<p>One image from {api.name} will be billed to the server key’s account at provider rates. No price quote or spending cap is available.</p>
				{:else}
					<strong>Up to {picture.creditLimit} {picture.creditLimit === 1 ? 'credit' : 'credits'}</strong>
					<p>This is the most Dreamina can charge your personal account for this picture. A changed draft or higher price needs a new review.</p>
				{/if}
			</div>
		{:else if waiting}
			<p role="status">{picture?.state === 'running' ? 'The illustration request is saved. You can close this window and check it again later.' : 'Checking the saved request…'}</p>
		{:else}
			{#if draft.loading}<p class="ui-hint" role="status">Preparing a free local draft. You can start typing now.</p>{/if}
			<Field label="Image prompt" hint={api ? 'Only this text goes to the image provider after approval.' : 'Only this text goes to Dreamina. Getting a price saves a draft in a dedicated Dreamina canvas.'}>
				{#snippet children(f)}
					<textarea class="ui-input" id={f.id} aria-describedby={f.describedBy} rows="6" maxlength="1800" value={draft.prompt} oninput={e => draft.edit(e.currentTarget.value)} disabled={busy}></textarea>
				{/snippet}
			</Field>
			{#if draft.error}<Notice tone="warning">{draft.error}</Notice>{/if}
			{#if draft.preview !== undefined}
				<Field label="AI preview" hint="Use this draft to replace the image prompt above, or keep your original.">
					{#snippet children(f)}
						<textarea class="ui-input" id={f.id} aria-describedby={f.describedBy} rows="5" maxlength="1800" bind:value={draft.preview} disabled={draft.busy}></textarea>
					{/snippet}
				</Field>
				<div class="actions">
					<Button variant="secondary" disabled={draft.busy || draft.preview.trim().length < 8} onclick={() => draft.accept()}>Use this draft</Button>
					<Button variant="ghost" disabled={draft.busy} onclick={() => { draft.preview = undefined; }}>Keep original</Button>
				</div>
			{/if}
			{#if draft.profile}
				<p class="ui-hint">Each AI draft sends story context, art instructions and the current {draft.preview === undefined ? 'prompt' : 'preview'} to <strong>{draft.profile.label}</strong>. Text charges may apply. No image is ordered.</p>
				<div class="actions">
					<Button variant="secondary" disabled={busy || draft.pending} loading={draft.busy} onclick={() => void draft.generate()}>{draft.preview === undefined ? 'AI draft' : 'Regenerate'}</Button>
					{#if draft.busy}<Button variant="ghost" onclick={() => draft.ignoreReply()}>Ignore reply</Button>{/if}
				</div>
			{:else}
				<p class="ui-hint">Edit manually or choose a prompt text model in Settings → Image generation for optional AI drafts.</p>
			{/if}
		{/if}
		{#if picture?.canvas}
			<a class="canvas" href={picture.canvas} target="_blank" rel="noopener noreferrer">Open the Dreamina canvas <ExternalLink size={15} /></a>
		{/if}
		{#if picture?.message || issue}<Notice tone="warning">{issue || picture?.message}</Notice>{/if}
	</div>
	{#snippet footer()}
		{#if picture?.state === 'quoted' && !issue}
			<Button variant="ghost" disabled={busy} onclick={() => { void draft.prefill(); picture = undefined; }}>Edit prompt</Button>
			<Button variant="primary" icon={Paintbrush} disabled={!ready} loading={busy} onclick={() => void submit('generate')}>Approve &amp; generate</Button>
		{:else if waiting || (issue && picture?.state === 'quoted')}
			<Button variant="ghost" disabled={busy} onclick={close}>Close</Button>
			<Button variant="secondary" icon={RefreshCw} loading={busy} onclick={() => void submit('resume')}>Check request</Button>
		{:else}
			<Button variant="ghost" disabled={busy} onclick={close}>Cancel</Button>
			<Button variant="primary" icon={Paintbrush} disabled={!ready || draft.busy || draft.preview !== undefined || draft.prompt.trim().length < 8} loading={busy} onclick={() => void submit('quote')}>{api ? 'Review image' : 'Get price'}</Button>
		{/if}
	{/snippet}
</Sheet>

<style>
	.scene-brief { display: grid; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; gap: 16px; font: 400 var(--fs-14)/1.6 var(--font-ui); color: var(--text-secondary); }
	textarea { resize: vertical; min-height: 130px; max-height: 32svh; line-height: 1.55; font-size: var(--fs-16); }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.actions :global(button) { min-height: 44px; }
	.prompt { white-space: pre-wrap; overflow-wrap: anywhere; }
	.quote { background: var(--bg-secondary); padding: 16px; border-radius: var(--r-lg); }
	.quote strong { color: var(--text-accent); font: 600 var(--fs-18)/1.6 var(--font-ui); }
	.canvas { display: inline-flex; align-items: center; gap: 8px; color: var(--text-accent); }
</style>
