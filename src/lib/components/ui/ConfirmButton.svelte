<script lang="ts">
	import { tick } from 'svelte';
	import Button from './Button.svelte';
	import type { IconComponent } from './types';

	type Props = {
		label: string;
		confirmLabel?: string;
		icon?: IconComponent;
		tone?: 'danger' | 'default';
		size?: 'sm' | 'md';
		disabled?: boolean;
		onconfirm: () => void | Promise<void>;
	};

	let { label, confirmLabel = 'Confirm', icon, tone = 'danger', size = 'sm', disabled = false, onconfirm }: Props = $props();

	let confirming = $state(false);
	let busy = $state(false);
	let wrapper: HTMLElement | null = $state(null);
	let startEl: HTMLElement | null = $state(null);
	let confirmEl: HTMLElement | null = $state(null);
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function begin() {
		confirming = true;
		clearTimeout(timer);
		timer = setTimeout(() => reset(false), 6000);
		await tick();
		confirmEl?.focus();
	}

	async function reset(returnFocus: boolean) {
		clearTimeout(timer);
		if (!confirming) return;
		confirming = false;
		if (!returnFocus) return;
		await tick();
		startEl?.focus();
	}

	async function confirm() {
		clearTimeout(timer);
		busy = true;
		try {
			await onconfirm();
		} finally {
			busy = false;
			confirming = false;
		}
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && confirming) {
			event.preventDefault();
			event.stopPropagation();
			void reset(true);
		}
	}

	function onFocusout() {
		// Checked after the swap between the two states settles, so the swap itself never cancels.
		setTimeout(() => {
			if (!busy && confirming && !wrapper?.contains(document.activeElement)) void reset(false);
		}, 0);
	}

	$effect(() => () => clearTimeout(timer));
</script>

<!-- Escape and focus-out cancel the pending confirmation. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<span bind:this={wrapper} class="confirm" onkeydown={onKeydown} onfocusout={onFocusout}>
	{#if confirming}
		<Button bind:element={confirmEl} variant={tone === 'danger' ? 'danger' : 'primary'} {size} loading={busy} onclick={confirm}>{confirmLabel}</Button>
		<Button variant="ghost" {size} disabled={busy} onclick={() => reset(true)}>Cancel</Button>
	{:else}
		<Button bind:element={startEl} variant="ghost" {size} {icon} {disabled} class={tone === 'danger' ? 'is-danger' : ''} onclick={begin}>{label}</Button>
	{/if}
</span>

<style>
	.confirm { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
</style>
