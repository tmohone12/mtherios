/**
 * Svelte actions and helpers shared by ui/Sheet, ui/Menu and the composer.
 * Dependency-free; nothing here touches the DOM at import time.
 */
import type { ActionReturn } from 'svelte/action';

const FOCUSABLE = [
	'a[href]',
	'button:not(:disabled)',
	'input:not(:disabled):not([type="hidden"])',
	'select:not(:disabled)',
	'textarea:not(:disabled)',
	'summary',
	'[contenteditable="true"]',
	'[tabindex]:not([tabindex="-1"])',
].join(', ');

function isVisible(element: HTMLElement): boolean {
	return element.getClientRects().length > 0;
}

/** Keyboard-reachable descendants of node, in DOM order. */
export function focusableWithin(node: HTMLElement): HTMLElement[] {
	return [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(element => isVisible(element) && !element.closest('[inert]'));
}

export interface FocusTrapOptions {
	/** Selectors tried in order for the first focus; falls back to the first focusable, then the node. */
	initial?: string | string[];
}

function focusInitial(node: HTMLElement, initial: FocusTrapOptions['initial']) {
	if (node.contains(document.activeElement) && document.activeElement !== node) return;
	for (const selector of Array.isArray(initial) ? initial : initial ? [initial] : []) {
		const match = [...node.querySelectorAll<HTMLElement>(selector)].find(isVisible);
		if (match) {
			match.focus({ preventScroll: true });
			return;
		}
	}
	const first = focusableWithin(node)[0];
	if (first) first.focus({ preventScroll: true });
	else {
		if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1');
		node.focus({ preventScroll: true });
	}
}

/** Moves focus inside node on mount and keeps Tab and Shift+Tab inside it. Restoring focus is the caller's job. */
export function focusTrap(node: HTMLElement, options: FocusTrapOptions = {}): ActionReturn<FocusTrapOptions> {
	let current = options;
	const frame = requestAnimationFrame(() => focusInitial(node, current.initial));
	function onKeydown(event: KeyboardEvent) {
		if (event.key !== 'Tab' || event.defaultPrevented) return;
		const items = focusableWithin(node);
		if (!items.length) {
			event.preventDefault();
			node.focus();
			return;
		}
		const first = items[0];
		const last = items[items.length - 1];
		const active = document.activeElement;
		const outside = !(active instanceof Node) || !node.contains(active);
		if (event.shiftKey && (active === first || active === node || outside)) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (active === last || outside)) {
			event.preventDefault();
			first.focus();
		}
	}
	node.addEventListener('keydown', onKeydown);
	return {
		update(next) {
			current = next ?? {};
		},
		destroy() {
			cancelAnimationFrame(frame);
			node.removeEventListener('keydown', onKeydown);
		},
	};
}

export type DismissReason = 'escape' | 'outside';

export interface DismissableOptions {
	onDismiss: (reason: DismissReason) => void;
	/** Elements that never count as outside, such as the trigger that toggles the layer. */
	ignore?: () => Array<HTMLElement | null | undefined>;
	/** Dismiss on a pointerdown outside the node (default true). Sheets pass false and use their scrim. */
	outside?: boolean;
	/** Dismiss on Escape when this is the top layer (default true). */
	escape?: boolean;
}

interface Layer {
	node: HTMLElement;
	options: DismissableOptions;
}

const layers: Layer[] = [];

function onDocumentKeydown(event: KeyboardEvent) {
	if (event.key !== 'Escape' || event.defaultPrevented) return;
	const top = layers[layers.length - 1];
	if (!top || top.options.escape === false) return;
	event.preventDefault();
	top.options.onDismiss('escape');
}

function onDocumentPointerdown(event: PointerEvent) {
	const target = event.target;
	if (!(target instanceof Node)) return;
	for (const layer of [...layers].reverse()) {
		if (layer.options.outside === false) continue;
		if (layer.node.contains(target)) continue;
		if ((layer.options.ignore?.() ?? []).some(element => element?.contains(target))) continue;
		layer.options.onDismiss('outside');
	}
}

