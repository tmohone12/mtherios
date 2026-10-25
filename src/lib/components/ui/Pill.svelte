<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { IconComponent, Tone } from './types';

	type Props = { tone?: Tone; icon?: IconComponent; title?: string; class?: string; children: Snippet };

	let { tone = 'neutral', icon: Icon, title, class: className = '', children }: Props = $props();
</script>

<span class="ui-pill {tone === 'neutral' ? '' : `ui-pill--${tone}`} {className}" {title}>
	{#if Icon}<Icon size={12} aria-hidden="true" />{/if}
	{@render children()}
</span>
