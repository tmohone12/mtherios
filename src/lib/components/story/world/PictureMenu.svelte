<script lang="ts">
	/**
	 * The menu and inline forms for setting one picture: generate, upload a file (3 MB limit), paste an image
	 * URL, or clear. It holds no data and reads no store. PortraitMenu (a character) and LocationWorkspace
	 * (a place) own the saving and pass in what to show; the file and address checks live in pictureMenu.ts.
	 */
	import { Camera, ImagePlus, Link2, Save, Settings, Sparkles, Trash2 } from 'lucide-svelte';
	import { Button, Menu, MenuItem, MenuSeparator } from '$lib/components/ui';
	import { pictureSettingsTarget, type PictureNoun } from './pictureMenu';

	type Props = {
		/** Whose picture this is, for the accessible names. */
		name: string;
		noun: PictureNoun;
		/** Accessible name of the trigger, such as the sentence a screen reader reads for the button. */
		changeLabel: string;
		/** Visible trigger text; defaults to the noun. */
		triggerText?: string;
		triggerVariant?: 'secondary' | 'ghost';
		triggerTitle?: string;
		hasPicture: boolean;
		urlOpen: boolean;
		urlDraft: string;
		saving: boolean;
		generating: boolean;
		/** Blocks every action while the owner is saving some other way. */
		disabled: boolean;
		/** True while a generation is already running somewhere else. */
		generatePending?: boolean;
		/** Short status line, such as a finished generation. */
		message?: string;
		error?: string;
		/** The file input's accept list. */
		accept?: string;
		onfile: (event: Event) => void;
		ongenerate: () => void;
		onopenurl: () => void;
		onsaveurl: () => void;
		onclear: () => void;
		onsettings: (target: 'agents' | 'image-model') => void;
	};

	let { name, noun, changeLabel, triggerText, triggerVariant = 'secondary', triggerTitle, hasPicture, urlOpen = $bindable(), urlDraft = $bindable(), saving, generating, disabled, generatePending = false,
		message = '', error = '', accept = 'image/*', onfile, ongenerate, onopenurl, onsaveurl, onclear, onsettings }: Props = $props();

	let fileInput = $state<HTMLInputElement | null>(null);
	const busy = $derived(saving || generating);
	const blocked = $derived(disabled || busy);
	const settingsTarget = $derived(pictureSettingsTarget(error));
</script>

<div class="portrait-menu">
	<Menu label="{name} {noun}">
		{#snippet trigger({ props })}
			<Button variant={triggerVariant} size="sm" icon={ImagePlus} loading={busy} aria-label={changeLabel} title={triggerTitle} {...props}>{triggerText ?? (noun === 'portrait' ? 'Portrait' : 'Picture')}</Button>
		{/snippet}
		<MenuItem label="Generate {noun}" icon={Sparkles} disabled={blocked || generatePending} onselect={ongenerate} />
		<MenuItem label="Upload image" icon={Camera} hint="Up to 3 MB" disabled={blocked} onselect={() => fileInput?.click()} />
		<MenuItem label="Paste image URL" icon={Link2} disabled={blocked} onselect={onopenurl} />
		{#if hasPicture}
			<MenuSeparator />
			<MenuItem label="Clear {noun}" icon={Trash2} tone="danger" disabled={blocked} onselect={onclear} />
		{/if}
	</Menu>
	<input bind:this={fileInput} class="sr-only" type="file" {accept} tabindex="-1" aria-hidden="true" onchange={onfile} />
	{#if urlOpen}
		<form class="url-editor" onsubmit={(event) => { event.preventDefault(); onsaveurl(); }}>
			<input class="ui-input" type="text" inputmode="url" autocomplete="off" bind:value={urlDraft} aria-label="{name} {noun} URL" placeholder="https://…" />
			<div class="url-actions">
				<Button type="submit" variant="primary" size="sm" icon={Save} loading={saving} disabled={disabled || !urlDraft.trim()}>Save</Button>
				<Button variant="ghost" size="sm" onclick={() => urlOpen = false}>Cancel</Button>
			</div>
		</form>
	{/if}
	{#if message}<p class="ui-hint" role="status">{message}</p>{/if}
	{#if error}
		<div class="portrait-error-block">
			<p class="ui-error" role="alert">{error}</p>
			{#if settingsTarget}
				<Button variant="ghost" size="sm" icon={Settings} onclick={() => onsettings(settingsTarget)}>
					{settingsTarget === 'agents' ? 'Enable images' : 'Image model settings'}
				</Button>
			{/if}
		</div>
	{/if}
</div>

<style>
	.portrait-menu { display: grid; justify-items: start; gap: var(--space-2); min-width: 0; }
	.portrait-error-block { display: grid; justify-items: start; gap: var(--space-1); min-width: 0; }
	.url-editor { display: grid; justify-self: stretch; gap: var(--space-2); min-width: 0; }
	.url-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
