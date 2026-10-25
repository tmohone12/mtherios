<script lang="ts">
	import { tick } from 'svelte';
	import { getMenuContext } from './menuContext';
	import type { IconComponent } from './types';

	type Props = {
		label: string;
		/** The destructive word shown after the first press, such as 'Move to trash'. */
		confirmLabel: string;
		icon?: IconComponent;
		onconfirm: () => void | Promise<void>;
	};

	let { label, confirmLabel, icon: Icon, onconfirm }: Props = $props();

	const menu = getMenuContext();
	let confirming = $state(false);
	let startEl: HTMLButtonElement | null = $state(null);
	let confirmEl: HTMLButtonElement | null = $state(null);

	async function begin() {
		confirming = true;
		await tick();
		confirmEl?.focus();
	}

	async function cancel() {
		confirming = false;
		await tick();
		startEl?.focus();
	}

	async function confirm() {
		menu?.close();
		await onconfirm();
	}
</script>

{#if confirming}
	<div class="confirm-row" role="presentation">
		<button bind:this={confirmEl} type="button" role="menuitem" tabindex="-1" class="ui-menu-item is-danger confirm-yes" data-label={confirmLabel} onclick={confirm}>
			<span class="ui-menu-item-label">{confirmLabel}</span>
		</button>
		<button type="button" role="menuitem" tabindex="-1" class="ui-menu-item confirm-no" data-label="Cancel" onclick={cancel}>
			<span class="ui-menu-item-label">Cancel</span>
		</button>
	</div>
{:else}
	<button bind:this={startEl} type="button" role="menuitem" tabindex="-1" class="ui-menu-item is-danger" data-label={label} onclick={begin}>
		{#if Icon}<Icon size={16} class="ui-menu-item-icon" aria-hidden="true" />{/if}
		<span class="ui-menu-item-label">{label}</span>
	</button>
{/if}

<style>
	.confirm-row { display: flex; gap: 4px; }
	/* begin() focuses this row at once, so its resting look is also its focused look: the .ui-btn--danger
	   recipe (--on-danger on --danger-fill, 5:1 or more), with an --on-danger ring for keyboard focus. */
	.confirm-yes,
	.confirm-yes:hover,
	.confirm-yes:focus { flex: 1 1 auto; background: var(--danger-fill); color: var(--on-danger); font-weight: var(--weight-medium); }
	.confirm-yes:focus-visible { outline: 2px solid var(--on-danger); outline-offset: -4px; }
	.confirm-no { flex: 0 0 auto; width: auto; }
</style>
