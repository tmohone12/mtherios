<script lang="ts">
	import type { IconComponent } from './types';

	type Item = {
		id: string;
		label: string;
		icon: IconComponent;
		active: boolean;
		onclick: (event: MouseEvent) => void;
		dot?: 'warn' | 'error';
		/** For an item that opens a menu (phone More): announced as a menu button with its expanded state. */
		menu?: { expanded: boolean; controls?: string };
	};

	type Props = {
		label: string;
		items: Item[];
		/** Also hidden automatically while the phone keyboard is open (body.keyboard-open). */
		hidden?: boolean;
	};

	let { label, items, hidden = false }: Props = $props();

	const DOT_TEXT = { warn: 'needs attention', error: 'error' } as const;
</script>

<!-- In normal flow at the bottom of the column, never fixed, so it cannot paint over the story. -->
<nav class="tabbar" aria-label={label} {hidden}>
	{#each items as item (item.id)}
		<button
			type="button"
			class="tabbar-item"
			class:is-active={item.active}
			aria-current={item.active ? 'page' : undefined}
			aria-haspopup={item.menu ? 'menu' : undefined}
			aria-expanded={item.menu ? item.menu.expanded : undefined}
			aria-controls={item.menu?.expanded ? item.menu.controls : undefined}
			onclick={item.onclick}
		>
			<span class="tabbar-icon">
				<item.icon size={20} aria-hidden="true" />
				{#if item.dot}<span class="tabbar-dot status-dot is-{item.dot}" aria-hidden="true"></span>{/if}
			</span>
			<span class="tabbar-label">{item.label}</span>
			{#if item.dot}<span class="sr-only">({DOT_TEXT[item.dot]})</span>{/if}
		</button>
	{/each}
</nav>

<style>
	.tabbar {
		display: flex;
		flex-shrink: 0;
		align-items: stretch;
		min-height: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px));
		padding-bottom: env(safe-area-inset-bottom, 0px);
		background: var(--bg-secondary);
		box-shadow: inset 0 1px 0 var(--border-secondary);
	}
	.tabbar[hidden] { display: none; }
	:global(body.keyboard-open) .tabbar { display: none; }
	.tabbar-item {
		display: flex;
		flex: 1 1 0;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 2px;
		min-width: 0;
		min-height: var(--tabbar-h);
		padding: 6px 4px;
		color: var(--text-muted);
		font: var(--weight-medium) var(--fs-12) / var(--lh-tight) var(--font-ui);
		transition: color var(--dur-1) var(--ease-out);
	}
	.tabbar-item.is-active { color: var(--text-accent); box-shadow: inset 0 2px var(--text-accent); background: linear-gradient(var(--accent-soft), transparent); }
	@media (max-width: 380px) { .tabbar-item { padding-inline: 1px; } .tabbar-item:nth-child(4) { flex-grow: 1.3; } }
	.tabbar-item:focus-visible { outline-offset: -4px; }
	.tabbar-icon { position: relative; display: inline-flex; }
	.tabbar-dot { position: absolute; top: -2px; right: -4px; width: 8px; height: 8px; box-shadow: 0 0 0 2px var(--bg-secondary); }
	.tabbar-label { max-width: 100%; text-align: center; white-space: normal; overflow-wrap: anywhere; }
</style>
