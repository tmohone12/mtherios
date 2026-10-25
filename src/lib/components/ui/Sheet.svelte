<script lang="ts">
	import type { Snippet } from 'svelte';
	import { tick } from 'svelte';
	import { cubicOut } from 'svelte/easing';
	import { fade, fly, scale } from 'svelte/transition';
	import { X } from 'lucide-svelte';
	import IconButton from './IconButton.svelte';
	import { dismissable, focusTrap, lockScroll, portal } from './actions';
	import { media } from './media.svelte';

	type Side = 'right' | 'bottom' | 'center';

	type Props = {
		open: boolean;
		onClose: () => void;
		title: string;
		subtitle?: string;
		/** auto = right drawer at 640px and up, bottom sheet below. */
		side?: 'auto' | Side;
		/** Right: 24/32/40/48rem. Center: 28/36/44/56rem. */
		size?: 'sm' | 'md' | 'lg' | 'xl';
		/** Return false to stay open. Escape, the scrim, the close button and swipe all pass through it. */
		beforeClose?: () => boolean;
		headerActions?: Snippet;
		/** Sticky under the header. */
		tabs?: Snippet;
		/** Sticky at the bottom, safe-area padded. */
		footer?: Snippet;
		/** Where focus goes on close; defaults to the element focused when the sheet opened. */
		returnFocus?: HTMLElement | null;
		/** Id of an element in the body that describes the dialog (an alertdialog's message), added to aria-describedby. */
		describedBy?: string;
		role?: 'dialog' | 'alertdialog';
		class?: string;
		children: Snippet;
	};

	let {
		open,
		onClose,
		title,
		subtitle,
		side = 'auto',
		size = 'md',
		beforeClose,
		headerActions,
		tabs,
		footer,
		returnFocus = null,
		describedBy,
		role = 'dialog',
		class: className = '',
		children,
	}: Props = $props();

	const uid = $props.id();
	const resolvedSide: Side = $derived(side === 'auto' ? (media.phone ? 'bottom' : 'right') : side);
	const describedByIds = $derived([subtitle ? `${uid}-subtitle` : '', describedBy ?? ''].filter(Boolean).join(' ') || undefined);
	const duration = $derived(media.reducedMotion ? 0 : 260);
	const FIELD = 'input:not(:disabled):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), select:not(:disabled), textarea:not(:disabled)';
	// On touch, focusing a field would raise the keyboard over the sheet, so start on the close button.
	const initialFocus = $derived(media.coarse ? ['[data-autofocus]', '[data-sheet-close]'] : ['[data-autofocus]', FIELD, '[data-sheet-close]']);

	let root: HTMLElement | null = $state(null);
	let panel: HTMLElement | null = $state(null);
	let dragOffset = $state(0);
	let opener: HTMLElement | null = null;
	let wasOpen = false;

	/** Runs beforeClose, then onClose. Returns whether the sheet is closing. */
	export function requestClose(): boolean {
		if (beforeClose && beforeClose() === false) return false;
		onClose();
		return true;
	}

	function restoreFocus() {
		const target = returnFocus ?? opener;
		opener = null;
		// The scrim counts as inside: a browser may focus it on click, and focus would otherwise fall to <body>.
		const focusedInside = () => document.activeElement === document.body || document.activeElement === null || Boolean((root ?? panel)?.contains(document.activeElement));
		const shouldRestore = focusedInside();
		void tick().then(() => {
			if (shouldRestore && target?.isConnected) target.focus({ preventScroll: true });
		});
	}

	$effect.pre(() => {
		if (open && !wasOpen) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (!open && wasOpen) restoreFocus();
		wasOpen = open;
	});

	$effect(() => () => {
		if (wasOpen) {
			wasOpen = false;
			restoreFocus();
		}
	});

	$effect(() => {
		if (!open) return;
		return lockScroll();
	});

	function panelTransition(node: Element, params: { side: Side; duration: number }) {
		if (params.side === 'center') return scale(node, { start: 0.97, opacity: 0, duration: Math.min(params.duration, 180), easing: cubicOut });
		return fly(node, params.side === 'right' ? { x: '100%', opacity: 1, duration: params.duration, easing: cubicOut } : { y: '100%', opacity: 1, duration: params.duration, easing: cubicOut });
	}

	/** Bottom sheet: drag the handle or header down past 96px, or fling it, to close. */
	function swipeToClose(node: HTMLElement) {
		let drag: { id: number; startY: number; startTime: number } | null = null;
		const interactive = 'button, a, input, select, textarea, summary, [role="tab"], [contenteditable="true"]';
		function down(event: PointerEvent) {
			if (resolvedSide !== 'bottom' || event.button !== 0) return;
			if (event.target instanceof Element && event.target.closest(interactive)) return;
			drag = { id: event.pointerId, startY: event.clientY, startTime: performance.now() };
			node.setPointerCapture(event.pointerId);
		}
		function move(event: PointerEvent) {
			if (drag && event.pointerId === drag.id) dragOffset = Math.max(0, event.clientY - drag.startY);
		}
		function up(event: PointerEvent) {
			if (!drag || event.pointerId !== drag.id) return;
			const distance = Math.max(0, event.clientY - drag.startY);
			const velocity = distance / Math.max(1, performance.now() - drag.startTime);
			drag = null;
			dragOffset = 0;
			if (event.type === 'pointerup' && (distance > 96 || (distance > 24 && velocity > 0.6))) requestClose();
		}
		node.addEventListener('pointerdown', down);
		node.addEventListener('pointermove', move);
		node.addEventListener('pointerup', up);
		node.addEventListener('pointercancel', up);
		return {
			destroy() {
				node.removeEventListener('pointerdown', down);
				node.removeEventListener('pointermove', move);
				node.removeEventListener('pointerup', up);
				node.removeEventListener('pointercancel', up);
			},
		};
	}
