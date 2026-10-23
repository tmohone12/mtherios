<script lang="ts">
  import { onDestroy } from 'svelte';
  import { EyeOff, Image as ImageIcon } from 'lucide-svelte';
  import { Button } from '$lib/components/ui';

  let { assetId, projectId, gameId = null, alt = 'Private artwork' }: {
    assetId: string; projectId: string; gameId?: string | null; alt?: string;
  } = $props();
  let previewUrl = $state('');
  let busy = $state(false);
  let error = $state('');
  let activeScope = '';

  function clearPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    error = '';
  }

  $effect(() => {
    const scope = `${projectId}\0${gameId ?? ''}\0${assetId}`;
    if (scope === activeScope) return;
    activeScope = scope;
    clearPreview();
    busy = false;
  });

  onDestroy(() => { activeScope = ''; clearPreview(); });

  async function showPreview() {
    if (previewUrl) { clearPreview(); return; }
    const scope = activeScope;
    busy = true;
    error = '';
    try {
      const response = await fetch(`/api/assets/${encodeURIComponent(assetId)}/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, ...(gameId ? { gameId } : {}) }),
      });
      if (!response.ok) throw new Error(response.status === 404 ? 'Image is no longer available on this shelf.' : 'Could not preview this image.');
      const objectUrl = URL.createObjectURL(await response.blob());
      if (scope !== activeScope) URL.revokeObjectURL(objectUrl);
      else previewUrl = objectUrl;
    } catch (cause) {
      if (scope === activeScope) error = cause instanceof Error ? cause.message : 'Could not preview this image.';
    } finally {
      if (scope === activeScope) busy = false;
    }
  }
</script>

<div class="private-image">
  <Button variant="ghost" size="sm" icon={previewUrl ? EyeOff : ImageIcon} loading={busy} disabled={busy} onclick={showPreview}>
    {busy ? 'Loading image…' : previewUrl ? 'Hide private image' : 'Preview private image'}
  </Button>
  {#if previewUrl}<img src={previewUrl} {alt} class="private-image-img" />{/if}
  {#if error}<p role="alert" class="ui-error">{error}</p>{/if}
</div>

<style>
  .private-image { display: grid; justify-items: start; gap: var(--space-2); margin-top: var(--space-2); min-width: 0; }
  .private-image-img { max-width: 100%; max-height: 20rem; border-radius: var(--r-lg); object-fit: contain; }
</style>
