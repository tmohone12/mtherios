<script lang="ts">
	import {
		ArrowUpRight, BookOpen, BookOpenText, Brain, Castle, Check, CircleDot, Compass, Eye,
		Feather, FileText, Hourglass, Loader2, MapPin, Network, Shield, UserRound,
	} from 'lucide-svelte';
	import type { GraphEntity, GraphMemory, MemoryGraph } from '$lib/contracts/memoryGraph';
	import { Button, Notice } from '$lib/components/ui';
	import { loreSection, memoryEvidenceView, memoryLabels, promptLabels, relationLabel } from './evidence';

	const icons = { canonical: BookOpen, episodic: Feather, hot: CircleDot, npc_belief: Brain,
		plot_ledger: Hourglass, procedural: FileText, faction: Shield };

	let {
		graph = null,
		busy = false,
		failure = '',
		selectedKey = '',
		entityId = '',
		historyOpen = false,
		actorId = '',
		protagonistId = '',
		canReset = false,
		portrait = new Map<string, string>(),
		inspector = $bindable<HTMLElement | undefined>(undefined),
		onSelectMemory = (_memory: GraphMemory) => {},
		onSelectEntity = (_entity: GraphEntity) => {},
		onSeeThrough = (_entity: GraphEntity) => {},
		onOpenRecord = (_section: string, _id: string) => {},
		onReadSource = (_entryId: string) => {},
		onRetry = () => {},
		onReset = () => {},
		onReturnToStory = () => {},
	}: {
		graph?: MemoryGraph | null;
		busy?: boolean;
		failure?: string;
		selectedKey?: string;
		entityId?: string;
		historyOpen?: boolean;
		actorId?: string;
		protagonistId?: string;
		canReset?: boolean;
		portrait?: Map<string, string>;
		inspector?: HTMLElement;
		onSelectMemory?: (memory: GraphMemory) => void;
		onSelectEntity?: (entity: GraphEntity) => void;
		onSeeThrough?: (entity: GraphEntity) => void;
		onOpenRecord?: (section: string, id: string) => void;
		onReadSource?: (entryId: string) => void;
		onRetry?: () => void;
		onReset?: () => void;
		onReturnToStory?: () => void;
	} = $props();

	const view = $derived(memoryEvidenceView(graph, selectedKey, entityId));
	const selected = $derived(view.selected);
	const focused = $derived(view.focused);
	const records = $derived(view.records);
	const connections = $derived(view.connections);

	function entityIcon(type: string) {
		return type === 'character' ? UserRound : type === 'location' ? MapPin : type === 'faction' ? Castle : Compass;
	}
</script>

