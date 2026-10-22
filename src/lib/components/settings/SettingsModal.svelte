<script lang="ts">
	import { X, Cpu, Wrench, Palette, ScrollText, ImageIcon, Brain, FileText } from 'lucide-svelte';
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
	import { fade } from 'svelte/transition';

	interface Props {
		open: boolean;
		onClose: () => void;
	}

	let { open, onClose }: Props = $props();
	let terminalSettingsError = $state('');
	$effect(() => {
		if (open) void refreshTerminalLlmSettings().then(() => terminalSettingsError = '').catch(error => terminalSettingsError = String(error));
	});

	// Tab navigation
	type Tab = 'models' | 'agents' | 'prompts' | 'memory' | 'images' | 'interface' | 'inspector';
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

	const tabs: Array<{ id: Tab; group: string; label: string; shortLabel: string; description: string; icon: typeof Cpu }> = [
		{ id: 'models', group: 'AI & tools', label: 'Models', shortLabel: 'Models', description: 'Which model does each job, and is it working? Provider keys stay on the server.', icon: Cpu },
		{ id: 'agents', group: 'AI & tools', label: 'Agent Tools', shortLabel: 'Tools', description: 'Choose how the GM and Assistant work, with separate project defaults and game overrides.', icon: Wrench },
		{ id: 'prompts', group: 'Story experience', label: 'Prompts', shortLabel: 'Prompts', description: 'Shape the instructions behind your narrator and creative tools.', icon: FileText },
		{ id: 'memory', group: 'Story experience', label: 'Memory', shortLabel: 'Memory', description: 'Give each scene the right balance of recent events and lasting history.', icon: Brain },
		{ id: 'images', group: 'Story experience', label: 'Image Generation', shortLabel: 'Images', description: 'Choose when scenes are illustrated. The image model is in Models; art direction is in Agent Tools.', icon: ImageIcon },
		{ id: 'interface', group: 'Story experience', label: 'Interface', shortLabel: 'Interface', description: 'Make room for the way you like to read and write.', icon: Palette },
		{ id: 'inspector', group: 'Advanced', label: 'Inspector', shortLabel: 'Inspector', description: 'Suggestion and story-setup requests from this browser. They run on the server with the server\'s model; turn requests are on each turn\'s receipt.', icon: ScrollText },
	];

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
			if (previousFocus instanceof HTMLElement) previousFocus.focus();
		} };
	}

	// The server reads these with each turn. The retired browser engine's dials (prompt cap,
	// message/history scans, local chapter/lore/NPC-memory limits, summarizer context) are gone;
	// their stored values are left in saved settings and ignored.
	const liveContextDials: MemoryDial[] = [
		{ key: 'recentDialogueTurns', label: 'Recent Dialogue', description: 'Keep up to this many complete player-and-GM turns from the current chapter. A scene checkpoint may shorten this to 10 turns; a 24,000-token safety cap prevents oversized requests.', min: 1, max: 40, step: 1, suffix: 'turns' },
	];

	const retrievalDials: MemoryDial[] = [
		{ key: 'backendMemoryTokenBudget', label: 'Memory Packet', description: 'Target size for the source-linked memory the server retrieves for each turn.', min: 160, max: 2400, step: 20, suffix: 'tokens' },
	];
</script>

