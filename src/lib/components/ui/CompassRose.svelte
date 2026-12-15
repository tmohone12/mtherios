<script lang="ts">
	let { size = 24 }: { size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 60 60" aria-hidden="true" focusable="false" fill="none" stroke="currentColor">
	<circle cx="30" cy="30" r="21" stroke-width="0.9" opacity=".65" />
	<circle cx="30" cy="30" r="17" stroke-width="0.8" stroke-dasharray="1 2" />
	<path d="M15 15 30 23 45 15 37 30 45 45 30 37 15 45 23 30Z" stroke-linejoin="round" stroke-width="1.2" />
	<path d="m30 2 5 23 23 5-23 5-5 23-5-23-23-5 23-5Z" stroke-linejoin="round" />
	<path fill="currentColor" stroke="none" d="M30 2v28l5-5Zm28 28H30l5 5ZM30 58V30l-5 5ZM2 30h28l-5-5Z" />
	<circle cx="30" cy="30" r="3.75" fill="currentColor" />
</svg>
