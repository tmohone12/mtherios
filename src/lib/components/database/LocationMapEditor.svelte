<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { emptyLocationMap, type LocationMapBody } from '$lib/contracts/locationMap';
  import { Button, Notice } from '$lib/components/ui';
  type Row = Record<string, unknown>;
  type MapObject = LocationMapBody['regions'][number] | LocationMapBody['pins'][number] | LocationMapBody['tokens'][number];
  type MapResult = { locationId: string; projectId: string; revision: number; map: LocationMapBody; backgrounds: Array<{ id: string }> };
  let { locationId, gameId, runCommand, navigate, onDirty }: {
    locationId: string; gameId: string; runCommand: (command: string, args: Row) => Promise<Row>;
    navigate: (id: string) => void; onDirty: (value: boolean) => void;
  } = $props();
  let loaded = $state<MapResult | null>(null);
  let map = $state<LocationMapBody>(emptyLocationMap());
  let dirty = $state(false);
  let busy = $state(false);
  let error = $state('');
  let mode = $state<'select' | 'pin' | 'token' | 'region'>('select');
  let points = $state<Array<{ x: number; y: number }>>([]);
  let selectedId = $state('');
  let zoom = $state(1);
  let history = $state<Array<{ revision: number; reason: string; createdAt: string }>>([]);
  let linkQuery = $state('');
  let linkResults = $state<Array<{ id: string; name: string }>>([]);
  const objects = $derived([...map.regions, ...map.pins, ...map.tokens].sort((a, b) => a.order - b.order));
  const selected = $derived(objects.find(object => object.id === selectedId));
  $effect(() => onDirty(dirty || busy || points.length > 0));
  onDestroy(() => onDirty(false));
  onMount(() => { void reload(); });
  const assetUrl = (id: string) => loaded ? `/api/assets/${encodeURIComponent(id)}?projectId=${encodeURIComponent(loaded.projectId)}&gameId=${encodeURIComponent(gameId)}` : '';
  async function reload() {
    if (dirty) return;
    busy = true; error = '';
    try {
      const result = await runCommand('world.location.map.get', { locationId }) as MapResult;
      loaded = result; map = structuredClone(result.map); selectedId = ''; points = []; history = [];
    } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
    finally { busy = false; }
  }
  function change() { dirty = true; }
  function position(event: MouseEvent) {
    const rect = event.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : null;
    if (!rect) return { x: 0.5, y: 0.5 };
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  }
  function placeAt(point: { x: number; y: number }) {
    if (!loaded || busy) return;
    if (mode === 'region') { if (points.length < 100) points = [...points, point]; return; }
    if (mode === 'select') {
      if (!selected) return;
      if (selected.kind === 'pin') selected.point = point;
      if (selected.kind === 'token') selected.point = point;
      if (selected.kind === 'region') return;
      change(); return;
    }
    const object = { id: crypto.randomUUID(), label: mode === 'pin' ? 'New pin' : 'New token', layerId: map.layers[0].id,
      order: objects.length, visibility: 'public' as const, kind: mode, point, color: '#d97706' };
    if (mode === 'pin') map.pins.push({ ...object, kind: 'pin', locationId: null });
    else map.tokens.push({ ...object, kind: 'token', entityId: null });
    selectedId = object.id; change(); mode = 'select';
  }
  function place(event: MouseEvent) { placeAt(position(event)); }
  function finishRegion() {
    if (points.length < 3) return;
    const object: LocationMapBody['regions'][number] = { id: crypto.randomUUID(), kind: 'region', label: 'New region',
      layerId: map.layers[0].id, order: objects.length, visibility: 'public', points: [...points], fill: '#fbbf24', stroke: '#92400e', locationId: null };
    map.regions.push(object); selectedId = object.id; points = []; mode = 'select'; change();
  }
  function addRegion() {
    points = [{ x: 0.35, y: 0.35 }, { x: 0.65, y: 0.35 }, { x: 0.5, y: 0.65 }];
    finishRegion();
  }
  function removeSelected() {
    map.regions = map.regions.filter(object => object.id !== selectedId);
    map.pins = map.pins.filter(object => object.id !== selectedId);
    map.tokens = map.tokens.filter(object => object.id !== selectedId);
    selectedId = ''; change();
  }
  async function save() {
    if (!loaded || !dirty) return;
    busy = true; error = '';
    try {
      await runCommand('world.location.map.save', { locationId, expectedRevision: loaded.revision, map });
      dirty = false; await reload();
    } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
    finally { busy = false; }
  }
  async function showHistory() {
    try { const result = await runCommand('world.location.map.history', { locationId }); history = result.revisions as typeof history; }
    catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
  }
  async function restore(revision: number) {
    if (!loaded || dirty || busy) return;
    busy = true; error = '';
    try { await runCommand('world.location.map.restore', { locationId, expectedRevision: loaded.revision, fromRevision: revision }); await reload(); }
    catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
    finally { busy = false; }
  }
  async function searchLinks() {
    try {
      const result = await runCommand('world.records', { type: selected?.kind === 'token' ? 'entities' : 'locations', q: linkQuery, limit: 30 });
      linkResults = (Array.isArray(result.records) ? result.records as Row[] : []).filter(row => row.status === 'active' && ['public', 'player_known'].includes(String(row.visibility)))
        .map(row => ({ id: String(row.id), name: String(row.name) }));
    } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
  }