{#if open}
<div class="settings-overlay" transition:fade={{ duration: 150 }}>
	<button class="settings-backdrop" onclick={requestClose} aria-label="Close settings" tabindex="-1"></button>

	<!-- Modal: wider, taller -->
	<div class="settings-modal-shell" class:settings-wide={activeTab === 'prompts'} role="dialog" aria-modal="true" aria-label="Settings" tabindex="-1" use:focusDialog>

		<!-- Sidebar -->
		<aside class="settings-sidebar">
			<div class="settings-brand">
				<span class="settings-eyebrow">Your workspace</span>
				<h2>Settings</h2>
			</div>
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
						<tab.icon class="h-4 w-4 shrink-0" />
						<span class="settings-nav-label">{tab.label}</span>
						<span class="settings-nav-short">{tab.shortLabel}</span>
					</button>
				{/each}
			</nav>
			<div class="settings-sidebar-note"><span></span> Make it your own.</div>
		</aside>

		<!-- Content area -->
		<div class="settings-main">
			<!-- Header -->
			<header class="settings-header">
				<div>
					<span class="settings-eyebrow">Settings / {tabs.find(t => t.id === activeTab)?.group}</span>
					<h3 id="settings-section-title">{tabs.find(t => t.id === activeTab)?.label ?? 'Settings'}</h3>
					<p>{tabs.find(t => t.id === activeTab)?.description}</p>
				</div>
				<button class="settings-close" data-settings-close onclick={requestClose} aria-label="Close settings">
					<X class="h-5 w-5" />
				</button>
			</header>

			<!-- Scrollable content -->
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
				<div class="space-y-4">
					{#if story.currentStory?.serverStoryId}
						<MemoryProcessingStatus storyId={story.currentStory.serverStoryId} />
					{/if}
					<section class="rounded-xl border border-[var(--border-primary)] bg-[var(--bg-tertiary)] p-4">
						<div class="mb-4 flex items-start justify-between gap-3">
							<div>
								<h4 class="font-display text-xs uppercase tracking-wider text-[var(--text-accent)]">Live Context</h4>
								<p class="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">Separate allowances for scene memory and recent dialogue. The server checks the whole request and reserves room for the reply.</p>
							</div>
							<span class="rounded-full border border-[var(--border-primary)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
								{settings.contextBudget === 0 ? 'Auto' : `${settings.contextBudget.toLocaleString()} tokens`}
							</span>
						</div>

						<div class="space-y-5">
							<div class="space-y-2">
								<div class="flex items-center justify-between gap-3">
									<span class="text-xs font-medium text-[var(--text-primary)]">Scene and Memory Budget</span>
									<span class="font-mono text-[11px] text-[var(--text-muted)]">{pendingBudget !== null ? `→ ${formatTokenBudgetCompact(pendingBudget)}` : settings.contextBudget === 0 ? 'Auto' : settings.contextBudget.toLocaleString()}</span>
								</div>
								<div class="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-3">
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
										class="w-full accent-[var(--color-gold-400)]"
									/>
									<input
										type="number"
										value={settings.contextBudget}
										aria-label="Scene and memory budget in tokens"
										min="0"
										max="200000"
										step="1000"
										onchange={(e) => saveContextBudgetValue(Number((e.target as HTMLInputElement).value))}
										class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2 py-1.5 text-right font-mono text-xs text-[var(--text-primary)] focus:border-[var(--color-gold-600)] focus:outline-none"
									/>
								</div>
								<div class="grid grid-cols-4 text-[9px] text-[var(--text-muted)]">
									<span>{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[0])}</span>
									<span class="text-center">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[5])}</span>
									<span class="text-center">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[8])}</span>
									<span class="text-right">{formatTokenBudgetCompact(CONTEXT_BUDGET_STEPS[CONTEXT_BUDGET_STEPS.length - 1])}</span>
								</div>
								<p class="text-[10px] leading-relaxed text-[var(--text-muted)]">All arc memories are always included, separately from this scene budget. 0 uses the available model capacity. Recent dialogue has its own allowance below; the whole request must fit the model's context window.</p>
								{#if budgetError}<p role="alert" class="text-[11px] leading-relaxed text-[var(--color-rose-300,#fda4af)]">{budgetError}</p>{/if}
							</div>

							{#each liveContextDials as dial (dial.key)}
								<div class="space-y-2">
									<div class="flex items-center justify-between gap-3">
										<span class="text-xs font-medium text-[var(--text-primary)]">{dial.label}<span class="font-normal text-[var(--text-muted)]"> · this device</span></span>
										<span class="font-mono text-[11px] text-[var(--text-muted)]">{formatDialValue(dial)}</span>
									</div>
									<div class="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-3">
										<input
											type="range"
											aria-label={`${dial.label} slider`} value={String(settingValue(dial.key))}
											use:syncRangeValue={settingValue(dial.key)}
											min={dial.min}
											max={dial.max}
											step={dial.step}
											oninput={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
											class="w-full accent-[var(--color-gold-400)]"
										/>
										<input
											type="number"
											aria-label={dial.label} bind:value={settings.uiSettings[dial.key]}
											min={dial.min}
											max={dial.max}
											step={dial.step}
											onchange={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
											class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2 py-1.5 text-right font-mono text-xs text-[var(--text-primary)] focus:border-[var(--color-gold-600)] focus:outline-none"
										/>
									</div>
									<p class="text-[10px] leading-relaxed text-[var(--text-muted)]">{dial.description} Sent with turns you submit from this device.</p>
								</div>
							{/each}
						</div>
					</section>

					<!-- The last recorded request; its card styling matches these sections. -->
					{#if story.currentStory}
						<ContextWindow />
					{/if}

					<section class="rounded-xl border border-[var(--border-primary)] bg-[var(--bg-tertiary)] p-4">
						<div class="mb-4 flex items-start justify-between gap-3">
							<div>
								<h4 class="font-display text-xs uppercase tracking-wider text-[var(--text-accent)]">Retrieval</h4>
								<p class="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">How much searchable memory is pulled for the current action.</p>
							</div>
						</div>

						<div class="space-y-5">
							{#each retrievalDials as dial (dial.key)}
								<div class="space-y-2">
									<div class="flex items-center justify-between gap-3">
										<span class="text-xs font-medium text-[var(--text-primary)]">{dial.label}<span class="font-normal text-[var(--text-muted)]"> · this device</span></span>
										<span class="font-mono text-[11px] text-[var(--text-muted)]">{formatDialValue(dial)}</span>
									</div>
									<div class="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-3">
										{#if dial.key === 'backendMemoryTokenBudget'}
											<input
												type="range"
												aria-label={`${dial.label} slider`} value={String(backendMemorySliderPosition())}
												use:syncRangeValue={backendMemorySliderPosition()}
												min="0"
												max="100"
												step="1"
												oninput={(e) => saveUiNumber(dial.key, backendMemoryTokensFromSlider(Number((e.target as HTMLInputElement).value)), dial.min, dial.max)}
												class="w-full accent-[var(--color-gold-400)]"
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
												class="w-full accent-[var(--color-gold-400)]"
											/>
										{/if}
										<input
											type="number"
											aria-label={dial.label} value={settingValue(dial.key)}
											min={dial.min}
											max={dial.max}
											step={dial.step}
											onchange={(e) => saveUiNumber(dial.key, Number((e.target as HTMLInputElement).value), dial.min, dial.max)}
											class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2 py-1.5 text-right font-mono text-xs text-[var(--text-primary)] focus:border-[var(--color-gold-600)] focus:outline-none"
										/>
									</div>
									<p class="text-[10px] leading-relaxed text-[var(--text-muted)]">{dial.description} Sent with turns you submit from this device.</p>
								</div>
							{/each}
						</div>
					</section>

					<section class="rounded-xl border border-[var(--border-primary)] bg-[var(--bg-tertiary)] p-4">
						<div>
							<h4 class="font-display text-xs uppercase tracking-wider text-[var(--text-accent)]">Summary Jobs</h4>
							<p class="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">The server summarizes each 20 completed story turns into a chapter, keeping your action and its narration together, and each 10 consecutive chapters into an arc. Summarization starts as soon as the window is complete; the World drawer can write a waiting arc immediately.</p>
						</div>
					</section>
				</div>

				<!-- ═══ TAB: IMAGE GENERATION ═══ -->
				{:else if activeTab === 'images'}
				<div class="space-y-5">
					<!-- Read-only: the image job's model comes from the server and is changed in Models. -->
					<div class="rounded-xl border border-[var(--border-primary)] bg-[var(--bg-tertiary)] p-4 text-sm text-[var(--text-secondary)]">
						<div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
							<span class="min-w-0 break-words">Image model:
								{#if imageModel?.model}
									<span class="text-[var(--text-primary)]">{providerName(imageModel.providerType ?? '')} · <span class="font-mono text-xs">{imageModel.model}</span></span>
								{:else if imageModel}
									<span class="text-[var(--text-primary)]">none chosen</span>
								{:else if imageModelError}
									<span class="text-[var(--text-muted)]">could not load</span>
								{:else}
									<span class="text-[var(--text-muted)]">loading…</span>
								{/if}
							</span>
							{#if imageModel}<span class="ui-pill {IMAGE_STATUS[imageModel.status].pill}">{IMAGE_STATUS[imageModel.status].word}</span>{/if}
							<button type="button" class="ui-link text-xs" onclick={() => selectTab('models', 'image')}>Change in Models</button>
						</div>
						{#if imageModel?.status === 'needs_configuration' && imageModel.reason}<p class="mt-2 text-xs text-[var(--color-amber-300,#fcd34d)]">{imageModel.reason}</p>{/if}
						{#if imageModelError}<p role="alert" class="mt-2 text-xs text-[var(--text-muted)]">{imageModelError}</p>{/if}
						<p class="mt-2 text-xs text-[var(--text-muted)]">Scene images and character portraits use this job. Character appearance and scene details come from the saved game.</p>
						<p class="mt-1 text-xs text-[var(--text-muted)]">Project art direction: <button type="button" class="ui-link" onclick={() => selectTab('agents')}>Agent Tools → Project image style</button></p>
					</div>
					<!-- Image Generation Mode -->
					<div class="space-y-2 border-t border-[var(--border-primary)] pt-4">
						<span class="font-display text-sm tracking-wide text-[var(--text-primary)]">Generation Mode <span class="text-xs tracking-normal text-[var(--text-muted)]">(this device)</span></span>
						<p class="text-xs text-[var(--text-muted)] leading-relaxed">
							Illustrate each new passage automatically after the turn completes. Images the Game Master requests itself follow Settings → Agent Tools.
						</p>
						<div class="grid grid-cols-2 gap-2">
							{#each [
								{ value: 'none', label: 'Off', desc: 'Only on request' },
								{ value: 'inline', label: 'After each turn', desc: 'Automatic scene image' },
							] as mode}
								<!-- A saved 'agentic' value behaves like 'inline'. -->
								<button class="rounded-lg border border-[var(--border-primary)] px-3 py-3 text-left transition-colors
									{(settings.uiSettings.imageGenerationMode === 'agentic' ? 'inline' : settings.uiSettings.imageGenerationMode) === mode.value
										? 'border-[var(--color-gold-600)] text-[var(--text-accent)] bg-[rgba(212,168,83,0.08)]'
										: 'text-[var(--text-muted)] hover:border-[var(--color-gold-600)] hover:text-[var(--text-primary)]'}"
									onclick={() => { settings.uiSettings.imageGenerationMode = mode.value as any; settings.saveUISettings(); }}>
									<div class="font-display text-sm tracking-wide">{mode.label}</div>
									<div class="mt-0.5 text-[10px] opacity-70">{mode.desc}</div>
								</button>
							{/each}
						</div>
					</div>

				</div>

				<!-- ═══ TAB: INTERFACE ═══ -->
				{:else if activeTab === 'interface'}
				<div class="space-y-5">
					<div class="space-y-2">
						<span class="font-display text-sm tracking-wide text-[var(--text-primary)]">Font Size</span>
						<div class="grid grid-cols-3 gap-2">
							{#each ['small', 'medium', 'large'] as size}
								<button class="rounded-lg border border-[var(--border-primary)] px-4 py-3 font-display text-sm capitalize tracking-wide transition-colors
									{settings.uiSettings.fontSize === size
										? 'border-[var(--color-gold-600)] text-[var(--text-accent)] bg-[rgba(212,168,83,0.08)]'
										: 'text-[var(--text-muted)] hover:border-[var(--color-gold-600)] hover:text-[var(--text-primary)]'}"
									onclick={() => settings.setFontSize(size as any)}>
									{size}
								</button>
							{/each}
						</div>
					</div>
					<div class="space-y-3">
						<label class="flex items-center justify-between">
							<span class="text-sm text-[var(--text-primary)]">Auto-scroll to new content</span>
							<input type="checkbox" class="h-4 w-4 accent-[var(--color-gold-400)]"
								checked={settings.uiSettings.autoScroll}
								onchange={(e) => { settings.uiSettings.autoScroll = (e.target as HTMLInputElement).checked; settings.saveUISettings(); }} />
						</label>
						<label class="flex items-center justify-between">
							<span class="grid gap-0.5">
								<span class="text-sm text-[var(--text-primary)]">Hide suggestions on this device</span>
								<span class="text-[11px] leading-relaxed text-[var(--text-muted)]">Player suggestions must also be on in Models → Advanced → Tasks.</span>
							</span>
							<input type="checkbox" class="h-4 w-4 accent-[var(--color-gold-400)]"
								checked={settings.uiSettings.disableSuggestions}
								onchange={(e) => { settings.uiSettings.disableSuggestions = (e.target as HTMLInputElement).checked; settings.saveUISettings(); }} />
						</label>
					</div>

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
		z-index: 50;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 28px;
	}
	.settings-backdrop { position: absolute; inset: 0; background: rgb(6 9 7 / 76%); backdrop-filter: blur(10px); }
	.settings-modal-shell {
		position: relative;
		display: grid;
		grid-template-columns: 232px minmax(0, 1fr);
		width: 100%;
		max-width: 1120px;
		height: min(90dvh, 880px);
		max-height: calc(100dvh - 56px);
		min-height: 0;
		overflow: hidden;
		border: 1px solid var(--border-primary);
		border-radius: 20px;
		background: var(--bg-secondary);
		box-shadow: 0 32px 100px rgb(0 0 0 / 45%);
	}
	.settings-modal-shell.settings-wide { max-width: 1440px; }
	.settings-sidebar { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow-y: auto; background: var(--bg-primary); border-right: 1px solid var(--border-primary); }
	.settings-brand { padding: 34px 26px 26px; }
	.settings-eyebrow { display: block; color: var(--text-muted); font: 10px/1.5 var(--font-ui); font-weight: 600; text-transform: uppercase; letter-spacing: .17em; }
	.settings-brand h2 { margin-top: 7px; font: 30px/1.2 var(--font-display); color: var(--text-primary); }
	.settings-navigation { display: flex; flex-direction: column; gap: 5px; padding: 0 13px; }
	.settings-nav-group { padding: 18px 12px 6px; color: var(--text-muted); font-size: 10px; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; }
	.settings-nav-group:first-child { padding-top: 0; }
	.settings-nav-item { display: flex; align-items: center; gap: 11px; min-height: 46px; padding: 12px; border: 1px solid transparent; border-radius: 9px; color: var(--text-muted); text-align: left; font-size: 12px; transition: color 150ms, background 150ms, border-color 150ms; }
	.settings-nav-item:hover { background: var(--bg-tertiary); color: var(--text-primary); }
	.settings-nav-item.active { border-color: color-mix(in srgb, var(--text-accent) 20%, transparent); color: var(--text-accent); background: color-mix(in srgb, var(--text-accent) 9%, transparent); }
	.settings-nav-short { display: none; }
	.settings-sidebar-note { display: flex; align-items: center; gap: 8px; margin-top: auto; padding: 28px 26px; font-size: 11px; color: var(--text-muted); }
	.settings-sidebar-note span { height: 5px; width: 5px; border-radius: 50%; background: #96ab91; }
	.settings-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
	.settings-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; padding: 30px 36px 25px; border-bottom: 1px solid var(--border-primary); }
	.settings-header h3 { margin-top: 9px; font: 30px/1.15 var(--font-display); color: var(--text-primary); letter-spacing: -.025em; }
	.settings-header p { max-width: 550px; margin-top: 10px; color: var(--text-muted); font-size: 12px; line-height: 1.7; }
	.settings-close { display: flex; align-items: center; justify-content: center; flex-shrink: 0; width: 38px; height: 38px; border: 1px solid var(--border-primary); border-radius: 10px; color: var(--text-muted); }
	.settings-close:hover { background: var(--bg-tertiary); color: var(--text-primary); }
	.settings-close:focus-visible, .settings-nav-item:focus-visible { outline: 2px solid var(--text-accent); outline-offset: 2px; }
	.settings-body { min-height: 0; min-width: 0; flex: 1; overflow: auto; overscroll-behavior: contain; padding: 30px 36px 42px; scrollbar-gutter: stable; }
	.settings-body > :global(div) { max-width: 900px; margin-inline: auto; }
	.settings-wide .settings-body > :global(div) { max-width: none; }
	.settings-body :global(input:not([type='checkbox']):not([type='range'])),
	.settings-body :global(select),
	.settings-body :global(textarea) { min-width: 0; min-height: 42px; border-radius: 8px; font-size: 12px; line-height: 1.65; transition: border-color 150ms, box-shadow 150ms; }
	.settings-body :global(textarea) { resize: vertical; }
	.settings-body :global(input:focus-visible),
	.settings-body :global(select:focus-visible),
	.settings-body :global(textarea:focus-visible) { outline: 2px solid color-mix(in srgb, var(--text-accent) 45%, transparent); outline-offset: 2px; }
	.settings-body :global(button.font-display), .settings-body :global(label.font-display) { font-family: var(--font-ui); letter-spacing: .01em; }
	.settings-body :global(label) { line-height: 1.65; }
	.settings-body :global(section) { padding: 24px; border-radius: 12px; }
	.settings-body :global(section h4) { font: 21px/1.3 var(--font-display); text-transform: none; letter-spacing: 0; color: var(--text-primary); }
	.settings-body :global(section p) { font-size: 11px; line-height: 1.7; }
	.settings-body :global(input[type='range']) { min-height: 24px; }
	.settings-body :global(label:has(> input[type='checkbox'])) { gap: 16px; padding: 16px 0; border-bottom: 1px solid var(--border-primary); }
	@media (max-width: 900px) {
		.settings-overlay { padding: 18px; }
		.settings-modal-shell { grid-template-columns: 195px minmax(0, 1fr); max-height: calc(100dvh - 36px); }
		.settings-header, .settings-body { padding: 24px; }
		.settings-brand { padding-inline: 23px; }
		.settings-nav-item { font-size: 11px; gap: 8px; }
	}
	@media (max-width: 700px) {
		.settings-overlay { padding: 0; }
		.settings-modal-shell { display: flex; flex-direction: column; height: 100dvh; max-height: 100dvh; border: 0; border-radius: 0; }
		.settings-sidebar { flex-shrink: 0; border-right: 0; border-bottom: 1px solid var(--border-primary); }
		.settings-brand, .settings-sidebar-note, .settings-nav-label, .settings-nav-group { display: none; }
		/* All seven sections stay visible as a 4 + 3 grid; no hidden horizontal scroll. */
		.settings-navigation { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; overflow: visible; padding: 10px 16px; }
		.settings-nav-item { flex-direction: column; justify-content: center; gap: 3px; min-width: 0; min-height: 52px; padding: 8px 4px; font-size: 10.5px; text-align: center; }
		.settings-nav-short { display: inline; }
		.settings-main { flex: 1; }
		.settings-header { padding: 23px 20px 20px; }
		.settings-header h3 { font-size: 26px; }
		.settings-header p { font-size: 11px; margin-top: 8px; }
		.settings-header .settings-eyebrow { font-size: 9px; }
		.settings-body { padding: 22px 18px 32px; }
		.settings-body :global(section) { padding: 18px; }
		.settings-body :global(input:not([type='checkbox']):not([type='range'])),
		.settings-body :global(select), .settings-body :global(textarea) { font-size: 16px; }
		.settings-close { width: 42px; height: 42px; }
	}
</style>
