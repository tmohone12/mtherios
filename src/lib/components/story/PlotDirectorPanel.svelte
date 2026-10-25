<script lang="ts">
 import { storedStrategicFrameForStory } from '$lib/services/ai/context/strategicFramePromptCard';
 import { strategicWorldFrameSchema } from '$lib/services/ai/sdk/schemas/strategicWorldBrain';
 import type { StrategicWorldFrame } from '$lib/types';
 import { story } from '$lib/stores/story.svelte';
 import ReliefProjectManager from './ReliefProjectManager.svelte';
 import PlotDirectorEditor from './PlotDirectorEditor.svelte';
 import { untrack } from 'svelte';
 import { Lock, RefreshCw } from 'lucide-svelte';
 import { Button, Disclosure, EmptyState, IconButton, Notice, Pill, Section } from '$lib/components/ui';
 import { createFactionInspectionLoader, emptyFactionInspection, factionReviewMessages, persistentProjectInspection } from '$lib/services/factionInspection';
 type Row = Record<string, any>;
 let inspection = $state(emptyFactionInspection());
 const data = $derived(inspection.data);
 const busy = $derived(inspection.busy);
 const error = $derived(inspection.error);
 const reviewMessages = $derived(factionReviewMessages(inspection.reviewReceipt));
 const storyId = $derived(story.currentStory?.serverStoryId ?? story.currentStory?.id);
 const oldMetadata = $derived(story.campaignProjection?.story.metadata);
 const authored = $derived(storedStrategicFrameForStory(storyId, oldMetadata));
 const pending = $derived.by(() => { const parsed = strategicWorldFrameSchema.safeParse(((oldMetadata as Row | undefined)?.plotBrain as Row | undefined)?.pendingFrame); return parsed.success ? parsed.data as unknown as StrategicWorldFrame : null; });
 const workflow = $derived(data?.workflow ?? {});
 const attempts = $derived((workflow.attempts ?? []).slice().reverse().slice(0, 6) as Row[]);
 const forecasts = $derived((workflow.forecasts ?? []) as Row[]);
 const events = $derived((data?.events ?? []) as Row[]);
 const projects = $derived(persistentProjectInspection(data?.projects).filter(project=>!project.reusable));
 const lastDecision = $derived(attempts[0]);
 const loader = createFactionInspectionLoader({ currentStoryId: () => storyId, update: state => { inspection = state; } });
 function load(review = false) {
  if (storyId && !busy) void loader.load(storyId, review);
 }
 $effect(() => { const id = storyId; untrack(() => { loader.reset(); if (id) void loader.load(id); }); return () => { loader.reset(); }; });
</script>

