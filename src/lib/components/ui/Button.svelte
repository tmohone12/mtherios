<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAnchorAttributes, HTMLButtonAttributes } from 'svelte/elements';
	import { Loader2 } from 'lucide-svelte';
	import type { IconComponent } from './types';

	type Props = Omit<HTMLButtonAttributes, 'type' | 'disabled' | 'onclick' | 'children' | 'class'> & {
		variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
		size?: 'sm' | 'md';
		icon?: IconComponent;
		iconEnd?: IconComponent;
		/** Shows a spinner in place of the icon, sets aria-busy and keeps the button's width. */
		loading?: boolean;
		/** Renders an <a> instead of a <button>. */
		href?: string;
		type?: 'button' | 'submit' | 'reset';
		disabled?: boolean;
		onclick?: (event: MouseEvent) => void;
		element?: HTMLElement | null;
		class?: string;
		children: Snippet;
	};

	let {
		variant = 'secondary',
		size = 'md',
		icon: Icon,
		iconEnd: IconEnd,
		loading = false,
		href,
		type = 'button',
		disabled = false,
		onclick,
		element = $bindable(null),
		class: className = '',
		children,
		...rest
	}: Props = $props();

	// rest is typed for <button>; the shared attributes (aria-*, data-*, title…) suit <a> too.
	const anchorRest = $derived(rest as unknown as HTMLAnchorAttributes);
	const iconSize = $derived(size === 'sm' ? 14 : 16);
	const classes = $derived(['ui-btn', `ui-btn--${variant}`, size === 'sm' && 'ui-btn--sm', loading && !Icon && 'is-loading', className].filter(Boolean).join(' '));

	function handleClick(event: MouseEvent) {
		if (loading || (href && disabled)) {
			event.preventDefault();
			return;
		}
		onclick?.(event);
	}
</script>

{#snippet content()}
	{#if loading && Icon}
		<Loader2 size={iconSize} class="animate-spin" aria-hidden="true" />
	{:else if Icon}
		<Icon size={iconSize} aria-hidden="true" />
	{/if}
	<span class="ui-btn-label">{@render children()}</span>
	{#if IconEnd}<IconEnd size={iconSize} aria-hidden="true" />{/if}
	{#if loading && !Icon}
		<span class="ui-btn-overlay" aria-hidden="true"><Loader2 size={iconSize} class="animate-spin" /></span>
	{/if}
{/snippet}

{#if href}
	<a
		bind:this={element}
		href={disabled ? undefined : href}
		class={classes}
		aria-disabled={disabled || loading || undefined}
		aria-busy={loading || undefined}
		onclick={handleClick}
		{...anchorRest}
	>{@render content()}</a>
{:else}
	<button
		bind:this={element}
		{type}
		class={classes}
		{disabled}
		aria-disabled={loading || undefined}
		aria-busy={loading || undefined}
		onclick={handleClick}
		{...rest}
	>{@render content()}</button>
{/if}

<style>
	.ui-btn-label { display: inline-flex; align-items: center; min-width: 0; }
	.is-loading .ui-btn-label { visibility: hidden; }
	.ui-btn-overlay { position: absolute; inset: 0; display: grid; place-items: center; }
</style>
