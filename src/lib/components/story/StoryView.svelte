<script lang="ts">
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { ai } from '$lib/services/ai';
	import { uuid } from '$lib/utils/uuid';
	import { displayText } from '$lib/utils/displayText';
	import { publicCharacterDescription } from '$lib/utils/characterText';
	import { imageUsageCostLabel } from '$lib/utils/imageUsage';
	import ActionInput from './ActionInput.svelte';
	import AssistantPanel from '$lib/components/content/AssistantPanel.svelte';
	import DiceRollCard from './DiceRollCard.svelte';
	import ResearchEvidenceCard from './ResearchEvidenceCard.svelte';
	import { agentHistoryNarrationEntries, getBackendAgentHistory, narrationTurnId, readBackendDiceRoll, requestBackendSceneImage, visibleRollPortrait, type BackendAgentHistory, type BackendDiceRoll, type BackendImageJob, type BackendResearchTool } from '$lib/services/backendAgentRuns';
	import TurnDetails from './TurnDetails.svelte';
	import { stateTrackingNotice } from './stateTrackingNotice';
	import MessageActions from './MessageActions.svelte';
	import SceneImage, { imageJobState } from './SceneImage.svelte';
	import WorldPanel from './WorldPanel.svelte';
	import WorldClockChip from './WorldClockChip.svelte';
	import SceneCast from './SceneCast.svelte';
	import { dialogueSpeakerNames, dropBrokenSpeakerPortrait, releaseSpeakerPortraitUrls, speakerPortraitOptions } from './sceneCast';
	import { entityVisibilityIndex } from './world/playerVisibility';
	import StoryMemoryPanel from '$lib/components/memory/StoryMemoryPanel.svelte';
	import WorldExplorer from '$lib/components/database/WorldExplorer.svelte';
	import MapFramework from '$lib/components/map/MapFramework.svelte';
	import { exportChapterMemory, exportStoryJson, exportWikiVault } from './storyExports';
	import { SCROLL_FOLLOW_THRESHOLD, arrivalScrollTop, firstNewEntryId, nextTuckState, pickReadingAnchor, readingAnchorShift, type ReadingAnchor, type TurnStartMark } from './readerScroll';
	import { DEFAULT_CONTROL_SURFACE_ENTRY_WINDOW } from '$lib/stores/promptEntries';
	import { deleteStoryEverywhere } from '$lib/services/serverStories';
	import { formatNarrative, type FormatNarrativeOptions } from '$lib/utils/narrativeHtml';
	import { gmTurnReceiptSchema, turnContextReceiptSchema, type GmTurnReceipt } from '$lib/contracts/memory';
	import { Button, ConfirmDialog, Field, IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, Meter, Notice, Sheet, media, sentinel } from '$lib/components/ui';
	import { ArrowLeft, ArrowDown, Compass, Dices, Loader2, Image, Download, FileArchive, Focus, Minimize2, PenLine, Trash2, EllipsisVertical, ScrollText, Settings, Sparkles } from 'lucide-svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { tick, onDestroy, onMount, untrack } from 'svelte';
	import type { Suggestion } from '$lib/services/ai/sdk/schemas/suggestions';
	import type { StoryEntry } from '$lib/types';


	let scrollContainer = $state<HTMLDivElement | null>(null);
	/** A turn request is in flight; the composer shows run progress once the server accepts it. */
	let turnStarting = $state(false);
	let readerNearBottom = $state(true);
	let showLatestButton = $state(false);
	let suggestions = $state<Suggestion[]>([]);
	let suggestionsLoading = $state(false);
	let suggestionRequestId = 0;
	let enrichmentRequestId = 0;
	let imageRequestId = 0;
	let enrichmentStoryId = '';
	let activeTurnStoryId = '';
	/** The last passage on screen when a turn was sent; the turn's own text starts right after it. Null until a turn is sent from this page. */
	let turnStartMark: TurnStartMark = null;
	let agentHistory = $state<BackendAgentHistory>({ interactions: [], rolls: [], images: [], research: [] });
	let agentHistoryRequest = 0;
	let initialScrollStoryId = '';

	// Service output states
	let sceneImageUrl = $state<string | null>(null);
	let loadingImage = $state(false);
	let imageError = $state<string | null>(null);
	let enrichmentErrors = $state<string[]>([]);

	// Story chrome: header, ⋮ menu, Story details and Delete
	let exporting = $state(false);
	let storyActionError = $state('');
	let headerSaving = $state(false);
	let headerError = $state('');
	let loreDirty = $state(false);
	let navigationNotice = $state('');
	let confirmDeleteOpen = $state(false);
	let deleting = $state(false);
	let headerEditorOpen = $state(false);
	let headerDraft = $state('');
	let titleDraft = $state('');
	let descriptionDraft = $state('');
	/** A hairline under the header once the transcript has scrolled beneath it. */
	let headerScrolled = $state(false);
	let lastScrollTop = 0;
	let tuckDistance = 0;
	let suppressTuckUntil = 0;
	const wide = new MediaQuery('(min-width: 1024px)');
	let actionsTrigger = $state<HTMLButtonElement | null>(null);
	let exitFocusButton = $state<HTMLButtonElement | null>(null);
	const transcriptDeleteNotice = 'This only removes transcript text. World state, memories, and plot plans are not rewound. Use a saved context checkpoint to restore earlier state.';
	let messageControlError = $state<string | null>(null);
	/** A transcript delete waiting for confirmation; the dialog shows transcriptDeleteNotice word for word. */
	let pendingTranscriptDelete = $state<{ entry: StoryEntry; scope: 'one' | 'from' } | null>(null);
	/** Outlives the pending delete so the dialog keeps its title while it closes. */
	let transcriptDeleteScope = $state<'one' | 'from'>('one');
	let transcriptDeleting = $state(false);
	/** Which passages have Turn details open, by entry id. */
	let turnDetailsOpen = $state<Record<string, boolean>>({});
	/** Older passages auto-load only after the reader has scrolled up, never on first render. */
	let readerScrolledUp = false;
	let olderLoadInFlight = $state(false);
	/** The passage at the top of the reader, measured just before older passages change the DOM. */
	let olderAnchor: ReadingAnchor | null = null;
	const OLDER_PAGE = 80;
	/**
	 * Server stories keep at most DEFAULT_CONTROL_SURFACE_ENTRY_WINDOW passages loaded; a page past it unloads the
	 * newest. Auto-loading only fills the room left, so reading back never drops the latest passages unasked.
	 */
	const olderRoom = $derived(story.currentStory?.serverStoryId ? Math.max(0, DEFAULT_CONTROL_SURFACE_ENTRY_WINDOW - story.entries.length) : OLDER_PAGE);
	let workspaceTab = $derived(app.storyTab);
	async function focusStorySource(entryId: string) {
		const gameId = story.currentStory?.serverStoryId;
		if (!app.selectStoryTab('play')) return;
		while (gameId && story.currentStory?.serverStoryId === gameId && !story.entries.some(entry => entry.id === entryId) && story.hasOlderEntries) {
			const oldestPosition = story.entries[0]?.position;
			await story.loadOlderEntries();
			if (story.entries[0]?.position === oldestPosition) break;
		}
		if (story.currentStory?.serverStoryId !== gameId) return;
		requestAnimationFrame(() => {
			const target = document.getElementById(`story-entry-${entryId}`);
			if (!target) {
				storyActionError = 'The cited entry is not in the loaded transcript.';
				return;
			}
			target.scrollIntoView({ block: 'center', behavior: 'smooth' });
			target.focus({ preventScroll: true });
		});
	}
	function openAssistantStorySource(entryId: string) {
		storyUi.assistantOpen = false;
		void focusStorySource(entryId);
	}
	let online = $state(true);

	function invalidateEnrichments(): void {
		enrichmentRequestId += 1;
		imageRequestId += 1;
		suggestionRequestId += 1;
		suggestions = [];
		suggestionsLoading = false;
		sceneImageUrl = null;
		loadingImage = false;
		imageError = null;
		enrichmentErrors = [];
	}

	/** The three ⋮ › Export items; a failure shows as a danger notice under the header. */
	async function handleExport(kind: 'json' | 'wiki' | 'chapters') {
		const current = story.currentStory;
		if (!current || exporting) return;
		exporting = true;
		storyActionError = '';
		try {
			if (kind === 'json') await exportStoryJson(current.id);
			else if (kind === 'wiki') await exportWikiVault(current);
			else await exportChapterMemory(current);
		} catch (e) {
			console.error('Export failed:', e);
			storyActionError = `Export failed: ${e instanceof Error ? e.message : 'Please try again.'}`;
		}
		exporting = false;
	}

	function openHeaderEditor() {
		storyUi.assistantOpen = false;
		headerError = '';
		titleDraft = story.currentStory?.title ?? '';
		headerDraft = story.currentStory?.headerPrompt ?? '';
		descriptionDraft = story.currentStory?.description ?? '';
		headerEditorOpen = true;
	}

	/** Focus mode hides the header, so focus moves between ⋮ and the floating Exit focus button. */
	function toggleFocusMode() {
		const entering = !storyUi.focusMode;
		void storyUi.toggleFocus();
		void tick().then(() => (entering ? exitFocusButton : actionsTrigger)?.focus({ preventScroll: true }));
	}

	// The Sheet returns focus to whatever opened it (the ⋮ trigger).
	function closeHeaderEditor() {
		if (headerSaving) return;
		headerEditorOpen = false;
	}

	async function saveHeaderPrompt() {
		if (!story.currentStory || headerSaving) return;
		headerSaving = true;
		headerError = '';
		try {
			await story.updateStoryDetails({ title: titleDraft, headerPrompt: headerDraft, description: descriptionDraft });
			headerSaving = false;
			closeHeaderEditor();
		} catch (error) {
			headerError = error instanceof Error ? error.message : 'Could not save story details. Please retry.';
		} finally {
			headerSaving = false;
		}
	}

	async function handleDelete() {
		if (!story.currentStory) return;
		const currentStory = story.currentStory;
		await deleteStoryEverywhere(currentStory);
		story.clear();
		app.closeStory();
	}

	async function confirmDelete() {
		if (deleting) return;
		deleting = true;
		storyActionError = '';
		try {
			await handleDelete();
		} catch (error) {
			storyActionError = `Delete failed: ${error instanceof Error ? error.message : 'Please try again.'}`;
		} finally {
			deleting = false;
			confirmDeleteOpen = false;
		}
	}

	function handleDeleteEntry(entry: StoryEntry) {
		messageControlError = null;
		transcriptDeleteScope = 'one';
		pendingTranscriptDelete = { entry, scope: 'one' };
	}

	/** The latest reply, when a player move sits directly before it on a server story: the one reply Rewrite can replace. */
	const rewritableEntryId = $derived.by(() => {
		const narration = story.entries.at(-1);
		const move = story.entries.at(-2);
		return story.currentStory?.serverStoryId && narration?.type === 'narration' && move?.type === 'user_action' ? narration.id : null;
	});

	/** Hands the move behind a reply to the composer, which sends it again in place of that reply. */
	function handleRewriteEntry(entry: StoryEntry) {
		const move = story.entries.at(-2);
		if (entry.id !== rewritableEntryId || !move) return;
		messageControlError = null;
		const recorded = (entry.metadata as Record<string, unknown> | null | undefined)?.actionType;
		window.dispatchEvent(new CustomEvent('mtherios:inject-input', { detail: {
			text: move.content, actionType: typeof recorded === 'string' ? recorded : undefined, rewrite: { entryId: entry.id },
		} }));
	}

	function handleDeleteFromEntry(entry: StoryEntry) {
		messageControlError = null;
		transcriptDeleteScope = 'from';
		pendingTranscriptDelete = { entry, scope: 'from' };
	}

	async function confirmTranscriptDelete() {
		const pending = pendingTranscriptDelete;
		if (!pending || transcriptDeleting) return;
		transcriptDeleting = true;
		try {
			if (pending.scope === 'one') await story.deleteEntry(pending.entry.id);
			else await story.deleteEntriesFromPosition(pending.entry.position);
			invalidateEnrichments();
		} catch (e) {
			messageControlError = e instanceof Error ? e.message : pending.scope === 'one' ? 'Failed to delete message.' : 'Failed to delete transcript range.';
		} finally {
			transcriptDeleting = false;
			pendingTranscriptDelete = null;
		}
		// The deleted row took its ⋯ button with it, so focus returns to the transcript.
		void tick().then(() => {
			if (document.activeElement === document.body || document.activeElement === null) scrollContainer?.focus({ preventScroll: true });
		});
	}

	async function generateSceneImage() {
		const originStoryId = story.currentStory?.id;
		if (loadingImage || !originStoryId || story.entries.length === 0) return;
		const requestId = ++imageRequestId;
		loadingImage = true;
		sceneImageUrl = null;
		imageError = null;
		try {
			const generated = await generateServerSceneImage(uuid());
			if (requestId === imageRequestId && story.currentStory?.id === originStoryId) {
				sceneImageUrl = generated.imageResult.url ?? null;
				await refreshImageHistory();
			}
		} catch (e) {
			if (requestId !== imageRequestId || story.currentStory?.id !== originStoryId) return;
			console.error('Image generation failed:', e);
			imageError = e instanceof Error ? e.message : 'Image generation failed.';
		}
		if (requestId === imageRequestId && story.currentStory?.id === originStoryId) {
			loadingImage = false;
			scrollToBottom();
		}
	}

	async function generateServerSceneImage(callId: string) {
		const current = story.currentStory;
		const narration = story.entries.filter(entry => entry.type === 'narration').at(-1);
		const clientTurnId = narrationTurnId(narration);
		if (!current?.serverStoryId || !current.shelfId || !clientTurnId) throw new Error('A saved game turn is required for a server image.');
		return requestBackendSceneImage({ projectId: current.shelfId,
			gameId: current.serverStoryId, clientTurnId, callId });
	}

	async function refreshImageHistory() {
		const gameId = historyGameId;
		const request = ++agentHistoryRequest;
		const turnIds = JSON.parse(visibleAgentTurnKey) as string[];
		if (!gameId || !turnIds.length) return;
		const value = await getBackendAgentHistory(gameId, turnIds);
		if (request === agentHistoryRequest && gameId === historyGameId) agentHistory = value;
	}

	const isAdventure = $derived(story.storyMode === 'adventure');
	const visibleEntries = $derived(story.entries);
	const historyGameId = $derived(story.currentStory?.serverStoryId ?? '');
	const agentNarrationEntries = $derived(agentHistoryNarrationEntries(story.entries));
	const visibleAgentTurnKey = $derived(JSON.stringify([...agentNarrationEntries.keys()]));
	$effect(() => {
		const gameId = historyGameId;
		const turnKey = visibleAgentTurnKey;
		const request = ++agentHistoryRequest;
		agentHistory = { interactions: [], rolls: [], images: [], research: [] };
		const turnIds = JSON.parse(turnKey) as string[];
		if (!gameId || !turnIds.length) return;
		void getBackendAgentHistory(gameId, turnIds).then(value => {
			if (request === agentHistoryRequest) agentHistory = value;
		}).catch(error => console.warn('[StoryView] Agent interaction history unavailable:', error));
	});
	type HistoryCard = { kind: 'roll'; actor: string; roll: BackendDiceRoll } | { kind: 'question'; prompt: string; answer: string } | { kind: 'image'; image: BackendImageJob } | { kind: 'research'; research: BackendResearchTool['result'] };
	const historyCards = $derived.by(() => {
		const cards = new Map<string, HistoryCard[]>();
		const add = (turnId: string, card: HistoryCard) => {
			const key = agentNarrationEntries.get(turnId);
			if (!key) return;
			cards.set(key, [...(cards.get(key) ?? []), card]);
		};
		for (const item of agentHistory.interactions) {
			if (item.kind === 'roll') {
				const roll = readBackendDiceRoll(item.response);
				if (roll) add(item.client_turn_id, { kind: 'roll', actor: roll.targetCharacterName ?? 'Player', roll });
			} else {
				const response = item.response && typeof item.response === 'object' ? item.response as { optionId?: string; text?: string } : {};
				const answer = response.text ?? item.options.find(option => option.id === response.optionId)?.label ?? '';
				if (answer) add(item.client_turn_id, { kind: 'question', prompt: item.prompt, answer });
			}
		}
		for (const item of agentHistory.rolls) add(item.client_turn_id, { kind: 'roll', actor: 'Game Master', roll: item.result });
		for (const item of agentHistory.images) add(item.client_turn_id, { kind: 'image', image: item });
		for (const item of agentHistory.research) add(item.client_turn_id, { kind: 'research', research: item.result });
		return cards;
	});
	const currentLocation = $derived(story.locations.find(location => location.current) ?? null);
	/** The reader is a player surface: [secret], [hidden] and [gm-only] notes stay in the GM view. */
	const openingDescription = $derived(story.protagonist ? displayText(publicCharacterDescription(story.protagonist)) : '');
	/** In-world time: the server clock's label; browser-only saves keep their stored time. */
	const worldTime = $derived.by(() => {
		const canonical = story.campaignProjection?.story.currentWorldTime;
		if (typeof canonical === 'string' && canonical.trim()) return canonical.trim();
		const value = story.currentStory?.timeTracker;
		if (!value) return null;
		return `Day ${value.years ? `${value.years}·` : ''}${value.days}, ${String(value.hours).padStart(2, '0')}:${String(value.minutes).padStart(2, '0')}`;
	});
	const visibleMeters = $derived(story.currentStory?.meters?.filter(meter => meter.visible) ?? []);
	const canAssist = $derived(Boolean(story.currentStory?.serverStoryId && story.currentStory?.shelfId));
	const connection = $derived.by(() => {
		if (!online) return { state: 'offline', label: 'Offline', dot: 'is-error' };
		if (!story.currentStory?.serverStoryId) return { state: 'local', label: 'Browser only', dot: 'is-off' };
		return story.engineStreamStatus.connected
			? { state: 'connected', label: 'Connected', dot: 'is-ready' }
			: { state: 'reconnecting', label: 'Reconnecting', dot: 'is-warn' };
	});
	/** The phone tab bar sits under the composer; without it the composer takes the safe-area padding. */
	/** Focus mode is for reading: it applies on the Story tab only. */
	const focusActive = $derived(storyUi.focusMode && workspaceTab === 'play');
	const tabBarShowing = $derived(media.phone && !focusActive && !storyUi.chromeTucked);
	const detailsDirty = $derived(headerDraft !== (story.currentStory?.headerPrompt ?? '') || titleDraft !== (story.currentStory?.title ?? '') || descriptionDraft !== (story.currentStory?.description ?? ''));
	const deleteNotice = $derived(story.currentStory?.serverStoryId
		? 'The story moves to the Library trash, where you can restore it.'
		: 'This story is saved only in this browser. Deleting it cannot be undone.');
	/** The reader is player-facing: a hidden character is not a speaker it may name (sceneCast.ts). */
	const dialogueSpeakers = $derived(dialogueSpeakerNames(story.protagonist?.name, story.characters, entityVisibilityIndex(story.campaignProjection?.entities)));
	/**
	 * A portrait beside each speaker's first line in a passage, only for characters the player may know (sceneCast.ts).
	 * Off with the reader preference "Portraits in the story".
	 */
	const narrativeOptions = $derived<FormatNarrativeOptions>(speakerPortraitOptions(settings.uiSettings.storyPortraits !== false, story.characters, entityVisibilityIndex(story.campaignProjection?.entities)));
	// The blob: addresses made for uploaded portraits are freed with the reader.
	onDestroy(releaseSpeakerPortraitUrls);

	function getGmTurnReceipt(entry: StoryEntry): GmTurnReceipt | null {
		const metadata = entry.metadata as unknown as Record<string, unknown> | null;
		const parsed = gmTurnReceiptSchema.safeParse(metadata?.gmTurnReceipt);
		return parsed.success ? parsed.data : null;
	}

	function getTurnContextReceipt(entry: StoryEntry) {
		const metadata = entry.metadata as unknown as Record<string, unknown> | null;
		const parsed = turnContextReceiptSchema.safeParse(metadata?.contextReceipt);
		return parsed.success ? parsed.data : null;
	}

	/** The finished run shown in its passage's Turn details: the newest narration, matched by client turn id. */
	const lastRunEntryId = $derived(storyUi.lastRun && historyGameId && storyUi.lastRun.gameId === historyGameId
		? agentNarrationEntries.get(storyUi.lastRun.clientTurnId) ?? null
		: null);
	const newestNarrationId = $derived(story.entries.findLast(entry => entry.type === 'narration')?.id ?? null);
	// Shown above the story when the newest turns all failed to save their state (stateTrackingNotice.ts).
	const stateTracking = $derived(stateTrackingNotice(story.entries.filter(entry => entry.type === 'narration').slice(-12).map(getGmTurnReceipt)));

	/**
	 * Older passages load as the reader scrolls toward the top: one request at a time. The reading position is kept
	 * by the anchor effects below, measured when the passages change rather than before the request, so scrolling
	 * during the request is not undone. The button can load past the window's room (unloading the newest passages).
	 */
	async function loadOlderPassages(source: 'auto' | 'button' = 'auto') {
		if (!scrollContainer || olderLoadInFlight || story.loadingOlderEntries || !story.hasOlderEntries) return;
		if (source === 'auto' && olderRoom === 0) return;
		olderLoadInFlight = true;
		try {
			await story.loadOlderEntries(olderRoom > 0 ? Math.min(OLDER_PAGE, olderRoom) : OLDER_PAGE);
		} catch (error) {
			console.warn('[StoryView] Older passages unavailable:', error);
		} finally {
			olderAnchor = null;
			olderLoadInFlight = false;
		}
	}

	function measureReadingAnchor(container: HTMLElement): ReadingAnchor | null {
		const viewportTop = container.getBoundingClientRect().top;
		const rows = [...container.querySelectorAll<HTMLElement>('.story-entry[id]')].map(element => {
			const rect = element.getBoundingClientRect();
			return { id: element.id, top: rect.top, bottom: rect.bottom };
		});
		return pickReadingAnchor(rows, viewportTop);
	}

	// While older passages load, measure the top passage right before the transcript changes...
	$effect.pre(() => {
		void story.entries;
		const container = scrollContainer;
		if (!olderLoadInFlight || !container) return;
		olderAnchor = untrack(() => measureReadingAnchor(container));
	});

	// ...and put it back where it was once the DOM has changed (older passages added above, or newest ones unloaded).
	$effect(() => {
		void story.entries;
		const container = scrollContainer;
		const anchor = olderAnchor;
		if (!anchor || !container) return;
		olderAnchor = null;
		untrack(() => {
			const element = container.querySelector<HTMLElement>(`[id="${CSS.escape(anchor.id)}"]`);
			if (!element) return;
			const shift = readingAnchorShift(anchor, element.getBoundingClientRect().top, container.getBoundingClientRect().top);
			if (!shift) return;
			// Keeping the offset is not a downward scroll, so the phone tab bar stays put.
			suppressTuckUntil = performance.now() + 500;
			container.scrollTop += shift;
		});
	});

	function updateReaderPosition() {
		if (!scrollContainer) return;
		const scrollTop = scrollContainer.scrollTop;
		const distanceFromBottom = scrollContainer.scrollHeight - scrollTop - scrollContainer.clientHeight;
		readerNearBottom = distanceFromBottom <= SCROLL_FOLLOW_THRESHOLD;
		showLatestButton = !readerNearBottom;
		headerScrolled = scrollTop > 0;
		// The phone tab bar tucks while the reader scrolls down through older passages, and comes back on any
		// upward scroll or near the end of the transcript. nextTuckState leaves a band for the bar's own height.
		const delta = scrollTop - lastScrollTop;
		lastScrollTop = scrollTop;
		if (delta < 0) readerScrolledUp = true;
		const next = nextTuckState({ tucked: storyUi.chromeTucked, distance: tuckDistance }, { delta, distanceFromBottom, suppressed: performance.now() <= suppressTuckUntil });
		tuckDistance = next.distance;
		if (storyUi.chromeTucked !== next.tucked) storyUi.chromeTucked = next.tucked;
	}

	async function scrollToBottom(behavior: ScrollBehavior = 'smooth', force = false) {
		await tick();
		if (!scrollContainer) return;
		if (!force && (!settings.uiSettings.autoScroll || !readerNearBottom)) {
			showLatestButton = true;
			return;
		}
		suppressTuckUntil = performance.now() + 1000;
		scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior });
		readerNearBottom = true;
		showLatestButton = false;
	}

	/** A turn's text arrived: bring its first line into view (readerScroll.arrivalScrollTop) when the reader was following the end. */
	async function scrollToTurnStart() {
		// Used once: a later turn that was not sent from this page must not start from this one.
		const mark = turnStartMark;
		turnStartMark = null;
		await tick();
		const container = scrollContainer;
		if (!container) return;
		if (!settings.uiSettings.autoScroll || !readerNearBottom) {
			showLatestButton = true;
			return;
		}
		// A turn recovered after a relaunch has no mark: its start is unknown and the reader goes to the end.
		const firstNewId = firstNewEntryId(story.entries.map(entry => entry.id), mark);
		const element = firstNewId ? document.getElementById(`story-entry-${firstNewId}`) : null;
		const firstNewOffsetTop = element ? element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop : null;
		const top = arrivalScrollTop({ clientHeight: container.clientHeight, scrollHeight: container.scrollHeight, firstNewOffsetTop });
		suppressTuckUntil = performance.now() + 1000;
		// Set before the scroll events arrive, so the follow-up scroll after images and suggestions does not jump to the end.
		readerNearBottom = container.scrollHeight - container.clientHeight - top <= SCROLL_FOLLOW_THRESHOLD;
		showLatestButton = !readerNearBottom;
		container.scrollTo({ top, behavior: media.reducedMotion ? 'auto' : 'smooth' });
	}

	function handleTurnStart() {
		activeTurnStoryId = story.currentStory?.id ?? '';
		turnStartMark = { lastEntryId: story.entries.at(-1)?.id ?? null };
		enrichmentRequestId += 1;
		imageRequestId += 1;
		suggestionRequestId += 1;
		suggestions = [];
		suggestionsLoading = false;
		turnStarting = true;
		story.beginGmActivity();
		// Don't clear sceneImageUrl here — leave the previous scene visible
		// until the new image actually arrives (or image gen is disabled,
		// in which case the user keeps their last scene). The user has an
		// explicit dismiss button (×) on the image card if they want to clear.
		scrollToBottom('auto');
	}

	async function handleTurnEnd(fullText: string) {
		const originStoryId = activeTurnStoryId;
		const requestId = enrichmentRequestId;
		turnStarting = false;
		story.clearGmActivity();
		if (fullText.trim()) void scrollToTurnStart();
		else scrollToBottom('auto');
		if (!fullText.trim() || !originStoryId || story.currentStory?.id !== originStoryId) return;
		const isCurrentRequest = () => requestId === enrichmentRequestId && story.currentStory?.id === originStoryId;

		// The server already saved the turn. Here we run only optional UI enrichment in parallel.
		const errors: string[] = [];
		const jobs: Promise<void>[] = [];

		const imageMode = settings.uiSettings.imageGenerationMode ?? story.currentStory?.settings?.imageGenerationMode;
		if (imageMode && imageMode !== 'none') {
			const currentImageRequestId = ++imageRequestId;
			jobs.push(
				(async () => {
					try {
						const narration = story.entries.filter(entry => entry.type === 'narration').at(-1);
						if (!narration) return;
						await generateServerSceneImage(`automatic-scene-${narrationTurnId(narration)}`);
						if (isCurrentRequest() && currentImageRequestId === imageRequestId) await refreshImageHistory();
					} catch (e) {
						errors.push(`ImageGen: ${e}`);
					}
				})()
			);
		}

		const suggestionsConfig = settings.getServiceConfig('suggestions');
		if (isAdventure && !settings.uiSettings.disableSuggestions && suggestionsConfig.enabled) {
			const requestId = ++suggestionRequestId;
			suggestionsLoading = true;
			jobs.push(
				(async () => {
					try {
						const result = await ai.suggestions.suggest(story.entries, story.protagonist, story.storyMode, story.pov);
						if (requestId === suggestionRequestId) suggestions = result.suggestions.slice(0, 3);
					} catch (error) {
						console.warn('[StoryView] Suggestions unavailable:', error);
					} finally {
						if (requestId === suggestionRequestId) suggestionsLoading = false;
					}
				})()
			);
		}

		await Promise.allSettled(jobs);

		if (errors.length > 0 && isCurrentRequest()) {
			enrichmentErrors = errors;
		}

		scrollToBottom('auto');
	}

	function handleTurnClear() {
		turnStarting = false;
		story.clearGmActivity();
	}

	function handleSuggestionSelect(suggestion: Suggestion) {
		window.dispatchEvent(new CustomEvent('mtherios:inject-input', {
			detail: {
				text: suggestion.text,
				actionType: suggestion.type === 'thought' ? 'think' : 'do',
			},
		}));
		suggestions = [];
	}

	function goBack() {
		if (!canLeaveLore() || headerSaving) return;
		if (!app.closeStory()) return;
		story.clear();
	}

	function canLeaveLore() {
		if (!loreDirty) return true;
		navigationNotice = 'Save or discard your lore changes before leaving this workspace.';
		return false;
	}

	function selectWorkspaceTab(tab: 'play' | 'lore' | 'chapters' | 'map') {
		if (tab !== workspaceTab && !canLeaveLore()) return;
		app.selectStoryTab(tab);
	}

	function updateLoreDirty(dirty: boolean) {
		loreDirty = dirty;
		if (!dirty) navigationNotice = '';
	}

	onMount(() => {
		const releaseNavigationGuard = app.registerNavigationGuard(() => {
			if (headerSaving) return false;
			if (headerEditorOpen && (titleDraft !== (story.currentStory?.title ?? '') || headerDraft !== (story.currentStory?.headerPrompt ?? '') || descriptionDraft !== (story.currentStory?.description ?? ''))) {
				headerError = 'Save or cancel your story details before leaving.';
				return false;
			}
			return canLeaveLore();
		});
		online = navigator.onLine;
		const updateOnline = () => online = navigator.onLine;
		window.addEventListener('online', updateOnline);
		window.addEventListener('offline', updateOnline);
		return () => {
			releaseNavigationGuard();
			story.clearGmActivity();
			storyUi.chromeTucked = false;
			window.removeEventListener('online', updateOnline);
			window.removeEventListener('offline', updateOnline);
		};
	});

	// The tab bar only tucks while reading the transcript.
	$effect(() => {
		if (workspaceTab !== 'play') {
			storyUi.chromeTucked = false;
			headerScrolled = false;
			lastScrollTop = 0;
			tuckDistance = 0;
		}
	});

	$effect(() => {
		const storyId = story.currentStory?.id ?? '';
		if (storyId !== enrichmentStoryId) {
			enrichmentStoryId = storyId;
			invalidateEnrichments();
		}
		const ready = storyId && !story.loading && story.entries.length > 0;
		if (!ready || initialScrollStoryId === storyId) return;
		initialScrollStoryId = storyId;
		if (!app.pendingStoryEntryId) void scrollToBottom('auto', true);
	});

	$effect(() => {
		const entryId = app.pendingStoryEntryId;
		if (!entryId || story.loading || story.currentStory?.id !== app.currentStoryId) return;
		app.pendingStoryEntryId = null;
		void focusStorySource(entryId);
	});

	/** Opens a passage's Turn details (the newest one with a receipt by default) and brings it into view. */
	async function showTurnDetails(entryId: string | null) {
		const localId = story.currentStory?.id;
		const gameId = story.currentStory?.serverStoryId;
		while (entryId && gameId && story.currentStory?.serverStoryId === gameId && !story.entries.some(entry => entry.id === entryId) && story.hasOlderEntries) {
			const oldestPosition = story.entries[0]?.position;
			await story.loadOlderEntries();
			if (story.entries[0]?.position === oldestPosition) break;
		}
		if (story.currentStory?.id !== localId) return;
		const target = entryId
			? story.entries.find(entry => entry.id === entryId && entry.type === 'narration' && getGmTurnReceipt(entry))
			: story.entries.findLast(entry => entry.type === 'narration' && getGmTurnReceipt(entry));
		if (!target) {
			if (entryId) storyActionError = 'That passage has no Turn details in the loaded transcript.';
			else void scrollToBottom('smooth', true);
			return;
		}
		turnDetailsOpen[target.id] = true;
		await tick();
		requestAnimationFrame(() => {
			const element = document.getElementById(`turn-details-${target.id}`);
			if (!element) return;
			element.scrollIntoView({ block: 'center', behavior: media.reducedMotion ? 'auto' : 'smooth' });
			element.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
		});
	}

	// Context window and other surfaces ask to see a turn's details through storyUi.requestTurnDetails().
	$effect(() => {
		const request = storyUi.turnDetailsRequest;
		if (!request || story.loading || workspaceTab !== 'play') return;
		untrack(() => {
			storyUi.turnDetailsRequest = null;
			void showTurnDetails(request.entryId);
		});
	});
