<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { BookOpen, FileText, Loader2, Network, RefreshCw } from 'lucide-svelte';
	import { Button, EmptyState, Notice, Pill, SearchInput, Segmented } from '$lib/components/ui';
	import { defaultWikiPagePath, filterWikiPages } from '$lib/utils/wikiBrowser';
	import { renderWikiMarkdown } from '$lib/utils/wikiMarkdown';
	import WikiGraph from './WikiGraph.svelte';

	interface WikiPageSummary {
		path: string;
		title: string;
		layer: string;
		type: string | null;
		tags: string[];
		headings: string[];
		links: string[];
		backlinks: string[];
		unresolvedLinkCount: number;
		excerpt: string;
		textChars: number;
		updatedAt: string;
	}

	interface WikiLinkEntry {
		title: string;
		path: string | null;
	}

	interface WikiPageDetail extends Omit<WikiPageSummary, 'links'> {
		markdown: string;
		links: WikiLinkEntry[];
		backlinkPages: { path: string; title: string }[];
		sources: { id: string; path: string; title: string }[];
	}

	interface WikiBrowserIndex {
		storyId: string;
		storyTitle: string;
		exists: boolean;
		pages: WikiPageSummary[];
		edges: { from: string; to: string }[];
		layerCounts: Record<string, number>;
		page: WikiPageDetail | null;
		meta: { title: string | null; generatedAt: string | null; serverVersion: number | null };
	}

	let {
		storyId,
		initialPage = null,
	}: {
		/** The server story id whose generated vault is shown. Never a filesystem path. */
		storyId: string | null;
		initialPage?: string | null;
	} = $props();

	const layerOptions = [
		{ value: 'all', label: 'All' },
		{ value: 'wiki', label: 'Wiki' },
		{ value: 'sources', label: 'Sources' },
	];

	let loadedStoryId = '';
	let indexRequest = 0;
	let pageRequest = 0;
	let index = $state.raw<WikiBrowserIndex | null>(null);
	let page = $state.raw<WikiPageDetail | null>(null);
	let selectedPath = $state<string | null>(null);
	let query = $state('');
	let layerFilter = $state('all');
	let loading = $state(untrack(() => Boolean(storyId?.trim())));
	let pageLoading = $state(false);
	let error = $state('');
	let pageError = $state('');

	const currentStoryId = $derived((storyId ?? '').trim());
	const filteredPages = $derived(filterWikiPages(index?.pages ?? [], { query, layer: layerFilter }));
	const titleIndex = $derived.by(() => {
		const map = new Map<string, string>();
		for (const item of index?.pages ?? []) {
			const key = normalizeTitle(item.title);
			if (key && !map.has(key)) map.set(key, item.path);
			const file = item.path.split('/').pop()?.replace(/\.md$/i, '').replace(/--[a-f0-9]{8}$/i, '') ?? '';
			const fileKey = normalizeTitle(file.replace(/[-_]+/g, ' '));
			if (fileKey && !map.has(fileKey)) map.set(fileKey, item.path);
		}
		return map;
	});
	const pageHtml = $derived(page ? renderWikiMarkdown(page.markdown, resolveWikiLink) : '');

	$effect(() => {
		const id = (storyId ?? '').trim();
		if (id === loadedStoryId) return;
		loadedStoryId = id;
		untrack(() => resetForStory(id));
	});

	onDestroy(() => {
		indexRequest += 1;
		pageRequest += 1;
	});

	function normalizeTitle(value: string): string {
		return value.toLowerCase().replace(/\s+/g, ' ').trim();
	}

	function resolveWikiLink(target: string): string | null {
		const key = normalizeTitle(target);
		if (!key) return null;
		const byTitle = titleIndex.get(key);
		if (byTitle) return byTitle;
		const exactPath = index?.pages.find((item) => item.path.toLowerCase() === target.trim().toLowerCase());
		return exactPath?.path ?? null;
	}

	function resetForStory(id: string) {
		indexRequest += 1;
		pageRequest += 1;
		index = null;
		page = null;
		selectedPath = null;
		query = '';
		layerFilter = 'all';
		error = '';
		pageError = '';
		pageLoading = false;
		loading = Boolean(id);
		if (id) void loadIndex(id);
	}

	async function loadIndex(id: string) {
		const requestId = ++indexRequest;
		loading = true;
		error = '';
		try {
			const response = await fetch(`/api/wiki/browse?storyId=${encodeURIComponent(id)}`);
			const data = await response.json().catch(() => ({})) as Partial<WikiBrowserIndex> & { error?: unknown };
			if (!response.ok) {
				throw new Error(typeof data.error === 'string' ? data.error : `Could not load the story wiki (${response.status}).`);
			}
			if (requestId !== indexRequest || id !== currentStoryId) return;
			const loaded: WikiBrowserIndex = {
				storyId: typeof data.storyId === 'string' ? data.storyId : id,
				storyTitle: typeof data.storyTitle === 'string' ? data.storyTitle : '',
				exists: data.exists === true,
				pages: Array.isArray(data.pages) ? data.pages : [],
				edges: Array.isArray(data.edges) ? data.edges : [],
				layerCounts: data.layerCounts && typeof data.layerCounts === 'object' ? data.layerCounts : {},
				page: null,
				meta: data.meta && typeof data.meta === 'object'
					? data.meta
					: { title: null, generatedAt: null, serverVersion: null },
			};
			index = loaded;
			if (loaded.exists && loaded.pages.length > 0) {
				const preferred = initialPage && loaded.pages.some((item) => item.path === initialPage)
					? initialPage
					: defaultWikiPagePath(loaded.pages);
				if (preferred) void openPage(preferred, id);
			}
		} catch (caught) {
			if (requestId !== indexRequest) return;
			index = null;
			page = null;
			selectedPath = null;
			error = caught instanceof Error ? caught.message : 'Could not load the story wiki.';
		} finally {
			if (requestId === indexRequest) loading = false;
		}
	}

	async function openPage(path: string, forStory = currentStoryId) {
		if (!path || !forStory || forStory !== currentStoryId) return;
		const requestId = ++pageRequest;
		selectedPath = path;
		page = null;
		pageLoading = true;
		pageError = '';
		try {
			const response = await fetch(
				`/api/wiki/browse?storyId=${encodeURIComponent(forStory)}&page=${encodeURIComponent(path)}`,
			);
			const data = await response.json().catch(() => ({})) as { page?: WikiPageDetail; error?: unknown };
			if (!response.ok) {
				throw new Error(typeof data.error === 'string' ? data.error : `Could not load the wiki page (${response.status}).`);
			}
			if (requestId !== pageRequest || forStory !== currentStoryId) return;
			if (!data.page) throw new Error('The wiki page was not returned.');
			page = data.page;
		} catch (caught) {
			if (requestId !== pageRequest) return;
			page = null;
			pageError = caught instanceof Error ? caught.message : 'Could not load the wiki page.';
		} finally {
			if (requestId === pageRequest) pageLoading = false;
		}
	}

	function navigateFromMarkdown(path: string) {
		void openPage(path);
	}

	function wikiLinks(node: HTMLElement, navigate: (path: string) => void) {
		let handler = navigate;
		const onClick = (event: MouseEvent) => {
			if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			const target = event.target instanceof Element ? event.target.closest('a[data-wiki-path]') : null;
			if (!target || !node.contains(target)) return;
			const path = target.getAttribute('data-wiki-path');
			if (!path) return;
			event.preventDefault();
			handler(path);
		};
		node.addEventListener('click', onClick);
		return {
			update(next: (path: string) => void) { handler = next; },
			destroy() { node.removeEventListener('click', onClick); },
		};
	}

	function formatWikiDate(value: string): string {
		if (!value) return '';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return value.slice(0, 10);
		return date.toISOString().slice(0, 10);
	}
