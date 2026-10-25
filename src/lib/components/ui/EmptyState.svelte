<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { IconComponent } from './types';

	type Props = {
		icon?: IconComponent;
		title: string;
		description?: string;
		actions?: Snippet;
		/** One quiet line for small lists instead of a centred block. */
		compact?: boolean;
		class?: string;
	};

	let { icon: Icon, title, description, actions, compact = false, class: className = '' }: Props = $props();
</script>

<div class="empty {className}" class:is-compact={compact}>
	{#if Icon}<span class="empty-icon" aria-hidden="true"><Icon size={compact ? 16 : 22} /></span>{/if}
	<div class="empty-text">
		<p class="empty-title">{title}</p>
		{#if description}<p class="empty-description">{description}</p>{/if}
	</div>
	{#if actions}<div class="empty-actions">{@render actions()}</div>{/if}
</div>

<style>
	.empty { display: grid; justify-items: center; gap: var(--space-3); padding: var(--space-10) var(--space-4); text-align: center; }
	.empty-icon { display: grid; place-items: center; width: 44px; height: 44px; border-radius: var(--r-full); background: var(--tint-1); color: var(--text-muted); }
	.empty-text { display: grid; gap: var(--space-1); max-width: 44ch; }
	.empty-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-display); }
	.empty-description { color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-2); margin-top: var(--space-1); }
	.empty.is-compact { display: flex; align-items: center; justify-items: start; gap: var(--space-2); padding: var(--space-2) 0; text-align: left; }
	.empty.is-compact .empty-icon { width: auto; height: auto; background: none; }
	.empty.is-compact .empty-title { color: var(--text-muted); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.empty.is-compact .empty-actions { margin: 0 0 0 auto; }
</style>
