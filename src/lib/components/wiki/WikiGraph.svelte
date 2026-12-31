<script lang="ts">
	import { buildLocalWikiGraph, type WikiGraphEdge, type WikiGraphPage } from '$lib/utils/wikiGraph';

	let {
		pages,
		edges,
		focusPath,
		onSelect,
	}: {
		pages: readonly WikiGraphPage[];
		edges: readonly WikiGraphEdge[];
		focusPath: string;
		onSelect: (path: string) => void;
	} = $props();

	const graph = $derived(buildLocalWikiGraph(pages, edges, focusPath));
	const layoutEdges = $derived(
		graph.edges
			.map((edge) => ({
				key: `${edge.from}->${edge.to}`,
				from: graph.nodes.find((node) => node.path === edge.from) ?? null,
				to: graph.nodes.find((node) => node.path === edge.to) ?? null,
			}))
			.filter((edge) => edge.from && edge.to),
	);

	function position(node: { x: number; y: number }): string {
		return `left:${(node.x / graph.width) * 100}%;top:${(node.y / graph.height) * 100}%`;
	}
</script>

<div class="wiki-graph">
	{#if graph.nodes.length <= 1 && graph.edges.length === 0}
		<p class="ui-hint graph-empty">No linked pages yet. Links and backlinks appear here as the vault grows.</p>
	{:else}
		<div class="graph-canvas" style={`aspect-ratio: ${graph.width} / ${graph.height}`}>
			<svg class="graph-lines" viewBox={`0 0 ${graph.width} ${graph.height}`} preserveAspectRatio="none" aria-hidden="true">
				{#each layoutEdges as edge (edge.key)}
					{#if edge.from && edge.to}
						<line x1={edge.from.x} y1={edge.from.y} x2={edge.to.x} y2={edge.to.y} vector-effect="non-scaling-stroke" />
					{/if}
				{/each}
			</svg>
			{#each graph.nodes as node (node.path)}
				<button
					type="button"
					class="graph-node"
					class:is-center={node.center}
					class:is-wiki={node.layer === 'wiki'}
					class:is-source={node.layer === 'raw'}
					style={position(node)}
					aria-label={`Open ${node.title}`}
					aria-current={node.center ? 'page' : undefined}
					title={node.title}
					onclick={() => onSelect(node.path)}
				>
					<span>{node.title}</span>
				</button>
			{/each}
		</div>
	{/if}
</div>

<style>
	.wiki-graph { min-width: 0; }
	.graph-empty { margin: 0; }
	.graph-canvas {
		position: relative;
		width: 100%;
		max-width: 38rem;
		margin-inline: auto;
		overflow: hidden;
		border: 1px solid var(--border-secondary);
		border-radius: var(--r-lg);
		background: var(--bg-secondary);
	}
	.graph-lines { position: absolute; inset: 0; width: 100%; height: 100%; }
	.graph-lines line { stroke: var(--border-primary); stroke-width: 1.25; }
	.graph-node {
		position: absolute;
		z-index: 1;
		display: inline-flex;
		align-items: center;
		max-width: 7.5rem;
		padding: 3px 8px;
		transform: translate(-50%, -50%);
		overflow: hidden;
		border: 1px solid var(--border-primary);
		border-radius: var(--r-full);
		background: var(--bg-elevated);
		color: var(--text-secondary);
		font: 500 var(--fs-12) / 1.3 var(--font-ui);
		text-overflow: ellipsis;
		white-space: nowrap;
		cursor: pointer;
		transition: border-color var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out), background var(--dur-1) var(--ease-out);
	}
	.graph-node span { overflow: hidden; text-overflow: ellipsis; }
	.graph-node:hover { border-color: var(--accent-line); color: var(--text-primary); background: var(--bg-tertiary); }
	.graph-node:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
	.graph-node.is-wiki { border-color: var(--info-soft); }
	.graph-node.is-source { border-style: dashed; }
	.graph-node.is-center {
		z-index: 2;
		max-width: 9rem;
		border-color: var(--accent-line);
		background: var(--accent-soft);
		color: var(--text-accent);
	}
</style>
