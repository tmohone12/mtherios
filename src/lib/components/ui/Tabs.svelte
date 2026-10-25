<script module lang="ts">
	import type { IconComponent } from './types';

	export interface TabItem {
		id: string;
		label: string;
		icon?: IconComponent;
		count?: number;
		dot?: 'warn' | 'error';
		hidden?: boolean;
		disabled?: boolean;
	}

	/** The id Tabs gives each tab, so a panel can use aria-labelledby="{tabElementId(panelId, value)}". */
	export function tabElementId(prefix: string, id: string): string {
		return `${prefix}-tab-${id}`;
	}
</script>

<script lang="ts">
	import { nextTabId, rovingTabId } from './tabsKeyboard';

	type Props = {
		label: string;
		items: TabItem[];
		value: string;
		/** id of the role=tabpanel these tabs control; also prefixes the tab ids. */
		panelId?: string;
		/** Runs before the value changes; return false to keep the current tab (an unsaved-work guard). */
		onchange?: (id: string) => void | boolean;
		class?: string;
	};

	let { label, items, value = $bindable(), panelId, onchange, class: className = '' }: Props = $props();

	const uid = $props.id();
	const prefix = $derived(panelId ?? uid);
	const visible = $derived(items.filter(item => !item.hidden));
	const focusId = $derived(rovingTabId(visible, value));
	let list: HTMLElement | null = $state(null);
	let fade: 'none' | 'start' | 'end' | 'both' = $state('none');

	const DOT_TEXT = { warn: 'needs attention', error: 'error' } as const;

	function select(id: string): boolean {
		if (id === value) return true;
		if (onchange?.(id) === false) return false;
		value = id;
		return true;
	}

	function onKeydown(event: KeyboardEvent, currentId: string) {
		const next = nextTabId(visible, currentId, event.key);
		if (next === null) return;
		event.preventDefault();
		list?.querySelector<HTMLElement>(`#${CSS.escape(tabElementId(prefix, next))}`)?.focus();
		select(next);
	}

	function updateFade() {
		if (!list) return;
		const { scrollLeft, scrollWidth, clientWidth } = list;
		const start = scrollLeft > 1;
		const end = scrollLeft + clientWidth < scrollWidth - 1;
		fade = start && end ? 'both' : start ? 'start' : end ? 'end' : 'none';
	}

	// Keep the selected tab in view and the edge fades current.
	$effect(() => {
		void value;
		if (!list) return;
		const selected = list.querySelector<HTMLElement>('[aria-selected="true"]');
		if (selected) {
			const bounds = list.getBoundingClientRect();
			const tab = selected.getBoundingClientRect();
			if (tab.left < bounds.left) list.scrollLeft -= bounds.left - tab.left + 16;
			else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right + 16;
		}
		updateFade();
	});

	$effect(() => {
		if (!list || typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(updateFade);
		observer.observe(list);
		return () => observer.disconnect();
	});
</script>

<div bind:this={list} class="ui-tabs {className}" role="tablist" aria-label={label} data-fade={fade === 'none' ? undefined : fade} onscroll={updateFade}>
	{#each visible as item (item.id)}
		<button
			type="button"
			role="tab"
			id={tabElementId(prefix, item.id)}
			class="ui-tab"
			aria-selected={item.id === value}
			aria-controls={panelId}
			tabindex={item.id === focusId ? 0 : -1}
			disabled={item.disabled}
			onclick={() => select(item.id)}
			onkeydown={(event) => onKeydown(event, item.id)}
		>
			{#if item.icon}<item.icon size={16} aria-hidden="true" />{/if}
			<span>{item.label}</span>
			{#if item.count !== undefined}<span class="ui-tab-count">{item.count}</span>{/if}
			{#if item.dot}<span class="tab-dot status-dot is-{item.dot}" aria-hidden="true"></span><span class="sr-only">({DOT_TEXT[item.dot]})</span>{/if}
		</button>
	{/each}
</div>

<style>
	.tab-dot { width: 7px; height: 7px; }
</style>
