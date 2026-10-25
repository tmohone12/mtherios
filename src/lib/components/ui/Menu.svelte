<script module lang="ts">
	import type { Attachment } from 'svelte/attachments';

	/** Spread these onto the caller's own trigger button (`<IconButton {...props} />` or `<button {...props}>`). */
	export interface MenuTriggerProps {
		'aria-haspopup': 'menu';
		'aria-expanded': boolean;
		'aria-controls': string | undefined;
		onclick: (event: MouseEvent) => void;
		onkeydown: (event: KeyboardEvent) => void;
		[key: symbol]: Attachment<HTMLElement>;
	}
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import { createAttachmentKey } from 'svelte/attachments';
	import { fade, fly } from 'svelte/transition';
	import { dismissable, place, portal, type Placement } from './actions';
	import { media } from './media.svelte';
	import { setMenuContext } from './menuContext';

	type Props = {
		/** Accessible name of the menu (and the title of the phone action sheet). */
		label: string;
		/** Renders the caller's trigger; spread `props` onto it so the caller keeps its own aria-label. */
		trigger: Snippet<[{ props: MenuTriggerProps; open: boolean }]>;
		children: Snippet;
		placement?: Placement;
		/** Below 640px the menu renders as a bottom action sheet. */
		sheetOnPhone?: boolean;
		open?: boolean;
		class?: string;
	};

	let { label, trigger, children, placement = 'bottom-end', sheetOnPhone = true, open = $bindable(false), class: className = '' }: Props = $props();

	const uid = $props.id();
	const menuId = `${uid}-menu`;
	const attachKey = createAttachmentKey();
	let triggerEl: HTMLElement | null = null;
	let menuEl: HTMLElement | null = $state(null);
	let focusOnOpen: 'first' | 'last' = 'first';
	let typeahead = '';
	let typeaheadTimer: ReturnType<typeof setTimeout> | undefined;

	const asSheet = $derived(sheetOnPhone && media.phone);
	const duration = $derived(media.reducedMotion ? 0 : asSheet ? 260 : 120);

	setMenuContext({
		close: () => close(true),
		get sheet() {
			return asSheet;
		},
	});

	const captureTrigger: Attachment<HTMLElement> = (node) => {
		triggerEl = node;
		return () => {
			if (triggerEl === node) triggerEl = null;
		};
	};

	function openMenu(focus: 'first' | 'last') {
		focusOnOpen = focus;
		open = true;
	}

	function close(returnFocus: boolean) {
		if (!open) return;
		open = false;
		if (returnFocus) triggerEl?.focus();
	}

	function onTriggerKeydown(event: KeyboardEvent) {
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		openMenu(event.key === 'ArrowUp' ? 'last' : 'first');
	}

	const triggerProps: MenuTriggerProps = $derived({
		'aria-haspopup': 'menu',
		'aria-expanded': open,
		'aria-controls': open ? menuId : undefined,
		onclick: () => (open ? close(true) : openMenu('first')),
		onkeydown: onTriggerKeydown,
		[attachKey]: captureTrigger,
	});

	function menuItems(): HTMLElement[] {
		if (!menuEl) return [];
		return [...menuEl.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')]
			.filter(item => !(item instanceof HTMLButtonElement && item.disabled) && item.getClientRects().length > 0);
	}

	function itemText(item: HTMLElement): string {
		return (item.dataset.label ?? item.textContent ?? '').trim().toLowerCase();
	}

	function onMenuKeydown(event: KeyboardEvent) {
		const items = menuItems();
		if (!items.length) return;
		const index = items.indexOf(document.activeElement as HTMLElement);
		const focusAt = (next: number) => {
			event.preventDefault();
			items[(next + items.length) % items.length].focus();
		};
		if (event.key === 'ArrowDown') focusAt(index + 1);
		else if (event.key === 'ArrowUp') focusAt(index < 0 ? items.length - 1 : index - 1);
		else if (event.key === 'Home') focusAt(0);
		else if (event.key === 'End') focusAt(items.length - 1);
		else if (event.key === 'Tab') {
			event.preventDefault();
			close(true);
		} else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !(event.key === ' ' && !typeahead)) {
			typeahead += event.key.toLowerCase();
			clearTimeout(typeaheadTimer);
			typeaheadTimer = setTimeout(() => (typeahead = ''), 500);
			// A new search starts after the focused item; a longer one may stay on it.
			const start = typeahead.length > 1 ? Math.max(index, 0) : index + 1;
			for (let offset = 0; offset < items.length; offset += 1) {
				const item = items[(start + offset) % items.length];
				if (itemText(item).startsWith(typeahead)) {
					item.focus();
					break;
				}
			}
		}
	}

	$effect(() => {
		if (!open || !menuEl) return;
		const floating = menuEl;
		const sheet = asSheet;
		if (!sheet && triggerEl) place(triggerEl, floating, placement);
		const items = menuItems();
		const target = focusOnOpen === 'last' ? items[items.length - 1] : items[0];
		(target ?? floating).focus({ preventScroll: true });
		if (sheet) return;
		const reposition = () => {
			if (triggerEl?.isConnected) place(triggerEl, floating, placement);
		};
		window.addEventListener('resize', reposition);
		window.addEventListener('scroll', reposition, true);
		return () => {
			window.removeEventListener('resize', reposition);
			window.removeEventListener('scroll', reposition, true);
		};
	});

	$effect(() => () => clearTimeout(typeaheadTimer));
