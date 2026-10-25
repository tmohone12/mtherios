<script lang="ts">
  import type { BackendResearchTool } from '$lib/services/backendAgentRuns';
  import { Disclosure } from '$lib/components/ui';

  let { research, projectId, gameId }: { research: BackendResearchTool['result']; projectId?: string | null; gameId?: string | null } = $props();

  function contentUrl(sourceId: string, revision: string) {
    if (!projectId || !sourceId.startsWith('content:') || !/^\d+$/.test(revision)) return null;
    const params = new URLSearchParams({ project: projectId, source: `${sourceId}@${revision}` });
    if (gameId) params.set('game', gameId);
    return `/?${params}`;
  }

  const count = $derived(research.statements.length);
</script>

<!-- What the Game Master looked up; raw source IDs and revisions sit one more click away. -->
<Disclosure quiet summary={`Looked up: ${research.question}`} meta={count ? `${count} ${count === 1 ? 'source' : 'sources'}` : undefined}>
  <div class="research">
    {#if count}
      <ul class="research-statements">
        {#each research.statements as source (source.kind + source.sourceId + source.revision)}
          <li><blockquote>“{source.statement}”</blockquote></li>
        {/each}
      </ul>
      <Disclosure quiet summary="Source details">
        <ul class="research-sources">
          {#each research.statements as source (source.kind + source.sourceId + source.revision)}
            {@const url = contentUrl(source.sourceId, source.revision)}
            <li>
              {#if url}<a href={url} data-sveltekit-reload class="ui-link">{source.sourceId}</a>{:else}<span>{source.sourceId}</span>{/if}
              <span> · {source.kind} · revision {source.revision}</span>
            </li>
          {/each}
        </ul>
      </Disclosure>
    {:else if research.status === 'insufficient_evidence'}
      <p>No supported answer was found.</p>
    {:else}
      <p>The cited sources are no longer available at their recorded revisions.</p>
    {/if}
    {#if research.sourceUnavailable}<p class="research-note">Some earlier citations were removed because their source changed or is no longer public.</p>{/if}
  </div>
</Disclosure>

<style>
  .research { display: grid; gap: var(--space-2); min-width: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
  .research p { margin: 0; }
  .research-statements, .research-sources { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .research-statements blockquote { margin: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-primary); font-family: var(--font-story); white-space: pre-wrap; }
  .research-sources { gap: var(--space-1); font-size: var(--fs-12); }
  .research-note { color: var(--text-muted); font-size: var(--fs-12); }
</style>
