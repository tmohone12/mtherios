<script module lang="ts">
	/** Strings as-is; everything else as indented JSON, falling back to String() for cycles. */
	export function formatCode(value: unknown): string {
		if (typeof value === 'string') return value;
		try {
			return JSON.stringify(value, null, 2) ?? String(value);
		} catch {
			return String(value);
		}
	}
</script>

<script lang="ts">
	import { Check, Copy } from 'lucide-svelte';
	import Disclosure from './Disclosure.svelte';
	import IconButton from './IconButton.svelte';

	type Props = {
		value: unknown;
		label?: string;
		/** Starts behind a closed Disclosure; false shows the block with a plain label row. */
		collapsed?: boolean;
		copy?: boolean;
		/** CSS length for the scrolling block, such as '20rem'. */
		maxHeight?: string;
		class?: string;
	};

	let { value, label = 'Raw JSON', collapsed = true, copy = true, maxHeight = '24rem', class: className = '' }: Props = $props();

	const text = $derived(formatCode(value));
	let copied = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function copyText() {
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			clearTimeout(timer);
			timer = setTimeout(() => (copied = false), 2000);
		} catch {
			copied = false;
		}
	}

	$effect(() => () => clearTimeout(timer));
</script>

{#snippet block()}
	<div class="code-wrap">
		<pre class="ui-code" style:max-height={maxHeight}>{text}</pre>
		{#if copy}
			<IconButton label={copied ? 'Copied' : `Copy ${label}`} icon={copied ? Check : Copy} size="sm" class="code-copy" onclick={copyText} />
		{/if}
	</div>
{/snippet}

{#if collapsed}
	<Disclosure summary={label} quiet class={className}>{@render block()}</Disclosure>
{:else}
	<div class="code-open {className}">
		<p class="ui-label">{label}</p>
		{@render block()}
	</div>
{/if}

<style>
	.code-wrap { position: relative; min-width: 0; }
	.code-wrap :global(.code-copy) { position: absolute; top: 4px; right: 4px; background: var(--bg-secondary); }
	.code-wrap .ui-code { padding-right: 44px; }
	.code-open { display: grid; gap: 6px; min-width: 0; }
</style>