</script>

<section class="map-editor" aria-label="Location map">
  <h3>Map</h3>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if !loaded}<p class="note">Loading map…</p>{:else}
    <div class="map-controls">
      <label class="field"><span class="ui-label">Tool</span><select class="ui-select" bind:value={mode} disabled={busy}><option value="select">Select or move</option><option value="pin">Add pin</option><option value="token">Add token</option><option value="region">Draw region</option></select></label>
      <Button size="sm" disabled={busy} onclick={addRegion}>Add region with coordinates</Button>
      <Button size="sm" disabled={busy} onclick={() => { mode = 'pin'; placeAt({ x: 0.5, y: 0.5 }); }}>Add pin at center</Button>
      <Button size="sm" disabled={busy} onclick={() => { mode = 'token'; placeAt({ x: 0.5, y: 0.5 }); }}>Add token at center</Button>
      <label class="field zoom"><span class="ui-label">Zoom</span><input type="range" min="1" max="3" step="0.25" bind:value={zoom} /></label>
      {#if mode === 'region'}
        <Button size="sm" variant="primary" disabled={points.length < 3} onclick={finishRegion}>Finish region ({points.length} points)</Button>
        <Button size="sm" variant="ghost" onclick={() => { points = []; mode = 'select'; }}>Cancel outline</Button>
      {/if}
    </div>
    <div class="map-canvas" style={`aspect-ratio:${map.width}/${map.height}`}>
      <svg role="button" tabindex="0" aria-label="Location map canvas; press Enter to place at the center, or use the object list below" viewBox="0 0 1000 1000" style={`width:${zoom * 100}%`} onclick={place} onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); placeAt({ x: 0.5, y: 0.5 }); } }}>
        {#if map.backgroundAssetId}<image href={assetUrl(map.backgroundAssetId)} x="0" y="0" width="1000" height="1000" preserveAspectRatio="none" />{/if}
        {#each map.regions.filter(object => map.layers.find(layer => layer.id === object.layerId)?.visible) as region}
          <polygon points={region.points.map(point => `${point.x * 1000},${point.y * 1000}`).join(' ')} fill={region.fill} fill-opacity="0.35" stroke={region.stroke} stroke-width={region.id === selectedId ? 6 : 3} />
        {/each}
        {#if points.length}<polyline class="outline" points={points.map(point => `${point.x * 1000},${point.y * 1000}`).join(' ')} fill="none" stroke-width="4" />{/if}
        {#each [...map.pins, ...map.tokens].filter(object => map.layers.find(layer => layer.id === object.layerId)?.visible) as object}
          <circle class="marker" class:is-selected={object.id === selectedId} cx={object.point.x * 1000} cy={object.point.y * 1000} r={object.kind === 'token' ? 13 : 10} fill={object.color} stroke-width="4" />
        {/each}
      </svg>
    </div>
    <div class="map-controls">
      <label class="field"><span class="ui-label">Background image</span><select class="ui-select" value={map.backgroundAssetId ?? ''} onchange={(event) => { map.backgroundAssetId = event.currentTarget.value || null; change(); }} disabled={busy}><option value="">None</option>{#each loaded.backgrounds as asset}<option value={asset.id}>{asset.id}</option>{/each}</select></label>
      <label class="field size"><span class="ui-label">Width</span><input class="ui-input" type="number" min="256" max="8192" bind:value={map.width} oninput={change} /></label>
      <label class="field size"><span class="ui-label">Height</span><input class="ui-input" type="number" min="256" max="8192" bind:value={map.height} oninput={change} /></label>
    </div>
    <div class="map-subhead"><h4>Layers</h4><Button size="sm" variant="ghost" onclick={() => { map.layers.push({ id: crypto.randomUUID(), label: 'New layer', order: map.layers.length, visible: true }); change(); }}>Add layer</Button></div>
    {#each map.layers as layer}
      <div class="map-controls">
        <label class="field grow"><span class="ui-label">Layer name</span><input class="ui-input" bind:value={layer.label} oninput={change} /></label>
        <label class="checkbox"><input type="checkbox" bind:checked={layer.visible} onchange={change} /> Visible</label>
        {#if map.layers.length > 1 && !objects.some(object => object.layerId === layer.id)}<Button size="sm" variant="ghost" onclick={() => { map.layers = map.layers.filter(item => item.id !== layer.id); change(); }}>Remove</Button>{/if}
      </div>
    {/each}
    <h4>Objects</h4>
    <ul class="map-objects">
      {#each objects as object}
        <li><button type="button" class="chip" aria-pressed={object.id === selectedId} onclick={() => { selectedId = object.id; linkResults = []; }} disabled={busy}>{object.kind}: {object.label} · {object.visibility}</button></li>
      {:else}
        <li class="note">No regions, pins, or tokens yet.</li>
      {/each}
    </ul>
    {#if selected}
      <div class="map-object-fields">
        <label class="field"><span class="ui-label">Label</span><input class="ui-input" bind:value={selected.label} oninput={change} /></label>
        <label class="field"><span class="ui-label">Layer</span><select class="ui-select" bind:value={selected.layerId} onchange={change}>{#each map.layers as layer}<option value={layer.id}>{layer.label}</option>{/each}</select></label>
        <label class="field"><span class="ui-label">Visibility</span><select class="ui-select" bind:value={selected.visibility} onchange={change}><option value="public">Public</option><option value="gm">GM only</option></select></label>
        {#if selected.kind === 'region'}
          <div class="map-controls">
            <label class="field color"><span class="ui-label">Fill</span><input type="color" bind:value={selected.fill} oninput={change} /></label>
            <label class="field color"><span class="ui-label">Outline</span><input type="color" bind:value={selected.stroke} oninput={change} /></label>
          </div>
          <fieldset class="points">
            <legend class="ui-label">Region points</legend>
            {#each selected.points as point, index}
              <div class="map-controls">
                <label class="field coord"><span class="ui-label">Point {index + 1} X</span><input class="ui-input" type="number" min="0" max="1" step="0.001" bind:value={point.x} oninput={change} /></label>
                <label class="field coord"><span class="ui-label">Y</span><input class="ui-input" type="number" min="0" max="1" step="0.001" bind:value={point.y} oninput={change} /></label>
                <Button size="sm" variant="ghost" disabled={selected.points.length <= 3} onclick={() => { if (selected.kind === 'region') { selected.points.splice(index, 1); change(); } }}>Remove point</Button>
              </div>
            {/each}
            <div><Button size="sm" variant="ghost" disabled={selected.points.length >= 100} onclick={() => { if (selected.kind === 'region') { selected.points.push({ x: 0.5, y: 0.5 }); change(); } }}>Add point</Button></div>
          </fieldset>
        {:else}
          <div class="map-controls">
            <label class="field color"><span class="ui-label">Color</span><input type="color" bind:value={selected.color} oninput={change} /></label>
            <label class="field coord"><span class="ui-label">X</span><input class="ui-input" type="number" min="0" max="1" step="0.001" bind:value={selected.point.x} oninput={change} /></label>
            <label class="field coord"><span class="ui-label">Y</span><input class="ui-input" type="number" min="0" max="1" step="0.001" bind:value={selected.point.y} oninput={change} /></label>
          </div>
        {/if}
        <div class="map-controls">
          <label class="field grow"><span class="ui-label">Linked {selected.kind === 'token' ? 'entity' : 'location'}</span><input class="ui-input" readonly value={selected.kind === 'token' ? selected.entityId ?? '' : selected.locationId ?? ''} /></label>
          <Button size="sm" variant="ghost" onclick={() => { if (!selected) return; if (selected.kind === 'token') selected.entityId = null; else selected.locationId = null; change(); }}>Clear link</Button>
        </div>
        <div class="map-controls">
          <label class="field grow"><span class="ui-label">Find</span><input class="ui-input" bind:value={linkQuery} /></label>
          <Button size="sm" onclick={searchLinks}>Search</Button>
        </div>
        {#if linkResults.length}
          <div class="link-results">{#each linkResults as result}<button type="button" class="chip" onclick={() => { if (!selected) return; if (selected.kind === 'token') selected.entityId = result.id; else selected.locationId = result.id; linkResults = []; change(); }}>{result.name}</button>{/each}</div>
        {/if}
        <div class="map-controls">
          {#if selected.kind !== 'token' && selected.locationId}<Button size="sm" variant="ghost" onclick={() => navigate(selected.locationId as string)} disabled={dirty}>Open linked place</Button>{/if}
          <Button size="sm" variant="ghost" class="is-danger" onclick={removeSelected}>Remove object</Button>
        </div>
      </div>
    {/if}
    <div class="map-controls">
      <Button variant="primary" disabled={!dirty || busy || points.length > 0} onclick={save}>{busy ? 'Saving…' : 'Save map'}</Button>
      <Button variant="ghost" disabled={!dirty || busy} onclick={() => { dirty = false; void reload(); }}>Discard changes</Button>
      <Button variant="ghost" disabled={dirty || busy} onclick={showHistory}>History</Button>
    </div>
    {#if history.length}
      <ul class="map-history">
        {#each history as entry}
          <li><span>Revision {entry.revision} · {entry.reason}</span><Button size="sm" variant="ghost" disabled={dirty || busy || entry.revision === loaded.revision} onclick={() => restore(entry.revision)}>Restore</Button></li>
        {/each}
      </ul>
    {/if}
  {/if}
</section>

<style>
  .map-editor { display: grid; gap: var(--space-3); min-width: 0; }
  h3 { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
  h4 { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
  .note { margin: 0; color: var(--text-muted); font-size: var(--fs-12); }
  .map-controls { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
  .map-subhead { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .field { display: grid; gap: 6px; min-width: 0; }
  .grow { flex: 1 1 12rem; }
  .size, .coord { width: 7rem; }
  .zoom input { width: 8rem; min-height: var(--control-h); }
  .color input { width: 3rem; height: var(--control-h); padding: 2px; border-radius: var(--r-md); background: transparent; }
  .checkbox { display: flex; align-items: center; gap: var(--space-2); min-height: var(--control-h); color: var(--text-primary); font-size: var(--fs-13); }
  .map-canvas { max-height: 34rem; overflow: auto; border-radius: var(--r-lg); background: var(--bg-tertiary); }
  .map-canvas svg { display: block; height: auto; background: var(--bg-tertiary); cursor: crosshair; }
  .outline { stroke: var(--text-accent); }
  .marker { stroke: var(--bg-primary); }
  .marker.is-selected { stroke: var(--text-primary); }
  .map-objects { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .map-object-fields { display: grid; gap: var(--space-3); max-width: 36rem; padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-tertiary); }
  .points { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
  .link-results { display: flex; flex-wrap: wrap; gap: 6px; }
  .map-history { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
  .map-history li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); color: var(--text-secondary); font-size: var(--fs-13); }
  @media (max-width: 639px) {
    .map-canvas { max-height: 24rem; }
    .map-controls > .field { flex: 1 1 100%; width: auto; }
    .map-controls > .coord, .map-controls > .color { flex: 1 1 6rem; }
  }
</style>