</script>

<svelte:head><title>{story.currentStory?.title ?? 'Story'} · MythEngine</title></svelte:head>

<div class="story-view flex h-full min-h-0 flex-col bg-[var(--bg-reader)]" class:focus-mode={focusActive} class:assistant-visible={storyUi.assistantOpen && canAssist}>
	<a class="reader-skip" href="#story-reading-area">Skip to story</a>
	{#if focusActive}
		<div class="exit-focus reveal-host">
			<IconButton class="reveal" label="Exit focus" icon={Minimize2} variant="solid" bind:element={exitFocusButton} onclick={toggleFocusMode} />
		</div>
	{:else}
		<header class="story-header" class:is-scrolled={headerScrolled}>
			{#if media.phone}<IconButton label="Back to library" icon={ArrowLeft} onclick={goBack} />{/if}
			<div class="story-heading">
				<h1 class="story-title">{story.currentStory?.title ?? 'Untitled'}</h1>
				<div class="story-subline">
					{#if currentLocation || worldTime || story.protagonist}
						<button type="button" class="subline-scene" onclick={() => storyUi.openWorld('player', 'scene')}>
							{#if currentLocation}<span class="subline-location">{currentLocation.name}</span>{/if}
							{#if worldTime}<span class="subline-part">{worldTime}</span>{/if}
							{#if story.protagonist}<span class="subline-part subline-pov">Playing as {story.protagonist.name}</span>{/if}
							<span class="sr-only">. Open the World scene</span>
						</button>
					{/if}
					<button type="button" class="subline-connection" aria-label="Connection: {connection.label}. Open GM diagnostics" title="Connection: {connection.label}" onclick={() => storyUi.openWorld('gm', 'diagnostics')}>
						<span class="status-dot {connection.dot}" aria-hidden="true"></span>
						{#if connection.state !== 'connected'}<span class="connection-label" aria-hidden="true">{connection.label}</span>{/if}
					</button>
				</div>
			</div>
			<div class="story-tools">
				{#if !media.phone}
					<IconButton label={loadingImage ? 'Generating scene image…' : 'Generate scene image'} icon={Image} disabled={loadingImage || story.entries.length === 0} onclick={() => void generateSceneImage()} />
					{#if wide.current}
						<Button variant="ghost" icon={Compass} aria-label="Open World" aria-expanded={storyUi.worldOpen} onclick={() => storyUi.openWorld()}>World</Button>
					{:else}
						<IconButton label="Open World" icon={Compass} expanded={storyUi.worldOpen} onclick={() => storyUi.openWorld()} />
					{/if}
				{/if}
				{#if canAssist}
					{#if media.phone}
						<IconButton label="Open Assistant" icon={Sparkles} expanded={storyUi.assistantOpen} onclick={() => storyUi.toggleAssistant()} />
					{:else}
						<Button variant="ghost" icon={Sparkles} aria-label="Open Assistant" aria-expanded={storyUi.assistantOpen} onclick={() => storyUi.toggleAssistant()}>Assistant</Button>
					{/if}
				{/if}
				<Menu label="Story actions">
					{#snippet trigger({ props })}<IconButton label="Open story actions" icon={EllipsisVertical} bind:element={actionsTrigger} {...props} />{/snippet}
					<MenuItem label="Story details…" icon={PenLine} onselect={openHeaderEditor} />
					<MenuItem label="Scene image" icon={Image} hint={loadingImage ? 'Generating…' : undefined} disabled={loadingImage || story.entries.length === 0} onselect={() => void generateSceneImage()} />
					<MenuItem label="Focus mode" icon={Focus} checked={storyUi.focusMode} onselect={toggleFocusMode} />
					{#if media.phone}<MenuItem label="Settings" icon={Settings} onselect={() => app.openSettings()} />{/if}
					<MenuSeparator />
					<MenuLabel text="Export" />
					<MenuItem label="Story file (.json)" icon={Download} disabled={exporting} onselect={() => void handleExport('json')} />
					<MenuItem label="Wiki vault (.zip)" icon={FileArchive} disabled={exporting} onselect={() => void handleExport('wiki')} />
					<MenuItem label="Chapters & arcs (.json)" icon={ScrollText} disabled={exporting} onselect={() => void handleExport('chapters')} />
					<MenuSeparator />
					<MenuItem label="Delete story…" icon={Trash2} tone="danger" onselect={() => { confirmDeleteOpen = true; }} />
				</Menu>
			</div>
		</header>
		{#if visibleMeters.length}
			<div class="story-meters mobile-hud">
				{#each visibleMeters as meter, index (index)}<Meter compact label={meter.name} value={meter.value} max={meter.max} />{/each}
			</div>
		{/if}
	{/if}

	{#if navigationNotice || storyActionError || stateTracking}
		<div class="story-notices">
			{#if stateTracking}<Notice tone="warning">{stateTracking.message}</Notice>{/if}
			{#if navigationNotice}<Notice tone="warning">{navigationNotice}</Notice>{/if}
			{#if storyActionError}<Notice tone="danger" onDismiss={() => { storyActionError = ''; }}>{storyActionError}</Notice>{/if}
		</div>
	{/if}
	{#if workspaceTab === 'chapters'}
		<div class="min-h-0 flex-1 overflow-hidden"><StoryMemoryPanel storyId={story.currentStory?.id ?? null} /></div>
	{:else if workspaceTab === 'lore'}
		<div class="min-h-0 flex-1 overflow-hidden">
			<WorldExplorer storyId={story.currentStory?.serverStoryId ?? story.currentStory?.id ?? null} title="Lore" onDirtyChange={updateLoreDirty} />
		</div>
	{:else if workspaceTab === 'map'}
		<div class="min-h-0 flex-1 overflow-hidden">
			<MapFramework gameId={story.currentStory?.serverStoryId ?? null} onDirtyChange={updateLoreDirty} />
		</div>
	{:else}
	<!-- Story entries -->
	<div class="reader-frame">
	<div id="story-reading-area" tabindex="-1" role="region" aria-label="Story transcript" bind:this={scrollContainer} onscroll={updateReaderPosition} class="reader-scroll">
		{#if story.loading}
			<div class="reader-loading"><Loader2 size={24} class="animate-spin" aria-hidden="true" /><span class="sr-only">Loading the story</span></div>
		{:else if story.entries.length === 0 && !turnStarting}
			<div class="reader-opening">
				<h2 class="reader-opening-title">{story.currentStory?.title ?? 'Untitled story'}</h2>
				{#if currentLocation}<p class="reader-opening-place">{currentLocation.name}</p>{/if}
				{#if story.protagonist}<p class="reader-opening-lead"><strong>{story.protagonist.name}</strong>{openingDescription ? ` — ${openingDescription}` : ''}</p>{/if}
				<p class="reader-opening-hint">
					{#if isAdventure}
						Type what you want to do and the AI will narrate the world around you.
					{:else}
						Describe what happens next and the AI will weave your narrative.
					{/if}
				</p>
			</div>
		{:else}
			<div class="reader-pages">
				{#if story.hasOlderEntries}
					<!-- Auto-loads once the reader scrolls toward the top; the button is the fallback. -->
					<div class="reader-older" use:sentinel={{ root: scrollContainer, rootMargin: '600px 0px 0px 0px', enabled: () => readerScrolledUp && olderRoom > 0 && !olderLoadInFlight && !story.loadingOlderEntries, onVisible: () => void loadOlderPassages() }}>
						<Button variant="ghost" size="sm" loading={olderLoadInFlight || story.loadingOlderEntries} title={`${story.entries.length} of ${story.entryCount} passages loaded`} onclick={() => void loadOlderPassages('button')}>Load earlier passages</Button>
						{#if olderRoom === 0}<p class="ui-hint">Loading more unloads the newest passages until the story refreshes.</p>{/if}
					</div>
				{/if}
				{#if messageControlError}<Notice tone="danger" onDismiss={() => { messageControlError = null; }}>{messageControlError}</Notice>{/if}
				{#each visibleEntries as entry (entry.id)}
					{#if entry.type === 'user_action'}
						<div id={`story-entry-${entry.id}`} class="story-entry player-move reveal-host" tabindex="-1">
							<p class="player-move-text"><span class="sr-only">Your move: </span>{entry.content.replace(/^>\s*/, '')}</p>
							<MessageActions {entry} ondelete={handleDeleteEntry} ondeletefrom={handleDeleteFromEntry} />
						</div>
					{:else if entry.type === 'narration'}
						{@const receipt = getGmTurnReceipt(entry)}
						{@const contextReceipt = getTurnContextReceipt(entry)}
						{@const legacyImage = story.getImageForEntry(entry.id)}
						<div id={`story-entry-${entry.id}`} class="story-entry narration-passage reveal-host" tabindex="-1">
							{#each historyCards.get(entry.id) ?? [] as card, index (index)}
								{#if card.kind === 'roll'}
									<DiceRollCard actor={card.actor} portrait={card.roll.portraitUrl ?? visibleRollPortrait(story.characters, card.roll.targetCharacterId)} roll={card.roll} />
								{:else if card.kind === 'image'}
									<SceneImage
										state={imageJobState(card.image.job_status, card.image.job_error)}
										src={card.image.image_result?.url?.startsWith('/api/assets/') ? card.image.image_result.url : null}
										assetId={card.image.image_result?.assetId ?? null}
										projectId={story.currentStory?.shelfId ?? null}
										gameId={story.currentStory?.serverStoryId ?? null}
										caption={card.image.job_status === 'complete' ? imageUsageCostLabel(card.image.image_usage) : null}
										error={card.image.job_error}
										label={card.image.tool === 'generateFileImage' ? 'File cover' : 'Image'}
										alt="Game Master artwork"
									/>
								{:else if card.kind === 'research'}
									<ResearchEvidenceCard research={card.research} projectId={story.currentStory?.shelfId} gameId={story.currentStory?.serverStoryId} />
								{:else}
									<div class="history-choice">
										<p class="history-choice-prompt">{card.prompt}</p>
										<p>You chose: {card.answer}</p>
									</div>
								{/if}
							{/each}
							<div class="prose-mtherios" onerrorcapture={dropBrokenSpeakerPortrait}>{@html formatNarrative(entry.content, dialogueSpeakers, narrativeOptions)}</div>
							{#if legacyImage}
								<SceneImage
									state={legacyImage.imageData ? 'complete' : legacyImage.status === 'failed' ? 'failed' : legacyImage.status === 'generating' ? 'generating' : 'queued'}
									src={legacyImage.imageData || null}
									error={legacyImage.errorMessage ?? null}
									onremove={() => void story.removeImage(legacyImage.id)}
									ondismiss={legacyImage.imageData ? undefined : () => void story.removeImage(legacyImage.id)}
								/>
							{/if}
							<div class="passage-footer">
								{#if receipt}
									<TurnDetails
										id={`turn-details-${entry.id}`}
										{receipt}
										{contextReceipt}
										run={entry.id === lastRunEntryId && entry.id === newestNarrationId ? storyUi.lastRun : null}
										projectId={story.currentStory?.shelfId ?? undefined}
										gameId={story.currentStory?.serverStoryId ?? undefined}
										bind:open={() => turnDetailsOpen[entry.id] ?? false, (open) => { turnDetailsOpen[entry.id] = open; }}
									/>
								{:else}<span class="passage-footer-spacer"></span>{/if}
								<MessageActions {entry} ondelete={handleDeleteEntry} ondeletefrom={handleDeleteFromEntry} onrewrite={entry.id === rewritableEntryId ? handleRewriteEntry : undefined} />
							</div>
						</div>
					{:else if entry.type === 'system'}
						<div id={`story-entry-${entry.id}`} class="story-entry system-entry reveal-host" tabindex="-1">
							{#if entry.content.startsWith('Roll:')}
								<p class="dice-roll system-entry-body"><Dices size={16} class="dice-roll-icon" aria-hidden="true" /><span class="dice-roll-actor">You rolled</span><span>{entry.content.slice(5).trim()}</span></p>
							{:else}
								<p class="system-note system-entry-body">{entry.content}</p>
							{/if}
							<MessageActions {entry} canDeleteFrom={false} ondelete={handleDeleteEntry} />
						</div>
					{/if}
				{/each}

				<!-- The ⋮ › Scene image and automatic images. Image and enrichment failures share the failed state. -->
				{#if sceneImageUrl}
					<SceneImage state="complete" src={sceneImageUrl} onregenerate={story.entries.length ? () => void generateSceneImage() : undefined} ondismiss={() => { sceneImageUrl = null; }} />
				{:else if loadingImage}
					<SceneImage state="generating" live />
				{/if}
				{#if imageError || enrichmentErrors.length}
					{@const combinedImageError = imageError ?? enrichmentErrors.map(error => error.replace(/^ImageGen:\s*(?:Error:\s*)?/, '')).join(' ')}
					<SceneImage
						state="failed"
						live
						error={combinedImageError}
						onopensettings={() => /disabled/i.test(combinedImageError) ? app.openSettings('agents') : app.openSettings('models', 'image')}
						onretry={loadingImage || story.entries.length === 0 ? undefined : () => { imageError = null; enrichmentErrors = []; void generateSceneImage(); }}
						ondismiss={() => { imageError = null; enrichmentErrors = []; }}
					/>
				{/if}
				<!-- "In this scene": who is present, at the foot of the transcript. Focus mode keeps to the prose. -->
				{#if !focusActive}<SceneCast />{/if}
			</div>
		{/if}
	</div>
	{#if !story.loading && story.currentStory?.serverStoryId}<WorldClockChip time={worldTime} location={currentLocation?.name ?? null} />{/if}
	{#if showLatestButton && !story.loading && story.entries.length > 0}
		<button type="button" class="latest-pill" onclick={() => scrollToBottom('smooth', true)} aria-label="Jump to latest story entry">
			<ArrowDown size={14} aria-hidden="true" />Latest
		</button>
	{/if}
	</div>

	<!-- Composer dock: suggestion chips over the field, both on the reader column -->
	<div class="composer-dock" class:pad-safe={!tabBarShowing} onfocusin={() => { storyUi.chromeTucked = false; }}>
		<div class="composer-column">
			{#if isAdventure && !focusActive && (suggestionsLoading || suggestions.length > 0)}
				<div class="suggestion-row ui-scroll-x">
					{#if suggestionsLoading}
						<span class="suggestion-loading"><Loader2 size={14} class="animate-spin" aria-hidden="true" />Considering the scene…</span>
					{/if}
					{#each suggestions as suggestion, index (index)}
						<button
							type="button"
							class="chip suggestion-chip"
							onclick={() => handleSuggestionSelect(suggestion)}
							title={suggestion.text}
							aria-label={`Use suggestion: ${suggestion.text}`}
						>{suggestion.brief ?? suggestion.text}</button>
					{/each}
				</div>
			{/if}
			<ActionInput
				onTurnStart={handleTurnStart}
				onTurnEnd={handleTurnEnd}
				onTurnClear={handleTurnClear}
			/>
		</div>
	</div>
	{/if}
</div>
{#if storyUi.assistantOpen && story.currentStory?.serverStoryId && story.currentStory?.shelfId}<AssistantPanel authoringDirty={loreDirty} selectedStoryTitle={story.currentStory.title} projectId={story.currentStory.shelfId} gameId={story.currentStory.serverStoryId} onClose={() => { storyUi.assistantOpen = false; }} onOpenStoryEntry={openAssistantStorySource} onStoryChanged={() => story.refreshCampaignProjection()} />{/if}

<WorldPanel />

<Sheet open={headerEditorOpen} onClose={closeHeaderEditor} beforeClose={() => !headerSaving} title="Story details" side={media.phone ? 'bottom' : 'center'} size="md">
	<div class="story-details">
		<Field label="Title">
			{#snippet children(field)}<input class="ui-input" id={field.id} type="text" disabled={headerSaving} bind:value={titleDraft} placeholder="Story title" />{/snippet}
		</Field>
		<Field label="World description" hint="The setting summary the AI sees as “Setting: …” in every prompt. Edit it when it holds stale facts such as dates, character states or anachronisms.">
			{#snippet children(field)}<textarea class="ui-textarea" id={field.id} aria-describedby={field.describedBy} rows="4" disabled={headerSaving} bind:value={descriptionDraft} placeholder="A crumbling empire where ancient magic seeps through fractured ley lines..."></textarea>{/snippet}
		</Field>
		<Field label="AI preamble" hint="Added to the start of every AI prompt for this story. Use it for tone, rules, content guidelines or narrative constraints unique to this story.">
			{#snippet children(field)}<textarea class="ui-textarea" id={field.id} aria-describedby={field.describedBy} rows="8" disabled={headerSaving} bind:value={headerDraft} placeholder={"Example:\nYou are narrating a gritty noir detective story. Keep dialogue sharp and cynical. Avoid flowery language. Violence is implied, never graphic. Every scene should feel like it's raining, even when it isn't."}></textarea>{/snippet}
		</Field>
		<p class="ui-meta story-details-meta">
			<span>{headerDraft.length > 0 ? `About ${Math.ceil(headerDraft.length / 4)} tokens` : 'Empty: default behavior'}</span>
			{#if detailsDirty}<span class="story-details-unsaved">Unsaved changes</span>{/if}
		</p>
		{#if headerError}<Notice tone="danger">{headerError}</Notice>{/if}
	</div>
	{#snippet footer()}
		{#if headerDraft.trim()}<Button variant="ghost" class="story-details-clear" disabled={headerSaving} onclick={() => { headerDraft = ''; }}>Clear preamble</Button>{/if}
		<Button variant="ghost" disabled={headerSaving} onclick={closeHeaderEditor}>Cancel</Button>
		<Button variant="primary" loading={headerSaving} onclick={saveHeaderPrompt}>Save</Button>
	{/snippet}
</Sheet>

<ConfirmDialog open={confirmDeleteOpen} title="Delete this story?" body={deleteNotice} confirmLabel="Delete story" busy={deleting} onConfirm={confirmDelete} onCancel={() => { confirmDeleteOpen = false; }} />

<ConfirmDialog
	open={pendingTranscriptDelete !== null}
	title={transcriptDeleteScope === 'from' ? 'Delete this message and all later messages?' : 'Delete this message?'}
	body={transcriptDeleteNotice}
	confirmLabel={transcriptDeleteScope === 'from' ? 'Delete from here' : 'Delete message'}
	busy={transcriptDeleting}
	onConfirm={confirmTranscriptDelete}
	onCancel={() => { pendingTranscriptDelete = null; }}
/>

<style>
	/* ---------- Story frame: header, subline, meters, notices, focus mode ---------- */
	.story-view { position: relative; }
	.reader-skip { position: fixed; top: -80px; left: 16px; z-index: calc(var(--z-dialog) + 20); padding: 10px 16px; border-radius: var(--r-md); background: var(--text-accent); color: var(--text-on-accent); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.reader-skip:focus { top: 12px; }

	.story-header { position: relative; z-index: var(--z-sticky); display: flex; flex-shrink: 0; align-items: center; gap: var(--space-2); min-height: var(--header-h); padding: 0 var(--gutter); background: var(--bg-primary); transition: box-shadow var(--dur-1) var(--ease-out); }
	.story-header.is-scrolled { box-shadow: 0 1px 0 var(--border-secondary); }
	.story-heading { display: flex; flex: 1 1 auto; flex-direction: column; justify-content: center; gap: 2px; min-width: 0; }
	.story-title { overflow: hidden; color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; text-overflow: ellipsis; white-space: nowrap; }
	.story-subline { display: flex; align-items: center; gap: var(--space-2); min-width: 0; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.subline-scene { display: flex; flex: 0 1 auto; align-items: baseline; min-width: 0; overflow: hidden; border-radius: var(--r-sm); color: inherit; font: inherit; text-align: left; white-space: nowrap; }
	.subline-scene:hover { color: var(--text-secondary); }
	/* The location gives way first. */
	.subline-location { flex: 0 1000 auto; min-width: 3ch; overflow: hidden; text-overflow: ellipsis; }
	.subline-part { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.subline-location + .subline-part::before, .subline-part + .subline-part::before { content: '\00B7'; padding: 0 6px; }
	/* On a phone three parts truncate to fragments; place and time matter more than the POV, which
	   the World panel's Character tab shows. */
	@media (max-width: 639px) {
		.subline-pov { display: none; }
		.subline-location { flex: 0 1 auto; min-width: 8ch; }
	}
	.subline-connection { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; min-height: 24px; padding: 0 4px; border-radius: var(--r-sm); color: var(--text-muted); font: inherit; }
	.subline-connection:hover { color: var(--text-secondary); }
	.subline-connection .status-dot { width: 8px; height: 8px; }
	.story-tools { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-1); }

	.story-meters { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-2); min-height: 32px; padding: 0 var(--gutter) var(--space-2); overflow-x: auto; scrollbar-width: none; }
	.story-notices { display: grid; flex-shrink: 0; gap: var(--space-2); padding: 0 var(--gutter) var(--space-2); }

	.exit-focus { position: absolute; top: var(--space-3); right: var(--space-3); z-index: var(--z-sticky); }
	@media (hover: hover) and (pointer: fine) {
		/* Faint until hover or focus, rather than hidden. */
		.exit-focus :global(.reveal) { opacity: 0.35; }
		.exit-focus:hover :global(.reveal), .exit-focus:focus-within :global(.reveal) { opacity: 1; }
	}

	.story-details { display: grid; gap: var(--space-4); }
	.story-details-meta { display: flex; justify-content: space-between; gap: var(--space-3); margin-top: calc(var(--space-2) * -1); }
	.story-details-unsaved { color: var(--text-accent); }
	:global(.ui-btn.story-details-clear) { margin-right: auto; }

	@media (min-width: 1400px) { .assistant-visible { width: calc(100% - 480px); } }
	@media (max-width: 639px) {
		.story-header { gap: var(--space-1); min-height: var(--header-h-phone); padding: 0 var(--space-2); }
		.story-title { font-size: var(--fs-16); }
	}
	/* 44px targets for the subline's two buttons; the negative margins keep the header height. */
	@media (max-width: 639px), (pointer: coarse) {
		.subline-scene, .subline-connection { min-height: var(--tap); margin-block: calc((var(--tap) - 18px) / -2); }
		.subline-scene { align-items: center; }
		.subline-connection { justify-content: center; min-width: var(--tap); }
	}

	/* ---------- Transcript: one reader column, entries 28px apart, no cards ---------- */
	.reader-frame { position: relative; flex: 1 1 auto; min-height: 0; }
	.reader-scroll { height: 100%; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable both-edges; }
	.reader-scroll:focus { outline: none; }
	.reader-loading { display: flex; justify-content: center; padding: 80px 0; color: var(--text-accent); }
	.reader-opening { display: flex; flex-direction: column; justify-content: center; gap: var(--space-2); min-height: 100%; max-width: calc(var(--reader-column) + 2 * var(--gutter)); margin: 0 auto; padding: var(--space-12) var(--gutter); text-align: center; }
	.reader-opening-title { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-26) / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; }
	.reader-opening-place { color: var(--text-accent); font-size: var(--fs-14); }
	.reader-opening-lead { margin-top: var(--space-2); color: var(--text-secondary); font: var(--weight-regular) var(--reader-size) / var(--reader-leading) var(--font-story); }
	.reader-opening-hint { margin-top: var(--space-3); color: var(--text-muted); font-size: var(--fs-14); }
	.reader-pages { display: flex; flex-direction: column; gap: 28px; width: 100%; max-width: calc(var(--reader-column) + 2 * var(--gutter)); margin: 0 auto; padding: 44px var(--gutter) var(--space-6); }
	.reader-older { display: grid; justify-items: center; gap: var(--space-1); text-align: center; }
	.story-entry { min-width: 0; border-radius: var(--r-md); outline-offset: 6px; scroll-margin: var(--space-6); }
	/* Player moves: a quiet UI-type block on a brass hairline, not a card. */
	.player-move, .system-entry { display: flex; align-items: flex-start; gap: var(--space-2); }
	.player-move-text { flex: 1 1 auto; min-width: 0; margin: 0; padding: 2px 0 2px var(--space-4); box-shadow: inset 2px 0 0 var(--accent-line); color: var(--text-secondary); font: var(--weight-regular) 0.9375rem / 1.6 var(--font-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
	.narration-passage { display: grid; gap: var(--space-3); }
	/* One line under each passage: Turn details on the left, the ⋯ menu on the right. */
	.passage-footer { display: flex; align-items: flex-start; gap: var(--space-2); min-width: 0; margin-top: calc(var(--space-1) * -1); }
	.passage-footer-spacer { flex: 1 1 auto; }
	.history-choice { padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.history-choice p { margin: 0; }
	.history-choice-prompt { color: var(--text-muted); }
	.system-entry-body { flex: 1 1 auto; min-width: 0; margin: 0; }
	.system-note { padding: var(--space-2) var(--space-3); border-radius: var(--r-md); background: var(--danger-soft); color: var(--text-primary); font: var(--weight-regular) var(--fs-13) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.latest-pill { position: absolute; bottom: var(--space-3); left: 50%; z-index: var(--z-sticky); display: inline-flex; align-items: center; gap: 6px; min-height: var(--control-h); padding: 0 14px; transform: translateX(-50%); border-radius: var(--r-full); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); transition: background-color var(--dur-1) var(--ease-out); }
	.latest-pill:hover { background: color-mix(in srgb, var(--bg-elevated) 88%, var(--text-primary)); }

	/* Composer dock: the field card and suggestion chips share the reader column. */
	.composer-dock { flex-shrink: 0; padding: var(--space-2) var(--gutter) var(--space-3); background: linear-gradient(180deg, transparent, var(--bg-reader) 15%); }
	/* Safe-area padding only while the phone tab bar is not below the composer. */
	.composer-dock.pad-safe { padding-bottom: max(env(safe-area-inset-bottom, 0px), 12px); }
	.composer-column { max-width: var(--reader-column); margin: 0 auto; }
	.suggestion-row { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-2); }
	.suggestion-row > * { flex-shrink: 0; }
	.suggestion-chip { display: inline-block; max-width: min(20rem, 80vw); overflow: hidden; color: var(--text-secondary); line-height: calc(var(--control-h) - 14px); text-overflow: ellipsis; white-space: nowrap; }
	.suggestion-chip:hover { color: var(--text-primary); }
	.suggestion-loading { display: inline-flex; align-items: center; gap: 6px; padding: 0 var(--space-1); color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	@media (min-width: 640px) {
		/* The same gutters as .reader-scroll (none where scrollbars overlay), so the field matches the reader column. */
		.composer-dock { overflow: hidden; scrollbar-gutter: stable both-edges; padding-bottom: var(--space-4); }
		.composer-dock.pad-safe { padding-bottom: max(env(safe-area-inset-bottom, 0px), 16px); }
	}
	@media (max-width: 639px) {
		.reader-scroll { scrollbar-gutter: auto; }
		.reader-pages { padding-top: 24px; }
		.reader-opening-title { font-size: var(--fs-22); }
	}
</style>
