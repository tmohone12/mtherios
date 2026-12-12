<script lang="ts">
	import { X, Cpu, RefreshCw, Wrench, Palette, ScrollText, ImageIcon, Brain, FileText } from 'lucide-svelte';
	import SoftwareUpdates from './SoftwareUpdates.svelte';
	import AgentSettingsPanel from './AgentSettingsPanel.svelte';
	import ModelsPanel from './models/ModelsPanel.svelte';
	import PromptsPanel from './PromptsPanel.svelte';
	import PromptInspector from './PromptInspector.svelte';
	import ContextWindow from '../story/ContextWindow.svelte';
	import MemoryProcessingStatus from '../story/MemoryProcessingStatus.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import type { ModelRoleId, ModelTaskProvenance } from '$lib/contracts/modelTasks';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import { getModelSettings } from '$lib/services/modelSettingsClient';
	import {
		CONTEXT_BUDGET_STEPS,
		contextBudgetSliderIndexToValue,
		contextBudgetValueToSliderIndex,
		formatTokenBudgetCompact,
	} from '$lib/services/memorySettings';
	import { refreshTerminalLlmSettings, patchTerminalLlmSettings } from '$lib/services/terminalSettings';
	import type { UISettings } from '$lib/types';
	import { Pill, Segmented, Switch } from '$lib/components/ui';
	import { fade } from 'svelte/transition';
	import { untrack } from 'svelte';

	/** The Theme picker stays hidden until the light theme passes the Stage 4 design guard. */
	const THEME_CHOICES_READY = false;

	interface Props {
		open: boolean;
		onClose: () => void;
		/** Tab to show when the modal opens (app.openSettings(tab, role)). */
		initialTab?: string;
		/** Models role to scroll to when initialTab is 'models'. */
		initialRole?: string;
		/** Where focus goes on close when the element focused at open has left the page (a closed menu's item). */
		returnFocus?: HTMLElement | null;
	}

	let { open, onClose, initialTab, initialRole, returnFocus = null }: Props = $props();
	let terminalSettingsError = $state('');
	$effect(() => {
		if (open) void refreshTerminalLlmSettings().then(() => terminalSettingsError = '').catch(error => terminalSettingsError = String(error));
	});

	// Tab navigation
	type Tab = 'models' | 'agents' | 'prompts' | 'memory' | 'images' | 'interface' | 'inspector' | 'updates';
	type NumericUiSettingKey = Extract<keyof UISettings,
		| 'maxMessages'
		| 'maxHistoryEntries'
		| 'chapterThreshold'
		| 'postChapterBuffer'
		| 'maxPrevChaptersInSummary'
		| 'chaptersPerArc'
		| 'retrievedChapterLimit'
		| 'retrievedLoreEntryLimit'
		| 'conversationMemoryLimit'
		| 'backendMemoryTokenBudget'
		| 'recentDialogueTokens'
		| 'recentDialogueTurns'
		| 'snapshotTokenCap'>;

	interface MemoryDial {
		key: NumericUiSettingKey;
		label: string;
		description: string;
		min: number;
		max: number;
		step: number;
		suffix?: string;
		zeroLabel?: string;
	}

	let activeTab = $state<Tab>('models');
	let settingsBody = $state<HTMLDivElement>();
	/** The Models row to scroll to when another tab links into Models. */
	let focusRole = $state<ModelRoleId | undefined>();
	// A provider key typed in Models but not saved yet blocks leaving settings: browser
	// navigation, another tab and closing all keep the Models tab (which holds the key) open.
	let modelsDirty = $state(false);
	let modelsNotice = $state('');
	const KEEP_KEY_NOTICE = 'Save or clear the key you typed before leaving settings.';
	$effect(() => {
		if (open && modelsDirty) return app.registerNavigationGuard(() => {
			modelsNotice = KEEP_KEY_NOTICE;
			return false;
		});
		modelsNotice = '';
	});
	// A link into Models scrolls to its row once; a later reopen starts at the top.
	$effect(() => {
		if (!open) focusRole = undefined;
	});

	/** False (with the notice shown on the key's form) while the Models tab holds a typed key. */
	function mayLeaveModels(): boolean {
		if (activeTab !== 'models' || !modelsDirty) return true;
		modelsNotice = KEEP_KEY_NOTICE;
		return false;
	}

	function requestClose() {
		if (mayLeaveModels()) onClose();
	}
	let contextBudgetSliderIndex = $state(0);
	let budgetError = $state('');
	let budgetRequest = 0;
	/** The slider position before release, when it differs from the saved budget. */
	const pendingBudget = $derived(contextBudgetSliderIndex !== contextBudgetValueToSliderIndex(settings.contextBudget)
		? contextBudgetSliderIndexToValue(contextBudgetSliderIndex) : null);

	$effect(() => {
		contextBudgetSliderIndex = contextBudgetValueToSliderIndex(settings.contextBudget);
	});

	// Images tab: the image job's model, read from the server each time the tab opens.
	let imageModel = $state<ModelTaskProvenance | null>(null);
	let imageModelError = $state('');
	let imageModelRequest = 0;
	const IMAGE_STATUS: Record<ModelTaskProvenance['status'], { word: string; pill: string }> = {
		ready: { word: 'Ready', pill: 'ui-pill--ok' },
		disabled: { word: 'Off', pill: 'ui-pill--off' },
		needs_configuration: { word: 'Needs setup', pill: 'ui-pill--warn' },
		retired: { word: 'Retired', pill: 'ui-pill--off' },
	};

	async function loadImageModel() {
		const request = ++imageModelRequest;
		imageModelError = '';
		try {
			const view = await getModelSettings();
			if (request !== imageModelRequest) return;
			imageModel = view.tasks.find(task => task.definition.id === 'imageGeneration')?.provenance ?? null;
		} catch (error) {
			if (request === imageModelRequest) imageModelError = error instanceof Error ? error.message : String(error);
		}
	}

	$effect(() => {
		if (open && activeTab === 'images') void loadImageModel();
	});

	function selectTab(tab: Tab, role?: ModelRoleId) {
		if (tab !== 'models' && !mayLeaveModels()) return;
		focusRole = role;
		activeTab = tab;
		settingsBody?.scrollTo({ top: 0 });
	}

	function navigate(tab: string, role?: ModelRoleId) {
		const target = tabs.find(item => item.id === tab);
		if (target) selectTab(target.id, role);
	}

	// Opened through app.openSettings(tab, role): show that tab (and Models row) each time it opens.
	$effect(() => {
		if (!open || !initialTab) return;
		const tab = initialTab;
		const role = initialRole as ModelRoleId | undefined;
		untrack(() => navigate(tab, role));
	});

	function clampDial(value: number, min: number, max: number): number {
		if (!Number.isFinite(value)) return min;
		return Math.min(max, Math.max(min, Math.round(value)));
	}

	function settingValue(key: NumericUiSettingKey): number {
		return Number(settings.uiSettings[key] ?? 0);
	}

	function syncRangeValue(node: HTMLInputElement, value: number) {
		const apply = (next: number) => {
			queueMicrotask(() => {
				node.value = String(next);
			});
		};
		apply(value);
		return { update: apply };
	}

	function backendMemorySliderPosition(): number {
		const value = clampDial(settingValue('backendMemoryTokenBudget'), 160, 2400);
		return clampDial((value / 2400) * 100, 0, 100);
	}

	function backendMemoryTokensFromSlider(position: number): number {
		const scaled = (clampDial(position, 0, 100) / 100) * 2400;
		return clampDial(Math.round(scaled / 20) * 20, 160, 2400);
	}

	function formatDialValue(dial: MemoryDial): string {
		const value = settingValue(dial.key);
		if (value === 0 && dial.zeroLabel) return dial.zeroLabel;
		return `${value.toLocaleString()}${dial.suffix ? ` ${dial.suffix}` : ''}`;
	}

	async function saveUiNumber(key: NumericUiSettingKey, value: number, min: number, max: number) {
		settings.uiSettings[key] = clampDial(value, min, max);
		await settings.saveUISettings();
	}

	/**
	 * The scene budget is sent with turns from this device (IndexedDB) and saved on the server
	 * for narrative and classifier through the legacy facade, which merges only contextBudget.
	 * A rejected save shows its error and restores the server's value on screen and here.
	 */
	async function saveContextBudgetValue(value: number) {
		const request = ++budgetRequest;
		budgetError = '';
		settings.contextBudget = clampDial(value, 0, 200000);
		await settings.saveContextBudget();
		try {
			await patchTerminalLlmSettings(['narrative', 'classifier'].map(serviceId => ({ serviceId, contextBudget: settings.contextBudget || null })));
		} catch (error) {
			if (request !== budgetRequest) return;
			budgetError = `The scene budget was not saved on the server: ${error instanceof Error ? error.message : String(error)}`;
			await refreshTerminalLlmSettings().catch(() => undefined);
			await settings.saveContextBudget();
		}
	}

	function saveContextBudgetFromSlider(index: number) {
		contextBudgetSliderIndex = clampDial(index, 0, CONTEXT_BUDGET_STEPS.length - 1);
		return saveContextBudgetValue(contextBudgetSliderIndexToValue(index));
	}

	// Images tab: a saved 'agentic' value behaves like 'inline'.
	const IMAGE_MODES = [
		{ value: 'none', label: 'Off', hint: 'Only on request' },
		{ value: 'inline', label: 'After each turn', hint: 'Automatic scene image' },
	];
	const imageModeValue = $derived(settings.uiSettings.imageGenerationMode === 'agentic' ? 'inline' : settings.uiSettings.imageGenerationMode);

	function chooseImageMode(mode: string) {
		settings.uiSettings.imageGenerationMode = mode as UISettings['imageGenerationMode'];
		void settings.saveUISettings();
	}

	// Interface tab: theme (hidden until THEME_CHOICES_READY) and reader text size save at once;
	// AppearanceSync in +layout applies both to <html>.
	const THEME_OPTIONS = [
		{ value: 'mtherios', label: 'Dark' },
		{ value: 'light', label: 'Light' },
		{ value: 'system', label: 'Match device' },
	];
	const READER_SIZES = [
		{ value: 'small', label: 'Small' },
		{ value: 'medium', label: 'Medium' },
		{ value: 'large', label: 'Large' },
	];
	let interfaceError = $state('');

	async function saveInterface(change: () => Promise<void>) {
		interfaceError = '';
		try {
			await change();
		} catch (error) {
			interfaceError = `Not saved: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	const tabs: Array<{ id: Tab; group: string; label: string; shortLabel: string; description: string; icon: typeof Cpu }> = [
		{ id: 'models', group: 'AI & tools', label: 'Models', shortLabel: 'Models', description: 'Which model does each job, and is it working? Provider keys stay on the server.', icon: Cpu },
		{ id: 'agents', group: 'AI & tools', label: 'Agent tools', shortLabel: 'Tools', description: 'Choose how the GM and Assistant work, with separate project defaults and game overrides.', icon: Wrench },
		{ id: 'prompts', group: 'Story experience', label: 'Prompts', shortLabel: 'Prompts', description: 'Shape the instructions behind your narrator and creative tools.', icon: FileText },
		{ id: 'memory', group: 'Story experience', label: 'Memory', shortLabel: 'Memory', description: 'Give each scene the right balance of recent events and lasting history.', icon: Brain },
		{ id: 'images', group: 'Story experience', label: 'Image generation', shortLabel: 'Images', description: 'Choose when scenes are illustrated. The image model is in Models; art direction is in Agent tools.', icon: ImageIcon },
		{ id: 'interface', group: 'Story experience', label: 'Interface', shortLabel: 'Interface', description: 'How story text reads on this device.', icon: Palette },
		{ id: 'inspector', group: 'Advanced', label: 'Inspector', shortLabel: 'Inspector', description: 'Suggestion and story-setup requests from this browser. They run on the server with the server\'s model; turn requests are on each turn\'s receipt.', icon: ScrollText },
		{ id: 'updates', group: 'Advanced', label: 'Software updates', shortLabel: 'Updates', description: 'Compare this device with Hal.', icon: RefreshCw },
	];
	const activeTabInfo = $derived(tabs.find(tab => tab.id === activeTab));

	function focusDialog(node: HTMLElement) {
		const previousFocus = document.activeElement;
		const frame = requestAnimationFrame(() => node.querySelector<HTMLButtonElement>('[data-settings-close]')?.focus());
		function handleKeydown(event: KeyboardEvent) {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				requestClose();
			} else if (event.key === 'Tab') {
				const controls = [...node.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')].filter(control => control.offsetParent !== null);
				const target = event.shiftKey ? controls.at(-1) : controls[0];
				if (document.activeElement === (event.shiftKey ? controls[0] : controls.at(-1))) {
					event.preventDefault();
					target?.focus();
				}
			}
		}
		node.addEventListener('keydown', handleKeydown);
		return { destroy() {
			cancelAnimationFrame(frame);
			node.removeEventListener('keydown', handleKeydown);
			const target = previousFocus instanceof HTMLElement && previousFocus.isConnected ? previousFocus : returnFocus;
			if (target?.isConnected) target.focus();
		} };
	}

	// The server reads these with each turn. The retired browser engine's dials (prompt cap,
	// message/history scans, local chapter/lore/NPC-memory limits, summarizer context) are gone;
	// their stored values are left in saved settings and ignored.
	const liveContextDials: MemoryDial[] = [
		{ key: 'recentDialogueTurns', label: 'Recent dialogue', description: 'Keep up to this many complete player-and-GM turns from the current chapter. A scene checkpoint may shorten this to 10 turns; a 24,000-token safety cap prevents oversized requests.', min: 1, max: 40, step: 1, suffix: 'turns' },
	];

	const retrievalDials: MemoryDial[] = [
		{ key: 'backendMemoryTokenBudget', label: 'Memory packet', description: 'Target size for the source-linked memory the server retrieves for each turn.', min: 160, max: 2400, step: 20, suffix: 'tokens' },
	];
</script>

{#snippet dialHead(label: string, value: string, scope: string)}
	<div class="dial-head">
		<span class="dial-label">{label}{#if scope}<span class="dial-scope"> · {scope}</span>{/if}</span>
		<span class="dial-value">{value}</span>
	</div>
{/snippet}

{#if open}
<div class="settings-overlay" transition:fade={{ duration: 150 }}>
	<button class="settings-backdrop" onclick={requestClose} aria-label="Close settings" tabindex="-1"></button>

	<div class="settings-modal-shell" class:settings-wide={activeTab === 'prompts'} role="dialog" aria-modal="true" aria-label="Settings" tabindex="-1" use:focusDialog>

		<!-- Sidebar: section list; a 4 + 4 icon grid on phones -->
		<aside class="settings-sidebar">
			<h2 class="settings-title">Settings</h2>
			<nav class="settings-navigation" aria-label="Settings sections">
				{#each tabs as tab, index}
					{#if index === 0 || tabs[index - 1].group !== tab.group}<span class="settings-nav-group">{tab.group}</span>{/if}
					<button
						class="settings-nav-item"
						class:active={activeTab === tab.id}
						aria-current={activeTab === tab.id ? 'page' : undefined}
						aria-label={tab.label}
						title={tab.label}
						onclick={() => selectTab(tab.id)}
					>
						<tab.icon class="settings-nav-icon h-4 w-4 shrink-0" />
						<span class="settings-nav-label">{tab.label}</span>
						<span class="settings-nav-short">{tab.shortLabel}</span>
					</button>
				{/each}
			</nav>
		</aside>

		<div class="settings-main">
			<header class="settings-header">
				<div class="settings-heading">
					<h3 id="settings-section-title">{activeTabInfo?.label ?? 'Settings'}</h3>
					{#if activeTabInfo?.description}<p>{activeTabInfo.description}</p>{/if}
				</div>
				<button class="ui-icon-btn ui-icon-btn--ghost settings-close" data-settings-close onclick={requestClose} aria-label="Close settings" title="Close settings">
					<X class="h-5 w-5" />
				</button>
			</header>

			<div class="settings-body" bind:this={settingsBody} aria-labelledby="settings-section-title">
				{#if terminalSettingsError}<p role="alert" class="settings-error">Server settings could not refresh: {terminalSettingsError}</p>{/if}

				<!-- ═══ TAB: MODELS ═══ -->
				{#if activeTab === 'models'}
				<ModelsPanel onNavigate={navigate} onDirtyChange={dirty => modelsDirty = dirty} {focusRole} navigationNotice={modelsNotice} />

				<!-- ═══ TAB: AGENT TOOLS ═══ -->
				{:else if activeTab === 'agents'}
				<AgentSettingsPanel />

				<!-- ═══ TAB: PROMPTS ═══ -->
				{:else if activeTab === 'prompts'}
				<PromptsPanel />

				<!-- ═══ TAB: MEMORY ═══ -->
				{:else if activeTab === 'memory'}
				<div class="settings-stack">
					{#if story.currentStory?.serverStoryId}
						<MemoryProcessingStatus storyId={story.currentStory.serverStoryId} />
					{/if}
					<section class="models-section" aria-labelledby="memory-live-title">
						<div class="section-top">
							<div class="models-section-head">
								<h4 id="memory-live-title">Live context</h4>
								<p>Separate allowances for scene memory and recent dialogue. The server checks the whole request and reserves room for the reply.</p>
							</div>
							<Pill>{settings.contextBudget === 0 ? 'Auto' : `${settings.contextBudget.toLocaleString()} tokens`}</Pill>
						</div>

						<div class="dial">
							{@render dialHead('Scene and memory budget', pendingBudget !== null ? `→ ${formatTokenBudgetCompact(pendingBudget)}` : settings.contextBudget === 0 ? 'Auto' : settings.contextBudget.toLocaleString(), '')}
							<div class="dial-controls">
								<!-- Dragging only moves the slider; the release saves once. -->
								<input
									type="range"
									bind:value={contextBudgetSliderIndex}
									aria-label="Scene and memory budget slider"
									aria-valuetext={formatTokenBudgetCompact(contextBudgetSliderIndexToValue(contextBudgetSliderIndex))}
									use:syncRangeValue={contextBudgetSliderIndex}
									min="0"
									max={CONTEXT_BUDGET_STEPS.length - 1}
									step="1"
									onchange={(e) => saveContextBudgetFromSlider(Number((e.target as HTMLInputElement).value))}
									class="w-full"
								/>
								<input
									type="number"
									value={settings.contextBudget}
									aria-label="Scene and memory budget in tokens"
									min="0"
									max="200000"
									step="1000"
									onchange={(e) => saveContextBudgetValue(Number((e.target as HTMLInputElement).value))}
									class="ui-input dial-number"
								/>
							</div>
							<div class="dial-ticks" aria-hidden="true">
								<span>{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[0])}</span>
								<span class="text-center">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[5])}</span>
								<span class="text-center">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[8])}</span>
								<span class="text-right">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[CONTEXT_BUDGET_STEPS.length - 1])}</span>
							</div>
							<p class="ui-hint">All arc memories are always included, separately from this scene budget. 0 uses the available model capacity. Recent dialogue has its own allowance below; the whole request must fit the model's context window.</p>
							{#if budgetError}<p role="alert" class="ui-error">{budgetError}</p>{/if}
						</div>

						{#each liveContextDials as dial (dial.key)}
							<div class="dial">
								{@render dialHead(dial.label, formatDialValue(dial), 'this device')}
								<div class="dial-controls">
									<input
										type="range"
										aria-label={`${dial.label} slider`} value={String(settingValue(dial.key))}
										use:syncRangeValue={settingValue(dial.key)}
										min={dial.min}
										max={dial.max}
										step={dial.step}
										oninput={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
										class="w-full"
									/>
									<input
										type="number"
										aria-label={dial.label} bind:value={settings.uiSettings[dial.key]}
										min={dial.min}
										max={dial.max}
										step={dial.step}
										onchange={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
										class="ui-input dial-number"
									/>
								</div>
								<p class="ui-hint">{dial.description} Sent with turns you submit from this device.</p>
							</div>
						{/each}
					</section>

					<!-- The last recorded request; its card styling matches these sections. -->
					{#if story.currentStory}
						<ContextWindow />
					{/if}

					<section class="models-section" aria-labelledby="memory-retrieval-title">
						<div class="models-section-head">
							<h4 id="memory-retrieval-title">Retrieval</h4>
							<p>How much searchable memory is pulled for the current action.</p>
						</div>

						{#each retrievalDials as dial (dial.key)}
							<div class="dial">
								{@render dialHead(dial.label, formatDialValue(dial), 'this device')}
								<div class="dial-controls">
									{#if dial.key === 'backendMemoryTokenBudget'}
										<input
											type="range"
											aria-label={`${dial.label} slider`} value={String(backendMemorySliderPosition())}
											use:syncRangeValue={backendMemorySliderPosition()}
											min="0"
											max="100"
											step="1"
											oninput={(e) => saveUiNumber(dial.key, backendMemoryTokensFromSlider(Number((e.target as HTMLInputElement).value)), dial.min, dial.max)}
											class="w-full"
										/>
									{:else}
										<input
											type="range"
											aria-label={`${dial.label} slider`} value={String(settingValue(dial.key))}
											use:syncRangeValue={settingValue(dial.key)}
											min={dial.min}
											max={dial.max}
											step={dial.step}
											oninput={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
											class="w-full"
										/>
									{/if}
									<input
										type="number"
										aria-label={dial.label} value={settingValue(dial.key)}
										min={dial.min}
										max={dial.max}
										step={dial.step}
										onchange={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
										class="ui-input dial-number"
									/>
								</div>
								<p class="ui-hint">{dial.description} Sent with turns you submit from this device.</p>
							</div>
						{/each}
					</section>

					<section class="models-section" aria-labelledby="memory-summary-title">
						<div class="models-section-head">
							<h4 id="memory-summary-title">Summary jobs</h4>
							<p>The server summarizes each 20 completed story turns into a chapter, keeping your action and its narration together, and each 10 consecutive chapters into an arc. Summarization starts as soon as the window is complete; the World drawer can write a waiting arc immediately.</p>
						</div>
					</section>
				</div>

				<!-- ═══ TAB: IMAGE GENERATION ═══ -->
				{:else if activeTab === 'images'}
				<div class="settings-stack">
					<!-- Read-only: the image job's model comes from the server and is changed in Models. -->
					<section class="models-section" aria-labelledby="images-model-title">
						<div class="models-section-head">
							<h4 id="images-model-title">Image model</h4>
							<p>Scene images and character portraits use this job. Character appearance and scene details come from the saved game.</p>
						</div>
						<div class="image-model">
							<span class="min-w-0 break-words">
								{#if imageModel?.model}
									<span class="text-fg">{providerName(imageModel.providerType ?? '')} · <span class="font-mono text-xs">{imageModel.model}</span></span>
								{:else if imageModel}
									<span class="text-fg">None chosen</span>
								{:else if imageModelError}
									<span class="text-fg-muted">Could not load</span>
								{:else}
									<span class="text-fg-muted">Loading…</span>
								{/if}
							</span>
							{#if imageModel}<span class="ui-pill {IMAGE_STATUS[imageModel.status].pill}">{IMAGE_STATUS[imageModel.status].word}</span>{/if}
							<button type="button" class="ui-link text-xs" onclick={() => selectTab('models', 'image')}>Change in Models</button>
						</div>
						{#if imageModel?.status === 'needs_configuration' && imageModel.reason}<p class="text-xs text-warning">{imageModel.reason}</p>{/if}
						{#if imageModelError}<p role="alert" class="ui-error">{imageModelError}</p>{/if}
						<p class="ui-hint">Project art direction: <button type="button" class="ui-link" onclick={() => selectTab('agents')}>Agent tools → Project image style</button></p>
					</section>

					<section class="models-section" aria-labelledby="images-mode-title">
						<div class="models-section-head">
							<h4 id="images-mode-title">Generation mode <span class="section-scope">· this device</span></h4>
							<p>Illustrate each new passage automatically after the turn completes. Images the Game Master requests itself follow Settings → Agent tools.</p>
						</div>
						<Segmented label="Generation mode" options={IMAGE_MODES} value={imageModeValue} onchange={chooseImageMode} />
						<p class="ui-hint">{IMAGE_MODES.find(mode => mode.value === imageModeValue)?.hint ?? ''}</p>
					</section>
				</div>

				<!-- ═══ TAB: INTERFACE ═══ -->
				{:else if activeTab === 'updates'}
					<SoftwareUpdates />
				{:else if activeTab === 'interface'}
				<div class="settings-stack">
					<section class="models-section" aria-labelledby="interface-reading-title">
						<div class="models-section-head">
							<h4 id="interface-reading-title">Reading</h4>
						</div>
						{#if THEME_CHOICES_READY}
							<div class="setting-row">
								<div class="setting-text">
									<span class="setting-label">Theme</span>
									<span class="ui-hint">Match device follows your system's light or dark setting.</span>
								</div>
								<Segmented label="Theme" options={THEME_OPTIONS} value={settings.uiSettings.theme} onchange={value => { void saveInterface(() => settings.setTheme(value)); }} />
							</div>
						{/if}
						<div class="setting-row">
							<div class="setting-text">
								<span class="setting-label">Reader text size</span>
								<span class="ui-hint">The size of story text in the reader.</span>
							</div>
							<Segmented label="Reader text size" options={READER_SIZES} value={settings.uiSettings.fontSize}
								onchange={value => { void saveInterface(() => settings.setFontSize(value as UISettings['fontSize'])); }} />
						</div>
						<Switch class="setting-switch" label="Auto-scroll to new content" bind:checked={settings.uiSettings.autoScroll}
							onchange={() => { void saveInterface(() => settings.saveUISettings()); }} />
						<Switch class="setting-switch" label="Portraits in the story" description="Shows who is in the scene and a small portrait beside the first line each character speaks. Turn off for prose only."
							bind:checked={() => settings.uiSettings.storyPortraits !== false, (on) => { settings.uiSettings.storyPortraits = on; }} onchange={() => { void saveInterface(() => settings.saveUISettings()); }} />
						<Switch class="setting-switch" label="Hide suggestions on this device" description="Player suggestions must also be on in Models → Advanced → Tasks."
							bind:checked={settings.uiSettings.disableSuggestions} onchange={() => { void saveInterface(() => settings.saveUISettings()); }} />
						{#if interfaceError}<p role="alert" class="ui-error">{interfaceError}</p>{/if}
					</section>
				</div>

				<!-- ═══ TAB: INSPECTOR ═══ -->
				{:else if activeTab === 'inspector'}
				<PromptInspector />
				{/if}

			</div>
		</div>
	</div>
</div>
{/if}

<style>
	.settings-overlay {
		position: fixed;
		inset: 0;
		z-index: var(--z-sheet);
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 28px;
	}
	.settings-backdrop { position: absolute; inset: 0; background: var(--bg-scrim); }
	/* The one height rule for the shell (app.css's duplicate is deleted in Stage 4; this one wins meanwhile). */
	.settings-modal-shell {
		position: relative;
		display: grid;
		grid-template-columns: 232px minmax(0, 1fr);
		width: 100%;
		max-width: 1120px;
		height: min(90dvh, 880px);
		max-height: calc(100dvh - 56px);
		min-height: 0;
		padding-top: env(safe-area-inset-top, 0px);
		padding-bottom: env(safe-area-inset-bottom, 0px);
		overflow: hidden;
		border-radius: var(--r-lg);
		background: var(--bg-secondary);
		box-shadow: var(--elevation-overlay);
	}
	.settings-modal-shell.settings-wide { max-width: 1440px; }
	.settings-sidebar { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow-y: auto; background: var(--bg-primary); }
	.settings-title { padding: 28px 22px 18px; color: var(--text-primary); font-size: var(--fs-22); line-height: var(--lh-tight); }
	.settings-navigation { display: flex; flex-direction: column; gap: 2px; padding: 0 12px 20px; }
	.settings-nav-group { padding: 16px 10px 4px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.settings-nav-group:first-child { padding-top: 0; }
	.settings-nav-item {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 36px;
		padding: 0 10px;
		border-radius: var(--r-md);
		color: var(--text-secondary);
		font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui);
		text-align: left;
		transition: background-color var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out);
	}
	.settings-nav-item :global(.settings-nav-icon) { color: var(--text-muted); }
	.settings-nav-item:hover { background: var(--bg-tertiary); color: var(--text-primary); }
	.settings-nav-item.active { background: var(--bg-tertiary); color: var(--text-primary); }
	.settings-nav-item.active :global(.settings-nav-icon) { color: var(--text-accent); }
	.settings-nav-short { display: none; }
	.settings-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
	.settings-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; padding: 28px 36px 22px; box-shadow: inset 0 -1px 0 var(--border-secondary); }
	.settings-heading { min-width: 0; }
	.settings-header h3 { color: var(--text-primary); font-size: var(--fs-22); line-height: var(--lh-tight); }
	.settings-header p { max-width: 60ch; margin-top: 6px; color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.settings-close { margin: -4px -8px 0 0; }
	.settings-body { min-height: 0; min-width: 0; flex: 1; overflow: auto; overscroll-behavior: contain; padding: 28px 36px 40px; scrollbar-gutter: stable; }
	.settings-body > :global(div) { max-width: 900px; margin-inline: auto; }
	.settings-wide .settings-body > :global(div) { max-width: none; }
	.settings-body :global(input[type='range']) { min-height: 24px; }
	/* Card titles for the Models sections and the tabs that share their .models-section card. */
	.settings-body :global(.models-section h4) { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / 1.3 var(--font-display); letter-spacing: -0.01em; }
	.settings-body :global(.models-section-head p) { font-size: var(--fs-12); line-height: 1.6; }

	.settings-stack { display: grid; gap: var(--space-5); }
	.section-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
	.section-scope { color: var(--text-muted); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); letter-spacing: 0; }
	.dial { display: grid; gap: 8px; }
	.dial + .dial { margin-top: 6px; }
	.dial-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
	.dial-label { color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.dial-scope { color: var(--text-muted); font-weight: var(--weight-regular); }
	.dial-value { flex-shrink: 0; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-mono); font-variant-numeric: tabular-nums; }
	.dial-controls { display: grid; grid-template-columns: minmax(0, 1fr) 6rem; align-items: center; gap: 12px; }
	.dial-number { padding: 0 8px; font-family: var(--font-mono); font-size: var(--fs-13); text-align: right; font-variant-numeric: tabular-nums; }
	.dial-ticks { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.image-model { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-width: 0; color: var(--text-secondary); font-size: var(--fs-14); }
	.setting-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; min-width: 0; }
	.setting-text { display: grid; gap: 2px; min-width: 0; }
	.setting-label { color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); }
	.settings-stack :global(.setting-switch) { padding-top: 12px; box-shadow: inset 0 1px 0 var(--border-secondary); }

	@media (max-width: 900px) {
		.settings-overlay { padding: 18px; }
		.settings-modal-shell { grid-template-columns: 196px minmax(0, 1fr); max-height: calc(100dvh - 36px); }
		.settings-header, .settings-body { padding: 24px; }
		.settings-title { padding-inline: 20px; }
	}
	@media (max-width: 700px) {
		.settings-overlay { padding: 0; }
		.settings-modal-shell {
			display: flex;
			flex-direction: column;
			height: 100dvh;
			max-height: 100dvh;
			border-radius: 0;
			box-shadow: none;
		}
		.settings-sidebar { flex-shrink: 0; box-shadow: inset 0 -1px 0 var(--border-secondary); }
		.settings-title, .settings-nav-label, .settings-nav-group { display: none; }
		/* All seven sections stay visible as a 4 + 3 grid; no hidden horizontal scroll. */
		.settings-navigation { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; overflow: visible; padding: 10px 16px; }
		.settings-nav-item { flex-direction: column; justify-content: center; gap: 4px; min-width: 0; min-height: 52px; padding: 6px 4px; font-size: var(--fs-12); text-align: center; }
		.settings-nav-short { display: inline; }
		.settings-main { flex: 1; }
		.settings-header { padding: 20px 16px 16px; }
		.settings-header h3 { font-size: var(--fs-18); }
		.settings-header p { margin-top: 4px; }
		.settings-body { padding: 20px 16px 32px; }
		.settings-body :global(.models-section) { padding: 18px; }
		.settings-close { width: var(--tap); height: var(--tap); }
		.dial-controls { grid-template-columns: minmax(0, 1fr) 5.5rem; }
	}
</style>