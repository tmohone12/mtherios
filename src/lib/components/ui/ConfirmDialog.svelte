<script lang="ts">
	import type { Snippet } from 'svelte';
	import Button from './Button.svelte';
	import Sheet from './Sheet.svelte';

	type Props = {
		open: boolean;
		title: string;
		/** Keep existing explanations word for word; a string renders as one paragraph. */
		body: string | Snippet;
		confirmLabel: string;
		tone?: 'danger' | 'default';
		busy?: boolean;
		onConfirm: () => void | Promise<void>;
		onCancel: () => void;
	};

	let { open, title, body, confirmLabel, tone = 'danger', busy = false, onConfirm, onCancel }: Props = $props();

	/** The alertdialog's message is its accessible description, so screen readers read the warning with the title. */
	const uid = $props.id();
	const bodyId = `${uid}-body`;
</script>

<Sheet {open} {title} side="center" size="sm" role="alertdialog" describedBy={bodyId} onClose={onCancel} beforeClose={() => !busy}>
	{#if typeof body === 'string'}
		<p id={bodyId} class="confirm-body">{body}</p>
	{:else}
		<div id={bodyId} class="confirm-body">{@render body()}</div>
	{/if}
	{#snippet footer()}
		<Button variant="ghost" onclick={onCancel} disabled={busy} data-autofocus="">Cancel</Button>
		<Button variant={tone === 'danger' ? 'danger' : 'primary'} loading={busy} onclick={() => void onConfirm()}>{confirmLabel}</Button>
	{/snippet}
</Sheet>

<style>
	.confirm-body { color: var(--text-secondary); font-size: var(--fs-14); line-height: var(--lh-ui); white-space: pre-line; }
</style>