</script>

<section class="wiki-browser" aria-label="Story wiki explorer">
	<header class="wiki-head">
		<div class="wiki-heading">
			<h3 class="wiki-title"><BookOpen size={16} aria-hidden="true" /> Explore story wiki</h3>
			<p class="ui-hint">Browse the generated vault, follow links and backlinks, and trace pages to their raw sources. This view is limited to the GM story vault.</p>
		</div>
		{#if index?.exists}
			<div class="wiki-head-meta">
				<Pill tone="accent">{index.pages.length} {index.pages.length === 1 ? 'page' : 'pages'}</Pill>
				{#if index.meta.serverVersion !== null}
					<Pill title="Terminal story version">v{index.meta.serverVersion}</Pill>
				{/if}
			</div>
		{/if}
	</header>

	{#if !currentStoryId}
		<EmptyState
			icon={FileText}
			title="No story wiki available"
			description="Open a server story to explore its generated wiki vault."
		/>
	{:else if loading}
		<div class="wiki-loading" role="status"><Loader2 size={18} class="animate-spin" aria-hidden="true" /> Loading story wiki</div>
	{:else if error}
		<div class="wiki-state">
			<Notice tone="danger">{error}</Notice>
			<Button variant="secondary" size="sm" icon={RefreshCw} onclick={() => void loadIndex(currentStoryId)}>Retry</Button>
		</div>
	{:else if !index?.exists}
		<EmptyState
			icon={Network}
			title="Story wiki isn’t generated yet"
			description="Sync the story vault from System or wait for the next turn to generate its markdown pages."
		/>
	{:else if index.pages.length === 0}
		<EmptyState
			icon={FileText}
			title="The story wiki has no pages yet"
			description="Generated wiki pages will appear here after the next vault sync."
		/>
	{:else}
		<div class="wiki-tools">
			<SearchInput
				label="Search wiki pages"
				placeholder="Search titles, tags, headings, paths…"
				bind:value={query}
				class="wiki-search"
			/>
			<Segmented
				label="Filter wiki page sources"
				size="sm"
				options={layerOptions}
				bind:value={layerFilter}
			/>
		</div>

		<div class="wiki-layout">
			<nav class="wiki-pages" aria-label="Wiki pages">
				<p class="wiki-list-meta">{filteredPages.length} of {index.pages.length} pages</p>
				{#if filteredPages.length === 0}
					<p class="ui-hint">No pages match this search.</p>
				{:else}
					<ul class="wiki-page-list">
						{#each filteredPages as item (item.path)}
							<li>
								<button
									type="button"
									class="wiki-page-row"
									class:is-active={selectedPath === item.path}
									aria-current={selectedPath === item.path ? 'page' : undefined}
									onclick={() => void openPage(item.path)}
								>
									<span class="wiki-page-name">{item.title}</span>
									<span class="wiki-page-meta">{item.layer}{item.type ? ` · ${item.type}` : ''}</span>
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</nav>

			<div class="wiki-main">
				{#if pageLoading}
					<div class="wiki-loading" role="status"><Loader2 size={18} class="animate-spin" aria-hidden="true" /> Loading page</div>
				{:else if pageError}
					<div class="wiki-state">
						<Notice tone="danger">{pageError}</Notice>
						<Button variant="secondary" size="sm" icon={RefreshCw} onclick={() => selectedPath && void openPage(selectedPath)}>Retry</Button>
					</div>
				{:else if page}
					<article class="wiki-page" aria-labelledby="wiki-page-title">
						<header class="wiki-page-head">
							<div class="wiki-pill-row">
								<Pill tone="accent">{page.layer}</Pill>
								{#if page.type}<Pill>{page.type}</Pill>{/if}
								{#each page.tags as tag (tag)}<Pill>{tag}</Pill>{/each}
							</div>
							<h3 id="wiki-page-title" class="wiki-page-title">{page.title}</h3>
							<p class="wiki-page-meta-line">
								<span>{page.path}</span>
								{#if page.updatedAt}<span>Updated {formatWikiDate(page.updatedAt)}</span>{/if}
								{#if page.textChars > 0}<span>{page.textChars.toLocaleString()} chars</span>{/if}
							</p>
						</header>
						<div class="wiki-content" use:wikiLinks={navigateFromMarkdown}>
							{@html pageHtml}
						</div>
					</article>

					<div class="wiki-relations">
						<section class="wiki-relation" aria-labelledby="wiki-links-title">
							<h4 id="wiki-links-title">Links</h4>
							{#if page.links.length > 0}
								<ul class="wiki-link-list">
									{#each page.links as link (link.title)}
										{@const targetPath = link.path}
										<li>
											{#if targetPath}
												<button type="button" class="wiki-inline-link" onclick={() => void openPage(targetPath)}>{link.title}</button>
											{:else}
												<span class="wiki-missing-link" title="No matching page in this vault">{link.title}</span>
											{/if}
										</li>
									{/each}
								</ul>
							{:else}
								<p class="ui-hint">This page has no outgoing links.</p>
							{/if}
						</section>

						<section class="wiki-relation" aria-labelledby="wiki-backlinks-title">
							<h4 id="wiki-backlinks-title">Backlinks</h4>
							{#if page.backlinkPages.length > 0}
								<ul class="wiki-link-list">
									{#each page.backlinkPages as backlink (backlink.path)}
										<li>
											<button type="button" class="wiki-inline-link" onclick={() => void openPage(backlink.path)}>{backlink.title}</button>
										</li>
									{/each}
								</ul>
							{:else}
								<p class="ui-hint">No pages link here yet.</p>
							{/if}
						</section>

						<section class="wiki-relation" aria-labelledby="wiki-sources-title">
							<h4 id="wiki-sources-title">Sources</h4>
							{#if page.sources.length > 0}
								<ul class="wiki-link-list">
									{#each page.sources as source (source.path)}
										<li>
											<button type="button" class="wiki-inline-link" onclick={() => void openPage(source.path)}>{source.title}</button>
										</li>
									{/each}
								</ul>
							{:else if page.layer === 'raw'}
								<p class="ui-hint">This is a raw transcript source page.</p>
							{:else}
								<p class="ui-hint">No raw source pages are linked from this page.</p>
							{/if}
						</section>
					</div>

					<section class="wiki-graph-section" aria-labelledby="wiki-graph-title">
						<div class="wiki-section-head">
							<h4 id="wiki-graph-title">Local graph</h4>
							<p class="ui-hint">Nearby links and backlinks around this page. Select a node to open it.</p>
						</div>
						<WikiGraph
							pages={index.pages}
							edges={index.edges}
							focusPath={page.path}
							onSelect={navigateFromMarkdown}
						/>
					</section>
				{:else}
					<EmptyState
						icon={FileText}
						title="Choose a page"
						description="Select a page from the list to read it and follow its links."
					/>
				{/if}
			</div>
		</div>
	{/if}
</section>

<style>
	.wiki-browser { display: grid; min-width: 0; gap: var(--space-4); }
	.wiki-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
	.wiki-heading { display: grid; min-width: 0; gap: var(--space-1); }
	.wiki-title { display: flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-18) / var(--lh-tight) var(--font-display); }
	.wiki-head-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }

	.wiki-loading { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-6) var(--space-2); color: var(--text-muted); font: var(--weight-regular) var(--fs-14) / var(--lh-ui) var(--font-ui); }
	.wiki-state { display: grid; justify-items: start; gap: var(--space-3); }

	.wiki-tools { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
	.wiki-tools :global(.wiki-search) { flex: 1 1 16rem; min-width: 12rem; }

	.wiki-layout { display: grid; grid-template-columns: minmax(12rem, 15rem) minmax(0, 1fr); align-items: start; gap: var(--space-4); min-width: 0; }
	.wiki-pages { display: grid; min-width: 0; gap: var(--space-2); max-height: 70vh; overflow: auto; padding: var(--space-3); border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-secondary); }
	.wiki-list-meta { margin: 0; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.wiki-page-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
	.wiki-page-row { display: grid; width: 100%; gap: 2px; padding: var(--space-2) var(--space-3); border: 0; border-radius: var(--r-md); background: transparent; color: var(--text-secondary); text-align: left; cursor: pointer; }
	.wiki-page-row:hover { background: var(--tint-1); color: var(--text-primary); }
	.wiki-page-row:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
	.wiki-page-row.is-active { background: var(--accent-soft); color: var(--text-accent); }
	.wiki-page-name { overflow-wrap: anywhere; font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.wiki-page-meta { color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }

	.wiki-main { display: grid; min-width: 0; gap: var(--space-4); }
	.wiki-page { display: grid; min-width: 0; gap: var(--space-4); padding: var(--space-5); border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-secondary); }
	.wiki-page-head { display: grid; min-width: 0; gap: var(--space-2); padding-bottom: var(--space-3); border-bottom: 1px solid var(--border-secondary); }
	.wiki-pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
	.wiki-page-title { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-22) / var(--lh-tight) var(--font-display); overflow-wrap: anywhere; }
	.wiki-page-meta-line { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }

	.wiki-content { min-width: 0; color: var(--text-reader); font: var(--weight-regular) var(--fs-14) / 1.65 var(--font-story); overflow-wrap: anywhere; }
	.wiki-content :global(p) { margin: 0 0 var(--space-3); }
	.wiki-content :global(h1),
	.wiki-content :global(h2),
	.wiki-content :global(h3),
	.wiki-content :global(h4),
	.wiki-content :global(h5),
	.wiki-content :global(h6) { margin: var(--space-5) 0 var(--space-2); color: var(--text-primary); font-family: var(--font-display); line-height: var(--lh-tight); }
	.wiki-content :global(h1) { font-size: var(--fs-22); }
	.wiki-content :global(h2) { font-size: var(--fs-18); }
	.wiki-content :global(h3),
	.wiki-content :global(h4),
	.wiki-content :global(h5),
	.wiki-content :global(h6) { font-size: var(--fs-16); }
	.wiki-content :global(ul),
	.wiki-content :global(ol) { margin: 0 0 var(--space-3); padding-left: var(--space-5); }
	.wiki-content :global(li) { margin-bottom: var(--space-1); }
	.wiki-content :global(li > p) { margin: 0; }
	.wiki-content :global(blockquote) { margin: 0 0 var(--space-3); padding: var(--space-1) 0 var(--space-1) var(--space-4); border-left: 2px solid var(--accent-line); color: var(--text-secondary); }
	.wiki-content :global(code) { padding: 1px 5px; border-radius: var(--r-sm); background: var(--tint-1); color: var(--text-primary); font-family: var(--font-mono); font-size: var(--fs-12); }
	.wiki-content :global(pre) { margin: 0 0 var(--space-3); padding: var(--space-3); overflow: auto; border: 1px solid var(--border-secondary); border-radius: var(--r-md); background: var(--well); }
	.wiki-content :global(pre code) { padding: 0; background: transparent; white-space: pre; }
	.wiki-content :global(hr) { margin: var(--space-4) 0; border: 0; border-top: 1px solid var(--border-secondary); }
	.wiki-content :global(.wiki-link) { color: var(--text-accent); text-decoration: underline; text-decoration-color: var(--accent-line); text-underline-offset: 2px; cursor: pointer; }
	.wiki-content :global(.wiki-link:hover) { color: var(--accent-hover); }
	.wiki-content :global(.wiki-link.is-missing) { color: var(--text-muted); text-decoration-style: dashed; cursor: help; }
	.wiki-content :global(.wiki-external-link) { color: var(--text-accent); text-decoration: underline; text-underline-offset: 2px; }
	.wiki-content :global(.wiki-table-wrap) { margin: 0 0 var(--space-3); overflow-x: auto; }
	.wiki-content :global(table) { width: 100%; border-collapse: collapse; font-size: var(--fs-13); }
	.wiki-content :global(th),
	.wiki-content :global(td) { padding: var(--space-2); border: 1px solid var(--border-secondary); text-align: left; vertical-align: top; }
	.wiki-content :global(th) { color: var(--text-primary); font-weight: var(--weight-medium); background: var(--tint-1); }

	.wiki-relations { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-3); min-width: 0; }
	.wiki-relation { display: grid; align-content: start; min-width: 0; gap: var(--space-2); padding: var(--space-4); border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-secondary); }
	.wiki-relation h4,
	.wiki-graph-section h4 { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.wiki-link-list { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
	.wiki-inline-link { padding: 0; border: 0; background: transparent; color: var(--text-accent); font: inherit; font-size: var(--fs-13); line-height: var(--lh-ui); text-align: left; text-decoration: underline; text-decoration-color: var(--accent-line); text-underline-offset: 2px; overflow-wrap: anywhere; cursor: pointer; }
	.wiki-inline-link:hover { color: var(--accent-hover); }
	.wiki-inline-link:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
	.wiki-missing-link { color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.wiki-graph-section { display: grid; gap: var(--space-3); min-width: 0; }
	.wiki-section-head { display: grid; gap: var(--space-1); }

	@media (max-width: 760px) {
		.wiki-layout { grid-template-columns: minmax(0, 1fr); }
		.wiki-pages { max-height: 16rem; }
		.wiki-page { padding: var(--space-4); }
		.wiki-tools :global(.wiki-search) { flex-basis: 100%; }
	}
</style>
