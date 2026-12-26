<script lang="ts">
	import { Send, Hand, MessageSquare, Brain, PenLine, Eye, Drama, Dices, Square, Loader2, ChevronDown, ScanSearch, RotateCcw } from 'lucide-svelte';
	import { onMount, untrack } from 'svelte';
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import { getModelSettings } from '$lib/services/modelSettingsClient';
	import { settings } from '$lib/stores/settings.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { fetchBackendEntriesAround, isTerminalReachabilityError, previewBackendTurn } from '$lib/services/backendMemory';
	import { cancelBackendAgentRun, completedBackendAgentTurn, currentBackendAgentRun, getBackendAgentRun, openBackendAgentRunStream, readBackendDiceRoll, respondBackendAgentRun, startBackendAgentRun, visibleRollPortrait, type BackendAgentRun, type BackendAgentInteraction } from '$lib/services/backendAgentRuns';
	import type { TurnPreviewResponse, TurnRequest } from '$lib/contracts/memory';
	import { isRetryableEngineCommandFailure } from '$lib/services/serverStories';
	import { buildBackendClientContext as buildBackendClientContextHint } from '$lib/services/backendClientContext';
	import { parseDice, rollDice, formatRollText } from '$lib/utils/dice';
	import { parseSlashCommand, slashSuggestions, slashTurnText, type SlashCommand } from './slashCommands';
	import { imageUsageCostLabel } from '$lib/utils/imageUsage';
	import { setReloadBlocker } from '$lib/utils/pwa';
	import { deleteSetting, getSetting, setSetting } from '$lib/services/database';
	import { Button, Disclosure, IconButton, Menu, MenuItem, Notice, Sheet, autoGrow, media, type IconComponent } from '$lib/components/ui';
	import { shouldUseTerminalEngineTurn } from './engineTurnRouting';
	import DiceRollCard from './DiceRollCard.svelte';
	import ResearchEvidenceCard from './ResearchEvidenceCard.svelte';
	import RunActivity from './RunActivity.svelte';
	import SceneImage, { imageJobState } from './SceneImage.svelte';
	import { TURN_CHECK_TIMEOUT_MS, UNCONFIRMED_ERROR_LIMIT, agentActivityLabel, buildActionContent, decodeActionDraft, decodeUnconfirmedTurn, draftAfterDiscardedMove, encodeActionDraft, encodeUnconfirmedTurn, failedDraftRestoreTarget, nextUnconfirmedErrorCount, oneAtATime, resolveUnconfirmedTurn, runPollDelayMs, stackComposerNotices, startTurn, turnActionTypeForInput, turnStatusKind, type ActionType, type ComposerNoticeTone, type UnconfirmedTurn } from './actionInput';

	type InjectedInput = string | { text: string; actionType?: string; rewrite?: { entryId: string } };
	const COMPOSER_ACTION_TYPES: readonly ActionType[] = ['do', 'say', 'think', 'story', 'pov', 'free'];

	interface Props {
		/** A turn request is being sent to the server. */
		onTurnStart?: () => void;
		/** A turn finished with its narration, or stopped without one (''). */
		onTurnEnd?: (narration: string) => void;
		/** Discard any pending-turn display. */
		onTurnClear?: () => void;
	}

	let { onTurnStart, onTurnEnd, onTurnClear }: Props = $props();

	let inputValue = $state('');
	let inputElement = $state<HTMLTextAreaElement | null>(null);
	let actionType = $state<ActionType>('do');
	let startingTurn = $state(false);
	let turnError = $state<string | null>(null);
	let agentRun = $state<BackendAgentRun | null>(null);
	let agentBusy = $state(false);
	let agentRestoring = $state(false);
	let customAnswer = $state('');
	let agentLoadVersion = 0;
	let hydratedAgentRunId = '';
	/** A run started or answered here; its completion hands the finished turn back to the story view. */
	let followedAgentRunId = '';
	/** The move behind a run started here, returned to the composer if the run ends without a turn; the status line quotes it (display only). */
	/** Rewrite mode: the next send replaces this reply. The draft is the move as it was sent, and goes out unchanged. */
	let rewriteTarget = $state<{ entryId: string; storyId: string } | null>(null);
	/** The player's note to the GM for the rewritten reply; kept until a rewritten move is on its way. */
	let rewriteNote = $state('');
	let pendingSubmission = $state.raw<{ runId: string; storyId: string; revision: number; text: string; actionType: ActionType } | null>(null);
	/** Status requests in a row that did not reach the server; the wait between them grows and they never stop. */
	let pollFailures = $state(0);
	/** A move sent while the connection dropped. Sending is held until the server says whether it arrived. */
	let unconfirmedTurn = $state.raw<(UnconfirmedTurn & { serverStoryId: string; storyId: string }) | null>(null);
	let unconfirmedChecks = $state(0);
	/** Raised after every check, so the retry timer is armed again whatever the check did or did not change. */
	let unconfirmedRetryTick = $state(0);
	/** Checks in a row that the server answered with an error, and what it last said; at the limit the composer offers a way out. */
	let unconfirmedErrors = $state(0);
	let unconfirmedErrorText = $state('');
	let resendingTurn = $state(false);
	/** The pending-turn lookup failed on load; the next return to the foreground or the network repeats it. */
	let restoreFailed = false;
	let restoreErrorText = '';
	let modeSheetOpen = $state(false);
	/** The phone composer rests as one row while empty and unfocused; the blur is deferred so a tap lands before the row collapses. */
	let fieldFocused = $state(false);
	let fieldBlurTimer: ReturnType<typeof setTimeout> | undefined;
	let noticesExpanded = $state(false);
	let dismissedRunNoticeId = $state('');
	let online = $state(true);
	let importingStory = $state(false);
	let importError = $state<string | null>(null);
	let preview = $state<TurnPreviewResponse | null>(null);
	let previewLoading = $state(false);
	let previewError = $state<string | null>(null);
	let previewRequestId = 0;
	let previewButton = $state<HTMLButtonElement | null>(null);
	let previewReturnFocus: HTMLElement | null = null;
	let previewSnapshot = $state<{
		rawInput: string;
		actionType: ActionType;
		storyId: string;
		serverVersion: number;
		settingsKey: string;
		creativeMode: boolean;
	} | null>(null);
	let evidenceLoading = $state(false);
	let evidenceError = $state<string | null>(null);
	let evidenceEntries = $state<Record<string, unknown>[]>([]);
	let evidencePosition = $state<number | null>(null);
	let draftLoadVersion = 0;
	let draftEdited = false;
	let draftRevision = 0;
	const draftStoryId = $derived(story.currentStory?.id ?? '');
	// Check readiness in the background, outside the reader's critical load path.
	let needsNarrator = $state(false);
	$effect(() => {
		if (app.settingsOpen || !story.currentStory?.serverStoryId) return;
		let alive = true;
		void getModelSettings().then(view => {
			if (alive) needsNarrator = view.tasks.some(task => task.definition.id === 'narrative' && task.provenance.status === 'needs_configuration');
		}).catch(() => { /* Leave sending available on a transient settings failure. */ });
		return () => { alive = false; };
	});

	const backendTurnEnabled = $derived(shouldUseTerminalEngineTurn(story.currentStory));
	const backendStoryId = $derived(backendTurnEnabled ? story.currentStory?.serverStoryId?.trim() ?? '' : '');
	/** A browser-only save: readable and exportable, but play continues only after import. */
	const localOnlyStory = $derived(Boolean(story.currentStory) && !backendTurnEnabled);

	function draftKey(storyId: string): string {
		return `narratorDraft:${storyId}`;
	}

	function unconfirmedKey(serverStoryId: string): string {
		return `mythengine:unconfirmed-turn:${serverStoryId}`;
	}

	function previewSettingsKey(): string {
		return JSON.stringify({
			contextBudget: settings.contextBudget,
			recentDialogueTurns: settings.uiSettings.recentDialogueTurns,
			memoryTokenBudget: settings.uiSettings.backendMemoryTokenBudget,
			economyMode: settings.uiSettings.economyMode,
		});
	}

	function invalidatePreviewRequest(): void {
		previewRequestId += 1;
		previewLoading = false;
	}

	const previewIsStale = $derived.by(() => {
		const snapshot = previewSnapshot;
		const currentStory = story.currentStory;
		if (!preview || !snapshot || !currentStory?.serverStoryId) return false;
		return snapshot.rawInput !== inputValue.trim()
			|| snapshot.actionType !== actionType
			|| snapshot.storyId !== currentStory.serverStoryId
			|| snapshot.serverVersion !== (currentStory.serverVersion ?? 0)
			|| snapshot.settingsKey !== previewSettingsKey()
			|| snapshot.creativeMode !== isCreativeMode;
	});

	function setInputDraft(value: string): void {
		invalidatePreviewRequest();
		draftEdited = true;
		draftRevision += 1;
		inputValue = value;
		if (!draftStoryId) return;
		const operation = value
			? setSetting(draftKey(draftStoryId), encodeActionDraft({ text: value, actionType }))
			: deleteSetting(draftKey(draftStoryId));
		operation.catch(error => console.warn('[ActionInput] Failed to persist draft:', error));
	}

	function selectActionType(type: ActionType): void {
		invalidatePreviewRequest();
		actionType = type;
		if (inputValue) setInputDraft(inputValue);
	}

	async function restoreSubmittedDraft(storyId: string, revision: number, text: string, type: ActionType): Promise<void> {
		const stored = draftStoryId === storyId ? null : await getSetting(draftKey(storyId)).catch(() => null);
		const target = failedDraftRestoreTarget({
			submittedStoryId: storyId,
			submittedRevision: revision,
			currentStoryId: draftStoryId,
			currentRevision: draftRevision,
			storedDraftForSubmittedStory: stored,
		});
		if (target === 'composer') {
			actionType = type;
			setInputDraft(text);
		} else if (target === 'storage') {
			await setSetting(draftKey(storyId), encodeActionDraft({ text, actionType: type }))
				.catch(error => console.warn('[ActionInput] Failed to restore draft:', error));
		}
	}

	function handleDraftInput(event: Event): void {
		setInputDraft((event.currentTarget as HTMLTextAreaElement).value);
	}

	$effect(() => {
		const storyId = draftStoryId;
		closePreview();
		const loadVersion = ++draftLoadVersion;
		draftEdited = false;
		inputValue = '';
		actionType = 'do';
		importError = null;
		rewriteTarget = null;
		rewriteNote = '';
		if (!storyId) return;
		getSetting(draftKey(storyId)).then(value => {
			if (loadVersion === draftLoadVersion && !draftEdited) {
				const draft = decodeActionDraft(value);
				inputValue = draft.text;
				actionType = draft.actionType;
			}
		}).catch(error => console.warn('[ActionInput] Failed to restore draft:', error));
	});

	$effect(() => {
		const serverStoryId = backendStoryId;
		const localStoryId = draftStoryId;
		const version = ++agentLoadVersion;
		agentRun = null;
		agentRestoring = false;
		agentBusy = false;
		refreshInFlightRunId = '';
		refreshQueued = false;
		pollFailures = 0;
		unconfirmedChecks = 0;
		unconfirmedErrors = 0;
		unconfirmedErrorText = '';
		restoreFailed = false;
		unconfirmedTurn = null;
		if (!serverStoryId || !localStoryId) return;
		const stored = decodeUnconfirmedTurn(localStorage.getItem(unconfirmedKey(serverStoryId)));
		if (stored) unconfirmedTurn = { ...stored, serverStoryId, storyId: localStoryId };
		void restoreAgentRun(serverStoryId, localStoryId, version);
	});

	/** Finds the story's pending or latest turn after a load, and again after a failed lookup. */
	async function restoreAgentRun(serverStoryId: string, localStoryId: string, version: number): Promise<void> {
		agentRestoring = true;
		try {
			const current = await currentBackendAgentRun(serverStoryId);
			const storedId = localStorage.getItem(`mythengine:agent-run:${serverStoryId}`);
			const recovered = current ?? (storedId ? await getBackendAgentRun(serverStoryId, storedId) : null);
			if (version !== agentLoadVersion || draftStoryId !== localStoryId) return;
			restoreFailed = false;
			if (restoreErrorText && turnError === restoreErrorText) turnError = null;
			if (recovered) await acceptAgentRun(recovered, localStoryId);
			if (unconfirmedTurn) await settleUnconfirmedTurn({ current });
		} catch (error) {
			if (version !== agentLoadVersion) return;
			restoreFailed = true;
			restoreErrorText = `Could not restore the pending turn: ${error instanceof Error ? error.message : String(error)}`;
			turnError = restoreErrorText;
		} finally {
			if (version === agentLoadVersion) agentRestoring = false;
		}
	}

	function clearUnconfirmedTurn(serverStoryId: string): void {
		localStorage.removeItem(unconfirmedKey(serverStoryId));
		if (unconfirmedTurn?.serverStoryId === serverStoryId) unconfirmedTurn = null;
		unconfirmedChecks = 0;
		unconfirmedErrors = 0;
		unconfirmedErrorText = '';
	}

	/** Empties the composer when it still holds exactly the move the server turned out to have. */
	async function dropDraftIfUnchanged(storyId: string, text: string): Promise<void> {
		if (draftStoryId !== storyId) return;
		if (inputValue === text) { setInputDraft(''); return; }
		if (draftEdited) return;
		const stored = decodeActionDraft(await getSetting(draftKey(storyId)).catch(() => null));
		if (draftStoryId === storyId && !draftEdited && stored.text === text) setInputDraft('');
	}

	/**
	 * Asks the server what became of a move sent while the connection dropped: follow its run, show its saved
	 * passage, or (only when the server has no trace of it) let the player send it again.
	 */
	async function settleUnconfirmedTurn(known?: { current: BackendAgentRun | null }): Promise<void> {
		const pending = unconfirmedTurn;
		if (!pending || draftStoryId !== pending.storyId || story.currentStory?.serverStoryId !== pending.serverStoryId) return;
		// The transcript is still loading; the retry below asks again in a moment.
		if (story.hydratingWorld) { unconfirmedChecks += 1; return; }
		try {
			const current = known ? known.current : await currentBackendAgentRun(pending.serverStoryId);
			let outcome = resolveUnconfirmedTurn({ clientTurnId: pending.clientTurnId, current, savedEntryIds: [] });
			if (outcome.kind !== 'run') {
				// Not the current run: the transcript tells whether it was played before a later turn.
				await story.refreshCampaignProjection(undefined, { timeoutMs: TURN_CHECK_TIMEOUT_MS });
				if (unconfirmedTurn !== pending || draftStoryId !== pending.storyId) return;
				outcome = resolveUnconfirmedTurn({ clientTurnId: pending.clientTurnId, current, savedEntryIds: story.entries.map(entry => entry.id) });
			}
			if (unconfirmedTurn !== pending || draftStoryId !== pending.storyId) return;
			clearUnconfirmedTurn(pending.serverStoryId);
			// No trace of it on the server: the text is still in the box and can be sent now.
			if (outcome.kind === 'not_received') return;
			await dropDraftIfUnchanged(pending.storyId, pending.text);
			if (outcome.kind !== 'run') return;
			await followConfirmedRun(pending, outcome.run);
		} catch (error) {
			// The effect below asks again, and so does the next return to the foreground.
			if (unconfirmedTurn !== pending) return;
			unconfirmedChecks += 1;
			// Unreachable (no connection, a restarting server, no answer in time) is the ordinary wait. A server
			// that answers with an error every time is not: after UNCONFIRMED_ERROR_LIMIT of those the notice
			// offers "Send again" and "Discard".
			const reachable = !isTerminalReachabilityError(error) && !isRetryableEngineCommandFailure(error);
			unconfirmedErrors = nextUnconfirmedErrorCount(unconfirmedErrors, { reachable });
			if (reachable) unconfirmedErrorText = error instanceof Error ? error.message : String(error);
		}
	}

	/** The server has the held move as this run: show it, and follow it when it is still being played. */
	async function followConfirmedRun(pending: UnconfirmedTurn & { storyId: string }, run: BackendAgentRun): Promise<void> {
		if (['running', 'awaiting_input', 'committing'].includes(run.status)) {
			followedAgentRunId = run.id;
			pendingSubmission = { runId: run.id, storyId: pending.storyId, revision: draftRevision, text: pending.text, actionType: pending.actionType };
		}
		await acceptAgentRun(run, pending.storyId);
	}

	/**
	 * "Send again" on a held move the server keeps failing to confirm. It goes out under the client turn ID it was
	 * first sent with, and the server starts an ID once, so the move is played once whether or not it had arrived.
	 */
	async function resendUnconfirmedTurn(): Promise<void> {
		const pending = unconfirmedTurn;
		if (!pending || resendingTurn || draftStoryId !== pending.storyId || backendStoryId !== pending.serverStoryId) return;
		resendingTurn = true;
		try {
			let request = pending.request as TurnRequest | undefined;
			if (!request) {
				// Held without its request (saved by an earlier build, or storage was full): built again under the
				// same ID. If the server already has that ID with other input it refuses, and nothing is played twice.
				const prepared = await story.prepareBackendAgentTurn();
				const rawInput = pending.text.trim();
				const content = buildSubmittedContent(rawInput, pending.actionType);
				request = {
					storyId: prepared.serverStoryId ?? pending.serverStoryId,
					clientTurnId: pending.clientTurnId,
					localVersion: prepared.serverVersion ?? 0,
					playerText: content,
					actionType: turnActionTypeForInput(pending.text, pending.actionType),
					clientContext: buildBackendClientContext(content),
				};
			}
			const run = await startBackendAgentRun(request, { timeoutMs: TURN_CHECK_TIMEOUT_MS });
			if (unconfirmedTurn !== pending || draftStoryId !== pending.storyId) return;
			clearUnconfirmedTurn(pending.serverStoryId);
			await dropDraftIfUnchanged(pending.storyId, pending.text);
			await followConfirmedRun(pending, run);
		} catch (error) {
			if (unconfirmedTurn === pending) unconfirmedErrorText = error instanceof Error ? error.message : String(error);
		} finally {
			resendingTurn = false;
		}
	}

	/** "Discard": stop holding the move. Its text goes back in the box unless the player has typed something else since. */
	function discardUnconfirmedTurn(): void {
		const pending = unconfirmedTurn;
		if (!pending || resendingTurn) return;
		clearUnconfirmedTurn(pending.serverStoryId);
		if (draftStoryId !== pending.storyId) return;
		const draft = draftAfterDiscardedMove(inputValue, pending.text);
		if (draft !== inputValue) {
			actionType = pending.actionType;
			setInputDraft(draft);
		}
		requestAnimationFrame(() => inputElement?.focus());
	}

	/**
	 * Back in the foreground or back online, or a retry timer: ask the server now. One check at a time; every
	 * request in it has a time limit, so a request that hangs after an iOS suspend cannot hold the next check back.
	 */
	const syncTurnNow = oneAtATime(async () => {
		const serverStoryId = backendStoryId, localStoryId = draftStoryId;
		if (!serverStoryId || !localStoryId) return;
		if (unconfirmedTurn) await settleUnconfirmedTurn();
		else if (agentRun && ['running', 'awaiting_input', 'committing'].includes(agentRun.status)) await refreshAgentRun(agentRun.gameId, agentRun.id, localStoryId);
		else if (restoreFailed && !agentRestoring) await restoreAgentRun(serverStoryId, localStoryId, agentLoadVersion);
	}, () => {
		if (unconfirmedTurn) unconfirmedRetryTick += 1;
	});

	$effect(() => {
		if (!unconfirmedTurn) return;
		// Read so the timer is set again after every check, including one that changed nothing else.
		void unconfirmedRetryTick;
		const timer = setTimeout(() => void syncTurnNow(), runPollDelayMs(unconfirmedChecks + 1));
		return () => clearTimeout(timer);
	});

	// Listen for injected text from choice and rewrite controls
	$effect(() => {
		function onInject(e: Event) {
			const detail = (e as CustomEvent<InjectedInput>).detail;
			const text = typeof detail === 'string' ? detail : detail?.text;
			if (!text) return;
			const injectedType = typeof detail === 'object' ? COMPOSER_ACTION_TYPES.find(type => type === detail.actionType) : undefined;
			if (typeof detail === 'object' && detail.rewrite) {
				// The stored move already carries its mode's wording; Roleplay sends it as written when the mode is not one of the composer's.
				actionType = injectedType ?? 'free';
				rewriteTarget = { entryId: detail.rewrite.entryId, storyId: draftStoryId };
				rewriteNote = '';
				turnError = null;
			} else if (injectedType) actionType = injectedType;
			setInputDraft(text);
			requestAnimationFrame(() => inputElement?.focus());
		}
		window.addEventListener('mtherios:inject-input', onInject);
		return () => window.removeEventListener('mtherios:inject-input', onInject);
	});

	const isCreativeMode = $derived(story.storyMode === 'creative-writing');

	const storyServerUnavailable = $derived(Boolean(
		backendTurnEnabled &&
		story.currentStory?.syncStatus === 'offline' &&
		!story.engineStreamStatus.connected,
	));
	const sendBlocked = $derived(!online || localOnlyStory || importingStory || story.hydratingWorld || storyServerUnavailable || agentRestoring || agentBusy || unconfirmedTurn !== null || (agentRun !== null && ['running', 'awaiting_input', 'committing'].includes(agentRun.status)));
	const activeAgentRun = $derived(agentRun !== null && ['running', 'awaiting_input', 'committing'].includes(agentRun.status));
	const pendingInteraction = $derived(agentRun?.interactions.find(interaction => interaction.status === 'pending'));
	/** The status line shows only while a turn is in progress; finished turns live in the transcript. */
	const statusKind = $derived(turnStatusKind({ restoring: agentRestoring, starting: startingTurn, runStatus: agentRun?.status }));
	const latestActivity = $derived(agentRun?.activity.at(-1));
	const isStreamingText = $derived(Boolean(activeAgentRun && agentRun && storyUi.streamingNarration?.runId === agentRun.id && storyUi.streamingNarration.text));
	const showStatusBanner = $derived(Boolean(statusKind && statusKind !== 'committing' && !(statusKind === 'running' && isStreamingText)));
	const turnStatusTitle = $derived(statusKind ? {
		restoring: 'Restoring your turn',
		starting: 'Starting your turn',
		running: isStreamingText ? 'Writing…' : 'The Game Master is at work',
		awaiting_input: pendingInteraction?.kind === 'roll' ? 'Your roll is needed' : 'Your choice is needed',
		committing: 'Saving your next passage',
	}[statusKind] : '');
	const turnStatusHint = $derived(statusKind ? {
		restoring: 'Checking saved progress before you continue.',
		starting: story.gmActivities.at(-1)?.label ?? 'Connecting your move to the saved story.',
		running: latestActivity ? agentActivityLabel(latestActivity) : 'You can keep drafting while the world responds.',
		awaiting_input: 'Answer below to continue this saved turn.',
		committing: 'The outcome is being added to your story.',
	}[statusKind] : '');
	/** The move this run is answering, quoted in the status line. */
	const sentMove = $derived(activeAgentRun && agentRun && pendingSubmission?.runId === agentRun.id ? pendingSubmission.text.trim() : '');
	const resting = $derived(media.phone && !fieldFocused && !inputValue);
	const keyboardHint = $derived(fieldFocused && !inputValue && !media.coarse && !media.phone);

	type ComposerNotice = { key: string; tone: ComposerNoticeTone; title?: string; text: string; importAction?: boolean; heldMoveActions?: boolean; run?: BackendAgentRun; dismiss?: () => void };
	/** The server answers but every check on the held move fails: waiting will not open the composer again. */
	const unconfirmedStuck = $derived(unconfirmedTurn !== null && unconfirmedErrors >= UNCONFIRMED_ERROR_LIMIT);
	/** Every composer message in one stack: danger, then warning, then info, two at a time. */
	const composerNotices = $derived.by(() => {
		const notices: ComposerNotice[] = [];
		const endedRun = agentRun && (agentRun.status === 'failed' || agentRun.status === 'cancelled') ? agentRun : null;
		const endedRunText = endedRun ? endedRun.error ?? `Turn ${endedRun.status}.` : null;
		const showEndedRun = endedRun !== null && dismissedRunNoticeId !== endedRun.id && !startingTurn;
		const dismissEndedRun = () => {
			if (!endedRun) return;
			dismissedRunNoticeId = endedRun.id;
			if (turnError === endedRunText) turnError = null;
		};
		if (showEndedRun && endedRun.status === 'failed') {
			notices.push({ key: `run-${endedRun.id}`, tone: 'danger', title: 'This turn needs attention', text: endedRun.error ?? 'Review the message and try again.', run: endedRun, dismiss: dismissEndedRun });
		}
		if (turnError && turnError !== endedRunText) notices.push({ key: 'turn-error', tone: 'danger', text: turnError, dismiss: () => { turnError = null; } });
		if (localOnlyStory) {
			notices.push({ key: 'local-only', tone: 'warning', text: 'This story is saved only in this browser. You can read and export it here; import it to the story server to keep playing. Your draft stays in the box.', importAction: true });
			if (importError) notices.push({ key: 'import-error', tone: 'danger', text: `Import failed: ${importError}`, dismiss: () => { importError = null; } });
		} else if (story.hydratingWorld) {
			notices.push({ key: 'hydrating', tone: 'info', text: 'Loading memory and world state…' });
		} else if (story.worldHydrationError) {
			notices.push(storyServerUnavailable
				? { key: 'server-down', tone: 'danger', text: "The story server is unavailable. Check your connection and try again." }
				: { key: 'hydration', tone: 'warning', text: 'Memory load had trouble; context may be thin.' });
		}
		if (previewError) notices.push({ key: 'preview-error', tone: 'warning', text: `Context preview failed: ${previewError}`, dismiss: () => { previewError = null; } });
		if (!online) notices.push({ key: 'offline', tone: 'warning', text: 'Offline — your draft is saved; reconnect to send.' });
		if (unconfirmedTurn && unconfirmedStuck) notices.push({ key: 'unconfirmed-stuck', tone: 'danger', title: 'Your move could not be confirmed', text: `The story server keeps answering with an error (${unconfirmedErrorText || 'no details'}). Send again repeats the same move, so it cannot be played twice. Discard puts the text back in the box and stops checking.`, heldMoveActions: true });
		else if (unconfirmedTurn) notices.push({ key: 'unconfirmed', tone: 'warning', title: 'Checking whether your move arrived', text: 'The connection dropped while it was being sent. It will not be played twice; sending opens again as soon as the story server answers.' });
		else if (activeAgentRun && pollFailures >= 2 && !(isStreamingText && story.engineStreamStatus.connected)) notices.push({ key: 'run-reconnecting', tone: 'info', text: 'Reconnecting. Your turn keeps running on the story server and its passage will appear here.' });
		if (showEndedRun && endedRun.status === 'cancelled') {
			notices.push({ key: `run-${endedRun.id}`, tone: 'info', title: 'Turn stopped', text: endedRun.error ?? 'You can prepare another move below.', run: endedRun, dismiss: dismissEndedRun });
		}
		return notices;
	});
	const noticeStack = $derived(stackComposerNotices(composerNotices, 2, noticesExpanded));
	/** Questions, rolls and in-run cards of a run that has not finished. */
	const showInteractions = $derived(Boolean(agentRun && agentRun.status !== 'completed' && (agentRun.interactions.length || agentRun.rolls.length || agentRun.images.length || agentRun.research.length)));

	async function acceptAgentRun(snapshot: BackendAgentRun, localStoryId: string): Promise<void> {
		if (draftStoryId !== localStoryId || story.currentStory?.serverStoryId !== snapshot.gameId) return;
		agentRun = snapshot;
		if (snapshot.status === 'committing' && storyUi.streamingNarration?.runId === snapshot.id && !storyUi.streamingNarration.done) {
			storyUi.streamingNarration = { ...storyUi.streamingNarration, done: true };
		}
		localStorage.setItem(`mythengine:agent-run:${snapshot.gameId}`, snapshot.id);
		const turn = completedBackendAgentTurn(snapshot);
		if (turn) {
			pollFailures = 0;
			if (hydratedAgentRunId !== snapshot.id && (story.currentStory?.serverVersion ?? 0) < turn.serverVersion) {
				hydratedAgentRunId = snapshot.id;
				await story.applyBackendTurnResponse(turn, localStoryId);
			}
			if (storyUi.streamingNarration?.runId === snapshot.id) storyUi.streamingNarration = null;
			localStorage.removeItem(`mythengine:agent-run:${snapshot.gameId}`);
			if (pendingSubmission?.runId === snapshot.id) pendingSubmission = null;
			if (followedAgentRunId === snapshot.id) {
				followedAgentRunId = '';
				onTurnClear?.();
				onTurnEnd?.(turn.narration);
			}
		} else if (snapshot.status === 'completed') {
			pollFailures = 0;
			if (storyUi.streamingNarration?.runId === snapshot.id) storyUi.streamingNarration = null;
			localStorage.removeItem(`mythengine:agent-run:${snapshot.gameId}`);
			if (pendingSubmission?.runId === snapshot.id) pendingSubmission = null;
			if (followedAgentRunId === snapshot.id) {
				followedAgentRunId = '';
				onTurnClear?.();
			}
		} else if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
			pollFailures = 0;
			if (storyUi.streamingNarration?.runId === snapshot.id) storyUi.streamingNarration = null;
			localStorage.removeItem(`mythengine:agent-run:${snapshot.gameId}`);
			if (followedAgentRunId === snapshot.id) followedAgentRunId = '';
			turnError = snapshot.error ?? `Turn ${snapshot.status}.`;
			const submission = pendingSubmission?.runId === snapshot.id ? pendingSubmission : null;
			if (submission) {
				pendingSubmission = null;
				await restoreSubmittedDraft(submission.storyId, submission.revision, submission.text, submission.actionType);
			}
		}
	}

	// Follows a running turn. The turn runs on the server whether or not this page can reach it: a status request
	// that fails (a locked phone, a dropped tunnel) is repeated with a growing wait instead of ending the follow.
	const pollTarget = $derived(agentRun && ['running', 'committing'].includes(agentRun.status)
		? { gameId: agentRun.gameId, runId: agentRun.id }
		: null);
	$effect(() => {
		const target = pollTarget;
		const localStoryId = draftStoryId;
		if (!target || !localStoryId) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const schedule = () => {
			if (cancelled) return;
			timer = setTimeout(async () => {
				if (cancelled) return;
				await refreshAgentRun(target.gameId, target.runId, localStoryId);
				schedule();
			}, runPollDelayMs(pollFailures));
		};
		schedule();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	});

	// Self-healing: if the saved narration for the active run already arrived via the story projection/stream,
	// pull the completed run snapshot immediately so the composer never stays blocked after the passage is visible.
	$effect(() => {
		const current = agentRun;
		if (!current || !['running', 'committing'].includes(current.status) || !current.clientTurnId) return;
		const expectedId = `narration_${current.clientTurnId}`;
		const alreadySaved = story.entries.some(entry => entry.id === expectedId);
		if (!alreadySaved) return;
		untrack(() => {
			void refreshAgentRun(current.gameId, current.id, draftStoryId);
		});
	});

	// The story stream leaves a followed run's result to this composer (it would otherwise refetch the whole
	// projection for it) and reports the moment the run is saved, so the passage does not wait for the next poll.
	$effect(() => {
		story.followedAgentRunId = activeAgentRun && agentRun ? agentRun.id : null;
		return () => { story.followedAgentRunId = null; };
	});
	$effect(() => {
		const signal = story.agentRunSignal;
		if (!signal) return;
		untrack(() => {
			if (agentRun?.id === signal.runId && ['running', 'committing'].includes(agentRun.status)) void refreshAgentRun(agentRun.gameId, agentRun.id, draftStoryId);
		});
	});

	let refreshInFlightRunId = '';
	let refreshQueued = false;

	async function refreshAgentRun(gameId: string, runId: string, localStoryId: string): Promise<void> {
		if (refreshInFlightRunId === runId) {
			refreshQueued = true;
			return;
		}
		refreshInFlightRunId = runId;
		refreshQueued = false;
		try {
			const next = await getBackendAgentRun(gameId, runId);
			pollFailures = 0;
			await acceptAgentRun(next, localStoryId);
		} catch (error) {
			if (draftStoryId !== localStoryId || agentRun?.id !== runId) return;
			pollFailures += 1;
			// An unreachable server is shown as "reconnecting", not as a failed turn.
			if (!isTerminalReachabilityError(error)) turnError = error instanceof Error ? error.message : String(error);
		} finally {
			if (refreshInFlightRunId === runId) refreshInFlightRunId = '';
			if (refreshQueued && draftStoryId === localStoryId && agentRun?.id === runId && ['running', 'committing'].includes(agentRun.status)) {
				refreshQueued = false;
				void refreshAgentRun(gameId, runId, localStoryId);
			}
		}
	}

	// The newest passage's Turn details shows the run that wrote it.
	$effect(() => {
		const finished = agentRun;
		if (finished?.status === 'completed') storyUi.lastRun = $state.snapshot(finished);
	});

	$effect(() => () => clearTimeout(fieldBlurTimer));

	// An update never reloads the page by itself under a running turn or unsent text (PwaLifecycle.svelte).
	$effect(() => {
		setReloadBlocker('turn', startingTurn || activeAgentRun);
		setReloadBlocker('draft', inputValue.trim().length > 0);
		return () => { setReloadBlocker('turn', false); setReloadBlocker('draft', false); };
	});

	const agentStreamRunId = $derived(agentRun && ['running', 'awaiting_input', 'committing'].includes(agentRun.status) ? agentRun.id : '');
	const agentStreamGameId = $derived(agentRun && ['running', 'awaiting_input', 'committing'].includes(agentRun.status) ? agentRun.gameId : '');
	$effect(() => {
		const runId = agentStreamRunId, gameId = agentStreamGameId;
		if (!runId || !gameId || typeof EventSource === 'undefined') return;
		const cursorKey = `mythengine:agent-cursor:${runId}`;
		const after = Number(localStorage.getItem(cursorKey) ?? 0);
		const stream = openBackendAgentRunStream(gameId, runId, after, event => {
			if (agentRun?.id !== runId || story.currentStory?.serverStoryId !== gameId) return;
			pollFailures = 0;
			const merged = new Map(agentRun.activity.map(item => [item.seq, item]));
			merged.set(event.seq, event);
			agentRun = { ...agentRun, activity: [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-80) };
			localStorage.setItem(cursorKey, String(event.seq));
		}, () => {
			if (agentRun?.id !== runId) return;
			void refreshAgentRun(gameId, runId, draftStoryId);
		}, {
			onSnapshot: text => {
				if (agentRun?.id !== runId || story.currentStory?.serverStoryId !== gameId) return;
				pollFailures = 0;
				storyUi.streamingNarration = text ? { runId, clientTurnId: agentRun.clientTurnId, text, done: agentRun.status === 'committing' } : null;
			},
			onChunk: text => {
				if (agentRun?.id !== runId || story.currentStory?.serverStoryId !== gameId) return;
				pollFailures = 0;
				const current = storyUi.streamingNarration?.runId === runId ? storyUi.streamingNarration.text : '';
				storyUi.streamingNarration = { runId, clientTurnId: agentRun.clientTurnId, text: current + text, done: false };
			},
			onDone: () => {
				pollFailures = 0;
				if (storyUi.streamingNarration?.runId === runId && !storyUi.streamingNarration.done) {
					storyUi.streamingNarration = { ...storyUi.streamingNarration, done: true };
				}
			},
			onReset: () => {
				if (storyUi.streamingNarration?.runId === runId) storyUi.streamingNarration = null;
			},
		});
		return () => {
			stream.close();
		};
	});

	async function stopAgentRun() {
		const current = agentRun;
		if (!current || agentBusy) return;
		agentBusy = true;
		try { await acceptAgentRun(await cancelBackendAgentRun(current.gameId, current.id), draftStoryId); }
		catch (error) { turnError = error instanceof Error ? error.message : String(error); }
		finally { agentBusy = false; }
	}

	async function answerAgentInteraction(interaction: BackendAgentInteraction, response: { optionId?: string; text?: string; roll?: true }): Promise<void> {
		const current = agentRun;
		if (!current || agentBusy || interaction.status !== 'pending') return;
		agentBusy = true;
		turnError = null;
		followedAgentRunId = current.id;
		onTurnStart?.();
		try {
			const next = await respondBackendAgentRun(current.gameId, current.id, interaction.id, interaction.revision, response);
			await acceptAgentRun(next, draftStoryId);
			if (!completedBackendAgentTurn(next)) onTurnEnd?.('');
			customAnswer = '';
		} catch (error) {
			onTurnEnd?.('');
			turnError = error instanceof Error ? error.message : String(error);
			await getBackendAgentRun(current.gameId, current.id).then(value => acceptAgentRun(value, draftStoryId)).catch(() => {});
		} finally {
			agentBusy = false;
		}
	}

	function answeredQuestion(interaction: BackendAgentInteraction): string {
		const response = interaction.response;
		if (!response || typeof response !== 'object') return '';
		const answer = response as { optionId?: string; text?: string };
		return answer.text ?? interaction.options.find(option => option.id === answer.optionId)?.label ?? '';
	}

	onMount(() => {
		online = navigator.onLine;
		const updateOnline = () => {
			online = navigator.onLine;
			if (online) void syncTurnNow();
		};
		// iOS suspends a backgrounded app: its timers and requests stop, the server's turn does not.
		const resume = () => { if (document.visibilityState === 'visible') void syncTurnNow(); };
		window.addEventListener('online', updateOnline);
		window.addEventListener('offline', updateOnline);
		window.addEventListener('pageshow', resume);
		document.addEventListener('visibilitychange', resume);
		return () => {
			window.removeEventListener('online', updateOnline);
			window.removeEventListener('offline', updateOnline);
			window.removeEventListener('pageshow', resume);
			document.removeEventListener('visibilitychange', resume);
		};
	});

	async function importLocalStory(): Promise<void> {
		if (importingStory || !story.currentStory) return;
		importingStory = true;
		importError = null;
		try {
			// The draft is saved under the local story ID, which the import keeps.
			await story.importCurrentStoryToServer();
		} catch (error) {
			importError = error instanceof Error ? error.message : String(error);
		} finally {
			importingStory = false;
		}
	}

	function buildBackendClientContext(currentActionText: string) {
		return buildBackendClientContextHint({
			characters: story.characters,
			locations: story.locations,
			entries: story.entries,
			promptEntries: story.promptEntries,
			currentActionText,
			backendMemoryTokenBudget: settings.uiSettings.backendMemoryTokenBudget,
			economyMode: settings.uiSettings.economyMode,
			contextBudget: settings.contextBudget,
			recentDialogueTurns: settings.uiSettings.recentDialogueTurns,
		});
	}

	function buildSubmittedContent(rawInput: string, selectedActionType: ActionType): string {
		const commandText = slashTurnText(rawInput);
		if (commandText !== null) return commandText;
		if (turnActionTypeForInput(rawInput, selectedActionType) === 'ooc' || isCreativeMode) return rawInput;
		return buildActionContent(rawInput, selectedActionType, {
			thirdPerson: pov === 'third',
			protagonistName,
		});
	}

	async function previewNextTurn(): Promise<void> {
		const currentStory = story.currentStory;
		const serverStoryId = backendStoryId;
		if (!inputValue.trim() || previewLoading || !serverStoryId || sendBlocked || !currentStory) return;
		if (needsNarrator) { app.openSettings('models', 'gameMaster'); return; }
		const requestId = ++previewRequestId;
		const rawInput = inputValue.trim();
		const content = buildSubmittedContent(rawInput, actionType);
		previewSnapshot = {
			rawInput,
			actionType,
			storyId: serverStoryId,
			serverVersion: currentStory.serverVersion ?? 0,
			settingsKey: previewSettingsKey(),
			creativeMode: isCreativeMode,
		};
		previewLoading = true;
		previewError = null;
		try {
			const result = await previewBackendTurn({
				storyId: serverStoryId,
				clientTurnId: `preview_${crypto.randomUUID()}`,
				playerText: content,
				actionType: turnActionTypeForInput(rawInput, actionType),
				localVersion: currentStory.serverVersion ?? 0,
				clientContext: buildBackendClientContext(content),
			});
			if (requestId === previewRequestId) preview = result;
		} catch (error) {
			if (requestId === previewRequestId) previewError = error instanceof Error ? error.message : String(error);
		} finally {
			if (requestId === previewRequestId) previewLoading = false;
		}
	}

	async function openEvidence(position: number | null): Promise<void> {
		if (position == null || !backendStoryId) return;
		evidencePosition = position;
		evidenceLoading = true;
		evidenceError = null;
		try {
			evidenceEntries = (await fetchBackendEntriesAround(backendStoryId, position, 2)).entries;
		} catch (error) {
			evidenceEntries = [];
			evidenceError = error instanceof Error ? error.message : String(error);
		} finally {
			evidenceLoading = false;
		}
	}

	function closePreview(): void {
		invalidatePreviewRequest();
		preview = null;
		previewSnapshot = null;
		evidenceEntries = [];
		evidencePosition = null;
		evidenceError = null;
		const returnFocus = previewReturnFocus;
		previewReturnFocus = null;
		requestAnimationFrame(() => returnFocus?.isConnected && returnFocus.focus());
	}

	function requestPreview(): void {
		if (!preview) previewReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : previewButton;
		void previewNextTurn();
	}

	const actionConfig: Record<ActionType, {
		icon: IconComponent;
		label: string;
		placeholder: string;
	}> = {
		do: {
			icon: Hand, label: 'Do', placeholder: 'What do you do?',
		},
		say: {
			icon: MessageSquare, label: 'Say', placeholder: 'What do you say?',
		},
		think: {
			icon: Brain, label: 'Think', placeholder: 'Private thought — NPCs cannot hear it',
		},
		story: {
			icon: PenLine, label: 'Story', placeholder: 'Write what happens. The GM narrates it as written, no checks',
		},
		pov: {
			icon: Eye, label: 'POV', placeholder: 'Character name | optional focus for the interlude',
		},
		free: {
			icon: Drama, label: 'Roleplay', placeholder: 'Mix dialogue, action, and intent...',
		},
	};

	const actionTypes: ActionType[] = ['do', 'say', 'think', 'story', 'pov', 'free'];

	// POV-based prefixes
	const protagonistName = $derived(story.protagonist?.name ?? 'The protagonist');
	const pov = $derived(story.pov);

	/** Player /roll command — a standalone dice roll saved as a system entry, no narration and no model call. */
	async function handlePlayerRoll(notation: string, label?: string): Promise<void> {
		await story.addEntry('system', `${label ? `Roll for ${label}` : 'Roll'}: ${formatRollText(rollDice(parseDice(notation)))}`);
	}

	// Autocomplete while the first word after a slash is being typed.
	const commandSuggestions = $derived(slashSuggestions(inputValue));

	function chooseCommand(command: SlashCommand): void {
		setInputDraft(`/${command.name} `);
		inputElement?.focus();
	}

	async function handleSubmit() {
		if (!inputValue.trim() || startingTurn || !story.currentStory || sendBlocked) return;
		const command = parseSlashCommand(inputValue.trim());
		if (needsNarrator && (!command || (command.ok && command.name !== 'roll'))) {
			app.openSettings('models', 'gameMaster');
			return;
		}

		const submittedInput = inputValue;
		const submittedActionType = actionType;
		const rawInput = submittedInput.trim();
		turnError = null;
		const submittedStoryId = draftStoryId;
		setInputDraft('');
		const submittedDraftRevision = draftRevision;
		const restoreDraft = () => restoreSubmittedDraft(submittedStoryId, submittedDraftRevision, submittedInput, submittedActionType);

		if (command && !command.ok) {
			await restoreDraft();
			turnError = command.error;
			return;
		}
		if (command?.name === 'roll') {
			try {
				await handlePlayerRoll(command.notation, command.label);
			} catch (error) {
				await restoreDraft();
				turnError = error instanceof Error ? error.message : String(error);
			}
			return;
		}
		// /continue and /improvise go on as ordinary turns: buildSubmittedContent and turnActionTypeForInput send
		// them as Story direction with fixed wording (slashCommands.ts), here and when an unconfirmed turn is resent.
		const turnCommand = command ?? null;

		const rewriting = rewriteTarget?.storyId === submittedStoryId ? rewriteTarget : null;
		if (rewriting) {
			// Take the old reply back first; if that fails nothing has changed and the draft returns.
			startingTurn = true;
			try {
				await story.rewriteLastTurn(rewriting.entryId);
			} catch (error) {
				await restoreDraft();
				turnError = `The reply was not replaced: ${error instanceof Error ? error.message : String(error)}`;
				return;
			} finally {
				startingTurn = false;
			}
			rewriteTarget = null;
		}
		const feedback = rewriteNote.trim();
		// A rewritten move goes out exactly as it was first sent; a new one gets its mode's wording.
		const content = rewriting && !turnCommand ? rawInput : buildSubmittedContent(rawInput, submittedActionType);
		const started = await submitTurn(content, submittedInput, submittedActionType, submittedStoryId, submittedDraftRevision, feedback || undefined);
		if (started) rewriteNote = '';
	}

	function cancelRewrite(): void {
		rewriteTarget = null;
		rewriteNote = '';
		setInputDraft('');
	}

	/** True once a run for this move exists; false leaves the draft (and any rewrite note) with the player. */
	async function submitTurn(content: string, submittedInput: string, submittedActionType: ActionType, submittedStoryId: string, submittedDraftRevision: number, rewriteFeedback?: string): Promise<boolean> {
		const serverStoryId = backendStoryId;
		if (!serverStoryId) return false;
		const clientContext = buildBackendClientContext(content);
		const clientTurnId = crypto.randomUUID();
		const sent: { request?: TurnRequest } = {};

		startingTurn = true;
		onTurnStart?.();
		try {
			const outcome = await startTurn<BackendAgentRun>({
				serverStoryId,
				clientTurnId,
				stillSelected: () => draftStoryId === submittedStoryId,
				prepare: async () => {
					const current = await story.prepareBackendAgentTurn();
					return { serverStoryId: current.serverStoryId ?? serverStoryId, serverVersion: current.serverVersion ?? 0 };
				},
				start: request => {
					sent.request = {
						...request,
						playerText: content,
						actionType: turnActionTypeForInput(submittedInput, submittedActionType),
						clientContext,
						...(rewriteFeedback ? { rewriteFeedback } : {}),
					};
					return startBackendAgentRun(sent.request);
				},
				current: currentBackendAgentRun,
			});
			if ((outcome.kind === 'run' && outcome.restoreDraft) || outcome.kind === 'failed') {
				await restoreSubmittedDraft(submittedStoryId, submittedDraftRevision, submittedInput, submittedActionType);
			}
			if (outcome.kind === 'run' && !outcome.storyChanged) {
				pollFailures = 0;
				followedAgentRunId = outcome.run.id;
				if (!outcome.restoreDraft) {
					pendingSubmission = { runId: outcome.run.id, storyId: submittedStoryId, revision: submittedDraftRevision, text: submittedInput, actionType: submittedActionType };
				}
				await acceptAgentRun(outcome.run, submittedStoryId);
				if (!completedBackendAgentTurn(outcome.run)) onTurnEnd?.('');
				return !outcome.restoreDraft;
			}
			if (outcome.kind === 'run') {
				// The player switched stories; keep the run discoverable for that story's composer.
				if (!completedBackendAgentTurn(outcome.run)) {
					localStorage.setItem(`mythengine:agent-run:${outcome.run.gameId}`, outcome.run.id);
					if (!outcome.restoreDraft) pendingSubmission = { runId: outcome.run.id, storyId: submittedStoryId, revision: submittedDraftRevision, text: submittedInput, actionType: submittedActionType };
				}
			} else if (outcome.unconfirmed) {
				// Sent, and the server could not be asked whether it arrived: hold sending until it answers.
				console.warn('[Turn] The connection dropped while the move was being sent; checking before it can be sent again:', outcome.error);
				const held: UnconfirmedTurn = { clientTurnId, text: submittedInput, actionType: submittedActionType };
				// The request as sent is kept with it, for "Send again" (resendUnconfirmedTurn).
				const heldWithRequest: UnconfirmedTurn = sent.request ? { ...held, request: sent.request as unknown as Record<string, unknown> } : held;
				try {
					localStorage.setItem(unconfirmedKey(serverStoryId), encodeUnconfirmedTurn(heldWithRequest));
				} catch {
					localStorage.setItem(unconfirmedKey(serverStoryId), encodeUnconfirmedTurn(held));
				}
				if (!outcome.storyChanged) {
					unconfirmedChecks = 0;
					unconfirmedErrors = 0;
					unconfirmedErrorText = '';
					unconfirmedTurn = { ...heldWithRequest, serverStoryId, storyId: submittedStoryId };
				}
			} else {
				const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
				const unreachable = isTerminalReachabilityError(outcome.error);
				console.warn(unreachable
					? '[Turn] Story server unavailable; the move was not queued:'
					: '[Turn] Turn did not start; the move was not queued:', outcome.error);
				if (!outcome.storyChanged) {
					turnError = unreachable
						? `Couldn't reach the story server, so your move wasn't sent. ${message}`
						: `Your move couldn't start: ${message}`;
				}
			}
			onTurnClear?.();
			onTurnEnd?.('');
			return outcome.kind === 'run' && !outcome.restoreDraft;
		} finally {
			startingTurn = false;
		}
	}

	/** The mode trigger: opens the mode Menu (a popover, or a bottom sheet on phone) on the current mode; a second press closes it. */
	function openModeSheet(): void {
		modeSheetOpen = !modeSheetOpen;
		if (!modeSheetOpen) return;
		requestAnimationFrame(() => {
			document.querySelector<HTMLElement>('.mode-menu [aria-checked="true"]')?.focus({ preventScroll: true });
		});
	}

	function handleFieldFocus(): void {
		clearTimeout(fieldBlurTimer);
		fieldFocused = true;
	}

	function handleFieldBlur(): void {
		clearTimeout(fieldBlurTimer);
		fieldBlurTimer = setTimeout(() => { fieldFocused = false; }, 150);
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229 || e.repeat) return;
		// Tab completes the first matching slash command.
		if (e.key === 'Tab' && !e.shiftKey && commandSuggestions.length > 0) {
			e.preventDefault();
			chooseCommand(commandSuggestions[0]);
			return;
		}
		// Coarse-pointer devices use Shift+Enter to avoid accidental mobile submits.
		const isMobile = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
		const shouldSubmit = isMobile
			? e.key === 'Enter' && e.shiftKey
			: e.key === 'Enter' && !e.shiftKey;
		if (shouldSubmit) {
			e.preventDefault();
			handleSubmit();
		}
	}
