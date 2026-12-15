<script lang="ts">
	import { tick, untrack } from 'svelte';
	import {
		ArrowUpRight, BookOpen, BookOpenText, Brain, Castle, Check, CircleDot, Compass, Eye,
		Feather, FileText, Hourglass, List, Loader2, MapPin, Network, RefreshCw, Search, Shield, UserRound, X,
	} from 'lucide-svelte';
	import type { GraphEntity, GraphMemory, MemoryGraph } from '$lib/contracts/memoryGraph';
	import { app } from '$lib/stores/app.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { buildBackendClientContext } from '$lib/services/backendClientContext';
	import { fetchMemoryGraph } from '$lib/services/backendMemory';
	import { entityVisibilityIndex, isPlayerVisible } from '../story/world/playerVisibility';
	import { Button, IconButton, Notice } from '$lib/components/ui';
	import { layoutAtlas, loreSection, memoryLabels } from './atlas';

	const icons = { canonical: BookOpen, episodic: Feather, hot: CircleDot, npc_belief: Brain,
		plot_ledger: Hourglass, procedural: FileText, faction: Shield };
	const relationLabel = { involves: 'Involves', believes: 'Believed by', knows: 'Known by', at: 'Place' };
	let graph = $state.raw<MemoryGraph | null>(null);
	let busy = $state(false);
	let failure = $state('');
	const initialQuery = app.takeMemoryQuery();
	let query = $state(initialQuery);
	let submitted = $state(initialQuery);
	let actorId = $state('');
	let historyOpen = $state(false);
	let extraActor = $state<GraphEntity | null>(null);
	const promptLabels = { sent: 'Sent to narrator', partial: 'Partly sent', omitted: 'Left out of prompt' };
	let selectedKey = $state('');
	let entityId = $state('');
	let width = $state(680);
	let list = $state(false);
	let reload = $state(0);
	let inspector = $state<HTMLElement>();
	let generation = 0;
	const storyId = $derived(story.currentStory?.serverStoryId);
	const visibility = $derived(entityVisibilityIndex(story.campaignProjection?.entities));
	const cast = $derived(story.characters.filter(person => isPlayerVisible(person, visibility)
		&& person.id !== story.protagonist?.id).sort((a, b) => a.name.localeCompare(b.name)));
	const selected = $derived(graph?.memories.find(item => item.key === selectedKey) ?? graph?.memories[0]);
	const focused = $derived(graph?.entities.find(item => item.id === entityId));
	const linked = $derived(new Set(selected?.links.map(link => link.entityId)));
	const records = $derived(new Map(graph?.entities.map(entity => [entity.id, entity])));
	const portrait = $derived(new Map(story.characters.filter(person => isPlayerVisible(person, visibility) && person.portrait)
		.map(person => [person.id, person.portrait])));
	const connections = $derived(graph?.memories.filter(item => item.links.some(edge => edge.entityId === entityId)) ?? []);
	const atlas = $derived(graph ? layoutAtlas(graph, width || 680, entityId) : null);
	const strongest = $derived(atlas?.ordered[0]);
	const mode = $derived(settings.uiSettings.economyMode === true);
	const memoryBudget = $derived(settings.uiSettings.backendMemoryTokenBudget);
	const changed = $derived(query.trim() !== submitted);

	$effect(() => {
		const target = storyId;
		const actor = actorId;
		const history = historyOpen;
		const search = history ? '' : submitted;
		const economyMode = mode;
		const budget = memoryBudget;
		const waiting = story.hydratingWorld;
		// Re-read after a committed turn, lore edit or explicit refresh. Typing is local.
		void story.currentStory?.serverVersion;
		void reload;
		const sequence = ++generation;
		graph = null;
		entityId = '';
		selectedKey = '';
		failure = '';
		busy = Boolean(target);
		if (!target || waiting) return;
		const context = untrack(() => buildBackendClientContext({
			characters: story.characters, locations: story.locations, entries: story.entries,
			promptEntries: story.promptEntries, currentActionText: search, economyMode, backendMemoryTokenBudget: budget,
		}));
		void fetchMemoryGraph(target, {
			query: search, ...(history ? { lastTurn: true } : actor ? { actorEntityId: actor } : {}),
			sceneEntityIds: context.sceneEntityIds.slice(0, 24), presentNpcIds: context.presentNpcIds,
			tokenBudget: context.memoryTokenBudget,
		}).then(result => {
			if (sequence !== generation) return;
			graph = result;
			selectedKey = result.memories[0]?.key ?? '';
		}).catch(() => {
			if (sequence === generation) failure = 'Could not read this viewpoint. Refresh or choose another character.';
		}).finally(() => {
			if (sequence === generation) busy = false;
		});
		return () => { generation += 1; };
	});

	function recall(event: SubmitEvent) {
		event.preventDefault();
		submitted = query.trim();
		reload++;
	}

	function seeThrough(person: GraphEntity) {
		extraActor = person;
		historyOpen = false;
		actorId = person.id;
		query = '';
		submitted = '';
		void inspector?.closest('.atlas-page')?.scrollTo({ top: 0 });
	}

	function reset() {
		historyOpen = false;
		query = '';
		submitted = '';
		actorId = '';
		reload++;
	}

	function inspect(memory: GraphMemory) {
		selectedKey = memory.key;
		entityId = '';
		void revealInspector();
	}

	function inspectEntity(entity: GraphEntity) {
		entityId = entity.id;
		void revealInspector();
	}

	async function revealInspector() {
		await tick();
		if (!inspector) return;
		inspector.scrollTop = 0;
		const rect = inspector.getBoundingClientRect();
		if (rect.top > window.innerHeight * 0.48) inspector.scrollIntoView({ block: 'start', behavior: 'instant' });
		inspector.focus({ preventScroll: true });
	}

	function openRecord(section: string, id: string) {
		app.openLore({ storyId: story.currentStory?.id, section, recordId: id });
	}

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
	<div class="memory-list">
		{#each items as memory (memory.key)}
			{@const Icon = icons[memory.type]}
			<button type="button" class="memory-row tone-{memory.type}" aria-pressed={!focused && selectedKey === memory.key} onclick={() => inspect(memory)}>
				<span class="glyph"><Icon size={17} aria-hidden="true" /></span>
				<span><small>{memoryLabels[memory.type]}{memory.turn !== null ? ' · Turn ' + memory.turn : ''}</small>
					<strong>{memory.title || memory.text}</strong></span>
				<ArrowUpRight size={15} aria-hidden="true" />
			</button>
		{/each}
	</div>
{/snippet}

<section class="atlas-page" aria-label="Agent memory">
	<div class="atlas-wrap">
		<div class="atlas-intro">
			<div>
				<h2>Agent memory</h2>
				<p>{historyOpen ? 'Visible records behind the latest narrated turn, shown with their current text.' : 'Preview what the engine recalls for this scene. Select a memory to see its sources.'}</p>
			</div>
			<button type="button" class="mode-link" onclick={() => app.openSettings('memory')} title="Change the recall budget">
				<Feather size={15} aria-hidden="true" /> {mode ? 'Economy' : 'Custom limits'}
				<ArrowUpRight size={13} aria-hidden="true" />
			</button>
		</div>
		{#if !storyId}
			<Notice>Import this story to the local engine to explore its memory.</Notice>
		{:else}
			{#if historyOpen}
				<div class="history-bar">
					<Button size="sm" variant="secondary" icon={Network} onclick={() => historyOpen = false}>Scene recall</Button>
					{#if graph?.lastTurn}
						<button type="button" class="read-passage" onclick={() => story.currentStory && graph?.lastTurn && app.openStorySource(story.currentStory.id, graph.lastTurn.entryId)}>
							<BookOpenText size={16} aria-hidden="true" /> Read entry {graph.lastTurn.position + 1}
						</button>
					{/if}
				</div>
			{:else}
			<form class="recall-form" onsubmit={recall}>
				<label class="viewpoint">
					<Eye aria-hidden="true" size={17} />
					<select aria-label="Memory viewpoint" bind:value={actorId}>
						<option value="">Player view</option>
						{#if extraActor && !cast.some(person => person.id === extraActor?.id)}
							<option value={extraActor.id}>{extraActor.name}</option>
						{/if}
						{#each cast as person (person.id)}
							<option value={person.id}>{person.name}</option>
						{/each}
					</select>
				</label>
				<div class="query">
					<Search size={16} aria-hidden="true" />
					<input aria-label="Search memories" autocomplete="off" maxlength="500" placeholder="Recall a person, place or promise…" bind:value={query} />
					{#if query || submitted}
						<IconButton label="Clear search" icon={X} size="sm" onclick={() => { query = ''; submitted = ''; }} />
					{/if}
				</div>
				<Button type="submit" variant="primary" icon={changed ? Search : RefreshCw} disabled={busy}>{changed ? 'Recall' : 'Refresh'}</Button>
			</form>
			{#if graph?.lastTurn}
				<button type="button" class="read-passage history-link" onclick={() => historyOpen = true}>
					<Hourglass size={15} aria-hidden="true" /> What was recalled last turn? <ArrowUpRight size={14} aria-hidden="true" />
				</button>
			{/if}
			{/if}
			{#if busy}
				<div class="empty" role="status"><Loader2 class="animate-spin" size={26} /> Tracing memories…</div>
			{:else if failure}
				<Notice tone="danger">{failure}</Notice>
				<Button onclick={reset}>Return to player view</Button>
			{:else if graph && atlas}
				{#if graph.partial}<Notice tone="warning">A memory source was unavailable. The preview may be incomplete.</Notice>{/if}
				{#if !graph.memories.length}
					<div class="empty">
						<Network size={32} aria-hidden="true" />
						<h3>{historyOpen ? 'No visible memories on this turn' : graph.actor ? 'No shared memories for ' + graph.actor.name : 'No memories to show yet'}</h3>
						<p>{historyOpen ? 'Only player-visible records still present in this story can appear here.' : graph.actor ? 'A character needs a visible belief or something they witnessed, learned or were told.' : 'Try another subject or continue the story to create new evidence.'}</p>
						{#if submitted || actorId || historyOpen}<Button onclick={reset}>Show the whole scene</Button>
						{:else}<Button onclick={() => app.selectStoryTab('play')}>Return to the story</Button>{/if}
					</div>
				{:else}
					<div class="atlas-grid">
						<div class="chart">
							<div class="chart-head">
								<div aria-live="polite">
									<strong>{historyOpen ? 'Last turn' : graph.actor?.name ?? 'Scene recall'}</strong>
									<span>{graph.memories.length} {graph.memories.length === 1 ? 'memory' : 'memories'}{#if !historyOpen}&nbsp;· ~{graph.tokenEstimate.toLocaleString()} of {graph.tokenBudget.toLocaleString()} tokens{/if}</span>
								</div>
								<div class="switcher">
									<IconButton label="Graph view" title="Graph view" icon={Network} pressed={!list} onclick={() => { list = false; }} />
									<IconButton label="List view" title="List view" icon={List} pressed={list} onclick={() => { list = true; }} />
								</div>
							</div>
							<div class="chart-inner" bind:clientWidth={width}>
								{#if list}
									{@render memoryList(graph.memories)}
								{:else}
									<div class="sky" class:narrow={atlas.narrow} style:height={atlas.height + 'px'}>
										<svg width="100%" height="100%" aria-hidden="true" focusable="false">
											<g class="dial" transform="translate({atlas.width / 2} {atlas.height / 2})">
												{#each [80, 136, 142, 186, 243] as radius}
													<circle r={radius} stroke-dasharray={radius === 142 ? '2 7' : 'none'} />
												{/each}
												{#each Array(16) as _, i}
													<path d="M0 -136 L4 -163 0 -185 -4 -163 Z M0 -69 V-136" transform="rotate({i * 22.5})" />
												{/each}
											</g>
											{#each atlas.trails as edge}
												<path class="trail" class:highlight={focused ? focused.id === edge.entityId : selectedKey === edge.key} class:belief={edge.relation === 'believes'} d={edge.path} />
											{/each}
										</svg>
										{#each atlas.leaves as leaf (leaf.value.key)}
											{@const item = leaf.value}
											{@const Icon = icons[item.type]}
											<button class="leaf tone-{item.type}" type="button" class:right={leaf.right} style:top={leaf.y + 'px'} style:left={leaf.x + 'px'}
												style:width={leaf.right ? atlas.width - leaf.x + 'px' : leaf.x + 'px'}
												aria-pressed={!focused && selectedKey === item.key} class:related={focused && connections.includes(item)}
												onclick={() => inspect(item)} title={item.title + ' · ' + memoryLabels[item.type]}>
												<span class="leaf-label"><small>{memoryLabels[item.type]}</small><strong>{item.title || item.text}</strong></span>
												<span class="glyph"><Icon size={17} aria-hidden="true" /></span>
											</button>
										{/each}
										{#each atlas.anchors as node (node.value.id)}
											<button class="anchor" style:left={node.x + 'px'} style:top={node.y + 'px'}
												class:related={!focused && linked.has(node.value.id)}
												aria-pressed={focused?.id === node.value.id} type="button" title={node.value.name}
												onclick={() => inspectEntity(node.value)}>
												<span class="anchor-dot">{@render emblem(node.value)}</span>
												<strong>{node.value.name}</strong>
											</button>
										{/each}
									</div>
								{/if}
							</div>
							<div class="chart-foot">
								<Network size={16} aria-hidden="true" />
								<span>
									{#if graph.actor}
										Only {graph.actor.name}’s visible beliefs and learned claims are shown.
									{:else if strongest && strongest.degree > 1}
										{strongest.value.name} connects {strongest.degree} of these {graph.memories.length} memories.
									{:else}
										Lines follow saved links to characters, objects or places. Unlinked memories stand alone.
									{/if}
									{#if !list && atlas.ordered.length > atlas.anchors.length}
										Select a memory for all its links.
									{/if}
								</span>
							</div>
						</div>
						<aside class="inspector" tabindex="-1" bind:this={inspector} aria-label="Memory details">
							{#if focused}
								<div class="inspector-meta"><span class="anchor-dot">{@render emblem(focused)}</span>{focused.type}</div>
								<h3>{focused.name}</h3>
								<Button size="sm" iconEnd={ArrowUpRight} onclick={() => openRecord(loreSection(focused), focused.id)}>Open in Lore</Button>
								{#if focused.type === 'character' && focused.id !== actorId && focused.id !== story.protagonist?.id}
									<Button variant="secondary" size="sm" icon={Eye} onclick={() => focused && seeThrough(focused)}>View their memories</Button>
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
									{#each selected.signals as signal}<span>{signal}</span>{/each}
									{#if selected.usedLastTurn}<span class="used"><Check size={13} /> {selected.promptStatus ? promptLabels[selected.promptStatus] : 'Recalled last turn'}</span>{/if}
								</div>
								{#if selected.links.length}
									<h4>Linked records</h4>
									<div class="records">
										{#each selected.links as link (link.entityId)}
											{@const record = records.get(link.entityId)}
											{#if record}
												<button type="button" onclick={() => inspectEntity(record)}>
													<span class="anchor-dot">{@render emblem(record)}</span>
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
											<button type="button" class="source-record" onclick={() => openRecord('transcript', source.id)}>
												<span><BookOpenText size={15} aria-hidden="true" /> Entry {source.position + 1}<ArrowUpRight size={14} aria-hidden="true" /></span>
												{source.excerpt}
											</button>
											{#if story.currentStory}
												<button type="button" class="read-passage" onclick={() => story.currentStory && app.openStorySource(story.currentStory.id, source.id)}>
													<BookOpen size={14} aria-hidden="true" /> Read in story
												</button>
											{/if}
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
			{/if}
		{/if}
	</div>
</section>

<style>
	.atlas-page { height: 100%; min-height: 0; flex: 1; overflow: auto; background: radial-gradient(ellipse at 23% 15%, color-mix(in srgb, var(--jade) 5%, transparent), transparent 60%); container-type: inline-size; }
	.atlas-wrap { width: 100%; max-width: 1420px; margin-inline: auto; padding: clamp(18px, 3.2vw, 44px); padding-block-start: clamp(16px, 2.5vw, 32px); }
	.atlas-intro, .chart-head, .chart-foot, .recall-form, .viewpoint, .query, .switcher, .inspector-meta, .mode-link, .pills, .pills span, .source span { display: flex; align-items: center; gap: 10px; }
	.atlas-intro, .chart-head { justify-content: space-between; }
	h2, h3 { font: 600 clamp(32px, 4vw, 44px)/1.04 var(--font-display); color: var(--text-primary); }
	h3 { font-size: 29px; line-height: 1.12; margin-block: 13px; overflow-wrap: anywhere; }
	h4 { font: 600 var(--fs-13)/1.5 var(--font-ui); margin-block: 22px 9px; }
	.atlas-intro p, .quiet, .footnote, .chart-foot, .belief-note, .empty p { font: 400 var(--fs-13)/1.55 var(--font-ui); color: var(--text-muted); }
	.atlas-intro p { margin-top: 6px; }
	.mode-link { flex: none; color: var(--jade); background: color-mix(in srgb, var(--jade) 7%, transparent); border: 1px solid color-mix(in srgb, var(--jade) 25%, transparent); border-radius: 22px; min-height: 34px; padding: 6px 12px; gap: 6px; font-size: var(--fs-13); }
	.mode-link:hover { border-color: var(--jade); }
	.recall-form { margin: 22px 0; }
	.viewpoint, .query { border: 1px solid var(--border-primary); color: var(--text-muted); border-radius: var(--r-md); padding-inline: 12px; min-height: 42px; background: var(--bg-secondary); min-width: 0; }
	.viewpoint:focus-within, .query:focus-within { border-color: var(--text-accent); }
	.viewpoint { flex-basis: clamp(180px, 24%, 260px); }
	.query { flex: 1; padding-right: 4px; }
	.viewpoint select, .query input { color: var(--text-primary); font-size: var(--fs-14); border: 0; width: 100%; min-width: 0; padding: 0; background: transparent; outline: none; }
	.viewpoint select { cursor: pointer; }
	.viewpoint option { background: var(--bg-elevated); }
	.recall-form :global(svg) { flex-shrink: 0; }
	.atlas-grid { display: grid; grid-template-columns: minmax(0, 1fr) clamp(294px, 30%, 388px); gap: 18px; align-items: start; }
	.chart, .inspector, .empty { min-width: 0; border: 1px solid var(--border-primary); border-radius: 16px; background: var(--bg-secondary); box-shadow: var(--elevation-card); }
	.empty { min-height: 300px; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 32px; text-align: center; color: var(--text-accent); }
	.empty p { max-width: 440px; margin-bottom: 18px; }
	.chart { overflow: hidden; }
	.chart-head { padding: 16px 20px; border-bottom: 1px solid var(--border-secondary); }
	.chart-head strong { display: block; font: 600 var(--fs-22)/1.2 var(--font-display); }
	.chart-head span { font-size: var(--fs-12); color: var(--text-muted); }
	.switcher { gap: 1px; border-radius: var(--r-md); padding: 2px; background: var(--well); }
	.switcher :global([aria-pressed=true]) { color: var(--text-accent); background: var(--accent-soft); }
	.chart-foot { padding: 14px 18px; border-top: 1px solid var(--border-secondary); }
	.chart-foot :global(svg) { color: var(--text-accent); flex-shrink: 0; }
	.footnote { margin-top: 14px; font-size: var(--fs-12); }
	.sky { position: relative; isolation: isolate; overflow: hidden; background: radial-gradient(ellipse at center, color-mix(in srgb, var(--jade) 9%, var(--well)), var(--well) 80%); }
	.sky::before { position: absolute; content: ''; inset: 0; background: radial-gradient(var(--border-primary) 0.7px, transparent 1px) center / 24px 24px; opacity: 0.5; }
	.sky > svg { position: absolute; inset: 0; pointer-events: none; }
	.dial { fill: none; stroke: var(--text-accent); opacity: 0.115; stroke-width: 0.9; }
	.trail { fill: none; stroke: var(--text-muted); stroke-width: 1.25; opacity: 0.47; transition: opacity var(--dur-1); }
	.trail.belief { stroke-dasharray: 5 4; }
	.trail.highlight { opacity: 1; stroke: var(--text-accent); stroke-width: 2.2; filter: drop-shadow(0 0 5px var(--accent-line)); }
	.leaf, .memory-row, .inspector-meta { --tone: var(--text-accent); }
	.tone-episodic { --tone: var(--jade); }
	.tone-plot_ledger { --tone: var(--rust); }
	.tone-npc_belief { --tone: var(--iris); }
	.tone-faction, .tone-hot { --tone: var(--info); }
	.leaf, .anchor { position: absolute; display: flex; align-items: center; justify-content: flex-end; }
	.leaf { transform: translate(calc(-100% + 17px), -50%); padding-left: 5px; gap: 10px; min-height: 54px; border-radius: var(--r-md); }
	.leaf.right { transform: translate(-17px, -50%); flex-direction: row-reverse; padding-left: 0; padding-right: 5px; }
	.leaf-label { font-size: var(--fs-13); text-align: right; line-height: 1.32; min-width: 0; }
	.right .leaf-label { text-align: left; }
	.leaf-label small, .memory-row small, .records small { display: block; color: var(--tone); font-size: var(--fs-12); margin-bottom: 2px; }
	.leaf strong, .memory-row strong { color: var(--text-secondary); font-weight: var(--weight-medium); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
	.glyph, .anchor-dot { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 34px; height: 34px; border-radius: 50%; background: var(--bg-secondary); color: var(--tone); border: 1px solid color-mix(in srgb, var(--tone) 65%, transparent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--tone) 7%, transparent); }
	.leaf:hover strong, .leaf[aria-pressed=true] strong, .leaf.related strong { color: var(--text-primary); }
	.leaf:hover .glyph, .leaf[aria-pressed=true] .glyph, .leaf.related .glyph, .anchor:hover .anchor-dot, .anchor[aria-pressed=true] .anchor-dot, .anchor.related .anchor-dot {
		border-color: var(--tone); box-shadow: 0 0 0 4px color-mix(in srgb, var(--tone) 20%, transparent), 0 0 16px color-mix(in srgb, var(--tone) 33%, transparent);
	}
	.leaf[aria-pressed=true] .glyph { color: var(--bg-primary); background: var(--tone); }
	.anchor { flex-direction: column; transform: translate(-50%, -22px); width: min(29%, 146px); gap: 5px; }
	.anchor-dot { --tone: var(--text-accent); width: 44px; height: 44px; overflow: hidden; }
	.portrait { display: block; width: 100%; height: 100%; object-fit: cover; }
	.anchor strong { font-weight: var(--weight-medium); max-width: 100%; padding: 1px 6px 2px; background: var(--well); border-radius: 4px; color: var(--text-primary); font-size: var(--fs-12); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.narrow .leaf { gap: 7px; padding-inline-start: 2px; }
	.narrow .leaf-label { font-size: var(--fs-12); }
	.narrow .anchor { width: 39%; }
	.narrow .leaf small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.inspector { padding: 22px; background: linear-gradient(155deg, var(--accent-soft), transparent 180px), var(--bg-secondary); border-color: var(--story-rule); scroll-margin-block: 16px; }
	.inspector:focus { outline: none; }
	.inspector-meta { font-size: var(--fs-12); color: var(--tone); gap: 7px; flex-wrap: wrap; }
	.inspector-meta > span:not(.anchor-dot) { padding-left: 8px; border-left: 1px solid var(--border-primary); color: var(--text-muted); }
	.excerpt { font: 400 var(--fs-14)/1.75 var(--font-story); color: var(--text-reader); white-space: pre-wrap; overflow-wrap: anywhere; }
	.belief-note { margin-top: 9px; color: var(--iris); }
	.pills { flex-wrap: wrap; gap: 6px; }
	.pills span { font-size: var(--fs-12); color: var(--text-secondary); line-height: 1.3; background: var(--tint-2); border-radius: 5px; padding: 5px 8px; }
	.pills .used { gap: 4px; color: var(--jade); }
	.records button, .memory-row { display: flex; align-items: center; gap: 12px; width: 100%; color: var(--text-secondary); border-top: 1px solid var(--border-secondary); text-align: left; padding: 10px 3px; font-size: var(--fs-13); }
	.records button > span:nth-child(2), .memory-row > span:nth-child(2) { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	.records small { color: var(--text-muted); }
	.records strong { font-weight: var(--weight-medium); }
	.records .anchor-dot { width: 32px; height: 32px; border-color: var(--story-rule); }
	.memory-row { padding: 13px 10px; }
	.chart-inner .memory-list { padding: 2px 14px 12px; }
	.memory-row[aria-pressed=true] { background: var(--accent-soft); }
	.memory-row:hover, .records button:hover, .source:hover { background: var(--tint-1); }
	.history-bar { display: flex; gap: 16px; flex-wrap: wrap; align-items: center; margin: 16px 0; }
	.history-bar .read-passage, .read-passage.history-link { margin-top: 0; font-size: var(--fs-13); }
	.read-passage.history-link { margin: -10px 0 12px; }
	.source-record { display: block; text-align: left; color: inherit; }
	.read-passage { display: flex; align-items: center; gap: 6px; margin-top: 6px; color: var(--text-accent); min-height: 32px; }
	.read-passage:hover { text-decoration: underline; }
	.source { padding: 10px; border: 1px solid var(--border-secondary); border-radius: var(--r-md); width: 100%; text-align: left; color: var(--text-secondary); font-size: var(--fs-13); line-height: 1.55; margin-bottom: 6px; overflow-wrap: anywhere; }
	.source span { gap: 6px; color: var(--text-accent); margin-bottom: 4px; }
	@container (max-width: 946px) {
		.atlas-grid { grid-template-columns: minmax(0, 1fr); }
	}
	@container (max-width: 640px) {
		.atlas-wrap { padding: 16px 12px 28px; }
		.atlas-intro { align-items: start; gap: 4px; }
		.atlas-intro h2 { font-size: 29px; }
		.mode-link { padding-inline: 8px; }
		.recall-form { display: grid; grid-template-columns: 1fr auto; margin: 15px 0; gap: 8px; }
		.recall-form .viewpoint { grid-column: 1; grid-row: 1; }
		.query { grid-column: 1 / -1; grid-row: 2; }
		.viewpoint select, .query input { font-size: var(--fs-16); }
		.chart-head, .chart-foot { padding: 12px; }
		.chart-head strong { font-size: 19px; }
		.switcher { flex-shrink: 0; }
		.inspector { padding: 17px; }
	}
</style>