<Section title="Intentions &amp; consequences" level={3} description="Plans can change. An intention is an attempt; an event records what happened.">
 {#snippet actions()}<span class="ui-meta"><span>5-turn review</span></span>{/snippet}
 <div class="director">
  <Disclosure>
   {#snippet summary()}<span class="inspection-title"><strong>GM / developer inspection</strong><span class="inspection-note"><Lock size={12} aria-hidden="true" />Contains private plans</span></span>{/snippet}
   <div class="inspection">
    <div class="toolbar"><span class="ui-meta"><span>Turn {data?.currentTurn ?? '—'}</span><span>{data?.worldTime ?? 'World time unset'}</span></span><IconButton label="Refresh faction inspection" icon={RefreshCw} size="sm" disabled={busy} onclick={() => load()} /></div>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    {#if data?.turnJobsEnabled === false}<p class="ui-hint">Automatic faction and forecast reviews are off because turn jobs are disabled. A manual review can still run.</p>{/if}
    {#each reviewMessages as message}<p class="ui-hint" role="status">{message}</p>{/each}
    {#if data?.inferencePolicy === 'local-only-testing'}<Notice tone="warning">Local-only testing is active. Normal cloud GM play and automatic planner calls are paused. A one-time model test does not enable ongoing play.</Notice>{/if}
    {#if lastDecision}<p class="ui-hint">Latest decision: <strong class="strong">{lastDecision.status}</strong> · Next review ≥ turn {lastDecision.nextReviewTurn}. Unchanged evidence keeps the current plan.</p>{:else}<p class="ui-hint">No faction decision yet. Quiet is a valid state.</p>{/if}

    <h4 class="group-title">Intentions &amp; recent decisions <span>Attempts, not events</span></h4>
    {#each attempts as attempt (attempt.id)}
     <article class="item" class:is-held={attempt.status !== 'intended'}>
      <div class="item-head"><strong>{attempt.factionName}</strong><Pill tone={attempt.status === 'intended' ? 'neutral' : 'warning'}>{attempt.status}</Pill></div>
      <p>{attempt.intention?.action ?? attempt.reason ?? 'Held pending grounded evidence.'}</p>
      <Disclosure summary="Decision &amp; basis" quiet>
       <div class="evidence">
        {#if attempt.intention}<p><b>Motive:</b> {attempt.intention.motive}</p><p><b>Manner:</b> {attempt.intention.manner}</p><p><b>Limits:</b> {attempt.intention.limits.join(' · ')}</p><p><b>Evidence:</b> {attempt.intention.basis.join(', ')}</p>{/if}
        {#if attempt.decision}<p>{attempt.decision.model} · decision confidence {Math.round(attempt.decision.confidence * 100)}%. This is not success probability.</p>{/if}
        <p>Reviewed on turn {attempt.turn} · {attempt.worldTime ?? 'No elapsed-world-time inference'}</p>
       </div>
      </Disclosure>
     </article>
    {/each}
    <ReliefProjectManager {storyId} {data} parentBusy={busy} onrefresh={() => load()} />
    {#if projects.length}<h4 class="group-title">Persistent projects <span>Execution and confirmation</span></h4>{/if}
    {#each projects as project (project.id)}
     <article class="item" class:is-held={['blocked','replan','adjudication'].includes(project.phase)}>
      <div class="item-head"><strong>{project.objective}</strong><Pill tone={['blocked','replan','adjudication'].includes(project.phase) ? 'warning' : 'neutral'}>{project.label}</Pill></div>
      <p>{project.nextStep}</p>
      <p>Grain reserved: {project.reserved ?? 'Unknown'}. Arrival due: {project.dueWorldTime ?? 'Not committed'}.</p>
      {#if project.confirmationSourceId}<Disclosure summary="Outcome receipt" quiet><p class="evidence">{project.confirmationSourceId}</p></Disclosure>{/if}
     </article>
    {/each}
    <h4 class="group-title">Established events <span>Canonical receipts</span></h4>
    {#each events as event (event.id)}<article class="item"><div class="item-head"><strong>{event.title}</strong><Pill tone="success">{event.visibility}</Pill></div><p>{event.body}</p></article>{/each}
    {#if !events.length}<EmptyState compact title="No established consequences." />{/if}
    <h4 class="group-title">Conditional forecasts <span>Have not happened</span></h4>
    {#each forecasts as forecast (forecast.id)}<article class="item is-forecast"><p><b>If</b> {forecast.if}, {forecast.development}</p><p><b>Unless</b> {forecast.unless}</p><Disclosure summary="Conditions &amp; sources" quiet><div class="evidence"><p>Earliest: {forecast.earliest ?? 'Unknown'}</p><p>{forecast.uncertainty}</p><p>Invalidate when: {forecast.invalidateWhen}</p><p>Evidence: {forecast.evidence.join(', ')}</p></div></Disclosure></article>{/each}
    {#if !forecasts.length}<p class="ui-hint">No earned forecast. {workflow.gardener?.status === 'held' ? `Gardener held: ${workflow.gardener.reason}` : 'Quiet can last.'}</p>{/if}
    {#if workflow.negotiation}<Disclosure summary="Negotiation ledger · {workflow.negotiation.phase}" quiet><div class="evidence"><p>Reservations, delivery and expiry follow canonical world time. A voiced offer does not settle delivery.</p><p>Revision {workflow.negotiation.revision} · {workflow.negotiation.receipts.at(-1)?.outcome ?? 'Awaiting first response'}</p></div></Disclosure>{/if}
    <div><Button variant="secondary" size="sm" icon={RefreshCw} loading={busy} onclick={() => load(true)}>{busy ? 'Reviewing…' : 'Review changed context'}</Button></div>
   </div>
  </Disclosure>
  <Disclosure summary="Edit Director guidance">
   <PlotDirectorEditor applied={authored} {pending} pendingFresh={false} />
  </Disclosure>
 </div>
</Section>

<style>
 .director { display: grid; gap: var(--space-2); min-width: 0; }
 .inspection-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px var(--space-2); min-width: 0; }
 .inspection-title strong { color: var(--text-primary); font-weight: var(--weight-medium); }
 .inspection-note { display: inline-flex; align-items: center; gap: 4px; color: var(--warning); font-size: var(--fs-12); font-weight: var(--weight-regular); }
 .inspection { display: grid; gap: var(--space-3); min-width: 0; padding-top: var(--space-2); }
 .toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
 .strong { color: var(--text-primary); font-weight: var(--weight-medium); }
 .group-title { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); margin-top: var(--space-3); color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
 .group-title span { color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-regular); }
 .item { display: grid; gap: var(--space-1); min-width: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--accent-line); overflow-wrap: anywhere; }
 .item.is-held { box-shadow: inset 2px 0 0 var(--warning); }
 .item.is-forecast { box-shadow: inset 2px 0 0 var(--info); }
 .item-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
 .item-head strong { min-width: 0; color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); }
 .item p, .evidence p { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
 .item b, .evidence b { color: var(--text-primary); font-weight: var(--weight-medium); }
 .evidence { display: grid; gap: var(--space-1); }
</style>