</script>

{@render trigger({ props: triggerProps, open })}

{#if open}
	<div class="ui-menu-root" class:is-sheet={asSheet} use:portal>
		{#if asSheet}
			<button type="button" class="ui-menu-scrim" tabindex="-1" aria-label="Close menu" onclick={() => close(true)} transition:fade={{ duration }}></button>
		{/if}
		<div
			bind:this={menuEl}
			id={menuId}
			role="menu"
			aria-label={label}
			tabindex="-1"
			class="ui-menu {className}"
			class:ui-menu--sheet={asSheet}
			onkeydown={onMenuKeydown}
			use:dismissable={{ onDismiss: (reason) => close(reason === 'escape'), ignore: () => [triggerEl], outside: !asSheet }}
			transition:fly={{ y: asSheet ? 48 : -4, duration }}
		>
			{#if asSheet}
				<div class="ui-menu-handle" aria-hidden="true"></div>
				<div class="ui-menu-label ui-menu-sheet-title" aria-hidden="true">{label}</div>
			{/if}
			{@render children()}
		</div>
	</div>
{/if}

<style>
	.ui-menu-root { position: fixed; top: 0; left: 0; z-index: calc(var(--z-dialog) + 10); }
	.ui-menu-root.is-sheet {
		top: var(--visual-viewport-offset-top, 0px);
		right: 0;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		height: var(--visual-viewport-height, 100dvh);
	}
	.ui-menu-scrim { position: absolute; inset: 0; background: var(--bg-scrim); cursor: default; }
	.ui-menu:focus { outline: none; }
	.ui-menu--sheet {
		position: relative;
		width: 100%;
		max-width: none;
		/* Clear the status bar in the standalone PWA (viewport-fit=cover, black-translucent). */
		max-height: calc(var(--visual-viewport-height, 100dvh) - max(24px, env(safe-area-inset-top, 0px) + 8px));
		padding: 6px 8px max(8px, env(safe-area-inset-bottom, 0px));
		border-radius: var(--r-sheet) var(--r-sheet) 0 0;
		box-shadow: var(--elevation-sheet);
	}
	.ui-menu-handle { width: 36px; height: 4px; margin: 2px auto 6px; border-radius: var(--r-full); background: var(--border-primary); }
	.ui-menu-sheet-title { padding-top: 2px; }
</style>
