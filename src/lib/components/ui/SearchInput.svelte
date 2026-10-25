<script lang="ts">
	import { untrack } from 'svelte';
	import { Search, X } from 'lucide-svelte';

	type Props = {
		value: string;
		/** Accessible name of the field. */
		label: string;
		placeholder?: string;
		/** Milliseconds to wait before updating value while typing (0 = immediately). */
		debounce?: number;
		/** Enter submits immediately with the current text. */
		onsubmit?: (query: string) => void;
		element?: HTMLInputElement | null;
		class?: string;
	};

	let { value = $bindable(''), label, placeholder, debounce = 0, onsubmit, element = $bindable(null), class: className = '' }: Props = $props();

	let draft = $state(untrack(() => value));
	let emitted = untrack(() => value);
	let timer: ReturnType<typeof setTimeout> | undefined;

	// Follow outside changes to value (a reset elsewhere) without fighting the user's typing.
	$effect(() => {
		if (value !== emitted) {
			emitted = value;
			draft = value;
		}
	});

	function emit(next: string) {
		clearTimeout(timer);
		emitted = next;
		value = next;
	}

	function onInput(event: Event & { currentTarget: HTMLInputElement }) {
		draft = event.currentTarget.value;
		if (debounce > 0) {
			clearTimeout(timer);
			const next = draft;
			timer = setTimeout(() => emit(next), debounce);
		} else emit(draft);
	}

	function onKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			emit(draft);
			onsubmit?.(draft);
		} else if (event.key === 'Escape' && draft) {
			// Clear first; a second Escape reaches the surrounding sheet or menu.
			event.preventDefault();
			event.stopPropagation();
			clear(false);
		}
	}

	function clear(refocus = true) {
		draft = '';
		emit('');
		if (refocus) element?.focus();
	}

	$effect(() => () => clearTimeout(timer));
</script>

<div class="search {className}">
	<Search size={16} class="search-icon" aria-hidden="true" />
	<input
		bind:this={element}
		type="search"
		class="ui-input search-input"
		aria-label={label}
		{placeholder}
		value={draft}
		autocomplete="off"
		spellcheck="false"
		enterkeyhint="search"
		oninput={onInput}
		onkeydown={onKeydown}
	/>
	{#if draft}
		<button type="button" class="search-clear" aria-label="Clear search" title="Clear search" onclick={() => clear()}><X size={14} aria-hidden="true" /></button>
	{/if}
</div>

<style>
	.search { position: relative; display: flex; align-items: center; min-width: 0; }
	.search :global(.search-icon) { position: absolute; left: 10px; color: var(--text-muted); pointer-events: none; }
	.search-input { padding-left: 34px; padding-right: 34px; }
	.search-input::-webkit-search-cancel-button { display: none; appearance: none; }
	.search-clear { position: absolute; right: 4px; display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--r-sm); color: var(--text-muted); }
	.search-clear:hover { background: var(--tint-2); color: var(--text-primary); }
	/* A full 44px target on phone and touch; the field is 44px tall there too. */
	@media (max-width: 639px), (pointer: coarse) {
		.search-input { padding-right: var(--tap); }
		.search-clear { right: 0; width: var(--tap); height: var(--tap); }
	}
</style>
