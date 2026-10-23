<script lang="ts">
	import { ChevronLeft, ChevronRight, Circle, CircleCheck, CircleDot, Feather, Play, Plus, Sparkles, Sword, Upload, X } from 'lucide-svelte';
	import { fly } from 'svelte/transition';
	import { onMount, tick, untrack } from 'svelte';
	import { uuid } from '$lib/utils/uuid';
	import { getSetting, setSetting, createStory } from '$lib/services/database';
	import { convertToEntries, type ImportedEntry } from '$lib/services/lorebookImporter';
	import { saveCanonicalCharacter, saveCanonicalLorebookEntry } from '$lib/services/canonicalWrites';
	import { createBackendStoryShell, listBackendShelves } from '$lib/services/serverStories';
	import { ai } from '$lib/services/ai';
	import { app } from '$lib/stores/app.svelte';
	import { MODEL_ROLES, type ModelEnvironmentDefaultRole } from '$lib/contracts/modelTasks';
	import type { ShelfSummary } from '$lib/contracts/shelves';
	import { providerName } from '$lib/services/ai/sdk/providers/connections';
	import { connectionKey, connectionOf, deriveConnections, modelReadiness, recommendedModels, rolePrimaryTask, type ModelConnection } from '$lib/services/modelRolePlanner';
	import { getModelSettings, probeConnection, saveIntent, type ModelSettingsView } from '$lib/services/modelSettingsClient';
	import ConnectionForm from '$lib/components/settings/models/ConnectionForm.svelte';
	import ModelPicker, { connectionSummary, modelListCache, rememberProbe } from '$lib/components/settings/models/ModelPicker.svelte';
	import { shouldRequireProviderSetup } from './onboardingFlow';
	import { DEFAULT_ONBOARDING_GENRE_PROMPT_PACK_ID, buildGenrePromptPack, getOnboardingGenreOption, getOnboardingGenreOptions } from './storyPromptPacks';
	import LorebookImport from '$lib/components/lorebook/LorebookImport.svelte';
	import ImportDialog from '$lib/components/library/ImportDialog.svelte';
	import type { ImportKind } from '$lib/components/library/importFlow';
	import { Brand, Button, Field, IconButton, NavItem, Notice, media, type IconComponent } from '$lib/components/ui';
	import type { Story, Character, Entry, StoryMode } from '$lib/types';

	interface Props {
		shelfId?: string | null;
		onComplete: (storyId: string) => void;
		onSkip?: () => void;
	}

	let { shelfId = null, onComplete, onSkip }: Props = $props();

	/** The jobs a new server needs before turns can run; "Use these models" fills them. */
	const CORE_ROLES: readonly ModelEnvironmentDefaultRole[] = ['gameMaster', 'classifier', 'summaries'];
	/** The connection form's Popular group; "More providers…" opens the rest. */
	const ONBOARDING_PROVIDERS = ['openrouter', 'nanogpt', 'anthropic', 'openai'];

	// ── Wizard State ──
	let currentStep = $state(0);
	let direction = $state(1);
	let importOpen = $state(false);

	// Step 0: Connect. Keys and models live on the server (settings.models.*); nothing is stored in this browser.
	let modelView = $state<ModelSettingsView | null>(null);
	let checkingServer = $state(true);
	let serverError = $state('');
	let connection = $state<ModelConnection | null>(null);
	let suggestedModels = $state<Record<ModelEnvironmentDefaultRole, string | null>>({ gameMaster: null, classifier: null, summaries: null });
	let listedModels = $state<string[] | null>(null);
	let pickingFor = $state<ModelEnvironmentDefaultRole | null>(null);
	let applyingModels = $state(false);
	let applyMessage = $state('');
	let applyError = $state('');
	let listRequest = 0;
	/** Onboarding finished before: Connect is optional, so returning to it never blocks Continue. */
	let onboardedBefore = $state(false);

	/** Every required model task resolves, so turns can run. */
	const serverReady = $derived(modelView ? modelReadiness(modelView).ready : false);
	const failingTasks = $derived(modelView && !serverReady ? modelReadiness(modelView).failing : []);
	const serverModelLine = $derived.by(() => {
		const provenance = modelView ? rolePrimaryTask(modelView, 'gameMaster')?.provenance : null;
		return provenance?.model ? `${providerName(provenance.providerType ?? '')} · ${provenance.model}` : '';
	});
	/** Connections the server can already use (a key there, or none needed), offered before typing a key. */
	const serverConnections = $derived(modelView ? deriveConnections(modelView).filter(item => item.keyState !== 'missing') : []);
	const missingSuggestions = $derived(listedModels?.length
		? CORE_ROLES.filter(role => suggestedModels[role] && !listedModels!.includes(suggestedModels[role]!)) : []);

	async function loadServerModels(): Promise<void> {
		checkingServer = true;
		serverError = '';
		try {
			modelView = await getModelSettings();
		} catch (error) {
			serverError = error instanceof Error ? error.message : String(error);
		} finally {
			checkingServer = false;
		}
	}

	// On mount: skip Step 0 when the server can already run turns (or onboarding finished before).
	onMount(async () => {
		void loadShelves();
		const serverCheck = loadServerModels();
		const onboardingComplete = (await getSetting('onboardingComplete')) === 'true';
		onboardedBefore = onboardingComplete;
		// A finished onboarding never needs setup, so it does not wait for the server check.
		if (!shouldRequireProviderSetup({ onboardingComplete, serverReady: false })) currentStep = 1;
		await serverCheck;
		if (currentStep === 0 && !shouldRequireProviderSetup({ onboardingComplete, serverReady })) currentStep = 1;
	});

	/** Preview the catalog's suggestions for a connection; nothing is saved until "Use these models". */
	function useConnection(next: ModelConnection) {
		connection = next;
		suggestedModels = recommendedModels(next.providerType);
		pickingFor = null;
		applyMessage = '';
		applyError = '';
		void loadListedModels(next);
	}

	function onConnectionSaved(saved: ModelConnection, next: ModelSettingsView | null) {
		if (next) modelView = next;
		useConnection(saved);
	}

	/** The server's model list for this connection, only to flag a suggestion the provider does not list. */
	async function loadListedModels(target: ModelConnection) {
		const request = ++listRequest;
		const key = connectionKey(target);
		listedModels = modelListCache.get(key)?.models ?? null;
		if (listedModels) return;
		try {
			const result = await probeConnection({ providerType: target.providerType, baseUrl: target.baseUrl, apiKeyRef: target.apiKeyRef });
			rememberProbe(key, result);
			if (request === listRequest && result.ok) listedModels = result.models;
		} catch {
			// The note is optional; the picker shows the server's error when opened.
		}
	}

	/** One revision-checked save of the previewed models for the jobs that are not ready yet. */
	async function applySuggestedModels() {
		const view = modelView;
		const target = connection;
		if (!view || !target || applyingModels) return;
		const models = Object.fromEntries(CORE_ROLES.flatMap(role => suggestedModels[role] ? [[role, suggestedModels[role]!]] : []));
		applyingModels = true;
		applyMessage = '';
		applyError = '';
		try {
			const outcome = await saveIntent(() => modelView ?? view, (next) => { modelView = next; },
				{ kind: 'recommendedRoles', connection: target, models }, `GameMaster, Classifier and Summaries now run on ${providerName(target.providerType)}.`);
			if (outcome.status === 'conflict') applyError = 'Settings changed on another device or tab. The values shown are current; press Use these models again.';
			else if (outcome.status === 'unchanged') applyMessage = 'Those jobs already have models; nothing changed.';
			else applyMessage = serverReady ? 'Saved. The server is ready to play.' : 'Saved, but the server is not ready yet:';
		} catch (error) {
			applyError = error instanceof Error ? error.message : String(error);
		} finally {
			applyingModels = false;
		}
	}

	// Step 1: Story Mode
	let storyMode = $state<StoryMode>('adventure');
	const MODES: Array<{ id: StoryMode; title: string; description: string; icon: IconComponent }> = [
		{ id: 'adventure', title: 'Adventure', description: 'You are the protagonist. Make choices, explore and shape the story through your actions.', icon: Sword },
		{ id: 'creative-writing', title: 'Creative writing', description: 'You are the author. Direct the narrative and write the prose together with the AI.', icon: Feather },
	];

	// Step 2: Story (title, shelf, prompt pack, world)
	let storyTitle = $state('');
	let genre = $state(DEFAULT_ONBOARDING_GENRE_PROMPT_PACK_ID);
	let worldDescription = $state('');
	let storyAssistNotes = $state('');
	let assistingStorySetup = $state(false);
	let storyAssistError = $state<string | null>(null);
	let storyAssistRationale = $state<string | null>(null);
	/** The shelf the new story goes on; starts on the shelf New story was chosen from. */
	let storyShelfId = $state(untrack(() => shelfId ?? ''));
	let shelves = $state<ShelfSummary[]>([]);

	// Step 3: Character
	let protagonistName = $state('');
	let protagonistDescription = $state('');

	// Step 4: Lorebook entries
	let lorebookEntries = $state<Array<{ name: string; content: string; keywords: string }>>([]);
	let importedFileEntries = $state<ImportedEntry[]>([]);

	let createdStoryId = $state<string | null>(null);
	let saving = $state(false);
	let saveError = $state<string | null>(null);

	async function loadShelves() {
		try {
			shelves = await listBackendShelves();
		} catch (error) {
			// Without the list the story still goes to the shelf New story was chosen from.
			console.warn('[Onboarding] Shelves unavailable:', error);
		}
	}

	/** A finished import from 'Import instead' opens the imported story, as the old in-wizard import did. */
	async function handleImported(result: { storyId?: string; kind: ImportKind }) {
		if (!result.storyId) return;
		await setSetting('onboardingComplete', 'true');
		await setSetting('lastStoryId', result.storyId);
		onComplete(result.storyId);
	}

	const genres = getOnboardingGenreOptions();

	function selectedGenreLabel(): string {
		return getOnboardingGenreOption(genre).label;
	}

	function selectedGenrePromptPack(): string {
		return buildGenrePromptPack(genre);
	}

	const steps = [
		{ title: 'Connect', heading: 'Connect a model provider', subtitle: 'Turns run on the server, so it needs a provider key. The key is stored on the server, never in this browser.' },
		{ title: 'Mode', heading: 'Choose how to play', subtitle: 'Play the protagonist, or write the story as its author.' },
		{ title: 'Story', heading: 'Name your story', subtitle: 'Only the title is required. The rest can grow as you play.' },
		{ title: 'Character', heading: 'Your character', subtitle: 'The character you play in this world. Optional; the story can introduce someone instead.' },
		{ title: 'Lore', heading: 'Starting lore', subtitle: 'Optional. Import a lorebook or add entries the story should remember.' },
	];
	/** Creative writing follows a main character rather than playing one. */
	const authorCharacter = $derived(currentStep === 3 && storyMode !== 'adventure');
	const stepHeading = $derived(authorCharacter ? 'Main character' : steps[currentStep].heading);
	const stepSubtitle = $derived(authorCharacter ? 'The character your story follows. Optional; the story can introduce someone instead.' : steps[currentStep].subtitle);
	const exitLabel = $derived(app.onboardingComplete ? 'Cancel' : 'Skip setup');
	const shelfMissing = $derived(!shelves.some(shelf => shelf.id === storyShelfId));

	function next() {
		if (currentStep < steps.length - 1) {
			direction = 1;
			currentStep++;
		}
	}

	function prev() {
		if (currentStep > 0) {
			direction = -1;
			currentStep--;
		}
	}

	/** The step list only goes back. */
	function goTo(step: number) {
		if (step >= currentStep) return;
		direction = -1;
		currentStep = step;
	}

	/** Arrow keys move the selection inside the mode radio group. */
	function onModeKeydown(event: KeyboardEvent) {
		if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(event.key)) return;
		event.preventDefault();
		const offset = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
		const index = MODES.findIndex(mode => mode.id === storyMode);
		storyMode = MODES[(index + offset + MODES.length) % MODES.length].id;
		const group = (event.currentTarget as HTMLElement).parentElement;
		void tick().then(() => group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
	}

	function addLorebookEntry() {
		lorebookEntries = [...lorebookEntries, { name: '', content: '', keywords: '' }];
	}

	function removeLorebookEntry(index: number) {
		lorebookEntries = lorebookEntries.filter((_, i) => i !== index);
	}

	async function assistStorySetup() {
		if (assistingStorySetup) return;
		assistingStorySetup = true;
		storyAssistError = null;
		storyAssistRationale = null;
		try {
			const promptPack = selectedGenrePromptPack();
			const result = await ai.storySetupAssist.assist({
				mode: storyMode,
				genre: selectedGenreLabel(),
				title: storyTitle,
				worldDescription,
				protagonistName,
				protagonistDescription,
				notes: storyAssistNotes,
				promptPack,
			});
			storyTitle = result.title || storyTitle;
			worldDescription = result.worldDescription || worldDescription;
			protagonistName = result.protagonistName || protagonistName;
			protagonistDescription = result.protagonistDescription || protagonistDescription;
			if (result.lorebookEntries.length > 0) {
				lorebookEntries = [...lorebookEntries, ...result.lorebookEntries];
			}
			storyAssistRationale = result.rationale || 'Drafted a stronger starting point for this story.';
		} catch (err) {
			console.error('Story setup assist failed:', err);
			// Server refusals ("Story setup assist is off in Settings → Models.") are shown verbatim.
			storyAssistError = err instanceof Error && err.message.trim() ? err.message : 'Story setup assist failed. Check Settings → Models, then try again.';
		} finally {
			assistingStorySetup = false;
		}
	}

	/** Save story + starting lore, preferring the backend daemon as canon. */
	async function saveStoryToDb(): Promise<string> {
		const storyId = uuid();
		const now = Date.now();
		const selectedGenre = selectedGenreLabel();
		const gmPromptPack = selectedGenrePromptPack();
		const storySettings: Story['settings'] = {
			pov: storyMode === 'adventure' ? 'first' : 'third',
			tense: 'present',
			tone: selectedGenre,
			temperature: 1.0,
			maxTokens: 8192,
		};
		// The shelf chosen on the Story step; New story's shelf when the list could not load.
		const targetShelfId = storyShelfId || shelfId || null;
		let serverStoryId: string | null = null;
		let resultShelfId: string | null = targetShelfId;
		let serverVersion: number | null = null;
		let syncStatus: Story['syncStatus'] = 'offline';

		try {
			const result = await createBackendStoryShell({
				shelfId: targetShelfId,
				clientStoryId: storyId,
				title: storyTitle || 'Untitled Chronicle',
				description: worldDescription || null,
				genre: selectedGenre,
				mode: storyMode,
				settings: storySettings,
				headerPrompt: gmPromptPack,
				playerReputation: null,
			});
			serverStoryId = result.storyId;
			resultShelfId = result.shelfId ?? resultShelfId;
			serverVersion = result.serverVersion;
			syncStatus = 'synced';
		} catch (error) {
			console.warn('[Onboarding] Backend story creation unavailable; creating an offline local story:', error);
		}

		const story: Story = {
			id: storyId,
			shelfId: resultShelfId ?? 'shelf_default',
			title: storyTitle || 'Untitled Chronicle',
			description: worldDescription || null,
			genre: selectedGenre,
			templateId: null,
			mode: storyMode,
			createdAt: now,
			updatedAt: now,
			settings: storySettings,
			memoryConfig: {
				tokenThreshold: 16000,
				chapterBuffer: 10,
				autoSummarize: true,
				enableRetrieval: true,
				maxChaptersPerRetrieval: 5,
			},
			retryState: null,
			styleReviewState: null,
			timeTracker: null,
			currentBranchId: null,
			currentBgImage: null,
			headerPrompt: gmPromptPack,
			playerReputation: null,
			serverStoryId,
			serverVersion,
			syncStatus,
			lastWorldSimDay: null,
			compactedLore: null,
			compactedLoreHistory: null,
			meters: null,
		};
		await createStory(story);

		// Create protagonist
		if (protagonistName) {
			const protagonistId = uuid();
			const char: Character = {
				id: protagonistId,
				storyId,
				branchId: null,
				name: protagonistName,
				description: protagonistDescription || null,
				traits: [],
				relationship: 'self',
				status: 'active',
				metadata: null,
				visualDescriptors: {},
				portrait: null,
			};
			await saveCanonicalCharacter(char, 'create');
		}

		// Create lorebook entries
		for (const entry of lorebookEntries) {
			if (!entry.name.trim()) continue;
			const lorebookEntry: Entry = {
				id: uuid(),
				storyId,
				branchId: null,
				name: entry.name,
				type: 'concept',
				description: entry.content,
				hiddenInfo: null,
				aliases: [],
				state: {
					type: 'concept',
					revealed: false,
					comprehensionLevel: 'unknown',
					relatedEntries: [],
				},
				adventureState: null,
				creativeState: null,
				injection: {
					mode: 'keyword',
					keywords: entry.keywords.split(',').map(k => k.trim()).filter(Boolean),
					priority: 100,
				},
				firstMentioned: null,
				lastMentioned: null,
				mentionCount: 0,
				createdBy: 'user',
				createdAt: now,
				updatedAt: now,
				loreManagementBlacklisted: false,
			};
			await saveCanonicalLorebookEntry(lorebookEntry, 'create');
		}

		// Write buffered file-imported entries with the real storyId
		if (importedFileEntries.length > 0) {
			const converted = convertToEntries(importedFileEntries, 'import');
			for (const entry of converted) {
				const fullEntry: Entry = {
					...entry,
					id: uuid(),
					storyId,
					createdAt: now,
					updatedAt: now,
				} as Entry;
				await saveCanonicalLorebookEntry(fullEntry, 'create');
			}
		}

		return storyId;
	}

	/** Save story and finish onboarding */
	async function beginStory() {
		if (createdStoryId || saving) return;
		saving = true;
		saveError = null;
		try {
			const storyId = await saveStoryToDb();
			createdStoryId = storyId;
			await setSetting('onboardingComplete', 'true');
			await setSetting('lastStoryId', storyId);
			onComplete(storyId);
		} catch (err) {
			saveError = err instanceof Error ? err.message : 'Failed to save story';
			saving = false;
		}
	}

	let canProceed = $derived.by(() => {
		switch (currentStep) {
			case 0: return !shouldRequireProviderSetup({ onboardingComplete: onboardedBefore, serverReady });
			case 1: return true;
			case 2: return !!storyTitle.trim();
			case 3: return true; // protagonist is optional
			case 4: return true; // lorebook is optional
			default: return true;
		}
	});
