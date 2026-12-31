<script lang="ts">
	import { Activity, BookOpen, Compass, Network, Database, Ellipsis, FileText, LibraryBig, LogOut, Map as MapIcon, PanelLeft, Plus, ScrollText, Settings } from 'lucide-svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { app, storyTabLabels, workspaceLabels, type StoryTab, type WorkspacePanel } from '$lib/stores/app.svelte';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import RunnerDesk from '$lib/components/system/RunnerDesk.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { repository } from '$lib/components/pwa/updates.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { systemHealth } from '$lib/stores/systemHealth.svelte';
	import { verdictLabel } from '$lib/services/systemHealth';
	import { onMount } from 'svelte';
	import { Brand, Button, IconButton, Menu, MenuItem, NavItem, Notice, Splash, TabBar, media, type IconComponent } from '$lib/components/ui';
	import { privateLibrary, signOut } from '$lib/services/privateLibrary';
	import LibraryPanel from '$lib/components/library/LibraryPanel.svelte';

	type Panel = WorkspacePanel;
	let activePanel = $derived(app.workspacePanel);
	// Keep the dialog mounted after first use so its closing transition, focus return and tab state survive.
	let settingsRequested = $state(false);
	$effect(() => {
		if (app.settingsOpen) settingsRequested = true;
	});
	onMount(() => app.registerNavigationGuard(canLeaveLore));
	onMount(() => systemHealth.start());
	onMount(() => runnerDesk.hydrate());
	let libraryVisit = $state(0);
	let mobileToolsOpen = $state(false);
	let loreDirty = $state(false);
	let navigationNotice = $state('');
	/** The phone More tab that opened the More menu, for returning focus when it closes. */
	let moreOpener: HTMLElement | null = null;
	let moreWasOpen = false;
	/** Settings opened from the More menu returns focus to the More tab: the menu item that opened it is gone by then. */
	let settingsReturnFocus = $state<HTMLElement | null>(null);

	const tablet = new MediaQuery('(min-width: 640px) and (max-width: 1023px)');
	const inStory = $derived(Boolean(app.currentStoryId));
	const storyReady = $derived(Boolean(app.currentStoryId && story.currentStory?.id === app.currentStoryId));
	/** Focus mode belongs to the reader: it hides the rail and the tab bar on a story's Story tab only. */
	const chromeHidden = $derived(inStory && storyUi.focusMode && app.storyTab === 'play');
	const compactRail = $derived(tablet.current || settings.uiSettings.railCollapsed === true);
	const systemDot = $derived(systemHealth.verdict.state === 'warn' || systemHealth.verdict.state === 'error' ? systemHealth.verdict.state : null);
	const systemStatus = $derived(verdictLabel(systemHealth.verdict));
	const storyTitle = $derived(storyReady ? story.currentStory?.title || 'Untitled story' : '');

	const workspaceItems = $derived<Array<{ id: Panel; icon: IconComponent }>>([
		{ id: 'library', icon: LibraryBig },
		{ id: 'database', icon: Database },
		...(runnerDesk.toolsVisible ? [{ id: 'content' as Panel, icon: FileText }] : []),
	]);
	const storyItems: Array<{ id: StoryTab; label: string; icon: IconComponent }> = [
		{ id: 'play', label: storyTabLabels.play, icon: BookOpen },
		{ id: 'lore', label: storyTabLabels.lore, icon: Database },
		{ id: 'memory', label: storyTabLabels.memory, icon: Network },
		{ id: 'chapters', label: storyTabLabels.chapters, icon: ScrollText },
		{ id: 'map', label: storyTabLabels.map, icon: MapIcon },
	];
	const workspaceTabs = $derived([
		...workspaceItems.map(item => ({ id: item.id, label: workspaceLabels[item.id], icon: item.icon, active: activePanel === item.id, onclick: () => selectPanel(item.id) })),
		{ id: 'more', label: 'More', icon: Ellipsis as IconComponent, active: activePanel === 'engine', dot: systemDot ?? undefined, menu: { expanded: mobileToolsOpen }, onclick: openMore },
	]);
	const storyTabs = $derived([
		...storyItems.map(item => ({ id: item.id, label: item.label, icon: item.icon, active: !storyUi.worldOpen && app.storyTab === item.id, onclick: () => openStoryTab(item.id) })),
		{ id: 'world', label: 'World', icon: Compass as IconComponent, active: storyUi.worldOpen, onclick: () => storyUi.openWorld() },
	]);

	function selectPanel(id: Panel) {
		if (id !== activePanel && !canLeaveLore()) return;
		const revisitLibrary = id === 'library' && activePanel === 'library';
		if (!app.selectWorkspace(id)) return;
		if (revisitLibrary) libraryVisit += 1;
		mobileToolsOpen = false;
	}
	function canLeaveLore() {
		if (!loreDirty) return true;
		navigationNotice = 'Save or discard your changes before leaving this workspace.';
		return false;
	}
	function startNewStory() {
		if (canLeaveLore()) app.startNewStory(app.activeShelfId);
	}
	function updateLoreDirty(dirty: boolean) {
		loreDirty = dirty;
		if (!dirty) navigationNotice = '';
	}

	// Story items go through app.selectStoryTab, so StoryView's registered guard (and its notice) still runs.
	function openStoryTab(tab: StoryTab) {
		storyUi.closeWorld();
		app.selectStoryTab(tab);
	}

	function toggleRail() {
		settings.uiSettings.railCollapsed = !(settings.uiSettings.railCollapsed === true);
		settings.saveUISettings().catch(error => console.warn('[AppShell] Failed to save the sidebar state:', error));
	}

	function openMore(event?: MouseEvent) {
		moreOpener = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
		mobileToolsOpen = true;
	}

	// The More menu has no trigger of its own (the tab bar owns the button), so return focus here.
	$effect(() => {
		const open = mobileToolsOpen;
		if (moreWasOpen && !open) {
			const target = moreOpener;
			requestAnimationFrame(() => {
				const lost = document.activeElement === document.body || document.activeElement === null;
				if (lost && target?.isConnected) target.focus({ preventScroll: true });
			});
		}
		moreWasOpen = open;
	});
