<script lang="ts">
	import { Check } from 'lucide-svelte';
	import { getMenuContext } from './menuContext';
	import type { IconComponent } from './types';

	type Props = {
		label: string;
		icon?: IconComponent;
		/** Right-aligned 12px muted text, such as a shortcut or a count. */
		hint?: string;
		tone?: 'default' | 'danger';
		/** Set (true or false) to render a menuitemcheckbox. */
		checked?: boolean;
		disabled?: boolean;
		/** Keep the menu open after selecting. */
		keepOpen?: boolean;
		onselect: () => void;
	};

	let { label, icon: Icon, hint, tone = 'default', checked, disabled = false, keepOpen = false, onselect }: Props = $props();

	const menu = getMenuContext();
	const checkable = $derived(checked !== undefined);

	function select() {
		if (disabled) return;
		// Close first so focus is back on the trigger before onselect opens a dialog that captures it.
		if (!keepOpen) menu?.close();
		onselect();
	}
</script>

<button
	type="button"
	role={checkable ? 'menuitemcheckbox' : 'menuitem'}
	aria-checked={checkable ? Boolean(checked) : undefined}
	tabindex="-1"
	class="ui-menu-item"
	class:is-danger={tone === 'danger'}
	data-label={label}
	{disabled}
	onclick={select}
>
	{#if Icon}<Icon size={16} class="ui-menu-item-icon" aria-hidden="true" />{/if}
	<span class="ui-menu-item-label">{label}</span>
	{#if hint}<span class="ui-menu-item-hint">{hint}</span>{/if}
	{#if checkable}
		<span class="check" aria-hidden="true">{#if checked}<Check size={16} />{/if}</span>
	{/if}
</button>

<style>
	.check { display: inline-flex; flex-shrink: 0; width: 16px; margin-left: auto; color: var(--text-accent); }
	.ui-menu-item-hint + .check { margin-left: 0; }
</style>
