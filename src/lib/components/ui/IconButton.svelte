<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements';
	import type { DotState, IconComponent } from './types';

	type Props = Omit<HTMLButtonAttributes, 'type' | 'disabled' | 'onclick' | 'children' | 'class'> & {
		/** Required: used as both aria-label and title. */
		label: string;
		icon: IconComponent;
		variant?: 'ghost' | 'outline' | 'solid';
		/** 30 or 36px (40 or 44px on phone), with a 44px hit area on coarse pointers. */
		size?: 'sm' | 'md';
		pressed?: boolean;
		expanded?: boolean;
		dot?: DotState | null;
		disabled?: boolean;
		type?: 'button' | 'submit' | 'reset';
		onclick?: (event: MouseEvent) => void;
		element?: HTMLButtonElement | null;
		class?: string;
	};

	let {
		label,
		icon: Icon,
		variant = 'ghost',
		size = 'md',
		pressed,
		expanded,
		dot = null,
		disabled = false,
		type = 'button',
		onclick,
		element = $bindable(null),
		class: className = '',
		...rest
	}: Props = $props();

	const DOT_TEXT: Record<DotState, string> = { ok: 'ready', warn: 'needs attention', error: 'error' };
	const classes = $derived(['ui-icon-btn', variant !== 'outline' && `ui-icon-btn--${variant}`, size === 'sm' && 'ui-icon-btn--sm', className].filter(Boolean).join(' '));
</script>

<button
	bind:this={element}
	{type}
	class={classes}
	aria-label={dot ? `${label} (${DOT_TEXT[dot]})` : label}
	title={label}
	aria-pressed={pressed}
	aria-expanded={expanded}
	{disabled}
	{onclick}
	{...rest}
>
	<Icon size={size === 'sm' ? 16 : 18} aria-hidden="true" />
	{#if dot}<span class="icon-dot status-dot {dot === 'ok' ? 'is-ready' : `is-${dot}`}" aria-hidden="true"></span>{/if}
</button>

<style>
	.icon-dot { position: absolute; top: 5px; right: 5px; width: 8px; height: 8px; box-shadow: 0 0 0 2px var(--bg-primary); }
</style>