</script>

{#snippet opening(name: string)}
	<div class="story-loading"><Splash inline title="Opening {name}" /></div>
{/snippet}

{#snippet loadError(name: string)}
	<Notice tone="danger">Could not open {name}. Refresh to try again.</Notice>
{/snippet}

<svelte:head>{#if !inStory}<title>{workspaceLabels[activePanel]} · MythEngine</title>{/if}</svelte:head>

<div class="app-shell app-frame">
	{#if !inStory}<a class="skip-link" href="#workspace-content">Skip to content</a>{/if}
	{#if !media.phone && !chromeHidden}
		<nav class="app-rail reveal-host" class:is-compact={compactRail} aria-label="Main">
			<div class="rail-top">
				<Brand compact={compactRail} size={compactRail ? 'sm' : 'md'} />
				{#if !tablet.current}
					<IconButton class="rail-toggle" size="sm" icon={PanelLeft} label={compactRail ? 'Expand sidebar' : 'Collapse sidebar'} expanded={!compactRail} onclick={toggleRail} />
				{/if}
			</div>
			{#if inStory}
				<NavItem icon={LibraryBig} label="Library" compact={compactRail} onclick={() => selectPanel('library')} />
				<div class="rail-group">
					{#if !compactRail && storyTitle}<p class="rail-story-title" title={storyTitle}>{storyTitle}</p>{/if}
					{#each storyItems as item (item.id)}
						<NavItem icon={item.icon} label={item.label} compact={compactRail} active={app.storyTab === item.id} onclick={() => openStoryTab(item.id)} />
					{/each}
				</div>
				{#if runnerDesk.toolsVisible}
					<NavItem icon={FileText} label={workspaceLabels.content} compact={compactRail} onclick={() => selectPanel('content')} />
				{/if}
			{:else}
				<div class="rail-create">
					{#if compactRail}
						<IconButton label="New story" icon={Plus} variant="solid" onclick={startNewStory} />
					{:else}
						<Button variant="secondary" icon={Plus} class="rail-create-button" onclick={startNewStory}>New story</Button>
					{/if}
				</div>
				{#each workspaceItems as item (item.id)}
					<NavItem icon={item.icon} label={workspaceLabels[item.id]} compact={compactRail} active={activePanel === item.id} onclick={() => selectPanel(item.id)} />
				{/each}
			{/if}
			<div class="rail-spacer"></div>
			{#if runnerDesk.toolsVisible}
				<NavItem icon={Activity} label={workspaceLabels.engine} compact={compactRail} active={!inStory && activePanel === 'engine'} dot={systemDot} onclick={() => selectPanel('engine')} />
			{/if}
			<NavItem icon={Settings} label="Settings" dot={repository.value?.state === 'available' || repository.value?.state === 'different' ? 'warn' : null} compact={compactRail} onclick={() => app.openSettings()} />
			<NavItem icon={Activity} label="Running the game" compact={compactRail} active={runnerDesk.panelOpen || (!inStory && activePanel === 'engine')} onclick={() => runnerDesk.openPanel()} />
			{#if privateLibrary}
				<NavItem icon={LogOut} label="Sign out" compact={compactRail} onclick={() => { if (canLeaveLore()) signOut(); }} />
			{/if}
		</nav>
	{/if}
	<div class="app-column">
		{#if navigationNotice}<div class="shell-notice"><Notice tone="warning">{navigationNotice}</Notice></div>{/if}
		<main id="workspace-content" class="app-content" tabindex="-1">
			{#if inStory}
				{#await import('$lib/components/story/StoryView.svelte')}
					{@render opening('story')}
				{:then reader}
					{#if storyReady}
						{#key app.currentStoryId}<reader.default />{/key}
					{:else}
						{@render opening('story')}
					{/if}
				{:catch}
					{@render loadError('the reader')}
				{/await}
			{:else if activePanel === 'library'}{#key libraryVisit}<LibraryPanel />{/key}
			{:else if activePanel === 'content'}
				{#await import('$lib/components/content/ContentWorkspace.svelte')}
					{@render opening('documents')}
				{:then panel}
					<panel.default onDirtyChange={updateLoreDirty} />
				{:catch}
					{@render loadError('documents')}
				{/await}
			{:else if activePanel === 'database'}
				{#await import('$lib/components/database/WorldExplorer.svelte')}
					{@render opening('people and places')}
				{:then panel}
					<panel.default title={workspaceLabels.database} onDirtyChange={updateLoreDirty} />
				{:catch}
					{@render loadError('people and places')}
				{/await}
			{:else if activePanel === 'engine'}
				{#await import('$lib/components/system/SystemPanel.svelte')}
					{@render opening('system')}
				{:then panel}
					<panel.default />
				{:catch}
					{@render loadError('system')}
				{/await}
			{/if}
		</main>
		{#if media.phone}
			<TabBar label="Main" items={inStory ? storyTabs : workspaceTabs} hidden={chromeHidden || (inStory && storyUi.chromeTucked)} />
		{/if}
	</div>
</div>

{#if media.phone && !inStory}
	<Menu label="More" bind:open={mobileToolsOpen}>
		{#snippet trigger()}{/snippet}
		<MenuItem label="Running the game" icon={Activity} hint={runnerDesk.toolsVisible ? systemStatus : 'For the person running the game'} onselect={() => runnerDesk.openPanel()} />
		{#if runnerDesk.toolsVisible}
			<MenuItem label={workspaceLabels.engine} icon={Activity} hint={systemStatus} onselect={() => selectPanel('engine')} />
		{/if}
		<MenuItem label="Settings" hint={repository.value?.state === 'available' || repository.value?.state === 'different' ? 'GitHub update' : undefined} icon={Settings} onselect={() => { settingsReturnFocus = moreOpener; app.openSettings(); }} />
		{#if privateLibrary}<MenuItem label="Sign out" icon={LogOut} onselect={() => { if (canLeaveLore()) signOut(); }} />{/if}
	</Menu>
{/if}

<RunnerDesk onOpenSystem={() => selectPanel('engine')} onOpenDocuments={() => selectPanel('content')} />

{#if settingsRequested || app.settingsOpen}
	{#await import('$lib/components/settings/SettingsModal.svelte')}
		<div class="dialog-loading" role="status">Opening settings…</div>
	{:then modal}
		<modal.default open={app.settingsOpen} initialTab={app.settingsTarget?.tab} initialRole={app.settingsTarget?.role} returnFocus={settingsReturnFocus} onClose={() => app.closeSettings()} />
	{:catch}
		{#if app.settingsOpen}
			<div class="dialog-loading"><Notice tone="danger" onDismiss={() => app.closeSettings()}>Could not open settings. Refresh to try again.</Notice></div>
		{/if}
	{/await}
{/if}

<style>
	.dialog-loading { position: fixed; inset: auto 16px 72px auto; z-index: var(--z-dialog); border-radius: var(--r-md); padding: 12px; color: var(--text-primary); background: var(--bg-elevated); }
	.app-frame { display: flex; width: 100%; overflow: hidden; background: var(--bg-primary); }
	.skip-link { position: fixed; left: 16px; top: -60px; z-index: calc(var(--z-dialog) + 20); padding: 10px 16px; border-radius: var(--r-md); background: var(--text-accent); color: var(--text-on-accent); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.skip-link:focus { top: 12px; }

	.app-rail { position: relative; z-index: var(--z-rail); display: flex; flex-shrink: 0; flex-direction: column; gap: 2px; width: var(--rail-w); padding: var(--space-3); overflow-y: auto; overscroll-behavior: contain; background: var(--bg-secondary); border-right: var(--border-w) solid var(--border-secondary); }
	.app-rail.is-compact { align-items: center; width: var(--rail-w-compact); padding-inline: 10px; }
	.rail-top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--control-h); margin-bottom: var(--space-3); padding-left: 6px; }
	.is-compact .rail-top { flex-direction: column; justify-content: flex-start; gap: var(--space-1); padding-left: 0; }
	.rail-create { display: flex; margin-bottom: var(--space-3); }
	.rail-create :global(.rail-create-button) { width: 100%; }
	.rail-group { display: flex; flex-direction: column; align-items: inherit; gap: 2px; margin-block: var(--space-3); }
	.rail-story-title { padding: 0 10px var(--space-1); overflow: hidden; color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); text-overflow: ellipsis; white-space: nowrap; }
	.rail-spacer { flex: 1 1 auto; min-height: var(--space-4); }

	.app-column { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
	.shell-notice { flex-shrink: 0; padding: var(--space-2) var(--space-4) 0; }
	.app-content { position: relative; flex: 1 1 auto; min-height: 0; overflow: hidden; }
	.app-content:focus { outline: none; }
	.story-loading { display: flex; height: 100%; flex-direction: column; }

	.app-rail {
		background: linear-gradient(170deg, var(--bg-secondary), var(--well) 62%, var(--bg-secondary));
		border-right: 1px solid var(--border-secondary);
		gap: 5px;
	}
	.rail-top { margin: 4px 0 14px; padding-bottom: 18px; border-bottom: 1px solid var(--story-rule); }
	.rail-group { gap: 5px; margin-block: var(--space-2); padding-block: 12px; border-block: 1px solid var(--border-secondary); }
	.rail-story-title { padding-bottom: 8px; font: 600 var(--fs-18)/1.3 var(--font-display); color: var(--text-accent); }
	.app-rail.is-compact .rail-top { padding-bottom: 12px; }
	@media (max-height: 680px) {
		.rail-top, .rail-group { margin-block: 4px; padding-block: 4px; }
	}
</style>
