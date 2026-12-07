<script lang="ts">
	type Props = {
		name: string;
		src?: string | null;
		size?: 24 | 32 | 40 | 56 | 72 | 96 | 128 | 160;
		shape?: 'circle' | 'portrait';
		onerror?: (event: Event) => void;
		class?: string;
	};

	let { name, src = null, size = 40, shape = 'circle', onerror, class: className = '' }: Props = $props();

	let failedSrc = $state<string | null>(null);
	const showImage = $derived(Boolean(src) && failedSrc !== src);
	const initials = $derived(
		name
			.trim()
			.split(/\s+/)
			.filter(Boolean)
			.slice(0, 2)
			.map(part => [...part][0]?.toUpperCase() ?? '')
			.join('') || '?',
	);

	function handleError(event: Event) {
		failedSrc = src;
		onerror?.(event);
	}
</script>

<span
	class="avatar avatar--{shape} {className}"
	style:--avatar-size="{size}px"
	style:--avatar-font="{Math.max(12, Math.round(size * 0.4))}px"
>
	{#if showImage}
		<img src={src} alt={name} loading="lazy" decoding="async" onerror={handleError} />
	{:else}
		<span class="avatar-initials" role="img" aria-label={name}>{initials}</span>
	{/if}
</span>

<style>
	.avatar {
		position: relative;
		display: inline-grid;
		flex-shrink: 0;
		place-items: center;
		width: var(--avatar-size);
		height: var(--avatar-size);
		overflow: hidden;
		border-radius: var(--r-full);
		background: var(--bg-tertiary);
		color: var(--text-secondary);
	}
	.avatar--portrait { height: calc(var(--avatar-size) * 4 / 3); border-radius: var(--r-md); }
	/* Portraits keep the head in the upper third, so the crop favours the top. */
	.avatar img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 20%; }
	.avatar-initials { font: var(--weight-medium) var(--avatar-font) / 1 var(--font-display); letter-spacing: 0.02em; }
</style>
