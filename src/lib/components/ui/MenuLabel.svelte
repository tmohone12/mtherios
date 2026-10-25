<script lang="ts">
	/** A 12px muted, sentence-case group label inside a Menu. */
	let { text }: { text: string } = $props();
</script>

<div class="ui-menu-label" role="presentation">{text}</div>
