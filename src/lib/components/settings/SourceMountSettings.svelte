<script lang="ts">
  import type { SourceMount } from '$lib/contracts/sourceFiles';
  import { Button } from '$lib/components/ui';

  let { projectId }: { projectId: string } = $props();
  let mounts = $state<SourceMount[]>([]);
  let name = $state('');
  let folderPath = $state('');
  let gm = $state(true);
  let assistant = $state(true);
  let research = $state(false);
  let busy = $state(false);
  let message = $state('');
  let requestNumber = 0;

  async function command(command: string, args: Record<string, unknown>) {
    const response = await fetch('/api/engine/command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyId: '__app__', command, args }) });
    const body = await response.json();
    if (!response.ok || body.status !== 'succeeded') throw new Error(body.error ?? 'Source folder settings failed.');
    return body.result;
  }
  async function load() {
    const request = ++requestNumber, selectedProject = projectId;
    busy = true; message = ''; mounts = [];
    try {
      const result = await command('source.mounts.list', { projectId: selectedProject });
      if (request === requestNumber) mounts = result.mounts;
    } catch (error) { if (request === requestNumber) message = String(error); }
    finally { if (request === requestNumber) busy = false; }
  }
  $effect(() => { if (projectId) void load(); });

  async function add() {
    const selectedProject = projectId, request = requestNumber;
    busy = true; message = '';
    try {
      const roles = [gm ? 'gm' : null, assistant ? 'assistant' : null, research ? 'research' : null].filter(Boolean);
      const result = await command('source.mounts.save', { projectId: selectedProject, expectedRevision: 0, name, path: folderPath, roles });
      if (request === requestNumber) { mounts = [...mounts, result.mount]; name = ''; folderPath = ''; message = 'Read-only source folder registered.'; }
    } catch (error) { if (request === requestNumber) message = String(error); }
    finally { if (request === requestNumber) busy = false; }
  }
  async function remove(mount: SourceMount) {
    const selectedProject = projectId, request = requestNumber;
    busy = true; message = '';
    try {
      await command('source.mounts.remove', { projectId: selectedProject, id: mount.id, expectedRevision: mount.revision });
      if (request === requestNumber) { mounts = mounts.filter(value => value.id !== mount.id); message = 'Source folder access removed.'; }
    } catch (error) { if (request === requestNumber) message = String(error); }
    finally { if (request === requestNumber) busy = false; }
  }
</script>

<section class="source-mounts" aria-label="Agent source folders">
  <div class="mounts-head">
    <h4>Local source folders</h4>
    <p class="ui-hint">Choose local folders the GM or Assistant may browse, search and read. Text, Markdown and JSON are supported. Access is read-only and saved for this project on this server.</p>
  </div>
  {#each mounts as mount (mount.id)}
    <div class="mount">
      <div class="mount-text"><strong>{mount.name}</strong><small class="font-mono">{mount.root_path}</small><small>{mount.roles.join(', ')} · revision {mount.revision}</small></div>
      <Button size="sm" variant="ghost" class="is-danger" onclick={() => remove(mount)} disabled={busy} aria-label={`Remove access to ${mount.name}`}>Remove access</Button>
    </div>
  {/each}
  <label class="mount-field"><span class="ui-label">Source folder name</span><input class="ui-input" bind:value={name} maxlength="100" disabled={busy} placeholder="Campaign references" /></label>
  <label class="mount-field"><span class="ui-label">Absolute folder path on this server</span><input class="ui-input font-mono" bind:value={folderPath} maxlength="2000" disabled={busy} placeholder="E:\Campaign references" /></label>
  <fieldset class="mount-roles" disabled={busy}><legend class="ui-label">Allow access for</legend><label><input type="checkbox" bind:checked={gm} /> GM</label><label><input type="checkbox" bind:checked={assistant} /> Assistant</label><label><input type="checkbox" bind:checked={research} /> Research</label></fieldset>
  <div class="mount-actions"><Button onclick={add} disabled={busy || !name.trim() || !folderPath.trim() || !(gm || assistant || research)}>Register source folder</Button><Button variant="ghost" onclick={load} disabled={busy}>Reload folders</Button></div>
  <p class="ui-hint" role="status">{busy ? 'Loading source folders…' : message}</p>
</section>

<style>
  .source-mounts { display: grid; gap: var(--space-3); padding-top: var(--space-5); box-shadow: inset 0 1px 0 var(--border-secondary); }
  .mounts-head { display: grid; gap: 4px; }
  h4 { color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); }
  .mount { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: 10px 12px; border-radius: var(--r-md); background: var(--bg-primary); }
  .mount-text { display: grid; gap: 2px; min-width: 0; color: var(--text-primary); font-size: var(--fs-13); }
  .mount-text strong { font-weight: var(--weight-medium); }
  small { display: block; color: var(--text-muted); font-size: var(--fs-12); overflow-wrap: anywhere; }
  .mount-field { display: grid; gap: 6px; min-width: 0; }
  .mount-roles { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
  .mount-roles legend { float: left; margin-right: var(--space-2); padding: 0; }
  .mount-roles label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; color: var(--text-secondary); font-size: var(--fs-13); }
  .mount-roles input { width: 16px; height: 16px; }
  .mount-roles:disabled { opacity: 0.5; }
  .mount-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
