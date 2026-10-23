<script lang="ts">
	import { Disclosure } from '$lib/components/ui';

	let { metadata, notes = $bindable('') }: { metadata: Record<string, unknown> | null; notes?: string } = $props();
	const conflicts = $derived(Array.isArray(metadata?.identityConflicts) ? metadata.identityConflicts as Array<Record<string, unknown>> : []);
	const uid = $props.id();
</script>

{#if conflicts.length}
	<section aria-label="Character identity conflicts" class="continuity">
		<p class="intro">Current identity is preserved. Compare each proposed change with its original passage and confirm who it describes. Rumors, disguises and beliefs belong in attributed notes.</p>
		<div class="conflicts">
			{#each conflicts as conflict}
				<Disclosure summary={`${String(conflict.field)}: review required`} quiet>
					<div class="conflict">
						<dl class="diff">
							<div><dt>Current</dt><dd>{JSON.stringify(conflict.previous)}</dd></div>
							<div><dt>Proposed</dt><dd>{JSON.stringify(conflict.proposed)}</dd></div>
						</dl>
						<p>{String(conflict.reason)}</p>
						{#each (Array.isArray(conflict.sources) ? conflict.sources : []) as source}
							<figure class="source">
								<blockquote>{String(source.quote)}</blockquote>
								<figcaption>Source: {String(source.id)}</figcaption>
							</figure>
						{/each}
					</div>
				</Disclosure>
			{/each}
		</div>
		<div class="decision">
			<label class="ui-label" for="{uid}-notes">Author decision</label>
			<textarea id="{uid}-notes" class="ui-textarea" rows="3" bind:value={notes} placeholder="For an unsupported change, write retcon: followed by your explicit correction and reason."></textarea>
		</div>
	</section>
{/if}

<style>
	.continuity { display: grid; gap: var(--space-3); min-width: 0; }
	.intro, .conflict p { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.conflicts { display: grid; gap: var(--space-1); }
	.conflict { display: grid; gap: var(--space-2); min-width: 0; }
	.diff { display: grid; gap: var(--space-2); margin: 0; }
	dt { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	dd { margin: 0; color: var(--text-primary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); overflow-wrap: anywhere; }
	.source { display: grid; gap: 2px; margin: 0; }
	blockquote { margin: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-reader); font: var(--weight-regular) var(--fs-14) / 1.6 var(--font-story); }
	figcaption { color: var(--text-muted); font-size: var(--fs-12); }
	.decision { display: grid; gap: 6px; }
</style>
