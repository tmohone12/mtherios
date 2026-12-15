<script lang="ts">
	import { Ellipsis, Image, RotateCcw, Scissors, Trash2 } from 'lucide-svelte';
	import type { StoryEntry } from '$lib/types';
	import { IconButton, Menu, MenuItem } from '$lib/components/ui';

	type Props = {
		entry: StoryEntry;
		/** Player moves and narration can cut the transcript from here; system lines cannot. */
		canDeleteFrom?: boolean;
		/** Asks for confirmation; the transcript owns the ConfirmDialog and its notice. */
		ondelete: (entry: StoryEntry) => void;
		ondeletefrom?: (entry: StoryEntry) => void;
		/** Only the story's latest reply can be rewritten; the composer takes over from here. */
		onrewrite?: (entry: StoryEntry) => void;
		onillustrate?: (entry: StoryEntry) => void;
	};

	let { entry, canDeleteFrom = true, ondelete, ondeletefrom, onrewrite, onillustrate }: Props = $props();
</script>

<!-- One quiet ⋯ per message: faint on touch, shown on hover or keyboard focus on desktop (.reveal). -->
<Menu label="Message actions">
	{#snippet trigger({ props })}<IconButton label="Message actions" icon={Ellipsis} size="sm" class="reveal message-actions" {...props} />{/snippet}
	{#if onillustrate}
		<MenuItem label="Illustrate this passage" icon={Image} onselect={() => onillustrate(entry)} />
	{/if}
	{#if onrewrite}
		<MenuItem label="Rewrite this reply…" icon={RotateCcw} hint="Send your move again with a note for the GM" onselect={() => onrewrite(entry)} />
	{/if}
	<MenuItem label="Delete message" icon={Trash2} tone="danger" onselect={() => ondelete(entry)} />
	{#if canDeleteFrom && ondeletefrom}
		<MenuItem label="Delete from here onward…" icon={Scissors} tone="danger" onselect={() => ondeletefrom(entry)} />
	{/if}
</Menu>
