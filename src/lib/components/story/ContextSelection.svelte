<script lang="ts">
	import type { ContextSelection } from '$lib/contracts/memory';
	import { Disclosure } from '$lib/components/ui';

	let { selection, projectId, gameId }: { selection: ContextSelection; projectId?: string; gameId?: string } = $props();
	const sourceHref = (id: string) => {
		if (!projectId || !gameId || !/^(content:[^@]+|canonical:[^:]+:[^@]+)@\d+/.test(id)) return '';
		const params = new URLSearchParams({ source: id, project: projectId, game: gameId });
		return `/?${params}`;
	};
	const labels: Record<string, string> = { playerCorrections: 'Player corrections', requiredPlayer: 'Required player state', requiredScene: 'Required current scene', requiredActors: 'Required active actors', requiredBeliefs: 'Required NPC beliefs', contentPinned: 'Authored pinned full text', contentPartial: 'Authored partial directory', recentEntries: 'Dialogue', sceneCheckpointNotes: 'Scene continuity notes', memoryNodes: 'Retrieved memories', timelineEvents: 'Timeline', chapters: 'Chapters', arcs: 'Arcs', sagas: 'Sagas', factionSheets: 'Factions', beliefs: 'NPC beliefs', agreements: 'Agreements', threads: 'Open threads', wikiBlocks: 'Wiki blocks', locationPlaces: 'Containing places', locationLore: 'Location lore' };
	const checkpointGroup = $derived(selection.groups.find(group => group.kind === 'sceneCheckpointNotes'));
	const visibleGroups = $derived(selection.groups.filter(group => group.loaded || group.selected));
	const groupsWithIds = $derived(visibleGroups.filter(group => group.sentIds.length || group.partialIds.length || group.omittedIds.length));
	const primarySpans = $derived(selection.requests?.find(request => request.id === 'primary')?.sourceSpans);
	function retainedChars(kind: string, id: string) {
		const totals = { system: 0, context: 0 };
		for (const span of primarySpans ?? []) {
			if (span.kind === kind && span.id === id) totals[span.section] += span.end - span.start;
		}
		return [totals.system && `System ${totals.system} chars`, totals.context && `Context ${totals.context} chars`]
			.filter(Boolean).join(' · ') || 'No span data';
	}
</script>

