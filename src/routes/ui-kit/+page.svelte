<script lang="ts">
	import { BookOpen, Compass, Database, FileText, LibraryBig, Lock, MoreHorizontal, MoreVertical, PenLine, Plus, ScrollText, Settings, Sparkles, Trash2, Activity, Download, RefreshCw, Inbox, Dices } from 'lucide-svelte';
	import {
		applyAppearance, autoGrow, Avatar, Brand, browserAppearanceTarget, Button, CodeBlock, ConfirmButton, ConfirmDialog,
		ConfirmMenuItem, Disclosure, EmptyState, Field, IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, Meter, NavItem,
		Notice, PageHeader, Pill, ReviewPanel, SearchInput, Section, Segmented, Sheet, Splash, StatRow, StatusDot, Switch,
		TabBar, Tabs, tabElementId, type ResolvedTheme,
	} from '$lib/components/ui';

	// Local preview only: never written to localStorage, so the app's pre-paint theme is untouched.
	let theme = $state<ResolvedTheme>('dark');
	let readerSize = $state('medium');
	$effect(() => {
		const target = browserAppearanceTarget();
		applyAppearance({ theme, readerSize }, target && { ...target, storage: null });
	});
	$effect(() => () => {
		const target = browserAppearanceTarget();
		applyAppearance({ theme: 'dark', readerSize: 'medium' }, target && { ...target, storage: null });
	});

	let log = $state<string[]>([]);
	function note(message: string): void {
		log = [message, ...log].slice(0, 6);
	}

	let focusMode = $state(false);
	let tab = $state('scene');
	let view = $state('player');
	let navActive = $state('library');
	let switchOn = $state(true);
	let query = $state('');
	let title = $state('');
	let draft = $state('');
	let sectionOpen = $state(true);

	let sheetSide = $state<'auto' | 'right' | 'bottom' | 'center'>('auto');
	let sheetOpen = $state(false);
	let sheetDirty = $state(false);
	let sheetTab = $state('details');
	let confirmOpen = $state(false);
	let confirmBusy = $state(false);

	const sampleNotice = 'Sample body text. Real callers pass their existing explanation word for word.';

	function openSheet(side: typeof sheetSide) {
		sheetSide = side;
		sheetDirty = false;
		sheetOpen = true;
	}

	async function confirmDelete() {
		confirmBusy = true;
		await new Promise(resolve => setTimeout(resolve, 900));
		confirmBusy = false;
		confirmOpen = false;
		note('Deleted (pretend).');
	}
</script>

<svelte:head><title>UI kit · MythEngine</title></svelte:head>