</script>

<Sheet open={preview !== null} onClose={closePreview} title="Next turn context" subtitle="Context before GM tool observations. This inspection is read-only and does not send the turn." size="lg">
	{#if preview}
		<div class="preview">
			{#if previewIsStale}
				<Notice tone="warning">
					This preview is stale because the draft, settings, or campaign changed.
					{#snippet actions()}<Button variant="secondary" size="sm" loading={previewLoading} onclick={() => void previewNextTurn()}>Refresh</Button>{/snippet}
				</Notice>
			{/if}
			<dl class="preview-stats">
				<div><dt>Model</dt><dd class="preview-stat">{preview.model.id ?? 'Default'}</dd><dd class="ui-hint">{preview.model.capacityTokens.toLocaleString()} token capacity · {preview.model.capacitySource}</dd></div>
				<div><dt>Preparation</dt><dd class="preview-stat">{preview.preparationMs} ms</dd><dd class="ui-hint">{preview.prompt.tokenEstimate.toLocaleString()} estimated input tokens</dd></div>
				<div><dt>Budgets</dt><dd class="preview-stat">{preview.budgets.contextTokens.toLocaleString()} context</dd><dd class="ui-hint">{preview.budgets.recentDialogueTurns != null ? `${preview.budgets.recentDialogueTurns} dialogue turns` : `${preview.budgets.recentDialogueTokens.toLocaleString()} dialogue tokens`} · {preview.budgets.memoryTokens.toLocaleString()} memory tokens</dd></div>
			</dl>
			<section class="preview-section">
				<h3 class="preview-label">Request sections</h3>
				<ul class="preview-rows">
					{#each preview.selection.sections as section, index (index)}
						<li><span class="preview-row-name">{section.label}</span><span class="preview-row-value">~{section.tokens.toLocaleString()} tokens</span></li>
					{/each}
				</ul>
			</section>
			<section class="preview-section">
				<h3 class="preview-label">Selected evidence</h3>
				<ul class="preview-rows preview-evidence-list">
					{#each preview.sourceReferences.slice(0, 80) as source, index (index)}
						<li>
							<span class="preview-row-name" title={source.id}>{source.kind} · {source.id}</span>
							<span class="preview-row-value">
								<span class="preview-row-status">{source.status}</span>
								{#if source.position !== null}<Button variant="ghost" size="sm" onclick={() => openEvidence(source.position)}>Open source</Button>{/if}
							</span>
						</li>
					{:else}
						<li class="ui-hint">No source references reached the request.</li>
					{/each}
				</ul>
			</section>
			{#if evidencePosition !== null}
				<section class="preview-section preview-evidence" aria-busy={evidenceLoading}>
					<h3 class="preview-label">Original evidence near position {evidencePosition}{#if evidenceLoading}<Loader2 size={14} class="animate-spin" aria-hidden="true" />{/if}</h3>
					{#if evidenceError}
						<Notice tone="warning" variant="inline">{evidenceError}</Notice>
					{:else if evidenceEntries.length === 0 && !evidenceLoading}
						<p class="ui-hint">No visible transcript evidence was returned.</p>
					{:else}
						{#each evidenceEntries as entry, index (index)}
							<article class="preview-entry">
								<p class="ui-hint">Position {String(entry.position ?? '?')} · {String(entry.type ?? 'entry')}</p>
								<p class="preview-entry-text">{String(entry.content ?? '').slice(0, 1600)}</p>
							</article>
						{/each}
					{/if}
				</section>
			{/if}
			{#if preview.warnings.length}<Notice tone="warning">{preview.warnings.join(' ')}</Notice>{/if}
		</div>
	{/if}
</Sheet>

<div class="turn-composer">
	{#if showStatusBanner}
		<div class="turn-status" class:needs-answer={statusKind === 'awaiting_input'}>
			<div class="turn-status-row">
				<span class="turn-status-icon" aria-hidden="true">
					{#if statusKind === 'awaiting_input'}
						{#if pendingInteraction?.kind === 'roll'}<Dices size={16} />{:else}<MessageSquare size={16} />{/if}
					{:else}<Loader2 size={16} class="animate-spin" />{/if}
				</span>
				<div class="turn-status-copy">
					<strong role="status" aria-live="polite">{turnStatusTitle}</strong>
					{#if turnStatusHint}<span class="turn-status-hint">{turnStatusHint}</span>{/if}
				</div>
				{#if activeAgentRun}
					<Button variant="secondary" size="sm" icon={Square} disabled={agentBusy || !online} aria-label="Stop this turn" title={!online ? 'Reconnect to stop this turn' : 'Stop this saved turn'} onclick={stopAgentRun}>Stop</Button>
				{/if}
			</div>
			{#if sentMove}<p class="turn-status-move" title={sentMove}><span class="sr-only">Your move: </span>“{sentMove}”</p>{/if}
			{#if agentRun && activeAgentRun}
				<Disclosure quiet summary="Details" meta={`${agentRun.activity.length} ${agentRun.activity.length === 1 ? 'event' : 'events'}`} class="turn-status-details">
					<RunActivity run={agentRun} />
				</Disclosure>
			{/if}
		</div>
	{/if}

	{#if showInteractions || noticeStack.visible.length}
	<div class="turn-support">
		{#if agentRun && showInteractions}
			<div class="turn-interactions">
				{#each agentRun.interactions as interaction (interaction.id)}
					{#if interaction.kind === 'question'}
						<section class="turn-question" class:is-pending={interaction.status === 'pending'} aria-label={interaction.status === 'pending' ? 'Your choice' : 'Previous choice'}>
							<p class="question-label">{interaction.status === 'pending' ? 'Your choice' : 'Previous choice'}</p>
							<p class="question-prompt">{interaction.prompt}</p>
							{#if interaction.status === 'pending'}
								<div class="question-options">
									{#each interaction.options as option (option.id)}
										<button type="button" class="chip question-option" disabled={agentBusy || !online} onclick={() => answerAgentInteraction(interaction, { optionId: option.id })}>{option.label}</button>
									{/each}
								</div>
								{#if interaction.options_meta.allowCustom}
									<div class="question-custom">
										<input class="ui-input" aria-label="Custom answer" placeholder="Or write your own answer…" bind:value={customAnswer} maxlength="1000" />
										<Button variant="primary" size="sm" disabled={agentBusy || !online || !customAnswer.trim()} onclick={() => answerAgentInteraction(interaction, { text: customAnswer.trim() })}>Answer</Button>
									</div>
								{/if}
							{:else if interaction.status === 'answered'}
								<p class="question-answer">You chose: {answeredQuestion(interaction)}</p>
							{:else}<p class="question-closed">This question is {interaction.status}.</p>
							{/if}
						</section>
					{:else if interaction.kind === 'roll'}
						{#if interaction.status === 'pending'}
							<section class="turn-question is-pending" aria-label="Your dice roll">
								<p class="question-label">Your dice roll</p>
								<p class="question-prompt">{interaction.prompt}</p>
								<p class="ui-meta">
									{#if interaction.options_meta.targetCharacterName}<span>{String(interaction.options_meta.targetCharacterName)}</span>{/if}
									{#if interaction.options_meta.skillName}<span>{String(interaction.options_meta.skillName)}</span>{/if}
									<span>{String(interaction.options_meta.diceExpression ?? '')}</span>
								</p>
								<div class="question-actions">
									<Button variant="primary" size="sm" icon={Dices} disabled={agentBusy || !online} onclick={() => answerAgentInteraction(interaction, { roll: true })}>Roll dice</Button>
								</div>
							</section>
						{:else if interaction.status === 'answered' && readBackendDiceRoll(interaction.response)}
							<DiceRollCard actor={readBackendDiceRoll(interaction.response)?.targetCharacterName ?? 'Player'} portrait={visibleRollPortrait(story.characters, readBackendDiceRoll(interaction.response)?.targetCharacterId)} roll={readBackendDiceRoll(interaction.response)!} />
						{/if}
					{/if}
				{/each}
				{#each agentRun.rolls as gmRoll (gmRoll.call_id)}
					<DiceRollCard actor="Game Master" portrait={gmRoll.result.portraitUrl ?? null} roll={gmRoll.result} />
				{/each}
				{#each agentRun.images as image (image.call_id)}
					<SceneImage
						state={imageJobState(image.job_status, image.job_error)}
						src={image.image_result?.url?.startsWith('/api/assets/') ? image.image_result.url : null}
						assetId={image.image_result?.assetId ?? null}
						projectId={story.currentStory?.shelfId ?? null}
						gameId={story.currentStory?.serverStoryId ?? null}
						caption={image.job_status === 'complete' ? imageUsageCostLabel(image.image_usage) : null}
						error={image.job_error}
						label={image.tool === 'generateFileImage' ? 'File cover' : 'Image'}
						alt="Game Master artwork"
					/>
				{/each}
				{#each agentRun.research as item (item.call_id)}
					<ResearchEvidenceCard research={item.result} projectId={story.currentStory?.shelfId} gameId={story.currentStory?.serverStoryId} />
				{/each}
			</div>
		{/if}
		{#if noticeStack.visible.length}
			<div class="composer-notices">
				{#each noticeStack.visible as notice (notice.key)}
					{#snippet noticeActions()}
						{#if notice.importAction}
							<Button variant="primary" size="sm" loading={importingStory} disabled={!online} onclick={importLocalStory}>Import and continue</Button>
						{:else if notice.heldMoveActions}
							<Button variant="primary" size="sm" loading={resendingTurn} disabled={!online} onclick={() => void resendUnconfirmedTurn()}>Send again</Button>
							<Button variant="secondary" size="sm" disabled={resendingTurn} onclick={discardUnconfirmedTurn}>Discard</Button>
						{:else if notice.run}
							<Disclosure quiet summary="Run details" class="notice-run-details"><RunActivity run={notice.run} /></Disclosure>
						{/if}
					{/snippet}
					<Notice tone={notice.tone} title={notice.title} onDismiss={notice.dismiss} actions={notice.importAction || notice.heldMoveActions || notice.run ? noticeActions : undefined}>{notice.text}</Notice>
				{/each}
				{#if noticeStack.hidden > 0}
					<Button variant="ghost" size="sm" class="notices-toggle" onclick={() => { noticesExpanded = true; }}>Show {noticeStack.hidden} more</Button>
				{:else if noticesExpanded && composerNotices.length > 2}
					<Button variant="ghost" size="sm" class="notices-toggle" onclick={() => { noticesExpanded = false; }}>Show fewer</Button>
				{/if}
			</div>
		{/if}
	</div>
	{/if}

	{#if rewriteTarget || rewriteNote}
		<div class="rewrite-bar">
			<p class="rewrite-title"><RotateCcw size={14} aria-hidden="true" /><span>{rewriteTarget ? 'Rewriting the last reply' : 'Note for the rewritten reply'}</span></p>
			{#if rewriteTarget}<p class="ui-hint">Sending replaces that reply and takes back everything changed since it, including edits you made by hand.</p>{/if}
			<div class="rewrite-row">
				<input class="ui-input" type="text" maxlength="1000" bind:value={rewriteNote} placeholder="Note for the GM (optional): shorter, don't refuse this, keep her in the room…" aria-label="Note for the GM" onkeydown={(event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void handleSubmit(); } }} />
				<Button variant="ghost" size="sm" onclick={cancelRewrite}>Cancel</Button>
			</div>
		</div>
	{/if}

	{#if commandSuggestions.length > 0}
		<ul class="slash-menu" aria-label="Commands">
			{#each commandSuggestions as command (command.name)}
				<li>
					<button type="button" class="slash-option" onmousedown={(event) => event.preventDefault()} onclick={() => chooseCommand(command)}>
						<span class="slash-usage">{command.usage}</span>
						<span class="slash-summary">{command.summary}</span>
					</button>
				</li>
			{/each}
		</ul>
	{/if}

	{#if media.phone && needsNarrator && !resting}
		<button class="configure-model phone-configure" type="button" onclick={() => app.openSettings('models', 'gameMaster')}>Choose a narrator to play</button>
	{/if}
	<div class="action-composer" class:is-resting={resting}>
		<textarea
			bind:this={inputElement}
			value={inputValue}
			oninput={handleDraftInput}
			onkeydown={handleKeydown}
			onfocus={handleFieldFocus}
			onblur={handleFieldBlur}
			use:autoGrow={{ minRows: resting ? 1 : 2, maxRows: 8, value: inputValue }}
			placeholder={isCreativeMode ? 'Describe what happens next...' : actionConfig[actionType].placeholder}
			aria-label={isCreativeMode ? 'Story continuation' : `${actionConfig[actionType].label} input`}
			rows="2"
			class="composer-input"
		></textarea>
		<div class="composer-footer">
			{#if !isCreativeMode}
				{@const ModeIcon = actionConfig[actionType].icon}
				<Menu label="Action mode" placement="top-start" class="mode-menu" bind:open={modeSheetOpen}>
					{#snippet trigger({ props })}
						<Button variant="ghost" size="sm" icon={ModeIcon} iconEnd={ChevronDown} class="mode-trigger" aria-label="Choose action mode, currently {actionConfig[actionType].label}" {...props} onclick={openModeSheet}>{actionConfig[actionType].label}</Button>
					{/snippet}
					{#each actionTypes as type (type)}
						{@const config = actionConfig[type]}
						<MenuItem label={config.label} icon={config.icon} hint={config.placeholder} checked={actionType === type} onselect={() => selectActionType(type)} />
					{/each}
				</Menu>
			{/if}
			<div class="composer-hint">
				{#if startingTurn}
					<Loader2 size={14} class="animate-spin" aria-hidden="true" /><span>Sending your move…</span>
				{:else if previewLoading}
					<Loader2 size={14} class="animate-spin" aria-hidden="true" /><span>Preparing the context preview…</span>
				{:else if needsNarrator}
					<button class="configure-model" type="button" onclick={() => app.openSettings('models', 'gameMaster')}>Choose a narrator to play</button>
				{:else if keyboardHint}
					<span>Enter to send · Shift+Enter for a new line</span>
				{/if}
			</div>
			{#if backendTurnEnabled}
				<IconButton label="Preview context" icon={ScanSearch} class="preview-control" title="Preview the server context for this draft" disabled={!inputValue.trim() || sendBlocked || previewLoading} bind:element={previewButton} onclick={requestPreview} />
			{/if}
			{#if !showStatusBanner && activeAgentRun && agentRun?.status === 'running'}
				<Button
					variant="secondary"
					icon={Square}
					class="send-control"
					disabled={agentBusy || !online}
					title={!online ? 'Reconnect to stop this turn' : 'Stop this turn'}
					aria-label="Stop this turn"
					onclick={stopAgentRun}
				><span class="send-label">Stop</span></Button>
			{:else}
				<Button
					variant="primary"
					iconEnd={Send}
					class="send-control"
					loading={agentRun?.status === 'committing'}
					disabled={!inputValue.trim() || sendBlocked}
					title={localOnlyStory ? 'Import this story to keep playing' : !online ? 'Reconnect to send' : storyServerUnavailable ? 'Story server unavailable' : story.hydratingWorld ? 'Memory is still loading' : unconfirmedTurn ? 'Confirming your previous move' : agentBusy ? 'Updating your turn' : activeAgentRun || agentRestoring ? turnStatusTitle : 'Send'}
					aria-label="Send turn"
					onclick={handleSubmit}
				><span class="send-label">Send</span></Button>
			{/if}
		</div>
	</div>
</div>

<style>
	.turn-composer { display: flex; flex-direction: column; gap: var(--space-2); max-height: min(65dvh, calc(var(--visual-viewport-height, 100dvh) * .65)); }

	/* Status line: only while a turn is in progress. */
	.turn-status { display: grid; flex-shrink: 0; gap: var(--space-1); padding: 0 var(--space-1); }
	.turn-status-row { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
	.turn-status-icon { display: grid; flex-shrink: 0; place-items: center; width: 28px; height: 28px; border-radius: var(--r-md); background: var(--accent-soft); color: var(--text-accent); }
	.turn-status-copy { display: grid; flex: 1 1 auto; gap: 1px; min-width: 0; }
	.turn-status-copy strong { color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.turn-status-hint { overflow: hidden; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); text-overflow: ellipsis; white-space: nowrap; }
	.turn-status-move { margin: 0; overflow: hidden; padding-left: 40px; color: var(--text-muted); font: italic var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); text-overflow: ellipsis; white-space: nowrap; }
	.turn-status :global(.turn-status-details) { padding-left: 40px; }
	/* The status line does not shrink, so the run's Details scroll in their own box and the field, Send and a
	   pending question stay on screen. */
	.turn-status :global(.turn-status-details > .disclosure-body) { max-height: min(12rem, calc(var(--visual-viewport-height, 100dvh) * .2)); overflow-y: auto; overscroll-behavior: contain; }

	/* Questions, rolls and in-run cards, then the notice stack; they scroll before the field shrinks. */
	.turn-support { display: grid; gap: var(--space-2); min-height: 0; max-height: min(32dvh, 20rem); overflow-y: auto; overscroll-behavior: contain; }
	.turn-interactions { display: grid; gap: var(--space-2); }
	.turn-question { display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); }
	.turn-question.is-pending { box-shadow: inset 2px 0 0 var(--accent-line); }
	.turn-question p { margin: 0; overflow-wrap: anywhere; }
	.question-label { color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.question-prompt { color: var(--text-primary); font: var(--weight-regular) 0.9375rem / var(--lh-ui) var(--font-ui); }
	.question-options { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-2); }
	.question-option { font-size: var(--fs-13); white-space: normal; }
	.question-custom { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-2); }
	.question-custom .ui-input { flex: 1 1 auto; min-width: 0; }
	.question-actions { margin-top: var(--space-2); }
	.question-answer { color: var(--text-secondary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.question-closed { color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	/* Rewrite mode: the next send replaces the latest reply. */
	.rewrite-bar { display: grid; flex-shrink: 0; gap: var(--space-1); padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3); box-shadow: inset 2px 0 0 var(--accent-line); }
	.rewrite-bar p { margin: 0; }
	.rewrite-title { display: flex; align-items: center; gap: var(--space-2); color: var(--text-secondary); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.rewrite-row { display: flex; align-items: center; gap: var(--space-2); }
	.rewrite-row .ui-input { flex: 1 1 auto; min-width: 0; }
	.composer-notices { display: grid; gap: var(--space-2); }
	.composer-notices :global(.notice-run-details) { width: 100%; }
	.composer-notices :global(.notices-toggle) { justify-self: start; }

	/* The field card, aligned to the reader column by the dock. */
	.action-composer { display: grid; flex-shrink: 0; grid-template-columns: minmax(0, 1fr); min-width: 0; border: var(--border-w) solid var(--border-primary); border-radius: var(--r-lg); background: var(--bg-secondary); transition: border-color var(--dur-1) var(--ease-out); }
	.action-composer:focus-within { border-color: var(--accent-line); }
	/* autoGrow grows the field up to 8 rows, but never past this share of the visible viewport (the phone keyboard
	   shrinks it), so the footer row with Send always fits under the dock's cap. */
	.composer-input { display: block; width: 100%; min-width: 0; max-height: min(13rem, max(3.5rem, calc(var(--visual-viewport-height, 100dvh) * .28))); resize: none; padding: 12px 14px 4px; border: 0; background: transparent; color: var(--text-primary); font: var(--weight-regular) 0.9375rem / 1.6 var(--font-ui); outline: none; }
	.composer-input::placeholder { color: var(--text-muted); }
	.composer-footer { display: flex; align-items: center; gap: var(--space-2); min-width: 0; min-height: 40px; padding: 0 var(--space-2) var(--space-2); }
	.composer-hint { display: flex; flex: 1 1 auto; align-items: center; gap: 6px; min-width: 0; overflow: hidden; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); white-space: nowrap; }
	.composer-hint span { overflow: hidden; text-overflow: ellipsis; }
	.action-composer :global(.mode-trigger) { flex-shrink: 0; }
	.action-composer :global(.send-control) { flex-shrink: 0; }

	/* Long mode hints shrink before the mode names do. The popover gets a wider cap; the phone sheet stays full width. */
	:global(.ui-menu.mode-menu:not(.ui-menu--sheet)) { max-width: min(26rem, calc(100vw - 16px)); }
	:global(.mode-menu .ui-menu-item-label) { flex: 0 0 auto; }
	:global(.mode-menu .ui-menu-item-hint) { flex: 1 1 auto; min-width: 0; overflow: hidden; text-align: right; text-overflow: ellipsis; white-space: nowrap; }

	@media (max-width: 639px) {
		.composer-input { padding-inline: 12px; font-size: var(--fs-16); }
		.send-label { display: none; }
		.action-composer :global(.send-control) { gap: 0; min-width: var(--tap); padding: 0 12px; }
		.question-options { display: grid; }
		/* At rest (empty, unfocused): one 48px row, [Do ▾] [field] [Send]. It expands on focus. */
		.action-composer.is-resting { grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; min-height: 48px; padding: 0 2px; }
		.action-composer.is-resting .composer-footer { display: contents; }
		.action-composer.is-resting :global(.mode-trigger) { grid-row: 1; grid-column: 1; }
		.action-composer.is-resting .composer-input { grid-row: 1; grid-column: 2; padding: 10px 8px; }
		.action-composer.is-resting :global(.send-control) { grid-row: 1; grid-column: 3; }
		.action-composer.is-resting .composer-hint,
		.action-composer.is-resting :global(.preview-control) { display: none; }
	}
	@media (max-height: 600px) {
		.turn-status-hint, .turn-status-move { display: none; }
		.turn-support { max-height: 24dvh; }
		.composer-input { max-height: min(5rem, max(3.5rem, calc(var(--visual-viewport-height, 100dvh) * .28))); }
	}

	/* Preview context sheet */
	.preview { display: grid; gap: var(--space-5); min-width: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); }
	.preview p { margin: 0; }
	.preview-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--space-4); margin: 0; }
	.preview-stats > div { display: grid; gap: 2px; min-width: 0; }
	.preview-stats dt { color: var(--text-muted); font-size: var(--fs-12); }
	.preview-stats dd { margin: 0; overflow-wrap: anywhere; }
	.preview-stat { color: var(--text-primary); font-size: var(--fs-16); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; }
	.preview-section { display: grid; gap: var(--space-2); min-width: 0; }
	.preview-label { display: flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.preview-rows { display: grid; grid-template-columns: minmax(0, 1fr); margin: 0; padding: 0; list-style: none; }
	/* min-width: 0 lets the name column ellipsize, so the status and Open source stay in view on a phone. */
	.preview-rows > li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-width: 0; min-height: 32px; box-shadow: inset 0 -1px 0 var(--border-secondary); }
	.preview-rows > li:last-child { box-shadow: none; }
	.preview-evidence-list { max-height: 16rem; overflow-y: auto; }
	.preview-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.preview-row-value { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-2); color: var(--text-primary); font-variant-numeric: tabular-nums; }
	.preview-row-status { color: var(--text-muted); font-size: var(--fs-12); }
	.preview-evidence { padding: var(--space-3); border-radius: var(--r-md); background: var(--bg-secondary); }
	.preview-entry { display: grid; gap: 2px; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); }
	.preview-entry-text { color: var(--text-secondary); font-size: var(--fs-12); white-space: pre-wrap; overflow-wrap: anywhere; }

	@media (prefers-reduced-motion: reduce) { .turn-composer :global(.animate-spin) { animation: none; } }
	/* Slash-command autocomplete: thumb-sized rows above the field. */
	.slash-menu { display: grid; gap: 2px; margin: 0 0 var(--space-2); padding: var(--space-1); list-style: none; border: var(--border-w) solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); }
	.slash-option { display: grid; gap: 2px; width: 100%; min-height: var(--tap, 44px); padding: var(--space-2) var(--space-3); border-radius: var(--r-md); text-align: left; }
	.slash-option:hover, .slash-option:focus-visible { background: var(--tint-1); }
	.slash-usage { color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-mono); }
	.slash-summary { color: var(--text-muted); font-size: var(--fs-12); }

	.action-composer { background: linear-gradient(130deg, var(--bg-secondary), var(--well)); border-radius: 14px; border: 1px solid var(--story-rule); box-shadow: var(--elevation-card); }
	.action-composer:focus-within { border-color: var(--text-accent); box-shadow: 0 0 0 3px var(--accent-soft); }
	.composer-input { line-height: 1.65; }
	.configure-model { color: var(--text-accent); font-size: var(--fs-12); text-align: left; overflow: hidden; text-overflow: ellipsis; }
	.configure-model:hover { text-decoration: underline; }
	.phone-configure { min-height: 28px; }
	@media (max-width: 639px) { .composer-hint .configure-model { display: none; } }
</style>