<Disclosure summary="What reached the narrator" class="context-selection">
	<div class="selection">
		<p class="ui-hint">Selected records were chosen before budgeting. Sent means fully retained in the primary request. Partial means only some text remained. Omitted includes records never selected.</p>
		{#if selection.requests?.length}
			<div class="selection-requests">
				{#each selection.requests as request (request.id)}
					<div class="selection-request"><span>{request.label}</span><span class="tabular">~{request.totalTokens.toLocaleString()} tokens · {request.totalChars.toLocaleString()} text characters</span></div>
				{/each}
				<p class="ui-hint">Local estimates exclude provider framing. Roll continuation reuses the same scene and memory, adding pre-roll narration and the resolved roll.</p>
			</div>
		{/if}
		{#if selection.retrievals?.length}
			<Disclosure quiet summary="Query-driven lore retrieval">
				<div class="selection-stack">
					{#each selection.retrievals as retrieval, index (index)}
						<div>
							<p>{retrieval.reason}. {retrieval.sent ? 'Sent' : 'Not sent after budgeting'} from {retrieval.sourceIds.length} scoped sources.</p>
							<p>Query: {retrieval.query}</p>
							<p class="selection-ids">Sources: {retrieval.sourceIds.join(', ')}</p>
						</div>
					{/each}
				</div>
			</Disclosure>
		{/if}
		<div class="ui-scroll-x">
			<table class="selection-table">
				<thead><tr><th scope="col">Source</th><th scope="col">Loaded</th><th scope="col">Selected</th><th scope="col">Sent</th><th scope="col">Partial</th><th scope="col">Omitted</th></tr></thead>
				<tbody>
					{#each visibleGroups as group (group.kind)}
						<tr title={[...group.partialIds.map(id => `Partial: ${id}`), ...group.omittedIds.map(id => `Budget omitted: ${id}`)].join('\n')}>
							<td>{labels[group.kind] ?? group.kind}</td><td>{group.loaded}</td><td>{group.selected}</td><td>{group.sent}</td><td>{group.partial}</td><td>{group.omitted}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
		{#if groupsWithIds.length}
			<Disclosure quiet summary="Source IDs and retained text lengths">
				<dl class="selection-stack">
					{#each groupsWithIds as group (group.kind)}
						<div>
							<dt class="selection-group">{labels[group.kind] ?? group.kind}</dt>
							<dd class="selection-ids">
								{#if group.kind === 'requiredPlayer' || group.kind === 'requiredActors'}
									{#each group.sentIds as id (id)}<span>{id} · Sent · {retainedChars(group.kind, id)}</span>{/each}
									{#each group.partialIds as id (id)}<span>{id} · Partial · {retainedChars(group.kind, id)}</span>{/each}
									{#each group.omittedIds as id (id)}<span>{id} · Selected, not sent</span>{/each}
								{:else}
									{#if group.sentIds.length}<span>Sent: {#each group.sentIds as id, index (index)}{#if index}, {/if}{#if sourceHref(id)}<a href={sourceHref(id)} class="ui-link">{id}</a>{:else}{id}{/if}{/each}</span>{/if}
									{#if group.partialIds.length}<span>Partial: {group.partialIds.join(', ')}</span>{/if}
									{#if group.omittedIds.length}<span>Omitted: {group.omittedIds.join(', ')}</span>{/if}
								{/if}
							</dd>
						</div>
					{/each}
				</dl>
			</Disclosure>
		{/if}
		{#if selection.sceneCheckpoint}
			<Disclosure quiet summary="Scene continuity" meta={`${checkpointGroup?.sent ?? 0} notes sent`}>
				<div class="selection-stack">
					<p>Primary POV{selection.sceneCheckpoint.scene ? ` · ${selection.sceneCheckpoint.scene}` : ''}. Checkpoint reviewed {selection.sceneCheckpoint.sourceCount} source entries, positions {selection.sceneCheckpoint.sourceStart}–{selection.sceneCheckpoint.sourceEnd}. Excerpts are selective; the original transcript is preserved.</p>
					<p class="ui-hint">Earlier narration can describe an old promise or an answered question. Current canon and later dialogue take precedence.</p>
					<ul class="selection-notes">
						{#each selection.sceneCheckpoint.notes as note (note.id)}
							<li>
								<p class="ui-hint">Position {note.position} · {checkpointGroup?.sentIds.includes(note.id) ? 'Sent' : checkpointGroup?.partialIds.includes(note.id) ? 'Partially sent' : 'Omitted by budget'}</p>
								<blockquote>{note.text}</blockquote>
								<code class="selection-ids">{note.sourceEntryId}</code>
							</li>
						{/each}
					</ul>
				</div>
			</Disclosure>
		{/if}
	</div>
</Disclosure>

<style>
	.selection { display: grid; gap: var(--space-3); min-width: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.selection p { margin: 0; }
	.selection-requests, .selection-stack { display: grid; gap: var(--space-2); margin: 0; }
	.selection-request { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px var(--space-3); }
	.tabular, .selection-table { font-variant-numeric: tabular-nums; }
	.selection-table { width: 100%; min-width: 23rem; border-collapse: collapse; text-align: left; }
	.selection-table th { padding: 0 var(--space-2) var(--space-1) 0; color: var(--text-muted); font-weight: var(--weight-medium); }
	.selection-table td { padding: var(--space-1) var(--space-2) var(--space-1) 0; box-shadow: inset 0 1px 0 var(--border-secondary); }
	.selection-group { color: var(--text-primary); font-weight: var(--weight-medium); }
	.selection-ids { display: grid; gap: 2px; margin: 0; color: var(--text-muted); font-family: var(--font-mono); font-size: var(--fs-12); word-break: break-all; }
	.selection-notes { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
	.selection-notes blockquote { margin: var(--space-1) 0; padding-left: var(--space-2); box-shadow: inset 2px 0 0 var(--border-primary); }
</style>
