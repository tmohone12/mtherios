<script lang="ts">
	import CampaignFacts from './CampaignFacts.svelte';
	import { isCurrentAgreement } from '$lib/contracts/agreements';
	import ContextSelection from './ContextSelection.svelte';
	import MemoryProcessingStatus from './MemoryProcessingStatus.svelte';
	import { X, Users, MapPin, Swords, ScrollText, BookOpen, ChevronDown, ChevronRight, Gauge, Loader2, Layers, Download, FileArchive, Clock, Activity, Scale, Megaphone, Flag, Zap, Handshake, Play, Search, Database, RefreshCw, AlertTriangle, User, Save } from 'lucide-svelte';
	import { normalizeRelation } from '$lib/services/ai/tools/helpers';
	import { runBackendArcRollup, runBackendWorldSimTick } from '$lib/services/backendMemory';
	import { selectArcRollupBatches } from '$lib/services/chapterCadence';
	import { sagaBlocks, sagaSpan as describeSagaSpan } from '$lib/utils/sagaDisplay';
	import { story } from '$lib/stores/story.svelte';
	import { getChapters, getArcs, getSagas, getSyncOpsForStory } from '$lib/services/database';
	import { fetchEngineCacheStatus } from '$lib/services/serverStories';
	import { DND_ABILITIES, normalizePlayerSheet, type PlayerSheet } from '$lib/utils/playerSheet';
	import { downloadStoryAsWiki } from '$lib/services/wikiExport';
	import { downloadStoryVaultArchive, fetchStoryVaultStatus, runStoryVaultJob, type StoryVaultStatus } from '$lib/services/storyVault';
	import { terminalSyncDisplay, terminalSyncToneClass } from './terminalSyncDisplay';
	import PlotDirectorPanel from './PlotDirectorPanel.svelte';
	import WorldChroniclePanel from './WorldChroniclePanel.svelte';
	import SecretsPanel from './SecretsPanel.svelte';
	import type { EngineCacheSegmentDiagnostics } from '$lib/contracts/engine';
	import type { Arc, Character, Entry, FactionActionRecord, FactionEntryState, Saga, Story, SyncOutboxOp } from '$lib/types';
	import { fly } from 'svelte/transition';
	import type { Chapter } from '$lib/types';

	// ── Last recorded request (server receipt; browser-only saves have none) ──
	const recordedRequestTokens = $derived(story.currentStory?.serverStoryId && story.lastContextReceipt?.storyId === story.currentStory.serverStoryId
		? story.lastContextReceipt.included.totalTokens ?? 0 : 0);
	function formatTokens(val: number): string {
		if (val >= 1000) return `${(val / 1000).toFixed(1)}K`;
		return String(val);
	}
	function formatUsd(value: number | null | undefined): string {
		return typeof value === 'number' && Number.isFinite(value) ? `$${value.toFixed(4)}` : 'unavailable';
	}
	function displayText(value: string | null | undefined): string {
		return (value ?? '').replace(/\\r\\n|\\n|\\r/g, '\n');
	}
	interface Props {
		open: boolean;
		onClose: () => void;
	}

	let { open, onClose }: Props = $props();
	let drawerPanel = $state<HTMLDivElement | null>(null);
	let drawerWasOpen = false;

	$effect(() => {
		if (open && !drawerWasOpen) {
			requestAnimationFrame(() => drawerPanel?.focus());
		}
		drawerWasOpen = open;
	});

	const activeChars = $derived(story.characters.filter(c => c.status === 'active'));
	const activeNpcs = $derived(activeChars.filter(c => c.relationship !== 'self'));
	const protagonist = $derived(story.protagonist);
	function characterMetadata(character?: Character | null): Record<string, unknown> {
		const metadata = character?.metadata && typeof character.metadata === 'object' ? character.metadata : {};
		const originalMetadata = metadata.originalMetadata && typeof metadata.originalMetadata === 'object'
			? metadata.originalMetadata as Record<string, unknown>
			: {};
		return { ...originalMetadata, ...metadata };
	}
	function protagonistPrompt(character?: Character | null): string {
		const metadata = characterMetadata(character);
		return typeof metadata.playerPrompt === 'string' ? metadata.playerPrompt : '';
	}
	const protagonistAssets = $derived.by(() => {
		const assets = characterMetadata(protagonist).assets;
		return Array.isArray(assets) ? assets.filter((asset): asset is string => typeof asset === 'string' && asset.trim().length > 0) : [];
	});

	type FactionStatusFilter = 'all' | FactionEntryState['status'];
	type FactionSortMode = 'relevance' | 'standing' | 'resources' | 'name';
	const FACTION_PAGE_SIZE = 12;

	let factionSearch = $state('');
	let factionStatusFilter = $state<FactionStatusFilter>('all');
	let factionSortMode = $state<FactionSortMode>('relevance');
	let factionDisplayLimit = $state(FACTION_PAGE_SIZE);

	function factionState(entry: Entry): FactionEntryState {
		return entry.state as FactionEntryState;
	}

	function factionResourceAverage(state: FactionEntryState): number {
		const r = state.resources;
		if (!r) return 0;
		return Math.round((r.military + r.wealth + r.influence + r.information + r.morale) / 5);
	}

	function factionTopGoalScore(state: FactionEntryState): number {
		const activeGoals = (state.goals ?? []).filter(goal => (goal.progress ?? 0) < 100);
		if (activeGoals.length === 0) return 0;
		return Math.max(...activeGoals.map(goal => (goal.priority ?? 0) * 10 + Math.max(0, 100 - (goal.progress ?? 0)) / 5));
	}

	function latestFactionAction(name: string): FactionActionRecord | null {
		const lower = name.toLowerCase();
		return [...story.factionActions]
			.filter(action => action.factionName.toLowerCase() === lower)
			.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
	}

	function factionRelevance(entry: Entry): number {
		const state = factionState(entry);
		const lowerName = entry.name.toLowerCase();
		let score = Math.abs(state.playerStanding ?? 0);
		if (state.status === 'hostile' || state.status === 'allied') score += 30;
		if (state.disposition === 'aggressive' || state.disposition === 'desperate') score += 25;
		else if (state.disposition === 'scheming') score += 20;
		score += factionTopGoalScore(state);
		score += factionResourceAverage(state) / 4;
		if (latestFactionAction(entry.name)) score += 40;
		if (story.schemes.some(s => s.ownerType === 'faction' && s.ownerName.toLowerCase() === lowerName && !['resolved', 'foiled', 'abandoned'].includes(s.status))) score += 35;
		if ((state.territory ?? []).length > 0) score += 5;
		return score;
	}

	function factionSearchText(entry: Entry): string {
		const state = factionState(entry);
		const memberNames = (state.knownMembers ?? [])
			.map(id => story.lorebookEntries.find(e => e.id === id)?.name ?? id);
		return [
			entry.name,
			entry.description,
			entry.aliases?.join(' '),
			state.status,
			state.disposition,
			state.territory?.join(' '),
			memberNames.join(' '),
			state.unresolvedKnownMembers?.join(' '),
			state.goals?.map(goal => `${goal.type} ${goal.description} ${goal.deadline ?? ''}`).join(' '),
		].filter(Boolean).join(' ').toLowerCase();
	}

	function compareFactions(a: Entry, b: Entry): number {
		const aState = factionState(a);
		const bState = factionState(b);
		if (factionSortMode === 'name') return a.name.localeCompare(b.name);
		if (factionSortMode === 'standing') {
			return Math.abs(bState.playerStanding ?? 0) - Math.abs(aState.playerStanding ?? 0)
				|| a.name.localeCompare(b.name);
		}
		if (factionSortMode === 'resources') {
			return factionResourceAverage(bState) - factionResourceAverage(aState)
				|| a.name.localeCompare(b.name);
		}
		return factionRelevance(b) - factionRelevance(a)
			|| a.name.localeCompare(b.name);
	}

	function resetFactionRosterLimit() {
		factionDisplayLimit = FACTION_PAGE_SIZE;
	}

	function setFactionSearch(value: string) {
		factionSearch = value;
		resetFactionRosterLimit();
	}

	function setFactionStatus(value: FactionStatusFilter) {
		factionStatusFilter = value;
		resetFactionRosterLimit();
	}

	function setFactionSort(value: FactionSortMode) {
		factionSortMode = value;
		resetFactionRosterLimit();
	}

	// Chapters / Memory
	let chapters = $state<Chapter[]>([]);
	let expandedChapter = $state<string | null>(null);

	// Arcs
	let arcs = $state<Arc[]>([]);
	let rollingUpArc = $state(false);
	let arcRollupNotice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);
	let expandedArc = $state<string | null>(null);

	// Sagas (two arcs each); the GM's canon timeline sends these instead of their arcs.
	let sagas = $state<Saga[]>([]);
	let expandedSaga = $state<string | null>(null);

	async function loadMemoryRecords(storyId: string): Promise<void> {
		const [chapterRows, arcRows, sagaRows] = await Promise.all([getChapters(storyId), getArcs(storyId), getSagas(storyId)]);
		if (story.currentStory?.id !== storyId) return;
		chapters = chapterRows.sort((a, b) => a.number - b.number);
		arcs = arcRows;
		sagas = sagaRows;
	}

	function toggleSaga(id: string) {
		expandedSaga = expandedSaga === id ? null : id;
	}

	// Which saga holds each arc, and each saga's arc and chapter span.
	const sagaByArc = $derived(new Map(sagas.flatMap(saga => saga.arcIds.map(id => [id, saga.sagaNumber] as const))));
	const sagaSpan = $derived(new Map(sagas.map(saga => [saga.id, describeSagaSpan(saga, arcs, chapters)])));

	$effect(() => {
		if (open && story.currentStory) void loadMemoryRecords(story.currentStory.id);
	});

	function toggleArc(id: string) {
		expandedArc = expandedArc === id ? null : id;
	}

	// Chapters not yet condensed into an arc
	const uncoveredChapters = $derived.by(() => {
		const coveredChapterIds = new Set(arcs.flatMap(a => a.chapterIds));
		return chapters.filter(c => !coveredChapterIds.has(c.id));
	});

	// The worker's rule: the next arc is exactly 10 consecutive chapters not yet in an arc.
	const nextArcChapters = $derived(selectArcRollupBatches(chapters, arcs)[0] ?? []);

	async function rollUpArcOnServer() {
		const current = story.currentStory;
		const serverStoryId = current?.serverStoryId?.trim();
		if (!current || !serverStoryId || nextArcChapters.length === 0 || rollingUpArc) return;
		rollingUpArc = true;
		arcRollupNotice = null;
		try {
			const outcome = await runBackendArcRollup(serverStoryId);
			if (story.currentStory?.id !== current.id) return;
			if (outcome.error) {
				arcRollupNotice = { tone: 'error', text: `The arc job failed: ${outcome.error}` };
			} else if (!outcome.created) {
				arcRollupNotice = { tone: 'info', text: outcome.reason === 'arc_threshold_not_met'
					? 'The server does not have 10 consecutive chapters outside an arc yet.'
					: `No arc was written (${outcome.reason ?? 'no reason recorded'}). The saved chapters may have changed; try again after they refresh.` };
			} else {
				arcRollupNotice = { tone: 'info', text: outcome.arcNumber ? `Arc ${outcome.arcNumber} saved.` : 'Arc saved.' };
			}
			await story.refreshCampaignProjection();
			await loadMemoryRecords(current.id);
		} catch (error) {
			if (story.currentStory?.id === current.id) arcRollupNotice = { tone: 'error', text: error instanceof Error ? error.message : String(error) };
		} finally {
			rollingUpArc = false;
		}
	}

	function exportArcsAsJson() {
		if (arcs.length === 0) return;
		const data = {
			storyTitle: story.currentStory?.title ?? 'Untitled',
			exportedAt: new Date().toISOString(),
			sagas: sagas.map(s => ({ sagaNumber: s.sagaNumber, title: s.title, span: sagaSpan.get(s.id) ?? s.arcRange, summary: s.summary })),
			arcs: arcs.map(a => ({
				arcNumber: a.arcNumber,
				title: a.title,
				chapterRange: a.chapterRange,
				summary: a.summary,
				keyPlotPoints: a.keyPlotPoints,
				characterArcs: a.characterArcs,
				unresolvedThreads: a.unresolvedThreads,
				emotionalProgression: a.emotionalProgression,
			})),
			chapters: chapters.map(c => ({
				number: c.number,
				title: c.title,
				summary: c.summary,
				characters: c.characters,
				locations: c.locations,
				emotionalTone: c.emotionalTone,
				keywords: c.keywords,
				entryCount: c.entryCount,
			})),
		};
		const json = JSON.stringify(data, null, 2);
		const blob = new Blob([json], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const slug = (story.currentStory?.title ?? 'story').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30);
		const a = document.createElement('a');
		a.href = url;
		a.download = `${slug}-arcs.json`;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		URL.revokeObjectURL(url);
	}

	function toggleChapter(id: string) {
		expandedChapter = expandedChapter === id ? null : id;
	}

	// Derive presence map: location name → character names at that location
	const presenceMap = $derived.by(() => {
		const map = new Map<string, string[]>();
		for (const char of activeChars) {
			const loc = char.metadata?.lastSeenLocation as string | undefined;
			if (loc) {
				if (!map.has(loc)) map.set(loc, []);
				map.get(loc)!.push(char.name);
			}
		}
		return map;
	});

	const currentLocation = $derived(story.locations.find(l => l.current) ?? null);

	// ── In-world time: the server clock's label; browser-only saves keep their stored time ──
	const worldTimeLabel = $derived.by(() => {
		const canonical = story.campaignProjection?.story.currentWorldTime;
		if (typeof canonical === 'string' && canonical.trim()) return canonical.trim();
		const t = story.currentStory?.timeTracker;
		if (!t) return null;
		const pad = (n: number) => String(n).padStart(2, '0');
		return `Day ${t.years > 0 ? `${t.years}·` : ''}${t.days}, ${pad(t.hours)}:${pad(t.minutes)}`;
	});

	// Manual world-sim trigger ─────────────────────────────────────────
	let runningWorldSim = $state(false);
	let worldSimError = $state('');
	const backendWorldSim = $derived(Boolean(story.currentStory?.serverStoryId));
	async function runWorldSimNow() {
		const current = story.currentStory;
		if (runningWorldSim || !current?.serverStoryId) return;
		runningWorldSim = true;
		worldSimError = '';
		try {
			await runBackendWorldSimTick(current);
			await story.pullBackendProjection();
		}
		catch (e) { worldSimError = e instanceof Error ? e.message : String(e); }
		runningWorldSim = false;
	}

	// ── Meters (player only sees visible meters) ──
	const visibleMeters = $derived(
		(story.currentStory?.meters ?? []).filter(m => m.visible),
	);

	// ── Living World ──
	const activeAgreements = $derived(
		story.agreements.filter(isCurrentAgreement),
	);
	const pastAgreements = $derived(
		story.agreements
			.filter(a => !isCurrentAgreement(a))
			.sort((a, b) => (b.resolvedChapterNumber ?? 0) - (a.resolvedChapterNumber ?? 0))
			.slice(0, 12),
	);
	const activeRumors = $derived(
		story.rumors.filter(r => r.status !== 'stale' && r.status !== 'debunked')
			.slice(0, 12),
	);
	const recentFactionActions = $derived(
		[...story.factionActions]
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, 8),
	);
	const recentWorldEvents = $derived(
		[...story.worldEvents]
			.filter(e => e.appliedAt != null)
			.sort((a, b) => (b.appliedAt ?? 0) - (a.appliedAt ?? 0))
			.slice(0, 5),
	);
	const allFactionEntries = $derived(
		story.lorebookEntries
			.filter(e => e.type === 'faction' && !e.deleted)
			.sort(compareFactions),
	);
	const filteredFactionEntries = $derived.by(() => {
		const query = factionSearch.trim().toLowerCase();
		return allFactionEntries.filter(entry => {
			const state = factionState(entry);
			if (factionStatusFilter !== 'all' && state.status !== factionStatusFilter) return false;
			if (!query) return true;
			return factionSearchText(entry).includes(query);
		});
	});
	const visibleFactionEntries = $derived(filteredFactionEntries.slice(0, factionDisplayLimit));
	const hiddenFactionCount = $derived(Math.max(0, filteredFactionEntries.length - visibleFactionEntries.length));

	let livingWorldCollapsed = $state(false);
	let agreementsCollapsed = $state(false);
	let alliancesCollapsed = $state(false);

	// ── Alliances: flattened, deduped inter-faction relations ──
	interface AllianceRow {
		a: string;
		b: string;
		standing: number;
		affinity: number;
		recent: { event: string; chapter: number } | null;
	}
	const alliances = $derived.by<AllianceRow[]>(() => {
		const factions = story.lorebookEntries.filter(e => e.type === 'faction' && !e.deleted);
		const byNameLower = new Map(factions.map(f => [f.name.toLowerCase(), f.name]));
		const seen = new Map<string, AllianceRow>();
		for (const f of factions) {
			const rels = (f.state as FactionEntryState | undefined)?.interFactionRelations ?? {};
			for (const [otherName, raw] of Object.entries(rels)) {
				// Resolve canonical name; skip if other faction not in lorebook.
				const canonical = byNameLower.get(otherName.toLowerCase()) ?? otherName;
				if (canonical.toLowerCase() === f.name.toLowerCase()) continue; // self-relation
				const norm = normalizeRelation(raw);
				if (Math.abs(norm.standing) < 30 && Math.abs(norm.affinity) < 30) continue;
				const pair = [f.name, canonical].sort();
				const key = pair.join('|');
				const last = norm.history.length > 0 ? norm.history[norm.history.length - 1] : null;
				const existing = seen.get(key);
				if (!existing) {
					seen.set(key, {
						a: pair[0],
						b: pair[1],
						standing: norm.standing,
						affinity: norm.affinity,
						recent: last ? { event: last.event, chapter: last.chapter } : null,
					});
				} else {
					// Reciprocal — average standing/affinity, keep newer history event
					existing.standing = Math.round((existing.standing + norm.standing) / 2);
					existing.affinity = Math.round((existing.affinity + norm.affinity) / 2);
					if (last && (!existing.recent || last.chapter > existing.recent.chapter)) {
						existing.recent = { event: last.event, chapter: last.chapter };
					}
				}
			}
		}
		return [...seen.values()]
			.sort((x, y) => (Math.abs(y.standing) + Math.abs(y.affinity)) - (Math.abs(x.standing) + Math.abs(x.affinity)))
			.slice(0, 12);
	});

	// ── Timeline: chronological log of chapters + world events + entry creations ──
	type TimelineKind = 'chapter' | 'event' | 'entry';
	interface TimelineRow {
		when: number;
		kind: TimelineKind;
		title: string;
		detail?: string;
		entryType?: string;
	}

	let timelineFilter = $state<'all' | TimelineKind>('all');
	let timelineCollapsed = $state(false);

	// Wiki export
	let exportingWiki = $state(false);
	let wikiVaultStatus = $state<StoryVaultStatus | null>(null);
	let wikiVaultLoading = $state(false);
	let wikiVaultAction = $state<'sync' | 'index' | 'lint' | null>(null);
	let wikiVaultError = $state<string | null>(null);
	let lastWikiVaultStatusKey = $state<string | null>(null);
	let syncOutboxRows = $state<SyncOutboxOp[]>([]);
	let syncOutboxLoading = $state(false);
	let syncOutboxError = $state<string | null>(null);
	let lastSyncOutboxKey = $state<string | null>(null);
	let syncRepairAction = $state<string | null>(null);
	let engineProjectionLoading = $state(false);
	let engineProjectionError = $state<string | null>(null);
	let lastEngineProjectionKey = $state<string | null>(null);
	let drawerTab = $state<'player' | 'characters' | 'story' | 'technical'>('story');
	let protagonistNameDraft = $state('');
	let protagonistDescriptionDraft = $state('');
	let protagonistPromptDraft = $state('');
	let protagonistReputationDraft = $state('');
	let protagonistAssetsDraft = $state('');
	let protagonistSheetDraft = $state<PlayerSheet>(normalizePlayerSheet(null));
	let protagonistSaving = $state(false);
	let protagonistSaveError = $state<string | null>(null);
	let protagonistSavedAt = $state<number | null>(null);
	let protagonistDraftKey = $state<string | null>(null);
	let characterNameDraft = $state('');
	let characterBioDraft = $state('');
	let characterAppearanceDraft = $state('');
	let characterPersonalityDraft = $state('');
	let characterRankDraft = $state('');
	let characterDispositionDraft = $state('neutral');
	let characterAffinityDraft = $state('0');
	let characterGoalsDraft = $state('');
	let characterFactionTagsDraft = $state('');
	let characterKnownFactsDraft = $state('');
	let characterSaving = $state(false);
	let characterCreateError = $state<string | null>(null);
	let characterCreatedAt = $state<number | null>(null);
	const terminalStoryId = $derived(story.currentStory?.serverStoryId ?? null);
	const localStoryId = $derived(story.currentStory?.id ?? null);
	const wikiVaultStatusKey = $derived(terminalStoryId ? `${terminalStoryId}:${story.currentStory?.serverVersion ?? 0}` : null);
	const engineProjectionKey = $derived(terminalStoryId ? `${terminalStoryId}:${story.currentStory?.serverVersion ?? 0}` : null);
	const syncOutboxKey = $derived(localStoryId && terminalStoryId
		? `${localStoryId}:${story.currentStory?.syncStatus ?? 'synced'}:${story.currentStory?.serverVersion ?? 0}`
		: null);
	const wikiVaultCounts = $derived(wikiVaultStatus?.manifest?.counts ?? null);
	const openSyncOps = $derived(syncOutboxRows.filter((op) => ['pending', 'pushing', 'rejected', 'needs_repair'].includes(op.status)));
	const repairSyncOps = $derived(openSyncOps.filter((op) => op.status === 'needs_repair' || op.status === 'rejected'));
	const pendingSyncOps = $derived(openSyncOps.filter((op) => op.status === 'pending' || op.status === 'pushing'));
	const terminalSync = $derived(terminalSyncDisplay({
		syncStatus: story.currentStory?.syncStatus,
		gatewayConnected: story.engineStreamStatus.connected,
		pendingCount: pendingSyncOps.length,
		repairCount: repairSyncOps.length,
	}));
	const terminalSyncClass = $derived(terminalSyncToneClass(terminalSync.tone));
	const engineProjection = $derived(story.campaignProjection);
	const engineCacheTotal = $derived((engineProjection?.cache.hitCount ?? 0) + (engineProjection?.cache.missCount ?? 0));
	const engineCacheHitRate = $derived(engineCacheTotal > 0 ? Math.round(((engineProjection?.cache.hitCount ?? 0) / engineCacheTotal) * 100) : null);
	const engineCacheSegments = $derived((engineProjection?.cache.segments ?? []).slice(0, 5));
	const engineCacheInvalidations = $derived((engineProjection?.cache.byKind ?? []).reduce((sum, kind) => sum + kind.invalidatedCount, 0));
	const lastTurnPerformance = $derived(story.lastTurnPerformance);
	const lastContextReceipt = $derived(story.lastContextReceipt);

	$effect(() => {
		if (!open || !story.currentStory) return;
		const key = [
			story.currentStory.id,
			protagonist?.id ?? 'none',
			protagonist?.name ?? '',
			protagonist?.description ?? '',
			protagonist?.traits?.join('|') ?? '',
			protagonistPrompt(protagonist),
			story.currentStory.playerReputation ?? '',
			protagonistAssets.join('|'),
			JSON.stringify(characterMetadata(protagonist).playerSheet ?? {}),
		].join(':');
		if (key === protagonistDraftKey) return;
		protagonistDraftKey = key;
		protagonistNameDraft = protagonist?.name ?? '';
		protagonistDescriptionDraft = protagonist?.description ?? '';
		protagonistPromptDraft = protagonistPrompt(protagonist);
		protagonistReputationDraft = story.currentStory.playerReputation ?? '';
		protagonistAssetsDraft = protagonistAssets.join('\n');
		protagonistSheetDraft = normalizePlayerSheet(characterMetadata(protagonist).playerSheet);
		protagonistSaveError = null;
		protagonistSavedAt = null;
	});

	function splitDraftLines(value: string): string[] {
		return [...new Set(value
			.split(/\r?\n|,/)
			.map((item) => item.trim())
			.filter(Boolean))];
	}

	function resetCharacterDraft() {
		characterNameDraft = '';
		characterBioDraft = '';
		characterAppearanceDraft = '';
		characterPersonalityDraft = '';
		characterRankDraft = '';
		characterDispositionDraft = 'neutral';
		characterAffinityDraft = '0';
		characterGoalsDraft = '';
		characterFactionTagsDraft = '';
		characterKnownFactsDraft = '';
	}

	async function createCharacterFromDrawer() {
		if (!story.currentStory || characterSaving) return;
		const name = characterNameDraft.trim();
		if (!name) {
			characterCreateError = 'Name is required.';
			return;
		}
		characterSaving = true;
		characterCreateError = null;
		try {
			const affinity = Number(characterAffinityDraft);
			if (!Number.isFinite(affinity)) throw new Error('Affinity must be a number.');
			await story.createCharacter({
				name,
				bio: characterBioDraft,
				appearance: characterAppearanceDraft,
				personality: characterPersonalityDraft,
				rank: characterRankDraft,
				currentDisposition: characterDispositionDraft,
				affinity: Math.max(-100, Math.min(100, Math.round(affinity))),
				motivations: splitDraftLines(characterGoalsDraft),
				factionTags: splitDraftLines(characterFactionTagsDraft),
				knownFacts: splitDraftLines(characterKnownFactsDraft),
			});
			characterCreatedAt = Date.now();
			resetCharacterDraft();
		} catch (e) {
			characterCreateError = e instanceof Error ? e.message : 'Could not create character.';
		}
		characterSaving = false;
	}

	async function saveProtagonistControls() {
		if (!story.currentStory || protagonistSaving) return;
		const name = protagonistNameDraft.trim();
		if (!name) {
			protagonistSaveError = 'Name is required.';
			return;
		}
		protagonistSaving = true;
		protagonistSaveError = null;
		try {
			await story.saveProtagonist({
				name,
				description: protagonistDescriptionDraft.trim() || null,
				prompt: protagonistPromptDraft.trim() || null,
			assets: splitDraftLines(protagonistAssetsDraft),
			playerSheet: normalizePlayerSheet(protagonistSheetDraft),
			});
			await story.updatePlayerReputation(protagonistReputationDraft.trim() || null);
			protagonistSavedAt = Date.now();
		} catch (e) {
			protagonistSaveError = e instanceof Error ? e.message : 'Could not save protagonist controls.';
		}
		protagonistSaving = false;
	}

	async function handleExportWiki() {
		if (!story.currentStory || exportingWiki) return;
		exportingWiki = true;
		try {
			if (terminalStoryId) {
				await downloadStoryVaultArchive(terminalStoryId);
				await refreshWikiVaultStatus(terminalStoryId);
			} else {
				await downloadStoryAsWiki(story.currentStory.id);
			}
		} catch (e) {
			console.error('[Wiki Export] failed:', e);
		}
		exportingWiki = false;
	}

	$effect(() => {
		const key = wikiVaultStatusKey;
		const storyId = terminalStoryId;
		if (!open) {
			lastWikiVaultStatusKey = null;
			return;
		}
		if (!storyId || !key) {
			wikiVaultStatus = null;
			wikiVaultError = null;
			lastWikiVaultStatusKey = null;
			return;
		}
		if (lastWikiVaultStatusKey !== key) {
			lastWikiVaultStatusKey = key;
			void refreshWikiVaultStatus(storyId);
		}
	});

	$effect(() => {
		const key = syncOutboxKey;
		const storyId = localStoryId;
		if (!open) {
			lastSyncOutboxKey = null;
			return;
		}
		if (!storyId || !key) {
			syncOutboxRows = [];
			syncOutboxError = null;
			lastSyncOutboxKey = null;
			return;
		}
		if (lastSyncOutboxKey !== key) {
			lastSyncOutboxKey = key;
			void refreshSyncOutbox(storyId);
		}
	});

	$effect(() => {
		const key = engineProjectionKey;
		if (!open) {
			lastEngineProjectionKey = null;
			return;
		}
		if (!terminalStoryId || !key) {
			engineProjectionError = null;
			lastEngineProjectionKey = null;
			return;
		}
		if (lastEngineProjectionKey !== key) {
			lastEngineProjectionKey = key;
			void refreshEngineProjection();
		}
	});

	async function refreshEngineProjection() {
		const storyId = terminalStoryId;
		if (!storyId || engineProjectionLoading) return;
		engineProjectionLoading = true;
		engineProjectionError = null;
		try {
			await story.refreshCampaignProjection();
			const cache = await fetchEngineCacheStatus(storyId, {
				includeSegments: true,
				segmentLimit: 5,
			});
			if (story.currentStory?.serverStoryId === storyId && story.campaignProjection) {
				story.campaignProjection = { ...story.campaignProjection, cache };
			}
			lastEngineProjectionKey = engineProjectionKey;
		} catch (e) {
			engineProjectionError = e instanceof Error ? e.message : 'Could not refresh engine projection.';
		}
		engineProjectionLoading = false;
	}

	async function refreshWikiVaultStatus(storyId = terminalStoryId) {
		if (!storyId || wikiVaultLoading) return;
		wikiVaultLoading = true;
		wikiVaultError = null;
		try {
			wikiVaultStatus = await fetchStoryVaultStatus(storyId);
		} catch (e) {
			wikiVaultError = e instanceof Error ? e.message : 'Could not read terminal wiki status.';
		}
		wikiVaultLoading = false;
	}

	async function syncWikiVault(index: boolean, lint = false) {
		const storyId = terminalStoryId;
		if (!storyId || wikiVaultAction) return;
		wikiVaultAction = lint ? 'lint' : index ? 'index' : 'sync';
		wikiVaultError = null;
		try {
			const result = await runStoryVaultJob({ storyId, index, lint, runNow: true });
			wikiVaultStatus = result.status;
			lastWikiVaultStatusKey = wikiVaultStatusKey;
		} catch (e) {
			wikiVaultError = e instanceof Error ? e.message : 'Terminal wiki job failed.';
		}
		wikiVaultAction = null;
	}

	async function refreshSyncOutbox(storyId = localStoryId) {
		if (!storyId || syncOutboxLoading) return;
		syncOutboxLoading = true;
		syncOutboxError = null;
		try {
			syncOutboxRows = await getSyncOpsForStory(storyId);
		} catch (e) {
			syncOutboxError = e instanceof Error ? e.message : 'Could not read local sync outbox.';
		}
		syncOutboxLoading = false;
	}

	async function retrySyncRepair(opId: string) {
		if (syncRepairAction) return;
		syncRepairAction = repairActionKey('retry', opId);
		syncOutboxError = null;
		try {
			await story.retryBackendSyncRepair(opId);
			await refreshSyncOutbox();
		} catch (e) {
			syncOutboxError = e instanceof Error ? e.message : 'Could not retry sync repair item.';
		}
		syncRepairAction = null;
	}

	async function discardSyncRepair(opId: string) {
		if (syncRepairAction) return;
		syncRepairAction = repairActionKey('discard', opId);
		syncOutboxError = null;
		try {
			await story.discardBackendSyncRepair(opId);
			await refreshSyncOutbox();
		} catch (e) {
			syncOutboxError = e instanceof Error ? e.message : 'Could not discard sync repair item.';
		}
		syncRepairAction = null;
	}

	function formatIso(value?: string | null): string {
		if (!value) return 'never';
		const time = Date.parse(value);
		if (!Number.isFinite(time)) return 'unknown';
		return new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	}

	function formatTimeMs(value?: number | null): string {
		if (!value) return 'unknown';
		return new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	}

	function syncOpTitle(op: SyncOutboxOp): string {
		if (op.type === 'turn_command') return 'Queued turn';
		if (op.type === 'delete_entry') return 'Delete entry';
		if (op.type === 'state_correction') return 'State correction';
		return op.type.replaceAll('_', ' ');
	}

	function repairActionKey(action: 'retry' | 'discard', opId: string): string {
		return `${action}:${opId}`;
	}

	function shortPath(value?: string | null): string {
		if (!value) return '';
		return value.split(/[\\/]/).filter(Boolean).slice(-3).join('/');
	}

	function formatCacheRate(value: number | null): string {
		return value === null ? 'n/a' : `${value}%`;
	}

	function formatDurationMs(value: number | null | undefined): string {
		const duration = Math.max(0, Math.trunc(value ?? 0));
		return duration >= 1000 ? `${(duration / 1000).toFixed(1)}s` : `${duration}ms`;
	}

	function formatOptionalTokens(value: number | null | undefined): string {
		return value === null || value === undefined ? 'n/a' : formatTokens(value);
	}

	function formatHash(value?: string | null): string {
		return value ? value.slice(0, 8) : 'none';
	}

	function cacheSegmentTitle(segment: EngineCacheSegmentDiagnostics): string {
		const dependencyCount = segment.dependencyHashes.length;
		return [
			`${segment.kind}: ${segment.hitCount} hits, ${segment.missCount} misses`,
			`${segment.tokenEstimate} tokens`,
			`${segment.invalidatedCount} invalidations`,
			`${dependencyCount} dependencies`,
			`hash ${formatHash(segment.contentHash)}`,
		].join(' | ');
	}

	function vaultFreshText(status: StoryVaultStatus | null): string {
		if (!status) return wikiVaultLoading ? 'Checking' : 'Unknown';
		if (status.vaultFresh) return 'Fresh';
		return status.exists ? 'Stale' : 'Missing';
	}

	function indexFreshText(status: StoryVaultStatus | null): string {
		if (!status) return wikiVaultLoading ? 'Checking' : 'Unknown';
		if (status.indexFresh) return 'Fresh';
		return status.indexedVersion ? 'Stale' : 'Missing';
	}

	function lintFreshText(status: StoryVaultStatus | null): string {
		if (!status) return wikiVaultLoading ? 'Checking' : 'Unknown';
		if (!status.lint.exists) return 'Not run';
		if (!status.lint.fresh) return 'Stale';
		if (status.lint.ok === true) return 'Healthy';
		if (status.lint.ok === false) return 'Issues';
		return 'Recorded';
	}

	function lintHealthClass(status: StoryVaultStatus | null): string {
		if (!status?.lint.exists) return 'text-[var(--text-muted)]';
		if (!status.lint.fresh) return 'text-amber-400';
		return status.lint.ok === false ? 'text-amber-400' : 'text-emerald-400';
	}

	const timelineRows = $derived.by(() => {
		const rows: TimelineRow[] = [];
		for (const ch of chapters) {
			rows.push({
				when: ch.createdAt,
				kind: 'chapter',
				title: ch.title || `Chapter ${ch.number}`,
				detail: ch.summary,
			});
		}
		for (const ev of story.worldEvents) {
			rows.push({
				when: ev.appliedAt ?? ev.createdAt,
				kind: 'event',
				title: ev.name,
				detail: ev.description,
			});
		}
		for (const e of story.lorebookEntries) {
			if (!e.createdAt) continue;
			rows.push({
				when: e.createdAt,
				kind: 'entry',
				title: e.name,
				entryType: e.type,
				detail: (e.description ?? '').slice(0, 120),
			});
		}
		rows.sort((a, b) => b.when - a.when); // newest first
		return timelineFilter === 'all' ? rows : rows.filter(r => r.kind === timelineFilter);
	});

	const kindIcons: Record<TimelineKind, string> = { chapter: '📖', event: '⚡', entry: '✨' };