function listen(on: boolean) {
	if (on) {
		document.addEventListener('keydown', onDocumentKeydown);
		document.addEventListener('pointerdown', onDocumentPointerdown, true);
	} else {
		document.removeEventListener('keydown', onDocumentKeydown);
		document.removeEventListener('pointerdown', onDocumentPointerdown, true);
	}
}

/**
 * Registers node as a dismissable layer. Escape reaches only the most recently opened layer, and a
 * pointerdown outside a layer (and its ignore list) dismisses it. Handlers that already called
 * preventDefault on Escape, such as a search field clearing itself, win.
 */
export function dismissable(node: HTMLElement, options: DismissableOptions): ActionReturn<DismissableOptions> {
	const layer: Layer = { node, options };
	layers.push(layer);
	if (layers.length === 1) listen(true);
	return {
		update(next) {
			layer.options = next;
		},
		destroy() {
			const index = layers.indexOf(layer);
			if (index >= 0) layers.splice(index, 1);
			if (layers.length === 0) listen(false);
		},
	};
}

export interface AutoGrowOptions {
	minRows?: number;
	maxRows?: number;
	/** Pass the bound value so programmatic changes (such as clearing after submit) resize too. */
	value?: unknown;
}

/**
 * The height autoGrow gives a textarea: its content between minRows and maxRows, and never past the element's own
 * CSS max-height (for example a share of the visible viewport), so it scrolls instead of pushing controls away.
 */
export function autoGrowHeight(input: { line: number; chrome: number; content: number; minRows?: number; maxRows?: number; cssMaxHeight?: number | null }): { height: number; scroll: boolean } {
	const minRows = Math.max(1, input.minRows ?? 1);
	const rowMax = input.line * Math.max(minRows, input.maxRows ?? 8) + input.chrome;
	const cssMax = input.cssMaxHeight != null && Number.isFinite(input.cssMaxHeight) && input.cssMaxHeight > 0 ? input.cssMaxHeight : Infinity;
	const max = Math.min(rowMax, cssMax);
	const min = Math.min(input.line * minRows + input.chrome, max);
	return { height: Math.min(max, Math.max(min, input.content)), scroll: input.content > max };
}

/** Grows a textarea with its content between minRows and maxRows (and its CSS max-height), then scrolls. */
export function autoGrow(node: HTMLTextAreaElement, options: AutoGrowOptions = {}): ActionReturn<AutoGrowOptions> {
	let current = options;
	function resize() {
		const style = getComputedStyle(node);
		const fontSize = parseFloat(style.fontSize) || 16;
		const line = parseFloat(style.lineHeight) || fontSize * 1.5;
		const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
		const chrome = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + borders;
		node.style.height = 'auto';
		const { height, scroll } = autoGrowHeight({
			line,
			chrome,
			content: node.scrollHeight + borders,
			minRows: current.minRows,
			maxRows: current.maxRows,
			// 'none' parses to NaN and is ignored.
			cssMaxHeight: parseFloat(style.maxHeight),
		});
		node.style.height = `${height}px`;
		node.style.overflowY = scroll ? 'auto' : 'hidden';
	}
	// A CSS max-height tied to the visible viewport changes when the phone keyboard opens or the window resizes.
	const viewport = window.visualViewport;
	node.addEventListener('input', resize);
	window.addEventListener('resize', resize);
	viewport?.addEventListener('resize', resize);
	resize();
	return {
		update(next) {
			current = next ?? {};
			resize();
		},
		destroy() {
			node.removeEventListener('input', resize);
			window.removeEventListener('resize', resize);
			viewport?.removeEventListener('resize', resize);
		},
	};
}

