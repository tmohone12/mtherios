<script module lang="ts">
	export type SceneImageState = 'queued' | 'generating' | 'complete' | 'failed';

	/** A server image job's status (queued, retry, running, complete, failed, dead) as a SceneImage state. */
	export function imageJobState(status: string | null | undefined, error?: string | null): SceneImageState {
		if (status === 'complete') return 'complete';
		if (status === 'failed' || status === 'dead' || status === 'cancelled') return 'failed';
		if (status === 'running') return 'generating';
		return error && !status ? 'failed' : 'queued';
	}
</script>

<script lang="ts">
	import { AlertTriangle, Image as ImageIcon, Maximize2, RefreshCw, Settings, Trash2, X } from 'lucide-svelte';
	import PrivateImagePreview from '$lib/components/content/PrivateImagePreview.svelte';
	import { Button, IconButton, Sheet } from '$lib/components/ui';

	type Props = {
		state: SceneImageState;
		src?: string | null;
		/** A private asset, previewed on request when there is no direct src. */
		assetId?: string | null;
		projectId?: string | null;
		gameId?: string | null;
		/** The cost line, shown on hover (faint on touch). */
		caption?: string | null;
		error?: string | null;
		/** What the image is, for status lines: 'Scene image', 'Image', 'File cover'. */
		label?: string;
		alt?: string;
		/** Announce state changes (for an image the reader just asked for). */
		live?: boolean;
		onregenerate?: () => void;
		ondismiss?: () => void;
		onremove?: () => void;
		onretry?: () => void;
		onopensettings?: () => void;
	};

	let {
		state: imageState,
		src = null,
		assetId = null,
		projectId = null,
		gameId = null,
		caption = null,
		error = null,
		label = 'Scene image',
		alt = 'Scene',
		live = false,
		onregenerate,
		ondismiss,
		onremove,
		onretry,
		onopensettings,
	}: Props = $props();

	let lightboxOpen = $state(false);
	const showImage = $derived(imageState === 'complete' && Boolean(src));
	const showPrivate = $derived(imageState === 'complete' && !src && Boolean(assetId && projectId));
	const needsSettings = $derived(Boolean(onopensettings && error && /disabled|configure|provider|model|credits|404|402/i.test(error)));
</script>