{#snippet emblem(entity: GraphEntity)}
	{@const face = portrait.get(entity.id)}
	{@const Icon = entityIcon(entity.type)}
	{#if face && (face.startsWith('/journal/') || face.startsWith('/api/') || face.startsWith('data:image/'))}
		<img class="portrait" src={face} alt="" loading="lazy" />
	{:else}
		<Icon size={19} aria-hidden="true" />
	{/if}
{/snippet}

{#snippet memoryList(items: GraphMemory[])}
	<ul class="memory-list">
		{#each items as memory (memory.key)}
			{@const Icon = icons[memory.type]}
			<li>
				<button type="button" class="memory-row tone-{memory.type}" aria-pressed={!focused && selected?.key === memory.key} onclick={() => onSelectMemory(memory)}>
					<span class="glyph"><Icon size={17} aria-hidden="true" /></span>
					<span><small>{memoryLabels[memory.type]}{memory.turn !== null ? ' · Turn ' + memory.turn : ''}</small>
						<strong>{memory.title || memory.text}</strong></span>
					<ArrowUpRight size={15} aria-hidden="true" />
				</button>
			</li>
		{/each}
	</ul>
{/snippet}

{#if busy}
	<div class="empty" role="status"><Loader2 class="animate-spin" size={26} aria-hidden="true" /> Tracing memories…</div>
{:else if failure}
	<div class="failure-state">
		<Notice tone="danger">{failure}</Notice>
		<div class="state-actions">
			<Button variant="primary" onclick={onRetry}>Try again</Button>
			<Button variant="secondary" onclick={onReset}>Return to player view</Button>
		</div>
	</div>
{:else if graph}
	<div class="evidence-stack">
		{#if graph.partial}<Notice tone="warning">A memory source was unavailable. The preview may be incomplete.</Notice>{/if}
		{#if !graph.memories.length}
			<div class="empty">
				<Network size={32} aria-hidden="true" />
				<h3>{historyOpen ? 'No visible memories on this turn' : graph.actor ? 'No shared memories for ' + graph.actor.name : 'No memories to show yet'}</h3>
				<p>{historyOpen ? 'Only player-visible records still present in this story can appear here.' : graph.actor ? 'A character needs a visible belief or something they witnessed, learned or were told.' : 'Try another subject or continue the story to create new evidence.'}</p>
				{#if canReset}<Button onclick={onReset}>Show the whole scene</Button>
				{:else}<Button onclick={onReturnToStory}>Return to the story</Button>{/if}
			</div>
		{:else}
			<div class="evidence-grid">
				<div class="evidence-panel">
					<div class="evidence-head">
						<div aria-live="polite">
							<strong>{historyOpen ? 'Last turn' : graph.actor?.name ?? 'Scene recall'}</strong>
							<span>{graph.memories.length} {graph.memories.length === 1 ? 'memory' : 'memories'}{#if !historyOpen}&nbsp;· ~{graph.tokenEstimate.toLocaleString()} of {graph.tokenBudget.toLocaleString()} tokens{/if}</span>
						</div>
					</div>
					<div class="evidence-body">
						{@render memoryList(graph.memories)}
					</div>
					<div class="evidence-foot">
						<Network size={16} aria-hidden="true" />
						<span>
							{#if graph.actor}
								Only {graph.actor.name}’s visible beliefs and learned claims are shown.
							{:else}
								Select a memory to see why it surfaced, its linked records and its sources.
							{/if}
						</span>
					</div>
				</div>
				<aside class="inspector" tabindex="-1" bind:this={inspector} aria-label="Memory details">
					{#if focused}
						<div class="inspector-meta"><span class="entity-badge">{@render emblem(focused)}</span>{focused.type}</div>
						<h3>{focused.name}</h3>
						<Button size="sm" iconEnd={ArrowUpRight} onclick={() => onOpenRecord(loreSection(focused), focused.id)}>Open in people and places</Button>
						{#if focused.type === 'character' && focused.id !== actorId && focused.id !== protagonistId}
							<Button variant="secondary" size="sm" icon={Eye} onclick={() => onSeeThrough(focused)}>View their memories</Button>
						{/if}
						<h4>Connected memories</h4>
						{@render memoryList(connections)}
					{:else if selected}
						{@const Icon = icons[selected.type]}
						<div class="inspector-meta tone-{selected.type}">
							<Icon size={17} aria-hidden="true" /> {memoryLabels[selected.type]}
							{#if selected.turn !== null}<span>Turn {selected.turn}</span>{/if}
							{#if selected.estimatedTokens}<span>~{selected.estimatedTokens} tokens</span>{/if}
						</div>
						<h3>{selected.title}</h3>
						<p class="excerpt">{selected.text}</p>
						{#if selected.type === 'npc_belief'}
							<p class="belief-note">Personal belief{selected.confidence !== null ? ' · ' + Math.round(selected.confidence * 100) + '% confidence' : ''}. It may be mistaken.</p>
						{:else if selected.type === 'plot_ledger'}
							<p class="belief-note">A plan or obligation can still change.</p>
						{/if}
						<h4>{historyOpen ? 'Prompt details' : 'Why it surfaced'}</h4>
						<div class="pills">
							{#each selected.signals as signal, index (index)}<span>{signal}</span>{/each}
							{#if selected.usedLastTurn}<span class="used"><Check size={13} aria-hidden="true" /> {selected.promptStatus ? promptLabels[selected.promptStatus] : 'Recalled last turn'}</span>{/if}
						</div>
						{#if selected.links.length}
							<h4>Linked records</h4>
							<div class="records">
								{#each selected.links as link (link.entityId)}
									{@const record = records.get(link.entityId)}
									{#if record}
										<button type="button" onclick={() => onSelectEntity(record)}>
											<span class="entity-badge">{@render emblem(record)}</span>
											<span><small>{relationLabel[link.relation]}</small><strong>{record.name}</strong></span>
											<ArrowUpRight size={15} aria-hidden="true" />
										</button>
									{/if}
								{/each}
							</div>
						{/if}
						{#if !graph.actor}
							<h4>Source passages</h4>
							{#each selected.sources as source (source.id)}
								<div class="source">
									<button type="button" class="source-record" onclick={() => onOpenRecord('transcript', source.id)}>
										<span><BookOpenText size={15} aria-hidden="true" /> Entry {source.position + 1}<ArrowUpRight size={14} aria-hidden="true" /></span>
										{source.excerpt}
									</button>
									<button type="button" class="read-passage" onclick={() => onReadSource(source.id)}>
										<BookOpen size={14} aria-hidden="true" /> Read in story
									</button>
								</div>
							{:else}
								<p class="quiet">No visible transcript source was attached.</p>
							{/each}
						{/if}
					{/if}
				</aside>
			</div>
			<p class="footnote">{historyOpen ? 'Retrieval happens before the prompt is trimmed. Private and deleted records stay hidden.' : 'Local preview · No model calls. A live turn can include the narrator’s private context and other tools.'}</p>
		{/if}
	</div>
{/if}

<style>
	.evidence-stack { display: grid; gap: var(--space-4); min-width: 0; }
	.evidence-grid { display: grid; grid-template-columns: minmax(0, 1fr) clamp(294px, 30%, 388px); gap: 18px; align-items: start; }
	.evidence-panel, .inspector, .empty { min-width: 0; border: 1px solid var(--border-primary); border-radius: 16px; background: var(--bg-secondary); box-shadow: var(--elevation-card); }
	.empty { min-height: 300px; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 32px; text-align: center; color: var(--text-accent); }
	.empty p { max-width: 440px; margin-bottom: 18px; font: 400 var(--fs-13)/1.55 var(--font-ui); color: var(--text-muted); }
	.failure-state { display: grid; gap: var(--space-3); }
	.state-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.evidence-panel { overflow: hidden; }
	.evidence-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 16px 20px; border-bottom: 1px solid var(--border-secondary); }
	.evidence-head strong { display: block; font: 600 var(--fs-22)/1.2 var(--font-display); }
	.evidence-head span { font-size: var(--fs-12); color: var(--text-muted); }
	.evidence-foot { display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-top: 1px solid var(--border-secondary); }
	.evidence-foot span { font: 400 var(--fs-13)/1.55 var(--font-ui); color: var(--text-muted); }
	.evidence-foot :global(svg) { color: var(--text-accent); flex-shrink: 0; }
	.footnote { margin-top: 14px; font: 400 var(--fs-12)/1.55 var(--font-ui); color: var(--text-muted); }
	h3 { font: 600 29px/1.12 var(--font-display); color: var(--text-primary); margin-block: 13px; overflow-wrap: anywhere; }
	h4 { font: 600 var(--fs-13)/1.5 var(--font-ui); margin-block: 22px 9px; }
	.quiet, .belief-note { font: 400 var(--fs-13)/1.55 var(--font-ui); color: var(--text-muted); }
	.memory-list { display: grid; list-style: none; margin: 0; padding: 0; }
	.memory-list li { min-width: 0; }
	.evidence-body .memory-list { padding: 2px 14px 12px; }
	.memory-row, .inspector-meta { --tone: var(--text-accent); }
	.tone-episodic { --tone: var(--jade); }
	.tone-plot_ledger { --tone: var(--rust); }
	.tone-npc_belief { --tone: var(--iris); }
	.tone-faction, .tone-hot { --tone: var(--info); }
	.glyph, .entity-badge { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 34px; height: 34px; border-radius: 50%; background: var(--bg-secondary); color: var(--tone); border: 1px solid color-mix(in srgb, var(--tone) 65%, transparent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--tone) 7%, transparent); }
	.memory-row small, .records small { display: block; color: var(--tone); font-size: var(--fs-12); margin-bottom: 2px; }
	.memory-row strong { color: var(--text-secondary); font-weight: var(--weight-medium); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
	.memory-row:hover strong, .memory-row[aria-pressed=true] strong { color: var(--text-primary); }
	.memory-row:hover .glyph, .memory-row[aria-pressed=true] .glyph { border-color: var(--tone); box-shadow: 0 0 0 4px color-mix(in srgb, var(--tone) 20%, transparent), 0 0 16px color-mix(in srgb, var(--tone) 33%, transparent); }
	.memory-row[aria-pressed=true] .glyph { color: var(--bg-primary); background: var(--tone); }
	.entity-badge { --tone: var(--text-accent); width: 44px; height: 44px; overflow: hidden; }
	.portrait { display: block; width: 100%; height: 100%; object-fit: cover; }
	.inspector { padding: 22px; background: linear-gradient(155deg, var(--accent-soft), transparent 180px), var(--bg-secondary); border-color: var(--story-rule); scroll-margin-block: 16px; }
	.inspector:focus { outline: none; }
	.inspector-meta { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: var(--fs-12); color: var(--tone); }
	.inspector-meta > span:not(.entity-badge) { padding-left: 8px; border-left: 1px solid var(--border-primary); color: var(--text-muted); }
	.excerpt { font: 400 var(--fs-14)/1.75 var(--font-story); color: var(--text-reader); white-space: pre-wrap; overflow-wrap: anywhere; }
	.belief-note { margin-top: 9px; color: var(--iris); }
	.pills { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
	.pills span { display: flex; align-items: center; gap: 10px; font-size: var(--fs-12); color: var(--text-secondary); line-height: 1.3; background: var(--tint-2); border-radius: 5px; padding: 5px 8px; }
	.pills .used { gap: 4px; color: var(--jade); }
	.records button, .memory-row { display: flex; align-items: center; gap: 12px; width: 100%; color: var(--text-secondary); border-top: 1px solid var(--border-secondary); text-align: left; padding: 10px 3px; font-size: var(--fs-13); }
	.records button > span:nth-child(2), .memory-row > span:nth-child(2) { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	.records small { color: var(--text-muted); }
	.records strong { font-weight: var(--weight-medium); }
	.records .entity-badge { width: 32px; height: 32px; border-color: var(--story-rule); }
	.memory-row { padding: 13px 10px; }
	.memory-row[aria-pressed=true] { background: var(--accent-soft); }
	.memory-row:hover, .records button:hover, .source:hover { background: var(--tint-1); }
	.source-record { display: block; text-align: left; color: inherit; }
	.read-passage { display: flex; align-items: center; gap: 6px; margin-top: 6px; color: var(--text-accent); min-height: 32px; }
	.read-passage:hover { text-decoration: underline; }
	.source { padding: 10px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); width: 100%; text-align: left; color: var(--text-secondary); font-size: var(--fs-13); line-height: 1.55; margin-bottom: 6px; overflow-wrap: anywhere; }
	.source span { display: flex; align-items: center; gap: 6px; color: var(--text-accent); margin-bottom: 4px; }
	@container (max-width: 946px) {
		.evidence-grid { grid-template-columns: minmax(0, 1fr); }
	}
	@container (max-width: 640px) {
		.evidence-head, .evidence-foot { padding: 12px; }
		.evidence-head strong { font-size: 19px; }
		.inspector { padding: 17px; }
	}
</style>
