<script lang="ts">
	import type { DotState, IconComponent } from './types';

	type Props = {
		icon: IconComponent;
		label: string;
		/** Adds aria-current="page". One active signal: fill, primary label, brass icon. */
		active?: boolean;
		/** Icon only, with the label as title and aria-label. */
		compact?: boolean;
		dot?: DotState | null;
		badge?: number;
		disabled?: boolean;
		onclick: () => void;
	};

	let { icon: Icon, label, active = false, compact = false, dot = null, badge, disabled = false, onclick }: Props = $props();

	const DOT_TEXT: Record<DotState, string> = { ok: 'ready', warn: 'needs attention', error: 'error' };
</script>

<button
	type="button"
	class="nav-item"
	class:is-active={active}
	class:is-compact={compact}
	aria-current={active ? 'page' : undefined}
	aria-label={compact ? label : undefined}
	title={compact ? label : undefined}
	{disabled}
	{onclick}
>
	<Icon size={18} class="nav-icon" aria-hidden="true" />
	{#if !compact}<span class="nav-label">{label}</span>{/if}
	{#if badge !== undefined && badge > 0}<span class="nav-badge">{badge}</span>{/if}
	{#if dot}<span class="nav-dot status-dot {dot === 'ok' ? 'is-ready' : `is-${dot}`}" aria-hidden="true"></span><span class="sr-only">({DOT_TEXT[dot]})</span>{/if}
</button>

<style>
	.nav-item {
		position: relative;
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		min-height: 42px;
		padding: 0 10px;
		border-radius: var(--r-md);
		color: var(--text-secondary);
		font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui);
		text-align: left;
		transition: background-color var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out);
	}
	.nav-item:hover:not(:disabled) { background: var(--bg-tertiary); color: var(--text-primary); }
	.nav-item:disabled { opacity: 0.45; }
	.nav-item :global(.nav-icon) { flex-shrink: 0; color: var(--text-muted); }
	.nav-item.is-active {
		background: linear-gradient(95deg, var(--accent-soft), color-mix(in srgb, var(--text-accent) 6%, transparent));
		color: var(--text-accent);
		box-shadow: inset 0 0 0 1px var(--story-rule);
	}
	.nav-item.is-active:not(.is-compact)::before { content: ''; position: absolute; width: 3px; height: 19px; border-radius: var(--r-sm); left: -1px; background: var(--text-accent); }
	.nav-item.is-active :global(.nav-icon) { color: var(--text-accent); }
	.nav-item.is-compact { justify-content: center; width: var(--tap); min-height: var(--tap); padding: 0; }
	.nav-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.nav-badge { flex-shrink: 0; min-width: 20px; padding: 0 6px; border-radius: var(--r-sm); background: var(--tint-2); color: var(--text-secondary); font-size: var(--fs-12); line-height: 20px; text-align: center; font-variant-numeric: tabular-nums; }
	.nav-dot { width: 8px; height: 8px; }
	.is-compact .nav-badge, .is-compact .nav-dot { position: absolute; top: 6px; right: 6px; }
	.is-compact .nav-badge { min-width: 16px; padding: 0 4px; line-height: 16px; }
	@media (pointer: coarse) { .nav-item { min-height: var(--tap); } }
</style>
