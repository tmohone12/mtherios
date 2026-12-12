<script lang="ts">
	/** Full-size view of one picture (a character portrait or a location picture), in a centered dialog. Renders nothing while closed. */
	import { Sheet } from '$lib/components/ui';

	type Props = {
		open: boolean;
		name: string;
		src: string;
		subtitle?: string;
		/** Image description; a portrait is described as one unless the caller says otherwise. */
		alt?: string;
	};

	let { open = $bindable(false), name, src, subtitle, alt }: Props = $props();
</script>

<Sheet {open} onClose={() => open = false} side="center" size="xl" title={name} {subtitle}>
	<div class="viewer">
		<img class="viewer-image" {src} alt={alt ?? `Portrait of ${name}`} decoding="async" />
	</div>
</Sheet>

<style>
	.viewer { display: flex; justify-content: center; min-width: 0; }
	/* 45rem keeps the image inside the dialog's own 52rem height limit on tall screens. */
	.viewer-image { display: block; max-width: 100%; max-height: min(78dvh, 45rem); border-radius: var(--r-lg); object-fit: contain; }
</style>