export interface SentinelOptions {
	onVisible: () => void;
	rootMargin?: string;
	/** Checked on every intersection; return false while a load is in flight. */
	enabled?: () => boolean;
	root?: Element | null;
}

/** Calls onVisible when node scrolls into view (IntersectionObserver), for auto-loading. */
export function sentinel(node: Element, options: SentinelOptions): ActionReturn<SentinelOptions> {
	let current = options;
	let observer: IntersectionObserver | null = null;
	function observe() {
		observer?.disconnect();
		if (typeof IntersectionObserver === 'undefined') return;
		observer = new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting) && (current.enabled?.() ?? true)) current.onVisible();
		}, { root: current.root ?? null, rootMargin: current.rootMargin ?? '0px' });
		observer.observe(node);
	}
	observe();
	return {
		update(next) {
			const recreate = next.rootMargin !== current.rootMargin || next.root !== current.root;
			current = next;
			if (recreate) observe();
		},
		destroy() {
			observer?.disconnect();
		},
	};
}

export type Placement = 'bottom-end' | 'bottom-start' | 'top-end' | 'top-start';

export interface PlacementRect {
	top: number;
	left: number;
	right: number;
	bottom: number;
}

/**
 * Pure flip-and-shift: places a floating box of `size` next to `anchor` inside `viewport`.
 * Flips to the other side when the preferred side is too short and the other has more room,
 * then shifts the box so it stays `margin` px inside the viewport.
 */
export function computePlacement(
	anchor: PlacementRect,
	size: { width: number; height: number },
	viewport: { width: number; height: number },
	placement: Placement = 'bottom-end',
	gap = 6,
	margin = 8,
): { top: number; left: number; placement: Placement } {
	const [preferred, align] = placement.split('-') as ['top' | 'bottom', 'start' | 'end'];
	const spaceBelow = viewport.height - anchor.bottom - gap - margin;
	const spaceAbove = anchor.top - gap - margin;
	let side = preferred;
	if (side === 'bottom' && size.height > spaceBelow && spaceAbove > spaceBelow) side = 'top';
	else if (side === 'top' && size.height > spaceAbove && spaceBelow > spaceAbove) side = 'bottom';
	const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
	const top = clamp(side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - size.height, margin, viewport.height - margin - size.height);
	const left = clamp(align === 'end' ? anchor.right - size.width : anchor.left, margin, viewport.width - margin - size.width);
	return { top, left, placement: `${side}-${align}` };
}

/** Positions floating (position: fixed) next to anchor with flip and shift. Returns the placement used. */
export function place(anchor: Element, floating: HTMLElement, placement: Placement = 'bottom-end'): Placement {
	const result = computePlacement(
		anchor.getBoundingClientRect(),
		{ width: floating.offsetWidth, height: floating.offsetHeight },
		{ width: window.innerWidth, height: window.innerHeight },
		placement,
	);
	floating.style.position = 'fixed';
	floating.style.top = `${Math.round(result.top)}px`;
	floating.style.left = `${Math.round(result.left)}px`;
	floating.dataset.placement = result.placement;
	return result.placement;
}

/**
 * Moves node to the end of document.body (or target) so fixed overlays escape transformed or
 * clipped ancestors. Use it on the single root element of an {#if} block. Svelte's delegated
 * events still reach it because they are also registered on the document.
 */
export function portal(node: HTMLElement, target: HTMLElement | null = null): ActionReturn<HTMLElement | null> {
	(target ?? document.body).appendChild(node);
	return {
		destroy() {
			if (node.isConnected) node.remove();
		},
	};
}

let scrollLocks = 0;
let previousOverflow = '';

/** Counted body scroll lock; the returned function releases this lock once. */
export function lockScroll(): () => void {
	if (typeof document === 'undefined') return () => {};
	if (scrollLocks === 0) {
		previousOverflow = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
	}
	scrollLocks += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		scrollLocks -= 1;
		if (scrollLocks === 0) document.body.style.overflow = previousOverflow;
	};
}
