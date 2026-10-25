<script lang="ts">
	import type { Snippet } from 'svelte';
	import { AlertTriangle, CheckCircle2, Info, OctagonAlert, X } from 'lucide-svelte';
	import IconButton from './IconButton.svelte';

	type Props = {
		tone?: 'info' | 'success' | 'warning' | 'danger';
		title?: string;
		/** banner: soft tone fill. inline: icon and text only. */
		variant?: 'banner' | 'inline';
		onDismiss?: () => void;
		actions?: Snippet;
		class?: string;
		children: Snippet;
	};

	let { tone = 'info', title, variant = 'banner', onDismiss, actions, class: className = '', children }: Props = $props();

	const ICONS = { info: Info, success: CheckCircle2, warning: AlertTriangle, danger: OctagonAlert } as const;
	const Icon = $derived(ICONS[tone]);
	const urgent = $derived(tone === 'warning' || tone === 'danger');
</script>

<div
	class="ui-notice ui-notice--{tone} {className}"
	class:ui-notice--inline={variant === 'inline'}
	role={urgent ? 'alert' : 'status'}
	aria-live={urgent ? undefined : 'polite'}
>
	<Icon size={16} class="ui-notice-icon" aria-hidden="true" />
	<div class="notice-content">
		{#if title}<p class="notice-title">{title}</p>{/if}
		<div class="notice-body">{@render children()}</div>
		{#if actions}<div class="notice-actions">{@render actions()}</div>{/if}
	</div>
	{#if onDismiss}<IconButton label="Dismiss" icon={X} size="sm" class="notice-dismiss" onclick={onDismiss} />{/if}
</div>

<style>
	.notice-content { display: grid; flex: 1 1 auto; gap: 2px; min-width: 0; }
	.notice-title { font-weight: var(--weight-strong); }
	.notice-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); }
	.ui-notice :global(.notice-dismiss) { margin: -6px -6px -6px 0; }
</style>