<div class="app-shell kit">
	<div class="kit-inner">
		<PageHeader title="UI kit" subtitle="Every shared primitive, in dark and in the hidden light theme. Dev only.">
			{#snippet meta()}<span>Stage 1</span><span>{theme}</span>{/snippet}
			{#snippet actions()}
				<Segmented label="Theme" size="sm" options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} bind:value={theme} />
				<Segmented label="Reader size" size="sm" options={[{ value: 'small', label: 'S' }, { value: 'medium', label: 'M' }, { value: 'large', label: 'L' }]} bind:value={readerSize} />
			{/snippet}
			{#snippet below()}
				<div class="row"><Brand /><Brand size="sm" /><Brand compact /></div>
			{/snippet}
		</PageHeader>

		{#if log.length}<p class="ui-meta kit-log" aria-live="polite">{#each log as entry, index (index)}<span>{entry}</span>{/each}</p>{/if}

		<Section title="Buttons" description="Primary once per view; secondary for the rest; ghost in dense rows.">
			<div class="row">
				<Button variant="primary" icon={Plus} onclick={() => note('Primary')}>New story</Button>
				<Button icon={Download} onclick={() => note('Secondary')}>Export</Button>
				<Button variant="ghost" onclick={() => note('Ghost')}>Cancel</Button>
				<Button variant="danger" icon={Trash2} onclick={() => note('Danger')}>Delete forever</Button>
				<Button loading>Saving</Button>
				<Button icon={RefreshCw} loading variant="primary">Refreshing</Button>
				<Button disabled>Disabled</Button>
				<Button href="#buttons" iconEnd={Compass}>Link button</Button>
			</div>
			<div class="row">
				<Button size="sm" variant="primary">Small primary</Button>
				<Button size="sm">Small</Button>
				<Button size="sm" variant="ghost">Small ghost</Button>
				<ConfirmButton label="Delete" confirmLabel="Delete thread" icon={Trash2} onconfirm={() => note('ConfirmButton confirmed')} />
			</div>
			<div class="row">
				<IconButton label="Settings" icon={Settings} />
				<IconButton label="Settings (outline)" icon={Settings} variant="outline" />
				<IconButton label="Settings (solid)" icon={Settings} variant="solid" />
				<IconButton label="Small" icon={PenLine} size="sm" />
				<IconButton label="Focus mode" icon={BookOpen} pressed={focusMode} onclick={() => (focusMode = !focusMode)} />
				<IconButton label="System" icon={Activity} dot="warn" />
				<IconButton label="System" icon={Activity} dot="error" />
				<IconButton label="Disabled" icon={Trash2} disabled />
				<button type="button" class="ui-link">Text link</button>
			</div>
		</Section>

		<Section title="Menus" description="Escape, outside click, arrow keys and typeahead; a bottom sheet below 640px.">
			<div class="row">
				<Menu label="Story actions">
					{#snippet trigger({ props })}<IconButton label="Open story actions" icon={MoreVertical} {...props} />{/snippet}
					<MenuItem label="Story details…" icon={PenLine} onselect={() => note('Story details')} />
					<MenuItem label="Scene image" icon={Sparkles} onselect={() => note('Scene image')} />
					<MenuItem label="Focus mode" checked={focusMode} keepOpen onselect={() => (focusMode = !focusMode)} />
					<MenuSeparator />
					<MenuLabel text="Export" />
					<MenuItem label="Story file (.json)" icon={Download} onselect={() => note('Export JSON')} />
					<MenuItem label="Wiki vault (.zip)" icon={Download} hint="zip" onselect={() => note('Export vault')} />
					<MenuItem label="Unavailable" disabled onselect={() => note('never')} />
					<MenuSeparator />
					<MenuItem label="Delete story…" icon={Trash2} tone="danger" onselect={() => (confirmOpen = true)} />
				</Menu>
				<Menu label="Card actions" placement="bottom-start">
					{#snippet trigger({ props, open })}<Button size="sm" iconEnd={MoreHorizontal} {...props}>{open ? 'Close' : 'More'}</Button>{/snippet}
					<MenuItem label="Export" onselect={() => note('Card export')} />
					<ConfirmMenuItem label="Move to trash" confirmLabel="Move to trash" icon={Trash2} onconfirm={() => note('Moved to trash')} />
				</Menu>
			</div>
		</Section>

		<Section title="Sheets and dialogs">
			<div class="row">
				<Button onclick={() => openSheet('auto')}>Auto sheet</Button>
				<Button onclick={() => openSheet('right')}>Right drawer</Button>
				<Button onclick={() => openSheet('bottom')}>Bottom sheet</Button>
				<Button onclick={() => openSheet('center')}>Centred dialog</Button>
				<Button variant="danger" onclick={() => (confirmOpen = true)}>Confirm dialog</Button>
			</div>
		</Section>

		<Section title="Tabs and toggles">
			<Tabs label="World sections" panelId="kit-tabpanel" bind:value={tab} items={[
				{ id: 'scene', label: 'Scene', icon: Compass },
				{ id: 'cast', label: 'Cast', count: 12 },
				{ id: 'places', label: 'Places', dot: 'warn' },
				{ id: 'secrets', label: 'Secrets', disabled: true },
				{ id: 'chronicle', label: 'Chronicle' },
				{ id: 'notes', label: 'Notes' },
				{ id: 'hidden', label: 'Hidden', hidden: true },
			]} />
			<div id="kit-tabpanel" role="tabpanel" aria-labelledby={tabElementId('kit-tabpanel', tab)} class="ui-hint kit-panel">Showing “{tab}”. Arrow keys, Home and End move between tabs.</div>
			<div class="row">
				<Segmented label="World view" bind:value={view} options={[{ value: 'player', label: 'Player' }, { value: 'gm', label: 'GM view', icon: Lock, hint: 'Includes hidden plot information' }]} />
				<div class="ui-segmented"><button type="button" aria-pressed="true">Raw recipe</button><button type="button" aria-pressed="false">Off</button></div>
			</div>
			<div class="chips row">
				<button type="button" class="chip">Chip</button>
				<button type="button" class="chip" aria-pressed="true">Pressed chip</button>
			</div>
		</Section>

		<Section title="Navigation">
			<div class="nav-demo">
				<nav class="rail" aria-label="Main (demo)">
					<NavItem icon={LibraryBig} label="Library" active={navActive === 'library'} onclick={() => (navActive = 'library')} />
					<NavItem icon={Database} label="Lore" active={navActive === 'lore'} onclick={() => (navActive = 'lore')} />
					<NavItem icon={FileText} label="Documents" badge={3} active={navActive === 'documents'} onclick={() => (navActive = 'documents')} />
					<NavItem icon={Activity} label="System" dot="warn" active={navActive === 'system'} onclick={() => (navActive = 'system')} />
					<NavItem icon={Settings} label="Settings" disabled onclick={() => {}} />
				</nav>
				<nav class="rail rail--compact" aria-label="Main (compact demo)">
					<NavItem compact icon={LibraryBig} label="Library" active={navActive === 'library'} onclick={() => (navActive = 'library')} />
					<NavItem compact icon={Database} label="Lore" active={navActive === 'lore'} onclick={() => (navActive = 'lore')} />
					<NavItem compact icon={Activity} label="System" dot="error" onclick={() => (navActive = 'system')} />
				</nav>
			</div>
			<div class="tabbar-demo">
				<TabBar label="Main (phone demo)" items={[
					{ id: 'story', label: 'Story', icon: BookOpen, active: navActive === 'story', onclick: () => (navActive = 'story') },
					{ id: 'lore', label: 'Lore', icon: Database, active: navActive === 'lore', onclick: () => (navActive = 'lore') },
					{ id: 'chapters', label: 'Chapters', icon: ScrollText, active: navActive === 'chapters', onclick: () => (navActive = 'chapters') },
					{ id: 'world', label: 'World', icon: Compass, active: navActive === 'world', onclick: () => (navActive = 'world'), dot: 'warn' },
				]} />
			</div>
		</Section>

		<Section title="Fields">
			<div class="grid-2">
				<Field label="Story title" hint="Shown in the library and the story header." required>
					{#snippet children({ id, describedBy, invalid })}<input {id} class="ui-input" aria-describedby={describedBy} aria-invalid={invalid} bind:value={title} placeholder="The Long Night" />{/snippet}
				</Field>
				<Field label="Genre" error="Choose a genre.">
					{#snippet children({ id, describedBy, invalid })}<select {id} class="ui-select" aria-describedby={describedBy} aria-invalid={invalid}><option>Fantasy</option><option>Mystery</option></select>{/snippet}
				</Field>
				<Field label="Opening">
					{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} bind:value={draft} use:autoGrow={{ minRows: 2, maxRows: 6, value: draft }}></textarea>{/snippet}
				</Field>
				<div class="stack">
					<SearchInput label="Search lore" placeholder="Search lore" bind:value={query} debounce={200} onsubmit={(q) => note(`Search: ${q}`)} />
					<p class="ui-hint">Value: “{query}”</p>
					<Switch label="Auto-save" description="Saves drafts as you type." bind:checked={switchOn} />
					<span class="ui-label">Raw label recipe</span>
					<pre class="ui-code">{`{ "raw": "ui-code recipe" }`}</pre>
				</div>
			</div>
		</Section>

		<Section title="Notices and empty states">
			<div class="stack">
				<Notice tone="info">The bundle is validated again during import.</Notice>
				<Notice tone="success" title="Imported">3 stories and 214 records were added.</Notice>
				<Notice tone="warning" onDismiss={() => note('Dismissed')}>The narrator model is not configured.</Notice>
				<Notice tone="danger">
					Export failed: Unsupported export version: 99
					{#snippet actions()}<Button size="sm" onclick={() => note('Retry')}>Try again</Button>{/snippet}
				</Notice>
				<Notice tone="info" variant="inline">Inline notice: icon and text only.</Notice>
				<EmptyState icon={Inbox} title="No stories yet" description="Start a story or import one from a file.">
					{#snippet actions()}<Button variant="primary" icon={Plus}>New story</Button>{/snippet}
				</EmptyState>
				<EmptyState compact title="No characters yet." />
			</div>
		</Section>

		<Section title="Collapsible section" count={4} collapsible bind:open={sectionOpen}>
			{#snippet actions()}<IconButton label="Add" icon={Plus} size="sm" />{/snippet}
			<div class="stack">
				<Disclosure summary="Turn details" meta="1 tool · 3 changes · 33k"><p class="ui-hint">Expanded detail.</p></Disclosure>
				<Disclosure summary="Details" quiet><p class="ui-hint">Quiet disclosure for raw IDs.</p></Disclosure>
				<CodeBlock value={{ storyId: 'story_asoiaf_297ac', turn: 412, ok: true }} />
				<CodeBlock label="Request body" collapsed={false} value={'{"model": "glm-5.3"}'} maxHeight="8rem" />
			</div>
		</Section>

		<Section title="State and numbers">
			<div class="row">
				<Pill>Neutral</Pill><Pill tone="accent">Accent</Pill><Pill tone="success">Ready</Pill><Pill tone="warning">Needs setup</Pill><Pill tone="danger">Failed</Pill><Pill tone="info" icon={Lock}>GM only</Pill>
				<span class="ui-pill ui-pill--off">Off (recipe)</span>
			</div>
			<div class="row">
				<StatusDot state="ok" label="Connected" /><StatusDot state="warn" label="Reconnecting" /><StatusDot state="error" label="Offline" /><StatusDot state="off" label="Off" /><StatusDot state="busy" label="Working" />
			</div>
			<StatRow items={[{ label: 'Queued', value: 4 }, { label: 'Running', value: 1 }, { label: 'Failed', value: 2, tone: 'danger' }, { label: 'Index', value: 'Stale', tone: 'warning' }]} />
			<StatRow layout="tiles" items={[{ label: 'Stories', value: 18 }, { label: 'Records', value: 12408 }, { label: 'Failed jobs', value: 231, tone: 'danger', hint: '7077–9646' }]} />
			<div class="row">
				<Avatar name="Torren Sand" size={24} /><Avatar name="Torren Sand" size={32} /><Avatar name="Daenerys" size={40} /><Avatar name="Old Nan" size={56} /><Avatar name="Broken image" src="/missing.png" size={72} shape="portrait" />
			</div>
			<div class="grid-3">
				<Meter label="Health" value={18} max={100} /><Meter label="Stamina" value={45} max={100} /><Meter label="Resolve" value={80} max={100} /><Meter label="Mana" value={60} max={100} tone="accent" />
			</div>
			<div class="row"><Meter compact label="HP" value={7} max={30} /><Meter compact label="Gold" value={22} max={30} /></div>
		</Section>

		<Section title="Surfaces">
			<div class="grid-3">
				<div class="ui-card">Card</div>
				<button type="button" class="ui-card ui-card--interactive">Interactive card</button>
				<div class="ui-card ui-card--selected">Selected card</div>
				<div class="inline-panel">Inline panel</div>
				<div class="ui-notice ui-notice--warning">Notice recipe</div>
				<p class="ui-meta"><span>Updated 3 min ago</span><span>Fantasy</span><span>12 chapters</span></p>
			</div>
		</Section>

		<Section title="Review before import">
			<div class="grid-2">
				<ReviewPanel title="Review campaign import" counts={[{ label: 'Records', value: 214 }, { label: 'Stories', value: 1 }]} conflicts={[]} ready confirmLabel="Import" onconfirm={() => note('Import')} oncancel={() => note('Cancel import')} />
				<ReviewPanel title="Review content import" conflicts={[{ message: 'A record with this name already exists.', sourceId: 'rec_123', destinationId: 'rec_987' }, { message: 'Unknown content type “ship”.' }]} ready={false} confirmLabel="Import" onconfirm={() => {}} oncancel={() => note('Cancel import')} />
			</div>
		</Section>

		<Section title="Reader">
			<div class="reader-demo prose-mtherios reveal-host">
				<p>The wind came down off the Dornish marches carrying salt and dust. <span class="dialogue">&ldquo;You are late,&rdquo;</span> said the woman at the gate, and did not move aside.</p>
				<p class="aside">Torren weighs whether she recognises him.</p>
				<p>He smiled the way his uncle had taught him: <em>briefly, and only with the mouth</em>.</p>
				<div class="dice-roll"><Dices size={16} class="dice-roll-icon" aria-hidden="true" /><span class="dice-roll-actor">Torren</span><span>Persuasion</span><span>d20+3 → <span class="dice-roll-total">17</span> vs 15</span><span class="dice-roll-outcome is-success">Success</span></div>
				<div class="dice-card dice-crit-failure"><div class="dice-card-header"><span class="dice-card-label">Stealth Check</span></div><div class="dice-card-body"><span class="dice-card-total">2</span><span class="dice-card-detail">1d20 (1+1) vs DC 14</span></div><div class="dice-card-outcome">CRITICAL FAILURE</div><div class="dice-card-desc">A loose stone gives him away.</div></div>
				<p class="row"><IconButton label="Message actions" icon={MoreHorizontal} size="sm" class="reveal" /> <span class="ui-hint">Hover or focus the passage to reveal the message actions.</span></p>
			</div>
		</Section>

		<Section title="Splash">
			<div class="ui-card"><Splash inline title="Opening story" subtitle="Loading the latest saved chapter…" /></div>
		</Section>
	</div>
</div>

<Sheet
	open={sheetOpen}
	side={sheetSide}
	size="md"
	title="Story details"
	subtitle="Title, description and the prompt header"
	onClose={() => (sheetOpen = false)}
	beforeClose={() => {
		if (!sheetDirty) return true;
		note('Close refused: unsaved changes (turn the switch off to allow it).');
		return false;
	}}
>
	{#snippet headerActions()}<Segmented label="World view" size="sm" bind:value={view} options={[{ value: 'player', label: 'Player' }, { value: 'gm', label: 'GM', icon: Lock }]} />{/snippet}
	{#snippet tabs()}<Tabs label="Story details sections" bind:value={sheetTab} items={[{ id: 'details', label: 'Details' }, { id: 'prompt', label: 'Prompt' }, { id: 'danger', label: 'Danger zone' }]} />{/snippet}
	<div class="stack">
		<Field label="Title">
			{#snippet children({ id })}<input {id} class="ui-input" value="The Long Night" oninput={() => (sheetDirty = true)} />{/snippet}
		</Field>
		<Switch label="Unsaved changes" description="When on, closing asks first (beforeClose)." bind:checked={sheetDirty} />
		{#each Array.from({ length: 12 }, (_, index) => index) as index (index)}<p class="ui-hint">Scrolling body line {index + 1}.</p>{/each}
	</div>
	{#snippet footer()}
		<Button variant="ghost" onclick={() => (sheetOpen = false)}>Cancel</Button>
		<Button variant="primary" onclick={() => { sheetDirty = false; sheetOpen = false; note('Saved'); }}>Save</Button>
	{/snippet}
</Sheet>

<ConfirmDialog
	open={confirmOpen}
	title="Delete this message?"
	body={sampleNotice}
	confirmLabel="Delete message"
	busy={confirmBusy}
	onConfirm={confirmDelete}
	onCancel={() => (confirmOpen = false)}
/>

<style>
	.kit { overflow-y: auto; background: var(--bg-primary); color: var(--text-primary); }
	.kit-inner { display: grid; gap: var(--section-gap); max-width: 72rem; margin: 0 auto; padding: var(--space-8) var(--gutter) var(--space-12); }
	.kit-log { min-height: 18px; }
	.row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.stack { display: grid; gap: var(--space-3); min-width: 0; }
	.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: var(--space-4); }
	.grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: var(--space-4); }
	.kit-panel { padding: var(--space-3) 0; }
	.nav-demo { display: flex; flex-wrap: wrap; gap: var(--space-4); }
	.rail { display: grid; gap: 2px; width: var(--rail-w); padding: var(--space-3); border-radius: var(--r-lg); background: var(--bg-secondary); }
	.rail--compact { width: var(--rail-w-compact); justify-items: center; padding: var(--space-2); }
	.tabbar-demo { max-width: 24rem; overflow: hidden; border-radius: var(--r-lg); }
	.reader-demo { max-width: var(--reader-column); }
</style>
