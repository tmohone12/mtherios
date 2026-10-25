<script lang="ts">
	import { Ellipsis, Scissors, Trash2 } from 'lucide-svelte';
	import type { StoryEntry } from '$lib/types';
	import { IconButton, Menu, MenuItem } from '$lib/components/ui';

	type Props = {
		entry: StoryEntry;
		/** Player moves and narration can cut the transcript from here; system lines cannot. */
		canDeleteFrom?: boolean;
		/** Asks for confirmation; the transcript owns the ConfirmDialog and its notice. */
		ondelete: (entry: StoryEntry) => void;
		ondeletefrom?: (entry: StoryEntry) => void;
	};

	let { entry, canDeleteFrom = true, ondelete, ondeletefrom }: Props = $props();
</script>

<!-- One quiet ⋯ per message: faint on touch, shown on hover or keyboard focus on desktop (.reveal). -->
<Menu label="Message actions">
	{#snippet trigger({ props })}<IconButton label="Message actions" icon={Ellipsis} size="sm" class="reveal message-actions" {...props} />{/snippet}
	<MenuItem label="Delete message" icon={Trash2} tone="danger" onselect={() => ondelete(entry)} />
	{#if canDeleteFrom && ondeletefrom}
		<MenuItem label="Delete from here onward…" icon={Scissors} tone="danger" onselect={() => ondeletefrom(entry)} />
	{/if}
</Menu>