</script>

{#if open}
	<div bind:this={root} class="sheet-root sheet-root--{resolvedSide}" use:portal>
		<!-- pointerdown is cancelled so a click never moves focus onto the scrim; the click still closes. -->
		<button type="button" class="sheet-scrim" tabindex="-1" aria-label="Close {title}" onpointerdown={(event) => event.preventDefault()} onclick={() => requestClose()} transition:fade={{ duration: Math.min(duration, 200) }}></button>
		<div
			bind:this={panel}
			class="sheet sheet--{resolvedSide} sheet--{size} {className}"
			class:is-dragging={dragOffset > 0}
			{role}
			aria-modal="true"
			aria-labelledby="{uid}-title"
			aria-describedby={describedByIds}
			tabindex="-1"
			style:transform={dragOffset ? `translateY(${dragOffset}px)` : undefined}
			use:focusTrap={{ initial: initialFocus }}
			use:dismissable={{ onDismiss: () => requestClose(), outside: false }}
			transition:panelTransition={{ side: resolvedSide, duration }}
		>
			<header class="sheet-header" use:swipeToClose>
				{#if resolvedSide === 'bottom'}<div class="sheet-handle" aria-hidden="true"></div>{/if}
				<div class="sheet-heading">
					<h2 id="{uid}-title" class="sheet-title">{title}</h2>
					{#if subtitle}<p id="{uid}-subtitle" class="sheet-subtitle">{subtitle}</p>{/if}
				</div>
				{#if headerActions}<div class="sheet-actions">{@render headerActions()}</div>{/if}
				<IconButton label="Close" icon={X} onclick={() => requestClose()} data-sheet-close="" />
			</header>
			{#if tabs}<div class="sheet-tabs">{@render tabs()}</div>{/if}
			<div class="sheet-body">{@render children()}</div>
			{#if footer}<footer class="sheet-footer">{@render footer()}</footer>{/if}
		</div>
	</div>
{/if}

<style>
	.sheet-root {
		position: fixed;
		top: var(--visual-viewport-offset-top, 0px);
		left: 0;
		right: 0;
		z-index: var(--z-sheet);
		display: flex;
		height: var(--visual-viewport-height, 100dvh);
	}
	.sheet-root--right { justify-content: flex-end; }
	.sheet-root--bottom { align-items: flex-end; }
	.sheet-root--center { z-index: var(--z-dialog); align-items: center; justify-content: center; padding: var(--space-4); }
	.sheet-scrim { position: absolute; inset: 0; background: var(--bg-scrim); cursor: default; }

	.sheet {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		max-height: 100%;
		background: var(--bg-elevated);
		color: var(--text-primary);
		outline: none;
	}
	.sheet.is-dragging { transition: none; }
	.sheet--sm { --sheet-w: 24rem; }
	.sheet--md { --sheet-w: 32rem; }
	.sheet--lg { --sheet-w: 40rem; }
	.sheet--xl { --sheet-w: 48rem; }
	.sheet--right { width: min(100%, var(--sheet-w)); height: 100%; padding-top: env(safe-area-inset-top, 0px); box-shadow: var(--elevation-overlay); }
	.sheet--center { width: min(100%, var(--sheet-w)); max-height: min(100%, 52rem); border-radius: var(--r-lg); box-shadow: var(--elevation-overlay); }
	.sheet--center.sheet--sm { --sheet-w: 28rem; }
	.sheet--center.sheet--md { --sheet-w: 36rem; }
	.sheet--center.sheet--lg { --sheet-w: 44rem; }
	.sheet--center.sheet--xl { --sheet-w: 56rem; }
	/* Clear the status bar in the standalone PWA (viewport-fit=cover, black-translucent). */
	.sheet--bottom { width: 100%; max-height: calc(var(--visual-viewport-height, 100dvh) - max(24px, env(safe-area-inset-top, 0px) + 8px)); border-radius: var(--r-sheet) var(--r-sheet) 0 0; box-shadow: var(--elevation-sheet); transition: transform var(--dur-2) var(--ease-out); }

	.sheet-header { position: relative; display: flex; flex-shrink: 0; align-items: flex-start; gap: var(--space-3); padding: var(--space-4) var(--space-4) var(--space-3) var(--space-5); }
	.sheet--bottom .sheet-header { padding-top: var(--space-5); touch-action: none; }
	.sheet-handle { position: absolute; top: 8px; left: 50%; width: 36px; height: 4px; margin-left: -18px; border-radius: var(--r-full); background: var(--border-primary); }
	.sheet-heading { flex: 1 1 auto; min-width: 0; padding-top: 6px; }
	.sheet-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.sheet-subtitle { margin-top: var(--space-1); color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.sheet-actions { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-2); }
	.sheet-tabs { flex-shrink: 0; padding: 0 var(--space-5); }
	.sheet-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: var(--space-4) var(--space-5) var(--space-5); }
	.sheet--bottom .sheet-body:last-child { padding-bottom: max(var(--space-5), env(safe-area-inset-bottom, 0px)); }
	.sheet-footer { display: flex; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); padding: var(--space-3) var(--space-5) max(var(--space-3), env(safe-area-inset-bottom, 0px)); box-shadow: 0 -1px 0 var(--border-secondary); }

	@media (max-width: 639px) {
		.sheet-header { padding-inline: var(--space-4) var(--space-3); }
		.sheet-tabs, .sheet-body, .sheet-footer { padding-inline: var(--space-4); }
	}
</style>