</script>

<div class="app-shell wizard">
	<header class="wizard-header">
		<Brand compact />
		<div class="wizard-header-actions">
			<Button variant="ghost" icon={Upload} onclick={() => (importOpen = true)}>Import instead</Button>
			{#if onSkip}<Button variant="ghost" onclick={onSkip}>{exitLabel}</Button>{/if}
		</div>
	</header>

	<div class="wizard-body">
		{#if !media.phone}
			<nav class="wizard-steps" aria-label="Story setup steps">
				{#each steps as step, i (step.title)}
					<NavItem
						icon={i < currentStep ? CircleCheck : i === currentStep ? CircleDot : Circle}
						label={step.title}
						active={i === currentStep}
						disabled={i > currentStep}
						onclick={() => goTo(i)}
					/>
				{/each}
			</nav>
		{/if}

		<div class="wizard-main">
			{#if media.phone}
				<div class="wizard-progress">
					<p class="ui-meta"><span>Step {currentStep + 1} of {steps.length}</span><span>{steps[currentStep].title}</span></p>
					<div class="progress-track" aria-hidden="true"><div class="progress-fill" style:width="{((currentStep + 1) / steps.length) * 100}%"></div></div>
				</div>
			{/if}

			<div class="wizard-scroll">
				<div class="wizard-content">
					<header class="step-heading">
						<h1 class="step-title">{stepHeading}</h1>
						<p class="step-subtitle">{stepSubtitle}</p>
					</header>

					{#key currentStep}
						<div class="step-body" in:fly={{ x: direction * 24, duration: media.reducedMotion ? 0 : 180 }}>
							{#if currentStep === 0}
								<!-- Connect a provider on the server -->
								<div class="step-stack wizard-connect">
									{#if checkingServer && !modelView}
										<Notice tone="info">Checking the server…</Notice>
									{:else if serverReady}
										<Notice tone="success">Connected on the server{serverModelLine ? `: ${serverModelLine}` : ''}. Keys and models are managed in Settings → Models.</Notice>
									{:else if !modelView}
										<Notice tone="warning">
											The server's model settings could not load: {serverError}
											{#snippet actions()}<Button variant="secondary" size="sm" disabled={checkingServer} onclick={loadServerModels}>Try again</Button>{/snippet}
										</Notice>
									{:else}
										{#if serverConnections.length && !connection}
											<div class="field-group">
												<span class="ui-label">Already on the server</span>
												<div class="chip-row">
													{#each serverConnections as item (item.key)}
														<button type="button" class="chip" onclick={() => useConnection(connectionOf(item))}>
															{item.providerName}{item.host ? ` · ${item.host}` : ''}
														</button>
													{/each}
												</div>
											</div>
										{/if}

										<ConnectionForm view={modelView} mode="onboarding" providers={ONBOARDING_PROVIDERS} onSaved={onConnectionSaved} onDirtyChange={() => {}} />
										<p class="ui-hint">
											Need a key? Get one at <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer" class="ui-link">openrouter.ai/keys</a>
											or <a href="https://nano-gpt.com/api" target="_blank" rel="noreferrer" class="ui-link">nano-gpt.com/api</a>.
										</p>

										{#if connection}
											<section class="wizard-models inline-panel" aria-labelledby="wizard-models-title">
												<div class="field-group">
													<h2 id="wizard-models-title" class="ui-label font-sans">Use these models</h2>
													<p class="ui-hint">Suggested for {providerName(connection.providerType)}. Nothing changes until you choose Use these models; jobs that already work keep their model.</p>
												</div>
												{#each CORE_ROLES as role (role)}
													<div class="model-slot">
														<span class="model-role">{MODEL_ROLES[role].label}</span>
														<span class="model-id font-mono" title={suggestedModels[role] ?? ''}>{suggestedModels[role] ?? 'No suggestion: choose one'}</span>
														<button type="button" class="ui-link model-change" aria-expanded={pickingFor === role} onclick={() => pickingFor = pickingFor === role ? null : role}>Change</button>
													</div>
													{#if pickingFor === role}
														<ModelPicker view={modelView} mode="onboarding" {role} connections={[connectionSummary(modelView, connection)]} fixedConnection={connection}
															selectedModel={suggestedModels[role]} onPick={(_picked, model) => { suggestedModels = { ...suggestedModels, [role]: model }; }}
															onClose={() => pickingFor = null} />
													{/if}
												{/each}
												{#if missingSuggestions.length}
													<Notice tone="warning" variant="inline">{providerName(connection.providerType)} does not list {[...new Set(missingSuggestions.map(role => suggestedModels[role]))].join(', ')}. Choose another model with Change.</Notice>
												{/if}
												<div>
													<Button variant="primary" loading={applyingModels} disabled={applyingModels || !CORE_ROLES.some(role => suggestedModels[role])} onclick={applySuggestedModels}>Use these models</Button>
												</div>
												{#if applyMessage}<p class="ui-hint" role="status">{applyMessage}</p>{/if}
												{#if applyMessage && failingTasks.length}
													<ul class="failing-tasks">
														{#each failingTasks as task (task.definition.id)}<li>{task.definition.label}: {task.provenance.reason ?? 'needs setup'}</li>{/each}
													</ul>
												{/if}
												{#if applyError}<Notice tone="danger" variant="inline">{applyError}</Notice>{/if}
											</section>
										{/if}
									{/if}
								</div>
							{:else if currentStep === 1}
								<!-- Story mode -->
								<div class="mode-options" role="radiogroup" aria-label="Story mode">
									{#each MODES as mode (mode.id)}
										{@const ModeIcon = mode.icon}
										<button
											type="button"
											role="radio"
											aria-checked={storyMode === mode.id}
											tabindex={storyMode === mode.id ? 0 : -1}
											class="mode-card ui-card ui-card--interactive"
											class:ui-card--selected={storyMode === mode.id}
											onclick={() => (storyMode = mode.id)}
											onkeydown={onModeKeydown}
										>
											<span class="mode-icon" aria-hidden="true"><ModeIcon size={20} /></span>
											<span class="mode-text">
												<span class="mode-title">{mode.title}</span>
												<span class="mode-description">{mode.description}</span>
											</span>
										</button>
									{/each}
								</div>
							{:else if currentStep === 2}
								<!-- Story: title, shelf, prompt pack, world -->
								<div class="step-stack">
									<Field label="Title" required>
										{#snippet children({ id, describedBy })}<input {id} type="text" class="ui-input" aria-describedby={describedBy} bind:value={storyTitle} placeholder="The Fall of Aetheron" />{/snippet}
									</Field>

									{#if shelves.length}
										<Field label="Shelf" hint="Where the story appears in your library.">
											{#snippet children({ id, describedBy })}
												<select {id} class="ui-select" aria-describedby={describedBy} bind:value={storyShelfId}>
													{#if shelfMissing}<option value={storyShelfId}>{storyShelfId ? 'Current shelf' : 'Default shelf'}</option>{/if}
													{#each shelves as shelf (shelf.id)}<option value={shelf.id}>{shelf.name}</option>{/each}
												</select>
											{/snippet}
										</Field>
									{/if}

									<fieldset class="field-group">
										<legend class="ui-label">GM prompt pack</legend>
										<div class="chip-row">
											{#each genres as g (g.id)}
												<button type="button" class="chip" aria-pressed={genre === g.id} onclick={() => (genre = g.id)}>{g.label}</button>
											{/each}
										</div>
										<p class="ui-hint">{getOnboardingGenreOption(genre).summary} The pack shapes how the narrator writes.</p>
									</fieldset>

									<Field label="World description" hint="Optional.">
										{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} bind:value={worldDescription} rows="4" placeholder="A crumbling empire where ancient magic seeps through fractured ley lines…"></textarea>{/snippet}
									</Field>

									<section class="assist inline-panel" aria-labelledby="wizard-assist-title">
										<div class="assist-head">
											<Sparkles size={16} class="assist-icon" aria-hidden="true" />
											<div class="field-group">
												<h2 id="wizard-assist-title" class="assist-title font-sans">Writing assist</h2>
												<p class="ui-hint">The server drafts or expands this story seed with the selected GM prompt pack, using the Story setup assist model in Settings → Models.</p>
											</div>
										</div>
										<textarea class="ui-textarea" bind:value={storyAssistNotes} rows="3" aria-label="Story assist notes" placeholder="Optional notes: tone, conflict, themes, inspirations, must-have factions…"></textarea>
										<div>
											<Button variant="secondary" icon={Sparkles} loading={assistingStorySetup} onclick={assistStorySetup}>{assistingStorySetup ? 'Drafting…' : 'Draft with AI'}</Button>
										</div>
										{#if storyAssistRationale}<p class="ui-hint" role="status">{storyAssistRationale}</p>{/if}
										{#if storyAssistError}<Notice tone="danger" variant="inline">{storyAssistError}</Notice>{/if}
									</section>
								</div>
							{:else if currentStep === 3}
								<!-- Character -->
								<div class="step-stack">
									<Field label="Name">
										{#snippet children({ id, describedBy })}<input {id} type="text" class="ui-input" aria-describedby={describedBy} bind:value={protagonistName} placeholder="Kael Ashborne" />{/snippet}
									</Field>
									<Field label="Description" hint="Optional.">
										{#snippet children({ id, describedBy })}<textarea {id} class="ui-textarea" aria-describedby={describedBy} bind:value={protagonistDescription} rows="4" placeholder="A wandering scholar with silver-streaked hair and ink-stained fingers, carrying forbidden texts from the old empire…"></textarea>{/snippet}
									</Field>
								</div>
							{:else if currentStep === 4}
								<!-- Lore: buffered lorebook import (saved in beginStory with the real storyId) and manual entries -->
								<div class="step-stack">
									<LorebookImport storyId="buffer" onImported={(result) => {
										if (Array.isArray(result)) importedFileEntries = result;
									}} />

									{#each lorebookEntries as entry, i (i)}
										<div class="lore-entry inline-panel">
											<div class="lore-entry-head">
												<span class="ui-label">Entry {i + 1}</span>
												<IconButton label="Remove entry {i + 1}" icon={X} size="sm" onclick={() => removeLorebookEntry(i)} />
											</div>
											<input type="text" class="ui-input" bind:value={entry.name} aria-label="Entry {i + 1} name" placeholder="Entry name, such as The Ashen Court" />
											<textarea class="ui-textarea" bind:value={entry.content} aria-label="Entry {i + 1} description" rows="3" placeholder="Describe this part of the world…"></textarea>
											<input type="text" class="ui-input font-mono" bind:value={entry.keywords} aria-label="Entry {i + 1} keywords" placeholder="Keywords, comma separated: ashen, court, tribunal" />
										</div>
									{/each}

									<div><Button variant="secondary" icon={Plus} onclick={addLorebookEntry}>Add lore entry</Button></div>

									{#if saveError}<Notice tone="danger">{saveError}</Notice>{/if}
								</div>
							{/if}
						</div>
					{/key}
				</div>
			</div>

			<footer class="wizard-footer">
				<div class="wizard-footer-inner">
					{#if currentStep > 0}
						<Button variant="ghost" icon={ChevronLeft} onclick={prev}>Back</Button>
					{:else}
						<span></span>
					{/if}
					{#if currentStep === steps.length - 1}
						<Button variant="primary" icon={Play} loading={saving} disabled={saving} onclick={beginStory}>{saving ? 'Saving…' : 'Begin story'}</Button>
					{:else}
						<Button variant="primary" iconEnd={ChevronRight} disabled={!canProceed} onclick={next}>{currentStep === 3 && !protagonistName.trim() ? 'Continue without a character' : 'Continue'}</Button>
					{/if}
				</div>
			</footer>
		</div>
	</div>
</div>

<ImportDialog open={importOpen} onClose={() => (importOpen = false)} onImported={handleImported} />

<style>
	.wizard { z-index: var(--z-sticky); display: flex; flex-direction: column; min-height: 0; overflow: hidden; background: var(--bg-primary); color: var(--text-primary); }
	.wizard-header { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; gap: var(--space-3); height: var(--header-h); padding: 0 var(--gutter); }
	.wizard-header-actions { display: flex; align-items: center; gap: var(--space-1); }
	.wizard-body { display: flex; flex: 1 1 auto; min-height: 0; }
	.wizard-steps { display: flex; flex-shrink: 0; flex-direction: column; gap: 2px; width: 220px; padding: var(--space-6) var(--space-3); overflow-y: auto; }
	.wizard-main { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
	.wizard-scroll { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
	.wizard-content { display: grid; gap: var(--space-6); width: 100%; max-width: calc(600px + 2 * var(--gutter)); margin: 0 auto; padding: var(--space-6) var(--gutter) var(--space-8); }
	.step-heading { display: grid; gap: var(--space-1); }
	.step-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-22) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; }
	.step-subtitle { color: var(--text-muted); font-size: var(--fs-14); line-height: var(--lh-ui); }
	.step-body { min-width: 0; }
	.step-stack { display: grid; gap: var(--space-5); min-width: 0; }
	.field-group { display: grid; gap: 6px; min-width: 0; margin: 0; padding: 0; border: 0; }
	.field-group > legend { margin-bottom: 6px; padding: 0; }
	.chip-row { display: flex; flex-wrap: wrap; gap: var(--space-2); }

	.wizard-models { display: grid; gap: var(--space-3); }
	.model-slot { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr) auto; align-items: center; gap: 10px; min-height: 40px; padding: 6px 0; border-top: var(--border-w) solid var(--border-secondary); font-size: var(--fs-13); }
	.model-role { color: var(--text-secondary); }
	.model-id { overflow: hidden; color: var(--text-primary); text-overflow: ellipsis; white-space: nowrap; }
	.model-change { font-size: var(--fs-12); }
	.failing-tasks { display: grid; gap: 2px; padding-left: 1.25em; color: var(--warning); font-size: var(--fs-12); line-height: var(--lh-ui); list-style: disc; }
	/* The Models tab's connection form and picker get touch-sized rows here. */
	.wizard-connect :global(input:not([type='file']):not([type='range']):not([type='checkbox']):not([type='radio'])), .wizard-connect :global(select) { min-height: 44px; }

	.mode-options { display: grid; gap: var(--space-3); }
	.mode-card { display: flex; align-items: flex-start; gap: var(--space-4); width: 100%; padding: var(--space-5); }
	.mode-icon { display: grid; flex-shrink: 0; place-items: center; width: 40px; height: 40px; border-radius: var(--r-md); background: var(--accent-soft); color: var(--text-accent); }
	.mode-text { display: grid; gap: var(--space-1); min-width: 0; }
	.mode-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); }
	.mode-description { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.assist { display: grid; gap: var(--space-3); }
	.assist-head { display: flex; align-items: flex-start; gap: var(--space-3); }
	.assist-head :global(.assist-icon) { flex-shrink: 0; margin-top: 2px; color: var(--text-accent); }
	.assist-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }

	.lore-entry { display: grid; gap: var(--space-2); }
	.lore-entry-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }

	.wizard-footer { flex-shrink: 0; padding: var(--space-3) var(--gutter) max(var(--space-3), env(safe-area-inset-bottom, 0px)); background: var(--bg-primary); box-shadow: 0 -1px 0 var(--border-secondary); }
	.wizard-footer-inner { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); max-width: 600px; margin: 0 auto; }

	.wizard-progress { display: grid; flex-shrink: 0; gap: var(--space-2); padding: var(--space-2) var(--gutter) 0; }
	.progress-track { height: 2px; overflow: hidden; border-radius: var(--r-full); background: var(--tint-2); }
	.progress-fill { height: 100%; background: var(--text-accent); transition: width var(--dur-2) var(--ease-out); }

	@media (max-width: 639px) {
		.wizard-header { height: 48px; padding-right: calc(var(--gutter) - var(--space-2)); }
		.wizard-content { gap: var(--space-5); padding-top: var(--space-4); }
		.model-slot { grid-template-columns: minmax(0, 1fr) auto; }
		.model-id { grid-column: 1 / -1; grid-row: 2; }
		.mode-card { padding: var(--space-4); }
	}
</style>
