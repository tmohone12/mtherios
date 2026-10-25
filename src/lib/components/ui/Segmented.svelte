<script lang="ts">
	import type { IconComponent } from './types';

	type Option = { value: string; label: string; icon?: IconComponent; hint?: string; disabled?: boolean };

	type Props = {
		/** Read before the options by screen readers; not shown. */
		label: string;
		options: Option[];
		value: string;
		size?: 'sm' | 'md';
		/** Runs before the value changes; return false to keep the current option. */
		onchange?: (value: string) => void | boolean;
		class?: string;
	};

	let { label, options, value = $bindable(), size = 'md', onchange, class: className = '' }: Props = $props();

	function choose(next: string) {
		if (next === value) return;
		if (onchange?.(next) === false) return;
		value = next;
	}
</script>

<!-- Buttons with aria-pressed inside a plain div: never role=group (a legacy phone rule dims those). -->
<div class="ui-segmented {className}" class:ui-segmented--sm={size === 'sm'}>
	<span class="sr-only">{label}</span>
	{#each options as option (option.value)}
		<button type="button" aria-pressed={option.value === value} title={option.hint} disabled={option.disabled} onclick={() => choose(option.value)}>
			{#if option.icon}<option.icon size={size === 'sm' ? 14 : 16} aria-hidden="true" />{/if}
			<span>{option.label}</span>
			{#if option.hint}<span class="sr-only">. {option.hint}</span>{/if}
		</button>
	{/each}
</div>