{#if showImage && src}
	<figure class="scene-image reveal-host">
		<button type="button" class="scene-image-trigger" aria-label="View full-size {label.toLowerCase()}" onclick={() => (lightboxOpen = true)}>
			<img {src} {alt} class="scene-image-img" loading="lazy" />
		</button>
		<div class="scene-image-actions reveal">
			<IconButton label="View full size" icon={Maximize2} variant="solid" size="sm" onclick={() => (lightboxOpen = true)} />
			{#if onregenerate}<IconButton label="Regenerate image" icon={RefreshCw} variant="solid" size="sm" onclick={onregenerate} />{/if}
			{#if onremove}<IconButton label="Remove image" icon={Trash2} variant="solid" size="sm" onclick={onremove} />{/if}
			{#if ondismiss}<IconButton label="Dismiss image" icon={X} variant="solid" size="sm" onclick={ondismiss} />{/if}
		</div>
		{#if caption}<figcaption class="scene-image-caption reveal">{caption}</figcaption>{/if}
	</figure>
	<Sheet open={lightboxOpen} onClose={() => (lightboxOpen = false)} side="center" size="xl" title={label} subtitle={caption ?? undefined}>
		<div class="scene-lightbox">
			<img {src} {alt} class="scene-lightbox-img" decoding="async" />
		</div>
	</Sheet>
{:else if showPrivate && assetId && projectId}
	<div class="scene-image-status">
		<ImageIcon size={16} class="scene-image-icon" aria-hidden="true" />
		<div class="scene-image-text">
			<span>{label}{caption ? ` · ${caption}` : ''}</span>
			<PrivateImagePreview {assetId} {projectId} {gameId} {alt} />
		</div>
	</div>
{:else}
	<div class="scene-image-status" class:is-failed={imageState === 'failed'} role={live ? 'status' : undefined} aria-live={live ? 'polite' : undefined}>
		{#if imageState === 'failed'}
			<AlertTriangle size={16} class="scene-image-icon is-danger" aria-hidden="true" />
		{:else}
			<ImageIcon size={16} class="scene-image-icon {imageState === 'generating' ? 'is-busy' : ''}" aria-hidden="true" />
		{/if}
		<div class="scene-image-text">
			{#if imageState === 'failed'}
				<span><span class="scene-image-strong">{label} failed</span>{error ? `: ${error}` : ''}</span>
			{:else if imageState === 'generating'}
				<span>Generating {label.toLowerCase()}…</span>
			{:else if imageState === 'queued'}
				<span>{label} queued</span>
			{:else}
				<span>{label} ready{caption ? ` · ${caption}` : ''}</span>
			{/if}
		</div>
		{#if imageState === 'failed' && (onretry || ondismiss || needsSettings)}
			<div class="scene-image-row-actions">
				{#if needsSettings && onopensettings}<Button variant="secondary" size="sm" icon={Settings} onclick={onopensettings}>Image settings</Button>{/if}
				{#if onretry}<Button variant="ghost" size="sm" onclick={onretry}>Retry</Button>{/if}
				{#if ondismiss}<IconButton label="Dismiss" icon={X} size="sm" onclick={ondismiss} />{/if}
			</div>
		{/if}
	</div>
{/if}

<style>
	.scene-image { position: relative; margin: 0; overflow: hidden; border: var(--border-w) solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-secondary); box-shadow: var(--elevation-overlay); }
	.scene-image-trigger { display: block; width: 100%; padding: 0; border: 0; background: transparent; cursor: zoom-in; }
	.scene-image-img { display: block; width: 100%; height: auto; max-height: 80vh; object-fit: contain; }
	.scene-lightbox { display: flex; justify-content: center; min-width: 0; }
	.scene-lightbox-img { display: block; max-width: 100%; max-height: min(82dvh, 48rem); border-radius: var(--r-lg); object-fit: contain; }
	.scene-image-actions { position: absolute; top: var(--space-2); right: var(--space-2); display: flex; gap: var(--space-1); }
	/* Overlay controls sit on artwork, so they take an opaque surface rather than a tint. */
	.scene-image-actions :global(.ui-icon-btn) { background: color-mix(in srgb, var(--bg-elevated) 90%, transparent); color: var(--text-primary); }
	.scene-image-caption { position: absolute; bottom: var(--space-2); left: var(--space-2); max-width: calc(100% - var(--space-4)); padding: 2px 8px; border-radius: var(--r-sm); background: color-mix(in srgb, var(--bg-elevated) 90%, transparent); color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }

	.scene-image-status { display: flex; align-items: flex-start; gap: var(--space-2); min-width: 0; padding: var(--space-2) var(--space-3); border-radius: var(--r-lg); background: var(--bg-secondary); color: var(--text-muted); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.scene-image-status.is-failed { background: var(--danger-soft); color: var(--text-primary); }
	.scene-image-status :global(.scene-image-icon) { flex-shrink: 0; margin-top: 2px; }
	.scene-image-status :global(.scene-image-icon.is-danger) { color: var(--danger); }
	.scene-image-status :global(.scene-image-icon.is-busy) { color: var(--text-accent); animation: scene-image-pulse 1.4s var(--ease-in-out) infinite; }
	.scene-image-text { display: grid; flex: 1 1 auto; gap: var(--space-1); min-width: 0; overflow-wrap: anywhere; }
	.scene-image-strong { font-weight: var(--weight-medium); }
	.scene-image-row-actions { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-1); margin: -4px -6px -4px 0; }
	@keyframes scene-image-pulse { 50% { opacity: 0.35; } }
	@media (prefers-reduced-motion: reduce) { .scene-image-status :global(.scene-image-icon.is-busy) { animation: none; } }
</style>