</script>

{#if open}
<div class="world-overlay" transition:fly={{ x: 0, duration: 0 }}>
	<button class="world-backdrop" aria-label="Close world drawer" onclick={onClose}></button>

	<div
		bind:this={drawerPanel}
		class="world-panel"
		transition:fly={{ x: 560, duration: 200 }}
		role="dialog"
		aria-modal="true"
		aria-labelledby="world-drawer-title"
		tabindex="-1"
		onkeydown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
	>

		<!-- Header -->
		<div class="world-header">
			<div class="world-heading"><p class="world-eyebrow">Your story companion</p><h2 id="world-drawer-title">World state</h2><p class="world-story-title">{story.currentStory?.title ?? 'The details that bring your story to life'}</p></div>
			<div class="world-header-actions">
				<button onclick={handleExportWiki} disabled={exportingWiki || !story.currentStory}
					class="world-icon-button" aria-label="Export story wiki"
					title="Export agent-maintained Obsidian wiki vault">
					{#if exportingWiki}<Loader2 class="h-4 w-4 animate-spin" />{:else}<FileArchive class="h-4 w-4" />{/if}
				</button>
				<button onclick={onClose} class="world-icon-button" aria-label="Close world drawer">
					<X class="h-5 w-5" />
				</button>
			</div>
		</div>

		<!-- Tabs -->
		<div class="world-tabs" role="group" aria-label="World state sections">
			<button
				class:active={drawerTab === 'player'} aria-pressed={drawerTab === 'player'} aria-controls="world-drawer-content"
				onclick={() => drawerTab = 'player'}
			>
				<User size={15} strokeWidth={1.5} /><span>Player</span>
			</button>
			<button
				class:active={drawerTab === 'characters'} aria-pressed={drawerTab === 'characters'} aria-controls="world-drawer-content"
				onclick={() => drawerTab = 'characters'}
			>
				<Users size={15} strokeWidth={1.5} /><span>Characters</span>
			</button>
			<button
				class:active={drawerTab === 'story'} aria-pressed={drawerTab === 'story'} aria-controls="world-drawer-content"
				onclick={() => drawerTab = 'story'}
			>
				<BookOpen size={15} strokeWidth={1.5} /><span>Story</span>
			</button>
			<button
				class:active={drawerTab === 'technical'} aria-pressed={drawerTab === 'technical'} aria-controls="world-drawer-content"
				onclick={() => drawerTab = 'technical'}
			>
				<Activity size={15} strokeWidth={1.5} /><span>Technical</span>
			</button>
		</div>

		<div id="world-drawer-content" class="world-content space-y-7" aria-label={`${drawerTab === 'player' ? 'Player' : drawerTab === 'characters' ? 'Characters' : drawerTab === 'story' ? 'Story' : 'Technical'} details`}>
			{#if drawerTab === 'player'}
			<div>
				<div class="mb-2 flex items-center gap-2">
					<User class="h-4 w-4 text-[var(--text-accent)]" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-[var(--text-accent)]">User Character</span>
				</div>
				<div class="space-y-3 rounded-lg bg-[var(--bg-tertiary)] p-3">
					<label class="block space-y-1.5">
						<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Name</span>
						<input
							class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--text-accent)]"
							bind:value={protagonistNameDraft}
							placeholder="Player character"
						/>
					</label>

					<label class="block space-y-1.5">
						<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Description</span>
						<textarea
							class="min-h-24 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--text-accent)]"
							bind:value={protagonistDescriptionDraft}
							placeholder="Appearance, manner, role, and current situation"
						></textarea>
					</label>

					<label class="block space-y-1.5">
						<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Prompt</span>
						<textarea
							class="min-h-28 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--text-accent)]"
							bind:value={protagonistPromptDraft}
							placeholder="Player-facing guidance for narration and agency"
						></textarea>
					</label>

					<label class="block space-y-1.5">
						<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Reputation</span>
						<textarea
							class="min-h-20 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--text-accent)]"
							bind:value={protagonistReputationDraft}
							placeholder="Known standing, rumors, debts, titles, and public pressure"
						></textarea>
					</label>

					<label class="block space-y-1.5">
						<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Assets</span>
						<textarea
							class="min-h-20 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--text-accent)]"
							bind:value={protagonistAssetsDraft}
							placeholder="Safehouse, contacts, gear, favors"
						></textarea>
					</label>

					<div class="space-y-2 rounded-lg border border-[var(--border-primary)] bg-[var(--bg-primary)]/40 p-3">
						<div><p class="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-accent)]">D&D-style sheet</p><p class="mt-0.5 text-[10px] text-[var(--text-muted)]">Save ability scores to apply their modifiers to GM checks. Unsaved values are defaults; proficiency, armor, and HP do not add check bonuses.</p></div>
						<div class="grid grid-cols-3 gap-2">
							{#each DND_ABILITIES as ability}
								<label class="space-y-1"><span class="block text-center text-[10px] text-[var(--text-muted)]">{ability.label}</span><input type="number" min="1" max="30" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-center text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.abilities[ability.id]} /></label>
							{/each}
						</div>
						<div class="grid grid-cols-2 gap-2">
							<label class="space-y-1"><span class="text-[10px] text-[var(--text-muted)]">Armor Class</span><input type="number" min="0" max="99" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.armorClass} /></label>
							<label class="space-y-1"><span class="text-[10px] text-[var(--text-muted)]">Speed</span><input type="number" min="0" max="300" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.speed} /></label>
							<label class="space-y-1"><span class="text-[10px] text-[var(--text-muted)]">HP current</span><input type="number" min="0" max="999" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.hitPoints.current} /></label>
							<label class="space-y-1"><span class="text-[10px] text-[var(--text-muted)]">HP maximum</span><input type="number" min="1" max="999" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.hitPoints.max} /></label>
							<label class="col-span-2 space-y-1"><span class="text-[10px] text-[var(--text-muted)]">Proficiency bonus</span><input type="number" min="0" max="20" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-secondary)] px-2 py-1.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={protagonistSheetDraft.proficiencyBonus} /></label>
						</div>
					</div>

					<div class="flex items-center justify-between gap-3">
						<div class="min-h-5 text-[10px]">
							{#if protagonistSaveError}
								<span class="text-rose-300">{protagonistSaveError}</span>
							{:else if protagonistSavedAt}
								<span class="text-emerald-300">Saved {formatTimeMs(protagonistSavedAt)}</span>
							{:else}
								<span class="text-[var(--text-muted)]">AI reputation updates use turn cadence; manual saves apply now.</span>
							{/if}
						</div>
						<button
							onclick={saveProtagonistControls}
							disabled={protagonistSaving || !story.currentStory}
							class="inline-flex shrink-0 items-center gap-2 rounded-md border border-[var(--text-accent)]/35 bg-[var(--text-accent)]/10 px-3 py-2 text-xs font-medium text-[var(--text-accent)] transition-colors hover:bg-[var(--text-accent)]/15 disabled:cursor-not-allowed disabled:opacity-40"
						>
							{#if protagonistSaving}
								<Loader2 class="h-3.5 w-3.5 animate-spin" />
							{:else}
								<Save class="h-3.5 w-3.5" />
							{/if}
							<span>Save</span>
						</button>
					</div>
				</div>
			</div>
			{/if}

			{#if drawerTab === 'characters'}
			<div class="space-y-4">
				<div>
					<div class="mb-2 flex items-center gap-2">
						<Users class="h-4 w-4 text-[var(--text-accent)]" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-[var(--text-accent)]">Create Character</span>
					</div>
					<div class="space-y-3 rounded-lg bg-[var(--bg-tertiary)] p-3">
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Name</span>
							<input class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterNameDraft} placeholder="Character name" />
						</label>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Bio</span>
							<textarea class="min-h-20 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterBioDraft} placeholder="Short public character summary"></textarea>
						</label>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Appearance</span>
							<textarea class="min-h-16 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterAppearanceDraft} placeholder="Face, clothes, build, scars, weapons, heraldry"></textarea>
						</label>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Personality</span>
							<textarea class="min-h-16 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterPersonalityDraft} placeholder="Temperament, values, social style"></textarea>
						</label>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Known Facts</span>
							<textarea class="min-h-16 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterKnownFactsDraft} placeholder="Comma or line separated"></textarea>
						</label>
						<div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
							<label class="block space-y-1.5">
								<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Rank</span>
								<input class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterRankDraft} />
							</label>
							<label class="block space-y-1.5">
								<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Disposition</span>
								<input class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterDispositionDraft} placeholder="neutral, ally, rival" />
							</label>
							<label class="block space-y-1.5">
								<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Affinity</span>
								<input type="number" min="-100" max="100" step="1" class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterAffinityDraft} />
							</label>
						</div>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Goals</span>
							<textarea class="min-h-16 w-full resize-y rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterGoalsDraft} placeholder="Comma or line separated"></textarea>
						</label>
						<label class="block space-y-1.5">
							<span class="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Faction Tags</span>
							<input class="w-full rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] px-2.5 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--text-accent)]" bind:value={characterFactionTagsDraft} placeholder="Comma or line separated" />
						</label>
						<div class="flex items-center justify-between gap-3">
							<div class="min-h-5 text-[10px]">
								{#if characterCreateError}
									<span class="text-rose-300">{characterCreateError}</span>
								{:else if characterCreatedAt}
									<span class="text-emerald-300">Created {formatTimeMs(characterCreatedAt)}</span>
								{:else}
									<span class="text-[var(--text-muted)]">Creates a canonical character record.</span>
								{/if}
							</div>
							<button onclick={createCharacterFromDrawer} disabled={characterSaving || !story.currentStory} class="inline-flex shrink-0 items-center gap-2 rounded-md border border-[var(--text-accent)]/35 bg-[var(--text-accent)]/10 px-3 py-2 text-xs font-medium text-[var(--text-accent)] transition-colors hover:bg-[var(--text-accent)]/15 disabled:cursor-not-allowed disabled:opacity-40">
								{#if characterSaving}<Loader2 class="h-3.5 w-3.5 animate-spin" />{:else}<Save class="h-3.5 w-3.5" />{/if}
								<span>Create</span>
							</button>
						</div>
					</div>
				</div>

				<div>
					<div class="mb-2 flex items-center justify-between">
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-[var(--text-accent)]">Current Characters</span>
						<span class="text-[10px] text-[var(--text-muted)]">{story.characters.length}</span>
					</div>
					<div class="space-y-2">
						{#each story.characters as character}
							<div class="rounded-lg border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-3 py-2">
								<div class="flex items-start justify-between gap-2">
									<div class="min-w-0">
										<div class="truncate text-sm font-semibold text-[var(--text-primary)]">{character.name}</div>
										<div class="mt-0.5 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">{character.relationship ?? 'neutral'} / {character.status}</div>
									</div>
								</div>
								{#if character.description}
									<p class="mt-1 line-clamp-3 whitespace-pre-line text-xs leading-relaxed text-[var(--text-muted)]">{displayText(character.description)}</p>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			</div>
			{/if}

			{#if drawerTab === 'story'}
				<CampaignFacts />
				<SecretsPanel {open} />
				<PlotDirectorPanel />

				<!-- Protagonist -->
				{#if protagonist && false}
				<div>
					<div class="mb-2 flex items-center gap-2">
						<span class="text-xs">⭐</span>
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-[var(--text-accent)]">Protagonist</span>
					</div>
					<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
						<div class="flex items-center gap-2">
							<span class="text-sm font-semibold text-[var(--text-primary)]">{protagonist?.name ?? ''}</span>
						</div>
						{#if protagonist?.description}
							<p class="mt-1 whitespace-pre-line text-xs text-[var(--text-muted)] line-clamp-3">{displayText(protagonist?.description)}</p>
						{/if}
						{#if (protagonist?.traits?.length ?? 0) > 0}
							<div class="mt-1.5 flex flex-wrap gap-1">
								{#each protagonist?.traits ?? [] as trait}
									<span class="rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]">{trait}</span>
								{/each}
							</div>
						{/if}
					</div>
				</div>
				{/if}

			<!-- In-world time -->
			{#if worldTimeLabel}
			<div>
				<div class="mb-2 flex items-center gap-1.5">
					<Clock class="h-3.5 w-3.5 text-sky-400" />
					<span class="font-display text-[10px] tracking-wider uppercase text-sky-400">In-World Time</span>
				</div>
				<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2 text-sm tabular-nums text-[var(--text-primary)]">{worldTimeLabel}</div>
			</div>
			{/if}


			<!-- Current Location (above meters so the player's "where am I" is at the top) -->
			<div>
				<div class="mb-2 flex items-center gap-2">
					<MapPin class="h-4 w-4 text-blue-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-blue-400">Location</span>
				</div>
				{#if currentLocation}
					{@const charsHere = presenceMap.get(currentLocation.name) ?? []}
					<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
						<div class="flex items-center gap-2">
							<span class="text-xs">📍</span>
							<span class="text-sm text-[var(--text-primary)]">{currentLocation.name}</span>
						</div>
						{#if currentLocation.description}
							<p class="mt-1 text-xs text-[var(--text-muted)]">{currentLocation.description}</p>
						{/if}
						{#if charsHere.length > 0}
							<div class="mt-1 flex flex-wrap gap-1">
								{#each charsHere as name}
									<span class="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[9px] text-emerald-400">{name}</span>
								{/each}
							</div>
						{/if}
					</div>
				{:else}
					<p class="text-xs text-[var(--text-muted)]">No current location.</p>
				{/if}
			</div>


			<!-- Meters (visible only) -->
			{#if visibleMeters.length > 0}
			<div>
				<div class="mb-2 flex items-center gap-2">
					<Activity class="h-4 w-4 text-pink-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-pink-400">Meters ({visibleMeters.length})</span>
				</div>
				<div class="space-y-1.5">
					{#each visibleMeters as m}
						{@const pct = Math.max(0, Math.min(100, (m.value / Math.max(1, m.max)) * 100))}
						<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
							<div class="flex items-center justify-between text-xs">
								<span class="capitalize text-[var(--text-primary)]">{m.name}</span>
								<span class="tabular-nums text-[var(--text-muted)]">{m.value}/{m.max}</span>
							</div>
							<div class="mt-1 h-1 rounded-full bg-[var(--bg-primary)] overflow-hidden">
								<div class="h-full rounded-full bg-pink-500 transition-all" style="width: {pct}%"></div>
							</div>
						</div>
					{/each}
				</div>
			</div>
			{/if}


			<!-- Presence Map -->
			{#if presenceMap.size > 0}
			<div>
				<div class="mb-2 flex items-center gap-2">
					<MapPin class="h-4 w-4 text-emerald-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-emerald-400">Presence</span>
				</div>
				<div class="space-y-1.5">
					{#each [...presenceMap.entries()] as [locName, charNames]}
						<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
							<div class="flex items-center gap-1.5">
								<span class="text-xs">📍</span>
								<span class="text-xs font-semibold text-[var(--text-primary)]">{locName}</span>
							</div>
							<div class="mt-1 flex flex-wrap gap-1">
								{#each charNames as name}
									{@const char = activeChars.find(c => c.name === name)}
									<span class="group flex items-center gap-0.5 rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]">
										{name}
										{#if char}
											<button
												onclick={() => story.clearPresence(char.id)}
												class="ml-0.5 inline-flex rounded-full p-0.5 text-[var(--text-muted)] hover:bg-red-500/20 hover:text-red-400 opacity-60 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
												title="Remove presence"
											>
												<X class="h-2.5 w-2.5" />
											</button>
										{/if}
									</span>
								{/each}
							</div>
						</div>
					{/each}
				</div>
			</div>
			{/if}


			<!-- Characters -->
			<div>
				<div class="mb-2 flex items-center gap-2">
					<Users class="h-4 w-4 text-[var(--text-accent)]" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-[var(--text-accent)]">Characters ({activeNpcs.length})</span>
				</div>
				{#if activeNpcs.length === 0}
					<p class="text-xs text-[var(--text-muted)]">No characters yet.</p>
				{:else}
					<div class="space-y-2">
						{#each activeNpcs as char}
							<div class="rounded-lg bg-[var(--bg-tertiary)] p-2.5">
								<div class="flex items-center gap-2">
									<span class="text-xs">{char.relationship === 'self' ? '⭐' : '👤'}</span>
									<span class="text-sm font-semibold text-[var(--text-primary)]">{char.name}</span>
									{#if char.relationship && char.relationship !== 'self'}
										<span class="rounded bg-[var(--bg-primary)] px-1 py-0.5 text-[9px] text-[var(--text-muted)]">{char.relationship}</span>
									{/if}
								</div>
								{#if char.description}
									<p class="mt-1 whitespace-pre-line text-xs text-[var(--text-muted)] line-clamp-2">{displayText(char.description)}</p>
								{/if}
								{#if char.traits && char.traits.length > 0}
									<div class="mt-1.5 flex flex-wrap gap-1">
										{#each char.traits as trait}
											<span class="rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]">{trait}</span>
										{/each}
									</div>
								{/if}
								{#if char.metadata?.lastSeenLocation}
									<div class="mt-1 flex items-center gap-1 text-[9px] text-[var(--text-muted)]">
										<MapPin class="h-2.5 w-2.5" />
										<span>{char.metadata.lastSeenLocation}</span>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>


			<!-- Items -->
			<div>
				<div class="mb-2 flex items-center gap-2">
					<Swords class="h-4 w-4 text-amber-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-amber-400">Items ({story.items.length})</span>
				</div>
				{#if story.items.length === 0}
					<p class="text-xs text-[var(--text-muted)]">No items found.</p>
				{:else}
					<div class="space-y-1.5">
						{#each story.items as item}
							<div class="flex items-center gap-2 rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
								<span class="text-xs">🗡️</span>
								<span class="text-sm text-[var(--text-primary)]">{item.name}{item.metadata?.quantityKnown === false ? '' : item.quantity === 0 ? ' · none left' : item.quantity > 1 ? ` ×${item.quantity}` : ''}</span>
								{#if item.equipped}
									<span class="rounded bg-amber-500/10 px-1 py-0.5 text-[9px] text-amber-400">equipped</span>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>


			<!-- Promises & Agreements — treaties, oaths, debts, marriages, bargains -->
			{#if activeAgreements.length > 0 || pastAgreements.length > 0}
			<div>
				<button class="mb-2 flex w-full items-center justify-between gap-2"
					onclick={() => agreementsCollapsed = !agreementsCollapsed}>
					<div class="flex items-center gap-2">
						<Scale class="h-4 w-4 text-violet-400" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-violet-400">Promises & Agreements</span>
						<span class="text-[10px] text-[var(--text-muted)]">
							{activeAgreements.length + pastAgreements.length}
						</span>
					</div>
					{#if agreementsCollapsed}<ChevronRight class="h-3.5 w-3.5 text-[var(--text-muted)]" />
					{:else}<ChevronDown class="h-3.5 w-3.5 text-[var(--text-muted)]" />{/if}
				</button>

				{#if !agreementsCollapsed}
					{#if activeAgreements.length > 0}
						<div class="mb-3">
							<div class="mb-1 flex items-center gap-1.5">
								<span class="text-[9px] tracking-wider uppercase text-violet-400/80">Current ({activeAgreements.length})</span>
							</div>
							<div class="space-y-1">
								{#each activeAgreements as a}
									<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
										<div class="flex items-baseline gap-1.5 text-[10px]">
											<span class="rounded bg-violet-500/10 px-1 py-0.5 text-violet-400 capitalize">{a.category} · {a.status}</span>
											<span class="text-[var(--text-primary)] truncate">{a.parties.join(' ↔ ')}</span>
											{#if a.secrecy !== 'public'}
												<span class="ml-auto rounded bg-rose-500/10 px-1 py-0 text-rose-400 italic">{a.secrecy}</span>
											{/if}
											{#if a.createdChapterNumber != null}
												<span class="text-[9px] text-[var(--text-muted)]">ch.{a.createdChapterNumber}</span>
											{/if}
										</div>
										<p class="mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)] line-clamp-2">{a.terms}</p>
										{#if a.consequences && a.consequences.length > 0}
											<p class="mt-0.5 text-[9px] italic text-[var(--text-muted)]/70 line-clamp-1">→ {a.consequences[0]}</p>
										{/if}
									</div>
								{/each}
							</div>
						</div>
					{/if}

					{#if pastAgreements.length > 0}
						<div>
							<div class="mb-1 flex items-center gap-1.5">
								<span class="text-[9px] tracking-wider uppercase text-[var(--text-muted)]">Past ({pastAgreements.length})</span>
							</div>
							<div class="space-y-1">
								{#each pastAgreements as a}
									{@const statusColor = a.status === 'fulfilled' ? 'text-emerald-400' : a.status === 'broken' ? 'text-rose-400' : 'text-[var(--text-muted)]'}
									<div class="rounded-lg bg-[var(--bg-tertiary)]/60 px-2.5 py-1.5">
										<div class="flex items-baseline gap-1.5 text-[10px]">
											<span class="rounded bg-[var(--bg-primary)] px-1 py-0.5 text-[var(--text-muted)] capitalize">{a.category}</span>
											<span class="text-[var(--text-muted)] truncate">{a.parties.join(' ↔ ')}</span>
											<span class="ml-auto italic capitalize {statusColor}">{a.status}</span>
											{#if a.resolvedChapterNumber != null}
												<span class="text-[9px] text-[var(--text-muted)]">ch.{a.resolvedChapterNumber}</span>
											{/if}
										</div>
										<p class="mt-0.5 text-[9px] leading-relaxed text-[var(--text-muted)]/70 line-clamp-1">{a.terms}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}
				{/if}
			</div>
			{/if}


			<!-- Factions -->
			{#if allFactionEntries.length > 0}
			<div>
				<div class="mb-2 flex items-center gap-2">
					<Flag class="h-4 w-4 text-orange-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-orange-400">Factions ({visibleFactionEntries.length}/{allFactionEntries.length})</span>
				</div>

				<div class="mb-2 space-y-2">
					<div class="relative">
						<Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
						<input
							aria-label="Search factions"
							value={factionSearch}
							oninput={(e) => setFactionSearch((e.currentTarget as HTMLInputElement).value)}
							placeholder="Search factions..."
							class="w-full rounded-lg border border-[var(--border-primary)] bg-[var(--bg-tertiary)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-orange-400 focus:outline-none"
						/>
					</div>
					<div class="grid grid-cols-2 gap-2">
						<select
							aria-label="Filter factions by status"
							value={factionStatusFilter}
							onchange={(e) => setFactionStatus((e.currentTarget as HTMLSelectElement).value as FactionStatusFilter)}
							class="rounded-lg border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-orange-400 focus:outline-none"
						>
							<option value="all">All statuses</option>
							<option value="allied">Allied</option>
							<option value="neutral">Neutral</option>
							<option value="hostile">Hostile</option>
							<option value="unknown">Unknown</option>
						</select>
						<select
							aria-label="Sort factions"
							value={factionSortMode}
							onchange={(e) => setFactionSort((e.currentTarget as HTMLSelectElement).value as FactionSortMode)}
							class="rounded-lg border border-[var(--border-primary)] bg-[var(--bg-tertiary)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-orange-400 focus:outline-none"
						>
							<option value="relevance">Relevance</option>
							<option value="standing">Standing</option>
							<option value="resources">Resources</option>
							<option value="name">Name</option>
						</select>
					</div>
					{#if factionSearch || factionStatusFilter !== 'all'}
						<div class="flex items-center justify-between rounded-lg bg-[var(--bg-tertiary)]/60 px-2.5 py-1 text-[10px] text-[var(--text-muted)]">
							<span>{filteredFactionEntries.length} match{filteredFactionEntries.length === 1 ? '' : 'es'}</span>
							<button
								class="text-orange-300 hover:text-orange-200"
								onclick={() => {
									factionSearch = '';
									factionStatusFilter = 'all';
									resetFactionRosterLimit();
								}}
							>
								Clear
							</button>
						</div>
					{/if}
				</div>

				<div class="space-y-2">
					{#each visibleFactionEntries as faction}
						{@const fs = faction.state as FactionEntryState}
						{@const members = (fs.knownMembers ?? []).map(id => story.lorebookEntries.find(e => e.id === id)?.name ?? id).slice(0, 5)}
						{@const unresolvedMembers = (fs.unresolvedKnownMembers ?? []).slice(0, 5)}
						{@const topGoal = (fs.goals ?? []).filter(g => (g.progress ?? 0) < 100).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0]}
						{@const lastMove = latestFactionAction(faction.name)}
						<div class="rounded-lg bg-[var(--bg-tertiary)] p-2.5">
							<div class="flex items-center gap-1.5">
								<span class="text-sm font-semibold text-[var(--text-primary)] truncate">{faction.name}</span>
								<span class="rounded bg-[var(--bg-primary)] px-1 py-0.5 text-[9px] capitalize text-[var(--text-muted)]">{fs.status ?? 'unknown'}</span>
								<span class="ml-auto font-mono text-[10px] text-[var(--text-muted)]">{(fs.playerStanding ?? 0) > 0 ? '+' : ''}{fs.playerStanding ?? 0}</span>
							</div>
							{#if topGoal}
								<p class="mt-1 text-xs text-[var(--text-muted)] line-clamp-2">Goal: {topGoal.description} ({topGoal.progress ?? 0}%)</p>
							{/if}
							{#if fs.resources}
								<div class="mt-1.5 grid grid-cols-5 gap-1 text-center text-[9px] text-[var(--text-muted)]">
									<span title="Military">mil {fs.resources.military}</span>
									<span title="Wealth">wel {fs.resources.wealth}</span>
									<span title="Influence">inf {fs.resources.influence}</span>
									<span title="Information">spy {fs.resources.information}</span>
									<span title="Morale">mor {fs.resources.morale}</span>
								</div>
							{/if}
							{#if members.length > 0}
								<p class="mt-1 text-[10px] text-[var(--text-muted)] line-clamp-1">Members: {members.join(', ')}</p>
							{/if}
							{#if unresolvedMembers.length > 0}
								<p class="mt-1 text-[10px] text-amber-300/80 line-clamp-1" title="Mentioned by evidence, not approved as character canon">
									Unresolved members: {unresolvedMembers.join(', ')}
								</p>
							{/if}
							{#if lastMove}
								<p class="mt-1 text-[10px] text-orange-300/80 line-clamp-1">Last move: {lastMove.action}</p>
							{/if}
						</div>
					{/each}
				</div>

				{#if filteredFactionEntries.length === 0}
					<p class="rounded-lg bg-[var(--bg-tertiary)]/60 px-3 py-2 text-xs text-[var(--text-muted)]">No factions match the current filters.</p>
				{:else if hiddenFactionCount > 0 || factionDisplayLimit > FACTION_PAGE_SIZE}
					<div class="mt-2 flex flex-wrap gap-2">
						{#if hiddenFactionCount > 0}
							<button
								class="flex items-center gap-1.5 rounded-lg bg-[var(--text-accent)]/12 px-2.5 py-1.5 text-[10px] text-[var(--text-accent)] transition-colors hover:bg-[var(--text-accent)]/20"
								onclick={() => factionDisplayLimit = Math.min(filteredFactionEntries.length, factionDisplayLimit + FACTION_PAGE_SIZE)}
							>
								<ChevronDown class="h-3 w-3" />
								Show {Math.min(FACTION_PAGE_SIZE, hiddenFactionCount)} more
							</button>
							<button
								class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-[10px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
								onclick={() => factionDisplayLimit = filteredFactionEntries.length}
							>
								Show all {filteredFactionEntries.length}
							</button>
						{/if}
						{#if factionDisplayLimit > FACTION_PAGE_SIZE}
							<button
								class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5 text-[10px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
								onclick={resetFactionRosterLimit}
							>
								Collapse
							</button>
						{/if}
					</div>
				{/if}
			</div>
			{/if}


			<!-- Alliances — inter-faction relations, deduped symmetric pairs -->
			{#if alliances.length > 0}
			<div>
				<button class="mb-2 flex w-full items-center justify-between gap-2"
					onclick={() => alliancesCollapsed = !alliancesCollapsed}>
					<div class="flex items-center gap-2">
						<Handshake class="h-4 w-4 text-cyan-400" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-cyan-400">Alliances</span>
						<span class="text-[10px] text-[var(--text-muted)]">{alliances.length}</span>
					</div>
					{#if alliancesCollapsed}<ChevronRight class="h-3.5 w-3.5 text-[var(--text-muted)]" />
					{:else}<ChevronDown class="h-3.5 w-3.5 text-[var(--text-muted)]" />{/if}
				</button>

				{#if !alliancesCollapsed}
					<div class="space-y-1">
						{#each alliances as r}
							{@const standingColor =
								r.standing >= 50 ? 'text-emerald-400'
								: r.standing >= 30 ? 'text-cyan-400'
								: r.standing <= -50 ? 'text-rose-400'
								: r.standing <= -30 ? 'text-amber-400'
								: 'text-[var(--text-muted)]'}
							{@const sign = (n: number) => `${n > 0 ? '+' : ''}${n}`}
							<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
								<div class="flex items-baseline gap-1.5 text-[10px]">
									<span class="text-[var(--text-primary)] truncate">{r.a}</span>
									<span class="text-[var(--text-muted)]">↔</span>
									<span class="text-[var(--text-primary)] truncate">{r.b}</span>
									<span class="ml-auto font-mono {standingColor}">st:{sign(r.standing)}</span>
									<span class="font-mono text-[var(--text-muted)]">af:{sign(r.affinity)}</span>
								</div>
								{#if r.recent}
									<p class="mt-0.5 text-[9px] italic text-[var(--text-muted)]/70 line-clamp-1">ch.{r.recent.chapter}: {r.recent.event}</p>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>
			{/if}


			<!-- World Chronicle — off-screen happenings when in-world time passes -->
			<WorldChroniclePanel {open} />

			<!-- Living World — factions, rumors, world events -->
			{#if recentFactionActions.length > 0 || activeRumors.length > 0 || recentWorldEvents.length > 0}
			<div>
				<button class="mb-2 flex w-full items-center justify-between gap-2"
					onclick={() => livingWorldCollapsed = !livingWorldCollapsed}>
					<div class="flex items-center gap-2">
						<Zap class="h-4 w-4 text-violet-400" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-violet-400">Living World</span>
						<span class="text-[10px] text-[var(--text-muted)]">
							{recentFactionActions.length + activeRumors.length + recentWorldEvents.length}
						</span>
					</div>
					{#if livingWorldCollapsed}<ChevronRight class="h-3.5 w-3.5 text-[var(--text-muted)]" />
					{:else}<ChevronDown class="h-3.5 w-3.5 text-[var(--text-muted)]" />{/if}
				</button>

				{#if !livingWorldCollapsed}
					{#if recentFactionActions.length > 0}
						<div class="mb-3">
							<div class="mb-1 flex items-center gap-1.5">
								<Flag class="h-3 w-3 text-orange-400/80" />
								<span class="text-[9px] tracking-wider uppercase text-orange-400/80">Faction Moves ({recentFactionActions.length})</span>
							</div>
							<div class="space-y-1">
								{#each recentFactionActions as fa}
									<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
										<div class="flex items-baseline gap-1.5 text-[10px]">
											<span class="text-orange-400">{fa.factionName}</span>
											<span class="rounded bg-[var(--bg-primary)] px-1 py-0 text-[var(--text-muted)] italic">{fa.actionType}</span>
											<span class="ml-auto text-[var(--text-muted)] uppercase tracking-wider {fa.urgency === 'critical' ? 'text-rose-400' : fa.urgency === 'high' ? 'text-amber-400' : ''}">{fa.urgency}</span>
										</div>
										{#if fa.motivation && (fa.actionType === 'pressure' || fa.actionType === 'world_tick')}
											<div class="mt-0.5 text-[9px] uppercase tracking-wider text-orange-300/70">{fa.motivation}</div>
										{/if}
										<p class="mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)] line-clamp-2">{fa.action}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}

					{#if activeRumors.length > 0}
						<div class="mb-3">
							<div class="mb-1 flex items-center gap-1.5">
								<Megaphone class="h-3 w-3 text-amber-400/80" />
								<span class="text-[9px] tracking-wider uppercase text-amber-400/80">Rumors ({activeRumors.length})</span>
							</div>
							<div class="space-y-1">
								{#each activeRumors as r}
									{@const band = r.truthfulness >= 0.7 ? 'reliable' : r.truthfulness >= 0.4 ? 'uncertain' : 'dubious'}
									{@const bandColor = band === 'reliable' ? 'text-emerald-400' : band === 'uncertain' ? 'text-amber-400' : 'text-rose-400'}
									<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
										<div class="flex items-baseline gap-1.5 text-[10px]">
											<span class="rounded bg-[var(--bg-primary)] px-1 py-0 italic {bandColor}">{band}</span>
											<span class="text-[var(--text-muted)]">{r.spreadRadius}</span>
											{#if r.status === 'mature'}
												<span class="ml-auto text-[var(--text-muted)] italic">mature</span>
											{/if}
										</div>
										<p class="mt-0.5 text-[10px] leading-relaxed text-[var(--text-primary)] line-clamp-2">{r.content}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}

					{#if recentWorldEvents.length > 0}
						<div>
							<div class="mb-1 flex items-center gap-1.5">
								<Zap class="h-3 w-3 text-fuchsia-400/80" />
								<span class="text-[9px] tracking-wider uppercase text-fuchsia-400/80">World Events ({recentWorldEvents.length})</span>
							</div>
							<div class="space-y-1">
								{#each recentWorldEvents as ev}
									<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-1.5">
										<div class="flex items-baseline gap-1.5 text-[10px]">
											<span class="text-fuchsia-400 truncate">{ev.name}</span>
											<span class="ml-auto rounded bg-[var(--bg-primary)] px-1 py-0 text-[var(--text-muted)] italic">{ev.severity}</span>
										</div>
										<p class="mt-0.5 text-[10px] leading-relaxed text-[var(--text-muted)] line-clamp-2">{ev.description}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}
				{/if}
			</div>
			{/if}


			<!-- Lorebook -->
			{#if story.lorebookEntries.length > 0}
			<div>
				<div class="mb-2 flex items-center gap-2">
					<ScrollText class="h-4 w-4 text-purple-400" />
					<span class="world-section-title font-display text-xs tracking-wider uppercase text-purple-400">Active Lore ({story.lorebookEntries.length})</span>
				</div>
				<div class="space-y-1.5">
					{#each story.lorebookEntries.slice(0, 10) as entry}
						<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
							<div class="flex items-center gap-1.5">
								<span class="text-sm text-[var(--text-primary)]">{entry.name}</span>
								<span class="rounded bg-[var(--bg-primary)] px-1 py-0.5 text-[9px] capitalize text-[var(--text-muted)]">{entry.type}</span>
							</div>
							<p class="mt-0.5 text-xs text-[var(--text-muted)] line-clamp-1">{entry.description}</p>
						</div>
					{/each}
				</div>
			</div>
			{/if}


			<!-- Story Memory: Arcs → Uncovered Chapters -->
			{#if story.currentStory?.serverStoryId}
				<MemoryProcessingStatus storyId={story.currentStory.serverStoryId} />
			{/if}
			<div>
				<div class="mb-2 flex items-center justify-between">
					<div class="flex items-center gap-2">
						<Layers class="h-4 w-4 text-orange-400" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-orange-400">Story Memory</span>
					</div>
					{#if arcs.length > 0 || chapters.length > 0}
						<button onclick={exportArcsAsJson} class="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]" title="Export sagas, arcs & chapters">
							<Download class="h-3.5 w-3.5" />
						</button>
					{/if}
				</div>

				{#if arcs.length === 0 && chapters.length === 0}
					<p class="text-xs text-[var(--text-muted)]">No chapters yet. Each chapter summarizes 20 completed turns, each arc summarizes 10 chapters, and each saga condenses 2 arcs.</p>
				{/if}

				<!-- Sagas (two arcs each; the GM reads these instead of their arcs) -->
				{#if sagas.length > 0}
					<div class="mb-2 flex items-center gap-2">
						<ScrollText class="h-3.5 w-3.5 text-amber-400" />
						<span class="text-[10px] tracking-wider uppercase text-amber-400">Sagas ({sagas.length})</span>
					</div>
					<div class="space-y-1.5 mb-3">
						{#each sagas as saga (saga.id)}
							<div class="rounded-lg bg-[var(--bg-tertiary)] overflow-hidden border-l-2 border-amber-500/50">
								<button
									class="flex w-full items-center gap-2 px-2.5 py-2 text-left"
									onclick={() => toggleSaga(saga.id)}
									aria-expanded={expandedSaga === saga.id}
								>
									{#if expandedSaga === saga.id}
										<ChevronDown class="h-3 w-3 shrink-0 text-amber-400" />
									{:else}
										<ChevronRight class="h-3 w-3 shrink-0 text-amber-400" />
									{/if}
									<span class="shrink-0 text-[10px] font-bold text-amber-400/80">SAGA {saga.sagaNumber}</span>
									<span class="text-sm text-[var(--text-primary)] truncate">{saga.title}</span>
									<span class="ml-auto shrink-0 text-[9px] text-[var(--text-muted)]">{sagaSpan.get(saga.id)}</span>
								</button>

								{#if expandedSaga === saga.id}
									<div class="border-t border-[var(--border-primary)] px-2.5 py-2 space-y-2.5">
										{#each sagaBlocks(saga.summary) as block}
											<div>
												{#if block.heading}
													<div class="mb-0.5 text-[11px] font-semibold text-amber-300/90">{block.heading}</div>
												{/if}
												{#each block.lines as line}
													{#if line.startsWith('- ')}
														<p class="pl-2 border-l border-amber-500/20 text-[11px] leading-relaxed text-[var(--text-muted)]">{line.slice(2)}</p>
													{:else}
														<p class="text-xs leading-relaxed text-[var(--text-secondary)]">{line}</p>
													{/if}
												{/each}
											</div>
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				<!-- Arcs (condensed chapter groups) -->
				{#if arcs.length > 0}
					<div class="space-y-1.5 mb-3">
						{#each arcs as arc}
							<div class="rounded-lg bg-[var(--bg-tertiary)] overflow-hidden border-l-2 border-orange-500/40">
								<button
									class="flex w-full items-center gap-2 px-2.5 py-2 text-left"
									onclick={() => toggleArc(arc.id)}
								>
									{#if expandedArc === arc.id}
										<ChevronDown class="h-3 w-3 shrink-0 text-orange-400" />
									{:else}
										<ChevronRight class="h-3 w-3 shrink-0 text-orange-400" />
									{/if}
									<span class="text-[10px] font-bold text-orange-400/70">ARC {arc.arcNumber}</span>
									<span class="text-sm text-[var(--text-primary)] truncate">{arc.title}</span>
									{#if sagaByArc.has(arc.id)}
										<span class="ml-auto shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-400" title="The GM reads this arc through its saga">Saga {sagaByArc.get(arc.id)}</span>
									{/if}
									<span class="{sagaByArc.has(arc.id) ? '' : 'ml-auto '}shrink-0 text-[9px] text-[var(--text-muted)]">Ch.{arc.chapterRange}</span>
								</button>

								{#if expandedArc === arc.id}
									<div class="border-t border-[var(--border-primary)] px-2.5 py-2 space-y-2">
										<p class="text-xs leading-relaxed text-[var(--text-muted)]">{arc.summary}</p>

										{#if arc.keyPlotPoints.length > 0}
											<div>
												<span class="text-[9px] font-semibold text-[var(--text-muted)]">Key Events:</span>
												<ul class="mt-0.5 space-y-0.5">
													{#each arc.keyPlotPoints as point}
														<li class="text-[10px] text-[var(--text-muted)] pl-2 border-l border-orange-500/20">{point}</li>
													{/each}
												</ul>
											</div>
										{/if}

										{#if arc.characterArcs.length > 0}
											<div class="flex flex-wrap gap-1">
												{#each arc.characterArcs as ca}
													<span class="rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]" title={ca.development}>{ca.name}</span>
												{/each}
											</div>
										{/if}

										{#if arc.unresolvedThreads.length > 0}
											<div>
												<span class="text-[9px] font-semibold text-amber-400/70">Open Threads:</span>
												<div class="mt-0.5 flex flex-wrap gap-1">
													{#each arc.unresolvedThreads as thread}
														<span class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-400">{thread}</span>
													{/each}
												</div>
											</div>
										{/if}

										{#if arc.emotionalProgression}
											<div class="text-[9px] italic text-[var(--text-muted)]">{arc.emotionalProgression}</div>
										{/if}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				<!-- Uncovered Chapters (not yet in an arc) -->
				{#if uncoveredChapters.length > 0}
					<div class="mb-2 flex items-center gap-2">
						<BookOpen class="h-3.5 w-3.5 text-rose-400" />
						<span class="text-[10px] tracking-wider uppercase text-rose-400">
							Chapters not in arc ({uncoveredChapters.length})
						</span>
					</div>

					<!-- Arc rollup: the server job, under the worker's 10-consecutive-chapter rule -->
					{#if story.currentStory?.serverStoryId && nextArcChapters.length > 0}
						<button
							onclick={rollUpArcOnServer}
							disabled={rollingUpArc}
							class="mb-2 flex w-full items-center justify-center gap-2 rounded-lg border border-orange-500/30 bg-orange-500/5 px-3 py-2 text-xs text-orange-400 transition-colors hover:bg-orange-500/10 disabled:opacity-40"
						>
							{#if rollingUpArc}
								<Loader2 class="h-3.5 w-3.5 animate-spin" />
								<span>Writing the arc for chapters {nextArcChapters[0].number}–{nextArcChapters[nextArcChapters.length - 1].number}…</span>
							{:else}
								<Layers class="h-3.5 w-3.5" />
								<span>Write arc now · chapters {nextArcChapters[0].number}–{nextArcChapters[nextArcChapters.length - 1].number}</span>
							{/if}
						</button>
					{/if}
					{#if arcRollupNotice}
						<p class="mb-2 text-[11px] leading-relaxed {arcRollupNotice.tone === 'error' ? 'text-rose-400' : 'text-[var(--text-secondary)]'}" role={arcRollupNotice.tone === 'error' ? 'alert' : 'status'}>{arcRollupNotice.text}</p>
					{/if}

					<div class="space-y-1.5">
						{#each uncoveredChapters as chapter}
							<div class="rounded-lg bg-[var(--bg-tertiary)] overflow-hidden">
								<button
									class="flex w-full items-center gap-2 px-2.5 py-2 text-left"
									onclick={() => toggleChapter(chapter.id)}
								>
									{#if expandedChapter === chapter.id}
										<ChevronDown class="h-3 w-3 shrink-0 text-rose-400" />
									{:else}
										<ChevronRight class="h-3 w-3 shrink-0 text-rose-400" />
									{/if}
									<span class="text-[10px] font-bold text-rose-400/70">CH.{chapter.number}</span>
									<span class="text-sm text-[var(--text-primary)] truncate">{chapter.title ?? 'Untitled'}</span>
								</button>

								{#if expandedChapter === chapter.id}
									<div class="border-t border-[var(--border-primary)] px-2.5 py-2 space-y-2">
										<p class="whitespace-pre-line text-xs leading-relaxed text-[var(--text-muted)]">{chapter.summary}</p>

										{#if chapter.emotionalTone}
											<div class="flex items-center gap-1.5">
												<span class="text-[9px] text-[var(--text-muted)]">Tone:</span>
												<span class="rounded bg-rose-500/10 px-1.5 py-0.5 text-[9px] text-rose-400">{chapter.emotionalTone}</span>
											</div>
										{/if}

										{#if chapter.characters.length > 0}
											<div class="flex flex-wrap gap-1">
												{#each chapter.characters as name}
													<span class="rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]">{name}</span>
												{/each}
											</div>
										{/if}

										{#if chapter.locations.length > 0}
											<div class="flex flex-wrap gap-1">
												{#each chapter.locations as loc}
													<span class="rounded bg-blue-500/10 px-1.5 py-0.5 text-[9px] text-blue-400">{loc}</span>
												{/each}
											</div>
										{/if}

										<div class="text-[9px] text-[var(--text-muted)]">
											{chapter.entryCount} entries
										</div>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else if chapters.length > 0}
					<p class="text-xs text-[var(--text-muted)]">All {chapters.length} chapters condensed into arcs.</p>
				{/if}
			</div>

			{/if}

			{#if drawerTab === 'technical'}
			<!-- Last recorded request -->
			{#if story.currentStory}
			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<div class="flex items-center gap-1.5">
						<Gauge class="h-3.5 w-3.5 text-cyan-400" />
						<span class="font-display text-[10px] tracking-wider uppercase text-cyan-400">Last recorded request</span>
					</div>
					<span class="text-[10px] tabular-nums text-[var(--text-secondary)]">
						{#if !story.currentStory.serverStoryId}Not recorded for browser-only saves{:else if recordedRequestTokens}~{formatTokens(recordedRequestTokens)} tokens{:else}No saved receipt{/if}
					</span>
				</div>
			</div>
			{/if}


			<!-- Terminal engine projection -->
			{#if backendWorldSim}
			<div>
				<div class="mb-2 flex items-center justify-between">
					<div class="flex items-center gap-1.5">
						<Activity class="h-3.5 w-3.5 text-sky-400" />
						<span class="font-display text-[10px] tracking-wider uppercase text-sky-400">Engine Core</span>
					</div>
					<button
						onclick={() => refreshEngineProjection()}
						disabled={engineProjectionLoading}
						class="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-tertiary)] hover:text-sky-400 disabled:opacity-40"
						title="Refresh terminal engine projection"
						aria-label="Refresh terminal engine projection"
					>
						<RefreshCw class="h-3.5 w-3.5 {engineProjectionLoading ? 'animate-spin' : ''}" />
					</button>
				</div>

				<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
					<div class="grid grid-cols-4 gap-2 text-[10px]">
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Transcript</div>
							<div class="tabular-nums text-[var(--text-primary)]">{story.entries.length}/{engineProjection?.counts.entries ?? story.entryCount}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Entities</div>
							<div class="tabular-nums text-[var(--text-primary)]">{engineProjection?.counts.entities ?? story.lorebookEntries.length}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Vault</div>
							<div class="tabular-nums {engineProjection?.vault.fileCount ? 'text-emerald-400' : 'text-amber-400'}">{engineProjection?.vault.fileCount ?? 0}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Cache Hit</div>
							<div class="tabular-nums {engineCacheHitRate !== null && engineCacheHitRate >= 50 ? 'text-emerald-400' : engineCacheHitRate !== null ? 'text-amber-400' : 'text-[var(--text-primary)]'}">
								{formatCacheRate(engineCacheHitRate)}
							</div>
						</div>
					</div>

					<div class="mt-2 grid grid-cols-3 gap-2 text-[10px]">
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Version</div>
							<div class="tabular-nums text-[var(--text-primary)]">v{engineProjection?.vault.lastIndexedVersion ?? story.currentStory?.serverVersion ?? 0}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Segments</div>
							<div class="tabular-nums text-[var(--text-primary)]">{engineProjection?.cache.entryCount ?? 0}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Cached Tokens</div>
							<div class="tabular-nums text-[var(--text-primary)]">{formatTokens(engineProjection?.cache.tokenEstimate ?? 0)}</div>
						</div>
					</div>

					{#if engineProjection?.cache.byKind?.length}
						<div class="mt-2 flex flex-wrap gap-1">
							{#each engineProjection.cache.byKind as kind}
								<span class="rounded bg-[var(--bg-primary)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]" title={`${kind.kind}: ${kind.hitCount} hits, ${kind.missCount} misses, ${kind.invalidatedCount} invalidations`}>
									{kind.kind.replaceAll('_', ' ')} {kind.hitCount}/{kind.hitCount + kind.missCount}
									{#if kind.invalidatedCount > 0}
										<span class="text-amber-400">inv {kind.invalidatedCount}</span>
									{/if}
								</span>
							{/each}
						</div>
					{/if}

					{#if engineCacheSegments.length}
						<div class="mt-2 space-y-1">
							{#each engineCacheSegments as segment}
								<div class="rounded bg-[var(--bg-primary)] px-2 py-1 text-[9px]" title={cacheSegmentTitle(segment)}>
									<div class="flex items-center justify-between gap-2">
										<span class="truncate text-[var(--text-primary)]">{segment.kind.replaceAll('_', ' ')}</span>
										<span class="shrink-0 tabular-nums text-cyan-300">{formatTokens(segment.tokenEstimate)}</span>
									</div>
									<div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--text-muted)]">
										<span class="tabular-nums">hit {segment.hitCount}/{segment.hitCount + segment.missCount}</span>
										<span class="tabular-nums {segment.invalidatedCount > 0 ? 'text-amber-400' : ''}">inv {segment.invalidatedCount}</span>
										<span class="tabular-nums">deps {segment.dependencyHashes.length}</span>
										<span class="tabular-nums">hash {formatHash(segment.contentHash)}</span>
									</div>
								</div>
							{/each}
						</div>
					{:else if (engineProjection?.cache.entryCount ?? 0) > 0}
						<div class="mt-2 rounded bg-[var(--bg-primary)] px-2 py-1 text-[9px] text-[var(--text-muted)]">
							Segment diagnostics pending refresh
						</div>
					{/if}

					{#if lastTurnPerformance}
						<div class="mt-2 rounded bg-[var(--bg-primary)] px-2 py-1.5 text-[9px]">
							<div class="mb-1 flex items-center justify-between gap-2">
								<span class="uppercase tracking-wider text-[var(--text-muted)]">Last Turn</span>
								<span class="tabular-nums {lastTurnPerformance.preparedCacheHit ? 'text-emerald-400' : 'text-amber-400'}">
									Prepared {lastTurnPerformance.preparedCacheHit ? 'hit' : 'miss'}
								</span>
							</div>
							<div class="grid grid-cols-3 gap-2 text-[9px]">
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Prompt</div>
									<div class="tabular-nums text-[var(--text-primary)]">{formatTokens(lastTurnPerformance.prompt.tokenEstimate)}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Gen</div>
									<div class="tabular-nums text-[var(--text-primary)]">{formatDurationMs(lastTurnPerformance.generation.durationMs)}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Tokens</div>
									<div class="tabular-nums text-[var(--text-primary)]">{formatOptionalTokens(lastTurnPerformance.generation.totalTokens)}</div>
								</div>
							</div>
							<div class="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[var(--text-muted)]">
								<span>{lastTurnPerformance.prompt.messageCount} messages</span>
								<span>{lastTurnPerformance.prompt.totalChars} chars</span>
								<span class={lastTurnPerformance.generation.providerCostUsd != null ? 'text-emerald-300' : ''}>
									provider cost {formatUsd(lastTurnPerformance.generation.providerCostUsd)}
								</span>
								<span>provider cache read {formatOptionalTokens(lastTurnPerformance.generation.cachedInputTokens)} · write {formatOptionalTokens(lastTurnPerformance.generation.cacheWriteTokens)}</span>
								{#if lastTurnPerformance.cache}
									<span>cache {lastTurnPerformance.cache.hitCount}/{lastTurnPerformance.cache.hitCount + lastTurnPerformance.cache.missCount}</span>
									<span>{lastTurnPerformance.cache.segmentCount} segments</span>
								{/if}
							</div>
							{#if lastTurnPerformance.slowTimings.length}
								<div class="mt-1 flex flex-wrap gap-1">
									{#each lastTurnPerformance.slowTimings.slice(0, 3) as timing}
										<span class="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[9px] text-amber-300" title={timing.operation}>
											{timing.operation.replace('turn.', '')} {formatDurationMs(timing.durationMs)}
										</span>
									{/each}
								</div>
							{/if}
						</div>
					{/if}

					{#if lastContextReceipt}
						<div class="mt-2 rounded bg-[var(--bg-primary)] px-2 py-1.5 text-[9px]">
							<div class="mb-1 flex items-center justify-between gap-2">
								<span class="uppercase tracking-wider text-[var(--text-muted)]">Context Receipt</span>
								<span class="tabular-nums {lastContextReceipt.truncated ? 'text-amber-400' : 'text-emerald-400'}">
									{lastContextReceipt.truncated ? 'Budget trimmed' : 'Within budget'}
								</span>
							</div>
							<div class="grid grid-cols-4 gap-2 text-[9px]">
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Recent</div>
									<div class="tabular-nums text-[var(--text-primary)]">{lastContextReceipt.included.recentEntries}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Memory</div>
									<div class="tabular-nums text-[var(--text-primary)]">{lastContextReceipt.included.memoryNodes}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Wiki blocks</div>
									<div class="tabular-nums text-[var(--text-primary)]">{lastContextReceipt.included.wikiChunks}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Timeline</div>
									<div class="tabular-nums text-[var(--text-primary)]">{lastContextReceipt.included.timelineEvents}</div>
								</div>
							</div>
							<div class="mt-1 grid grid-cols-4 gap-2 text-[9px]">
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Facts</div>
									<div class="tabular-nums text-[var(--text-primary)]">{lastContextReceipt.included.facts}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Patch proposals</div>
									<div class="tabular-nums {lastContextReceipt.included.patchProposals > 0 ? 'text-amber-300' : 'text-[var(--text-primary)]'}">{lastContextReceipt.included.patchProposals}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Unresolved refs</div>
									<div class="tabular-nums {lastContextReceipt.included.unresolvedCharacterReferences > 0 ? 'text-amber-300' : 'text-[var(--text-primary)]'}">{lastContextReceipt.included.unresolvedCharacterReferences}</div>
								</div>
								<div>
									<div class="uppercase tracking-wider text-[var(--text-muted)]">Warnings</div>
									<div class="tabular-nums {lastContextReceipt.included.continuityWarnings > 0 ? 'text-rose-300' : 'text-[var(--text-primary)]'}">{lastContextReceipt.included.continuityWarnings}</div>
								</div>
							</div>
							<div class="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[var(--text-muted)]">
								<span>memory {formatTokens(lastContextReceipt.budgets.memoryTokensUsed)} / {formatTokens(lastContextReceipt.budgets.memoryTokensMax)}</span>
								<span>wiki {lastContextReceipt.budgets.wikiCharsUsed} / {lastContextReceipt.budgets.wikiCharsMax} chars</span>
								<span>chapters {lastContextReceipt.included.chaptersSent} sent / {lastContextReceipt.included.chaptersSuppressedByArc} suppressed</span>
								<span>arcs {lastContextReceipt.included.arcsSent} sent</span>
								<span>prompt {lastContextReceipt.included.totalChars} chars / {formatOptionalTokens(lastContextReceipt.included.totalTokens)} tokens</span>
								{#if lastContextReceipt.included.factionSheets.length}
									<span>{lastContextReceipt.included.factionSheets.length} faction sheets</span>
								{/if}
							</div>
							{#if lastContextReceipt.selection}
								<ContextSelection selection={lastContextReceipt.selection} />
							{:else}
								<p class="mt-2 text-[var(--text-muted)]">Legacy receipt: counts may describe loaded records. Send a new turn for actual selection details.</p>
							{/if}
							{#if lastContextReceipt.unresolvedCharacterReferences.length}
								<div class="mt-1">
									<div class="mb-1 uppercase tracking-wider text-[var(--text-muted)]">Character refs kept</div>
									<div class="flex flex-wrap gap-1">
										{#each lastContextReceipt.unresolvedCharacterReferences.slice(0, 4) as reference}
											<span
												class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-300"
												title={`${reference.name}: ${reference.reason}${reference.contextLabel ? ` | ${reference.contextLabel}` : ''}${reference.sourceEntryIds.length ? ` | source ${reference.sourceEntryIds.join(', ')}` : ''}`}
											>
												{reference.name}{reference.contextLabel ? ` (${reference.contextLabel})` : ''}
											</span>
										{/each}
									</div>
								</div>
							{/if}
							{#if lastContextReceipt.continuityLedger.facts.length || lastContextReceipt.continuityLedger.patchProposals.length || lastContextReceipt.continuityLedger.warnings.length}
								<div class="mt-1">
									<div class="mb-1 uppercase tracking-wider text-[var(--text-muted)]">Ledger evidence</div>
									<div class="flex flex-wrap gap-1">
										{#each lastContextReceipt.continuityLedger.facts.slice(0, 2) as fact}
											<span
												class="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[9px] text-sky-300"
												title={`${fact.statement}${fact.sourceEntryIds.length ? ` | source ${fact.sourceEntryIds.join(', ')}` : ''}${fact.sourcePatchIds.length ? ` | patches ${fact.sourcePatchIds.join(', ')}` : ''}`}
											>
												Fact {formatHash(fact.id)}
											</span>
										{/each}
										{#each lastContextReceipt.continuityLedger.patchProposals.slice(0, 2) as proposal}
											<span
												class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[9px] text-amber-300"
												title={`${proposal.proposalType} ${proposal.status}: ${proposal.reason}${proposal.sourceEntryIds.length ? ` | source ${proposal.sourceEntryIds.join(', ')}` : ''}${proposal.sourcePatchIds.length ? ` | patches ${proposal.sourcePatchIds.join(', ')}` : ''}`}
											>
												Proposal {formatHash(proposal.id)}
											</span>
										{/each}
										{#each lastContextReceipt.continuityLedger.warnings.slice(0, 2) as warning}
											<span
												class="rounded bg-rose-500/10 px-1.5 py-0.5 text-[9px] text-rose-300"
												title={`${warning.level}/${warning.status}: ${warning.title}${warning.sourceEntryIds.length ? ` | source ${warning.sourceEntryIds.join(', ')}` : ''}${warning.sourcePatchIds.length ? ` | patches ${warning.sourcePatchIds.join(', ')}` : ''}`}
											>
												Warning {formatHash(warning.id)}
											</span>
										{/each}
									</div>
								</div>
							{/if}
							{#if lastContextReceipt.cacheSegments.length}
								<div class="mt-1">
									<div class="mb-1 uppercase tracking-wider text-[var(--text-muted)]">Cache segments</div>
									<div class="flex flex-wrap gap-1">
										{#each lastContextReceipt.cacheSegments.slice(0, 4) as segment}
											<span
												class="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[9px] {segment.hit ? 'text-emerald-300' : 'text-cyan-300'}"
												title={`${segment.kind}: ${segment.cacheKey} | ${segment.tokenEstimate} tokens | ${segment.dependencyCount} dependencies | ${segment.invalidated ? 'invalidated' : 'fresh'} | hash ${formatHash(segment.contentHash)}`}
											>
												{segment.hit ? 'Hit' : 'Miss'} {segment.kind.replaceAll('_', ' ')} {formatHash(segment.contentHash)}
											</span>
										{/each}
									</div>
								</div>
							{/if}
							{#if lastContextReceipt.skipped.length}
								<div class="mt-1 flex flex-wrap gap-1">
									{#each lastContextReceipt.skipped.slice(0, 3) as item}
										<span class="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-[9px] text-amber-300" title={`${item.source}: ${item.reason}`}>
											Skipped {item.source}
										</span>
									{/each}
								</div>
							{/if}
						</div>
					{/if}

					<div class="mt-2 space-y-1 text-[10px] text-[var(--text-muted)]">
						<div class="truncate" title={engineProjection?.vault.vaultPath ?? ''}>
							{shortPath(engineProjection?.vault.vaultPath) || 'campaign vault pending'}
						</div>
						<div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
							<span>Projection {engineProjection?.mode ?? 'loading'}</span>
							<span>Manifest {engineProjection?.vault.manifestHash ? engineProjection.vault.manifestHash.slice(0, 8) : 'none'}</span>
							<span>Invalidations {engineCacheInvalidations}</span>
							<span>Updated {formatIso(engineProjection?.vault.updatedAt)}</span>
						</div>
					</div>

					{#if engineProjectionError}
						<div class="mt-2 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[10px] text-rose-300">
							{engineProjectionError}
						</div>
					{/if}
				</div>
			</div>
			{/if}


			<!-- Terminal sync repair queue -->
			{#if backendWorldSim}
			<div>
				<div class="mb-2 flex items-center justify-between">
					<div class="flex items-center gap-1.5">
						<AlertTriangle class="h-3.5 w-3.5 {terminalSyncClass}" />
						<span class="font-display text-[10px] tracking-wider uppercase {terminalSyncClass}">
							Terminal Sync
						</span>
					</div>
					<button
						onclick={() => refreshSyncOutbox()}
						disabled={syncOutboxLoading}
						class="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-tertiary)] hover:text-teal-400 disabled:opacity-40"
						title="Refresh local terminal sync outbox"
					>
						<RefreshCw class="h-3.5 w-3.5 {syncOutboxLoading ? 'animate-spin' : ''}" />
					</button>
				</div>
				<div class="rounded-lg bg-[var(--bg-tertiary)] px-2.5 py-2">
					<div class="grid grid-cols-3 gap-2 text-[10px]">
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Status</div>
							<div class="{terminalSyncClass}">
								{terminalSync.label}
							</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Pending</div>
							<div class="tabular-nums {pendingSyncOps.length > 0 ? 'text-amber-400' : 'text-[var(--text-primary)]'}">{pendingSyncOps.length}</div>
						</div>
						<div>
							<div class="uppercase tracking-wider text-[var(--text-muted)]">Repair</div>
							<div class="tabular-nums {repairSyncOps.length > 0 ? 'text-rose-400' : 'text-[var(--text-primary)]'}">{repairSyncOps.length}</div>
						</div>
					</div>

					{#if syncOutboxError}
						<div class="mt-2 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[10px] text-rose-300">
							{syncOutboxError}
						</div>
					{/if}

					{#if repairSyncOps.length > 0}
						<div class="mt-2 space-y-1.5">
							{#each repairSyncOps.slice(0, 3) as op}
								<div class="rounded border border-rose-500/25 bg-rose-500/5 px-2 py-1.5">
									<div class="flex items-center justify-between gap-2">
										<span class="text-[10px] font-medium text-rose-300">{syncOpTitle(op)}</span>
										<span class="text-[9px] tabular-nums text-[var(--text-muted)]">{formatTimeMs(op.repairCreatedAt ?? op.updatedAt)}</span>
									</div>
									<p class="mt-0.5 line-clamp-2 text-[10px] leading-snug text-[var(--text-muted)]" title={op.repairReason ?? op.error ?? ''}>
										{op.repairReason ?? op.error ?? 'Terminal rejected this queued command.'}
									</p>
									<div class="mt-1.5 flex justify-end gap-1.5">
										<button
											onclick={() => retrySyncRepair(op.id)}
											disabled={Boolean(syncRepairAction)}
											class="flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/5 px-1.5 py-0.5 text-[9px] text-amber-300 transition-colors hover:bg-amber-500/10 disabled:cursor-not-allowed disabled:opacity-40"
											title="Put this command back in the terminal sync queue and try it now"
										>
											{#if syncRepairAction === repairActionKey('retry', op.id)}
												<Loader2 class="h-3 w-3 animate-spin" />
											{:else}
												<RefreshCw class="h-3 w-3" />
											{/if}
											<span>Retry</span>
										</button>
										<button
											onclick={() => discardSyncRepair(op.id)}
											disabled={Boolean(syncRepairAction)}
											class="flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/5 px-1.5 py-0.5 text-[9px] text-rose-300 transition-colors hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
											title="Discard this queued local command and keep terminal canon"
										>
											{#if syncRepairAction === repairActionKey('discard', op.id)}
												<Loader2 class="h-3 w-3 animate-spin" />
											{:else}
												<X class="h-3 w-3" />
											{/if}
											<span>Discard</span>
										</button>
									</div>
								</div>
							{/each}
							{#if repairSyncOps.length > 3}
								<div class="text-[10px] text-[var(--text-muted)]">+{repairSyncOps.length - 3} more repair items</div>
							{/if}
						</div>
					{:else if pendingSyncOps.length > 0}
						<div class="mt-2 text-[10px] leading-relaxed text-[var(--text-muted)]">
							{pendingSyncOps.length} queued command{pendingSyncOps.length === 1 ? '' : 's'} will push before the next backend turn or projection refresh.
						</div>
					{:else}
						<div class="mt-2 text-[10px] text-[var(--text-muted)]">Local cache is caught up with terminal canon.</div>
					{/if}
				</div>
			</div>
			{/if}


			<!-- Timeline -->
			{#if timelineRows.length > 0 || true}
			<div>
				<button class="mb-2 flex w-full items-center justify-between gap-2"
					onclick={() => timelineCollapsed = !timelineCollapsed}>
					<div class="flex items-center gap-2">
						<ScrollText class="h-4 w-4 text-amber-400" />
						<span class="world-section-title font-display text-xs tracking-wider uppercase text-amber-400">Timeline</span>
						<span class="text-[10px] text-[var(--text-muted)]">{timelineRows.length}</span>
					</div>
					{#if timelineCollapsed}<ChevronRight class="h-3.5 w-3.5 text-[var(--text-muted)]" />
					{:else}<ChevronDown class="h-3.5 w-3.5 text-[var(--text-muted)]" />{/if}
				</button>
				{#if !timelineCollapsed}
					<div class="mb-2 flex gap-1 text-[10px]">
						{#each [{ v: 'all', l: 'All' }, { v: 'chapter', l: 'Chapters' }, { v: 'event', l: 'Events' }, { v: 'entry', l: 'Entries' }] as f}
							<button class="rounded-md px-1.5 py-0.5 tracking-wider transition-colors
								{timelineFilter === f.v ? 'bg-[var(--bg-primary)] text-[var(--text-primary)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'}"
								onclick={() => timelineFilter = f.v as any}>{f.l}</button>
						{/each}
					</div>
					{#if timelineRows.length === 0}
						<p class="text-xs text-[var(--text-muted)] italic">Nothing here yet.</p>
					{:else}
						<div class="max-h-64 overflow-y-auto space-y-1.5 pr-1">
							{#each timelineRows.slice(0, 80) as row}
								<div class="rounded-lg bg-[var(--bg-tertiary)] px-2 py-1.5">
									<div class="flex items-baseline gap-1.5 text-[10px]">
										<span>{kindIcons[row.kind]}</span>
										<span class="truncate font-semibold text-[var(--text-primary)] text-xs">{row.title}</span>
										{#if row.entryType}
											<span class="rounded bg-[var(--bg-primary)] px-1 py-0 text-[9px] text-[var(--text-muted)]">{row.entryType}</span>
										{/if}
										<span class="ml-auto shrink-0 text-[var(--text-muted)]">{new Date(row.when).toLocaleDateString()}</span>
									</div>
									{#if row.detail}
										<p class="mt-0.5 line-clamp-2 text-[10px] leading-relaxed text-[var(--text-muted)]">{row.detail}</p>
									{/if}
								</div>
							{/each}
							{#if timelineRows.length > 80}
								<p class="text-center text-[10px] text-[var(--text-muted)]">+{timelineRows.length - 80} older entries</p>
							{/if}
						</div>
					{/if}
				{/if}
			</div>
			{/if}


			{/if}
		</div>
	</div>
</div>
{/if}

<style>
	.world-overlay { position:fixed; inset:0; z-index:40; display:flex; justify-content:flex-end; }
	.world-backdrop { position:absolute; inset:0; background:rgb(5 9 5 / .58); backdrop-filter:blur(3px); }
	.world-panel { position:relative; z-index:1; display:flex; flex-direction:column; width:min(560px, 100%); height:100dvh; min-height:0; padding-top:env(safe-area-inset-top); padding-bottom:env(safe-area-inset-bottom); border-left:1px solid var(--border-primary); background:var(--bg-primary); color:var(--text-primary); box-shadow:-20px 0 70px #0004; }
	.world-header { display:flex; align-items:flex-start; justify-content:space-between; gap:18px; padding:27px 26px 23px; border-bottom:1px solid var(--border-primary); background:var(--bg-secondary); }
	.world-heading { min-width:0; }
	.world-eyebrow { margin:0 0 8px; font-size:9px; font-weight:600; letter-spacing:.16em; text-transform:uppercase; color:var(--text-accent); }
	.world-heading h2 { margin:0; font-family:var(--font-display); font-size:30px; font-weight:400; line-height:1.15; letter-spacing:-.03em; }
	.world-story-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin:9px 0 0; color:var(--text-muted); font-size:12px; line-height:1.5; }
	.world-header-actions { display:flex; gap:4px; flex-shrink:0; }
	.world-icon-button { display:flex; align-items:center; justify-content:center; width:38px; height:38px; border:1px solid var(--border-primary); border-radius:7px; color:var(--text-muted); }
	.world-icon-button:hover { color:var(--text-accent); background:var(--bg-tertiary); }
	.world-icon-button:disabled { opacity:.4; }
	.world-tabs { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); flex-shrink:0; gap:4px; padding:12px 20px; border-bottom:1px solid var(--border-primary); background:var(--bg-secondary); }
	.world-tabs button { display:flex; align-items:center; justify-content:center; gap:7px; min-width:0; min-height:42px; padding:9px 8px; border:1px solid transparent; border-radius:7px; font-size:11px; font-weight:500; color:var(--text-muted); transition:background .15s, color .15s; }
	.world-tabs button:hover { background:var(--bg-tertiary); color:var(--text-primary); }
	.world-tabs button.active { color:var(--text-accent); border-color:color-mix(in srgb, var(--text-accent) 20%, transparent); background:color-mix(in srgb, var(--text-accent) 8%, transparent); }
	.world-tabs :global(svg) { flex-shrink:0; }
	.world-panel :global(button:focus-visible), .world-panel :global(input:focus-visible), .world-panel :global(textarea:focus-visible), .world-panel :global(select:focus-visible), .world-panel :global(summary:focus-visible) { outline:2px solid var(--text-accent); outline-offset:3px; }
	.world-content { min-height:0; flex:1; overflow-y:auto; overscroll-behavior:contain; padding:27px 26px 36px; }
	.world-content > div { min-width:0; }
	.world-content > div + div { padding-top:24px; border-top:1px solid var(--border-secondary); }
	.world-section-title { color:var(--text-primary); font-family:var(--font-display); font-size:19px; line-height:1.3; font-weight:400; text-transform:none; letter-spacing:-.02em; }
	.world-content :global([class~="text-[9px]"]) { font-size:10px; line-height:1.55; }
	.world-content :global([class~="text-[10px]"]) { font-size:11px; line-height:1.55; }
	.world-content :global(p) { line-height:1.7; }
	.world-content :global(label > span:first-child) { color:var(--text-secondary); font-size:11px; line-height:1.5; letter-spacing:.02em; text-transform:none; }
	.world-content :global(input:not([type='checkbox']):not([type='range'])), .world-content :global(select) { min-height:40px; font-size:12px; }
	.world-content :global(textarea) { font-size:13px; line-height:1.65; }
	.world-content :global(button) { min-height:34px; }
	.world-content :global([class~="rounded-lg"][class~="bg-[var(--bg-tertiary)]"]) { border:1px solid var(--border-secondary); border-radius:10px; background:var(--bg-secondary); }
	.world-content :global([class~="space-y-3"][class~="p-3"]) { padding:18px; }
	.world-content :global([class~="space-y-3"] > label + label) { margin-top:16px; }
	@media (max-width:600px) { .world-panel { width:100%; border-left:0; } .world-header { padding:23px 20px 20px; gap:12px; } .world-heading h2 { font-size:28px; } .world-content { padding:23px 20px calc(30px + env(safe-area-inset-bottom)); } .world-tabs { padding:10px 15px; gap:3px; } }
	@media (max-width:420px) { .world-tabs button { gap:0; padding:9px 4px; } .world-tabs :global(svg) { display:none; } .world-content { padding-left:16px; padding-right:16px; } .world-content :global([class~="space-y-3"][class~="p-3"]) { padding:14px; } }
	@media (prefers-reduced-motion:reduce) { .world-tabs button { transition:none; } }
</style>
