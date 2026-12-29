<script lang="ts">
	import { formatQuantity, hasCountedHoldings, holdingStrengthScore } from '$lib/contracts/factionHoldings';
	/**
	 * World panel, GM view. Everything here may include hidden plot information: campaign facts, secrets,
	 * NPC belief seeds, the Director, raw character and protagonist text, character creation, presence
	 * across locations, the faction roster, wiki Explore and diagnostics. The Player view (WorldSheet.svelte) imports
	 * none of it. Diagnostics data loads only while the Diagnostics tab is showing.
	 */
	import { tick, untrack } from 'svelte';
	import { ArrowLeft, BookOpen, ChartNoAxesColumn, Compass, Database, Feather, Flag, Globe, Image, Lock, Network, Users, MapPin, Plus, RefreshCw, RotateCcw, ScrollText, X } from 'lucide-svelte';
	import { normalizeRelation } from '$lib/services/ai/tools/helpers';
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import { storyUi, type WorldFocus } from '$lib/stores/storyUi.svelte';
	import { getRecentBeliefs, getSyncOpsForStory } from '$lib/services/database';
	import { fetchEngineCacheStatus } from '$lib/services/serverStories';
	import { displayText } from '$lib/utils/displayText';
	import { relationshipBadge } from '$lib/utils/relationshipBadge';
	import { buildMapRoster, characterPlaces } from '$lib/components/map/mapFramework';
	import { terminalSyncDisplay, terminalSyncDotState } from './terminalSyncDisplay';
	import CampaignFacts from './CampaignFacts.svelte';
	import SecretsPanel from './SecretsPanel.svelte';
	import PlotDirectorPanel from './PlotDirectorPanel.svelte';
	import WikiBrowser from '$lib/components/wiki/WikiBrowser.svelte';
	import ThreadManager from './ThreadManager.svelte';
	import CommitmentManager from './CommitmentManager.svelte';
	import WorldChroniclePanel from './WorldChroniclePanel.svelte';
	import MemoryProcessingStatus from './MemoryProcessingStatus.svelte';
	import CharacterPortrait from './world/CharacterPortrait.svelte';
	import FactionCard from './world/FactionCard.svelte';
	import FactionEmblem from './world/FactionEmblem.svelte';
	import StandingBar from './world/StandingBar.svelte';
	import { looksLikeRecordId, progressPercent, relationLabel, resolvePeople, signedStanding, standingTone } from './world/factionDisplay';
	import ListRow from './world/ListRow.svelte';
	import PortraitMenu from './world/PortraitMenu.svelte';
	import NpcEditor from './world/NpcEditor.svelte';
	import NewCharacterForm from './world/NewCharacterForm.svelte';
	import ProtagonistProfile from './world/ProtagonistProfile.svelte';
	import { Avatar, Button, EmptyState, IconButton, Notice, Pill, SearchInput, Section, StatRow, StatusDot, Tabs, media, tabElementId, type TabItem } from '$lib/components/ui';
	import type { EngineCacheSegmentDiagnostics } from '$lib/contracts/engine';
	import type { DreaminaIllustration } from '$lib/contracts/dreamina';
	import GmArt from './GmArt.svelte';
	import type { StoryEntry, Character, ConversationMemoryEntry, Entry, FactionActionRecord, FactionEntryState, SyncOutboxOp } from '$lib/types';

	type GmTab = 'brief' | 'explore' | 'cast' | 'plot' | 'world' | 'factions' | 'art' | 'diagnostics';
	interface Props {
		open: boolean;
		tab?: string;
		focus?: WorldFocus;
		illustrations?: DreaminaIllustration[];
		onIllustrate?: (entry: StoryEntry) => void;
	}

	let { open, illustrations = [], onIllustrate, tab = $bindable('brief'), focus = null }: Props = $props();

	const PANEL_ID = 'world-gm-panel';
	const GM_TABS: TabItem[] = [
		{ id: 'brief', label: 'Brief', icon: BookOpen },
		{ id: 'explore', label: 'Explore', icon: Compass },
		{ id: 'cast', label: 'Cast', icon: Users },
		{ id: 'plot', label: 'Plot', icon: Feather },
		{ id: 'world', label: 'World', icon: Globe },
		{ id: 'factions', label: 'Factions', icon: Flag },
		{ id: 'art', label: 'Art', icon: Image },
		{ id: 'diagnostics', label: 'Diagnostics', icon: ChartNoAxesColumn },
	];
	const here = $derived(story.locations.find(place => place.current));
	const when = $derived(story.campaignProjection?.story.currentWorldTime);
	function traceBelief(query = '') {
		storyUi.closeWorld();
		app.openRelatedMemory(query);
	}
	let desk: HTMLDivElement;
	function changeSection(next: string) {
		tab = next;
		// The sheet reuses its scrolling element across the six editors and the art gallery.
		desk?.closest('.sheet-body')?.scrollTo({ top: 0 });
	}
	const tabItems = $derived<TabItem[]>(GM_TABS.map(item => ({ ...item, count: item.id === 'cast' && story.characters.length ? story.characters.length : undefined })));
	const currentTab = $derived((GM_TABS.some(item => item.id === tab) ? tab : 'brief') as GmTab);
	const diagnosticsActive = $derived(open && currentTab === 'diagnostics');

	function openInLore(section: string, record: { id: string; name: string }) {
		storyUi.closeWorld();
		app.openLore({ storyId: story.currentStory?.id, section, recordId: record.id, query: record.name });
	}

	// ── Brief: NPC belief seeds (critical and significant conversation memory) ──
	let beliefSeeds = $state<ConversationMemoryEntry[]>([]);
	let beliefSeedsFor = $state<string | null>(null);
	let beliefSeedsError = $state<string | null>(null);

	async function loadBeliefSeeds(storyId: string) {
		beliefSeedsFor = storyId;
		beliefSeedsError = null;
		try {
			const memory = await getRecentBeliefs(storyId);
			if (story.currentStory?.id !== storyId) return;
			beliefSeeds = memory;
		} catch (error) {
			beliefSeedsFor = null;
			beliefSeedsError = error instanceof Error ? error.message : 'Could not read NPC belief seeds.';
		}
	}

	$effect(() => {
		const storyId = story.currentStory?.id ?? null;
		if (!open || currentTab !== 'brief' || !storyId || untrack(() => beliefSeedsFor) === storyId) return;
		void loadBeliefSeeds(storyId);
	});

	// ── Cast ──
	const activeChars = $derived(story.characters.filter(c => c.status === 'active'));
	let castSearch = $state('');
	let profileOpen = $state(false);
	let creatingCharacter = $state(false);
	// Starts on the focused character so the first paint is already its editor; the effect below does the rest.
	let editingCharacterId = $state<string | null>(untrack(() => focus?.characterId ?? null));
	let castNotice = $state('');
	let castError = $state('');
	let presenceBusy = $state<string | null>(null);
	let detailHeading = $state<HTMLElement | null>(null);
	let appliedFocus: WorldFocus = null;

	const editingCharacter = $derived(story.characters.find(character => character.id === editingCharacterId && character.relationship !== 'self') ?? null);
	const castCharacters = $derived.by(() => {
		const query = castSearch.trim().toLowerCase();
		if (!query) return story.characters;
		return story.characters.filter(character => [character.name, character.relationship, character.status, character.description]
			.some(value => (value ?? '').toLowerCase().includes(query)));
	});

	// Where everyone is, read through the same roster the Map tab draws (GM view: everyone), so the cast list,
	// the presence block and the map always agree.
	const castRoster = $derived(buildMapRoster({ characters: story.characters, locations: story.locations, entities: story.campaignProjection?.entities, mode: 'edit' }));
	const castPlaces = $derived(characterPlaces(castRoster, story.locations));

	// Presence: place name → names of the active characters there.
	const presenceMap = $derived.by(() => {
		const map = new Map<string, string[]>();
		for (const [locationId, people] of castRoster.byLocation) {
			const name = story.locations.find(location => location.id === locationId)?.name;
			if (name && people.length > 0) map.set(name, people.map(person => person.name));
		}
		return map;
	});

	function characterMeta(character: Character): string {
		const place = castPlaces.get(character.id);
		const location = place?.name ?? place?.note ?? '';
		const relation = character.relationship === 'self' ? 'Protagonist' : relationshipBadge(character) ?? '';
		return [relation, character.status, location].filter(Boolean).join(' · ');
	}

	async function editCharacter(character: Character) {
		creatingCharacter = false;
		castNotice = '';
		if (character.relationship === 'self') {
			editingCharacterId = null;
			profileOpen = true;
			await tick();
			document.getElementById('gm-protagonist-profile')?.scrollIntoView({ block: 'start' });
			return;
		}
		editingCharacterId = character.id;
		await tick();
		detailHeading?.focus();
	}

	async function startNewCharacter() {
		editingCharacterId = null;
		castNotice = '';
		creatingCharacter = true;
		await tick();
		detailHeading?.focus();
	}

	function closeCharacterDetail() {
		editingCharacterId = null;
		creatingCharacter = false;
	}

	async function removePresence(character: Character) {
		if (presenceBusy) return;
		presenceBusy = character.id;
		castError = '';
		try {
			await story.clearPresence(character.id);
		} catch (error) {
			castError = error instanceof Error ? error.message : 'Could not remove that presence.';
		}
		presenceBusy = null;
	}

	// A dossier's "Edit in GM view" arrives as focus.characterId: open Cast on that character's editor.
	$effect(() => {
		const target = focus;
		if (!target?.characterId || target === appliedFocus) return;
		appliedFocus = target;
		untrack(() => {
			const character = story.characters.find(row => row.id === target.characterId);
			tab = 'cast';
			if (character) void editCharacter(character);
			// Applied once; switching views later must not reopen the editor.
			if (storyUi.worldFocus === target) storyUi.worldFocus = null;
		});
	});

	// ── Factions ──
	type FactionStatusFilter = 'all' | FactionEntryState['status'];
	type FactionSortMode = 'relevance' | 'standing' | 'resources' | 'name';
	const FACTION_PAGE_SIZE = 12;

	let factionSearch = $state('');
	let factionStatusFilter = $state<FactionStatusFilter>('all');
	let factionSortMode = $state<FactionSortMode>('relevance');
	let factionDisplayLimit = $state(FACTION_PAGE_SIZE);
	let alliancesOpen = $state(true);

	function factionState(entry: Entry): FactionEntryState {
		return entry.state as FactionEntryState;
	}

	/** Known members as people chips: story characters first (for portraits), then the lore entry's name. */
	function factionPeople(state: FactionEntryState) {
		return resolvePeople(state.knownMembers, story.characters, id => story.lorebookEntries.find(entry => entry.id === id)?.name ?? (looksLikeRecordId(id) ? null : id));
	}

	/** Territory as place names where the id resolves to a location or lore entry. */
	function factionTerritory(state: FactionEntryState): string[] {
		return [...new Set((state.territory ?? []).map(value => story.locations.find(location => location.id === value)?.name
			?? story.lorebookEntries.find(entry => entry.id === value)?.name
			?? value))].filter(value => value.trim() && !looksLikeRecordId(value));
	}

	/** Sort order only (holdingStrengthScore is a sorting figure); never rendered. */
	function factionResourceAverage(state: FactionEntryState): number {
		if (state.holdings && hasCountedHoldings(state.holdings)) return holdingStrengthScore(state.holdings);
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

	// ── World: one chronological Living World feed ──
	type FeedKind = 'faction' | 'rumor' | 'event' | 'lore';
	type FeedTone = 'neutral' | 'success' | 'warning' | 'danger';
	interface FeedRow { key: string; kind: FeedKind; when: number; title: string; body: string; note: string; detail?: string; tags: Array<{ label: string; tone: FeedTone }> }
	const FEED_PAGE = 30;
	const FEED_FILTERS: Array<{ id: 'all' | FeedKind; label: string }> = [
		{ id: 'all', label: 'All' },
		{ id: 'faction', label: 'Faction moves' },
		{ id: 'rumor', label: 'Rumors' },
		{ id: 'event', label: 'World events' },
		{ id: 'lore', label: 'Lore changes' },
	];
	const FEED_KIND_LABEL: Record<FeedKind, string> = { faction: 'Faction move', rumor: 'Rumor', event: 'World event', lore: 'Lore change' };
	let feedFilter = $state<'all' | FeedKind>('all');
	let feedLimit = $state(FEED_PAGE);

	const feedRows = $derived.by<FeedRow[]>(() => {
		const rows: FeedRow[] = [];
		for (const fa of story.factionActions) {
			rows.push({
				key: `faction:${fa.id}`, kind: 'faction', when: fa.createdAt, title: fa.factionName, body: fa.action,
				note: fa.motivation ?? '',
				detail: (fa.consequences ?? []).slice(0, 2).join('; '),
				tags: [{ label: fa.actionType, tone: 'neutral' }, { label: fa.urgency, tone: fa.urgency === 'critical' ? 'danger' : fa.urgency === 'high' ? 'warning' : 'neutral' }],
			});
		}
		for (const r of story.rumors) {
			if (r.status === 'stale' || r.status === 'debunked') continue;
			const band = r.truthfulness >= 0.7 ? 'reliable' : r.truthfulness >= 0.4 ? 'uncertain' : 'dubious';
			rows.push({
				key: `rumor:${r.id}`, kind: 'rumor', when: r.createdAt, title: '', body: r.content, note: '',
				tags: [
					{ label: band, tone: band === 'reliable' ? 'success' : band === 'uncertain' ? 'warning' : 'danger' },
					{ label: r.spreadRadius, tone: 'neutral' },
					...(r.status === 'mature' ? [{ label: 'mature', tone: 'neutral' as const }] : []),
				],
			});
		}
		for (const ev of story.worldEvents) {
			if (ev.appliedAt == null) continue;
			rows.push({
				key: `event:${ev.id}`, kind: 'event', when: ev.appliedAt, title: ev.name, body: ev.description, note: '',
				tags: [{ label: ev.severity, tone: ev.severity === 'catastrophic' ? 'danger' : ev.severity === 'major' ? 'warning' : 'neutral' }],
			});
		}
		for (const e of story.lorebookEntries) {
			if (!e.createdAt || e.deleted) continue;
			rows.push({
				key: `lore:${e.id}`, kind: 'lore', when: e.createdAt, title: e.name, body: (e.description ?? '').slice(0, 120), note: '',
				tags: [{ label: e.type, tone: 'neutral' }],
			});
		}
		return rows.sort((a, b) => b.when - a.when); // newest first
	});
	const feedCounts = $derived(feedRows.reduce<Record<'all' | FeedKind, number>>((counts, row) => {
		counts[row.kind] += 1;
		counts.all += 1;
		return counts;
	}, { all: 0, faction: 0, rumor: 0, event: 0, lore: 0 }));
	const filteredFeed = $derived(feedFilter === 'all' ? feedRows : feedRows.filter(row => row.kind === feedFilter));
	const visibleFeed = $derived(filteredFeed.slice(0, feedLimit));

	function chooseFeedFilter(id: 'all' | FeedKind) {
		feedFilter = id;
		feedLimit = FEED_PAGE;
	}

	// ── Diagnostics ──
	// Last recorded request (server receipt; browser-only saves have none)
	const recordedRequestTokens = $derived(story.currentStory?.serverStoryId && story.lastContextReceipt?.storyId === story.currentStory.serverStoryId
		? story.lastContextReceipt.included.totalTokens ?? 0 : 0);
	let syncOutboxRows = $state<SyncOutboxOp[]>([]);
	let syncOutboxLoading = $state(false);
	let syncOutboxError = $state<string | null>(null);
	let lastSyncOutboxKey = $state<string | null>(null);
	let syncRepairAction = $state<string | null>(null);
	let engineProjectionLoading = $state(false);
	let engineProjectionError = $state<string | null>(null);
	let lastEngineProjectionKey = $state<string | null>(null);
	const terminalStoryId = $derived(story.currentStory?.serverStoryId ?? null);
	const localStoryId = $derived(story.currentStory?.id ?? null);
	const hasServerStory = $derived(Boolean(terminalStoryId));
	const engineProjectionKey = $derived(terminalStoryId ? `${terminalStoryId}:${story.currentStory?.serverVersion ?? 0}` : null);
	const syncOutboxKey = $derived(localStoryId && terminalStoryId
		? `${localStoryId}:${story.currentStory?.syncStatus ?? 'synced'}:${story.currentStory?.serverVersion ?? 0}`
		: null);
	const openSyncOps = $derived(syncOutboxRows.filter((op) => ['pending', 'pushing', 'rejected', 'needs_repair'].includes(op.status)));
	const repairSyncOps = $derived(openSyncOps.filter((op) => op.status === 'needs_repair' || op.status === 'rejected'));
	const pendingSyncOps = $derived(openSyncOps.filter((op) => op.status === 'pending' || op.status === 'pushing'));
	const terminalSync = $derived(terminalSyncDisplay({
		syncStatus: story.currentStory?.syncStatus,
		gatewayConnected: story.engineStreamStatus.connected,
		pendingCount: pendingSyncOps.length,
		repairCount: repairSyncOps.length,
	}));
	const engineProjection = $derived(story.campaignProjection);
	const engineCacheTotal = $derived((engineProjection?.cache.hitCount ?? 0) + (engineProjection?.cache.missCount ?? 0));
	const engineCacheHitRate = $derived(engineCacheTotal > 0 ? Math.round(((engineProjection?.cache.hitCount ?? 0) / engineCacheTotal) * 100) : null);
	const engineCacheSegments = $derived((engineProjection?.cache.segments ?? []).slice(0, 5));
	const engineCacheInvalidations = $derived((engineProjection?.cache.byKind ?? []).reduce((sum, kind) => sum + kind.invalidatedCount, 0));
	const lastTurnPerformance = $derived(story.lastTurnPerformance);
	const lastContextReceipt = $derived(story.lastContextReceipt);

	$effect(() => {
		const key = syncOutboxKey;
		const storyId = localStoryId;
		if (!diagnosticsActive) {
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
		if (!diagnosticsActive) {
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

	function formatTokens(val: number): string {
		if (val >= 1000) return `${(val / 1000).toFixed(1)}K`;
		return String(val);
	}

	function formatUsd(value: number | null | undefined): string {
		return typeof value === 'number' && Number.isFinite(value) ? `$${value.toFixed(4)}` : 'unavailable';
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

	function formatDay(value: number): string {
		return new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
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
</script>

<div class="world-body" bind:this={desk}>
	<header class="gm-mast">
		<div class="gm-title">
			<span class="gm-note"><Lock size={13} aria-hidden="true" />GM view · includes secrets</span>
			<h2>{story.currentStory?.title || 'Game Master’s journal'}</h2>
			{#if here || when}
				<p>{#if here}<MapPin size={14} aria-hidden="true" />{here.name}{/if}{#if here && when}<span>·</span>{/if}{when ?? ''}</p>
			{/if}
		</div>
		<div class="gm-tools">
			<Button size="sm" variant="secondary" icon={Network} onclick={() => traceBelief()}>Open memory</Button>
			<Button size="sm" variant="primary" icon={Image} onclick={() => changeSection('art')}>Illustrate</Button>
		</div>
	</header>
	<div class="world-tabbar">
		<Tabs label="GM sections" items={tabItems} panelId={PANEL_ID} bind:value={() => currentTab, changeSection} />
	</div>

	<div id={PANEL_ID} class="world-panel" role="tabpanel" aria-labelledby={tabElementId(PANEL_ID, currentTab)}>
		{#if currentTab === 'brief'}
			<div class="gm-brief">
				<div class="gm-column">
					<div class="gm-card"><CampaignFacts /></div>
					<div class="gm-card"><SecretsPanel {open} /></div>
				</div>
				<div class="gm-card gm-voices">
			<Section title="What the cast believes" level={3} count={beliefSeeds.length} description="Each account reflects one character’s perspective. Open a memory to trace its source.">
				{#if beliefSeedsError}<Notice tone="danger">{beliefSeedsError}</Notice>{/if}
				{#if beliefSeeds.length}
					<div class="row-list">
						{#each beliefSeeds as memory (memory.id)}
							{@const witness = story.characters.find(c => c.id === memory.npcEntryId || c.name === memory.npcName)}
							<button class="gm-memory" type="button" onclick={() => traceBelief(memory.npcName)}>
								<Avatar name={memory.npcName} src={witness?.portrait} size={40} />
								<span class="gm-thought">
									<strong>{memory.npcName}</strong>
									<span>{memory.topic}</span>
									<small><Network size={13} aria-hidden="true" /> Trace memory · passage {memory.storyPosition}</small>
								</span>
							</button>
						{/each}
					</div>
				{:else if !beliefSeedsError}
					<EmptyState compact title="A character’s discoveries will appear here." />
				{/if}
			</Section>
				</div>
			</div>
		{:else if currentTab === 'art'}
			<GmArt {illustrations} {onIllustrate} />
		{:else if currentTab === 'cast'}
			{#if creatingCharacter}
				<div class="detail">
					<div><Button variant="ghost" size="sm" icon={ArrowLeft} onclick={closeCharacterDetail}>Back to characters</Button></div>
					<h3 bind:this={detailHeading} class="detail-title" tabindex="-1">New character</h3>
					<NewCharacterForm onCreated={(created) => { creatingCharacter = false; castNotice = `${created.name} was created and appears in People.`; }} onCancel={closeCharacterDetail} />
				</div>
			{:else if editingCharacter}
				<div class="detail">
					<div><Button variant="ghost" size="sm" icon={ArrowLeft} onclick={closeCharacterDetail}>Back to characters</Button></div>
					<div class="detail-head">
						<CharacterPortrait name={editingCharacter.name} src={editingCharacter.portrait} size={media.phone ? 96 : 128} subtitle={characterMeta(editingCharacter)} />
						<div class="detail-head-text">
							<div class="detail-head-row">
								<h3 bind:this={detailHeading} class="detail-title" tabindex="-1">Edit {editingCharacter.name}</h3>
								<IconButton label="Open {editingCharacter.name} in Lore" icon={Database} size="sm" onclick={() => editingCharacter && openInLore('characters', editingCharacter)} />
							</div>
							<p class="ui-meta"><span>{characterMeta(editingCharacter)}</span></p>
							<PortraitMenu character={editingCharacter} />
						</div>
					</div>
					{#key editingCharacter.id}<NpcEditor character={editingCharacter} onDone={closeCharacterDetail} />{/key}
				</div>
			{:else}
				<Section id="gm-protagonist-profile" title="Protagonist profile" level={3} collapsible bind:open={profileOpen} description="Edit the player’s identity, reputation, instructions and assets.">
					<ProtagonistProfile />
				</Section>
				<Section title="Characters" level={3} count={story.characters.length}>
					{#snippet actions()}<Button variant="secondary" size="sm" icon={Plus} onclick={startNewCharacter}>New character</Button>{/snippet}
					<div class="stack">
						{#if castNotice}<Notice tone="success" onDismiss={() => castNotice = ''}>{castNotice}</Notice>{/if}
						<SearchInput label="Search characters" placeholder="Search characters" bind:value={castSearch} />
						<div class="row-list gm-people">
							{#each castCharacters as character (character.id)}
								<ListRow title={character.name} label={character.relationship === 'self' ? 'Edit protagonist profile' : `Edit ${character.name}`} meta={characterMeta(character)} onclick={() => editCharacter(character)}>
									{#snippet leading()}<Avatar name={character.name} src={character.portrait} size={media.phone ? 56 : 72} shape="portrait" />{/snippet}
									{#snippet trailing()}<IconButton label="Open {character.name} in Lore" icon={Database} size="sm" onclick={() => openInLore('characters', character)} />{/snippet}
									{#if character.description}
										<p class="line-clamp-3 whitespace-pre-line">{displayText(character.description)}</p>
									{/if}
								</ListRow>
							{:else}
								<EmptyState compact title={castSearch ? 'No characters match.' : 'No characters yet.'} />
							{/each}
						</div>
					</div>
				</Section>
				{#if presenceMap.size > 0}
					<Section title="Presence by location" level={3} description="Where each active character was last seen. Remove a presence when a character has left.">
						<div class="stack">
							{#if castError}<Notice tone="danger">{castError}</Notice>{/if}
							{#each [...presenceMap.entries()] as [locName, charNames] (locName)}
								<div class="presence">
									<p class="presence-place"><MapPin size={14} aria-hidden="true" />{locName}</p>
									<div class="pill-row">
										{#each charNames as name}
											{@const char = activeChars.find(c => c.name === name)}
											<span class="presence-chip" class:has-avatar={Boolean(char)}>
												{#if char}<span class="presence-face" aria-hidden="true"><Avatar name={char.name} src={char.portrait} size={24} /></span>{/if}
												<span>{name}</span>
												{#if char}<IconButton label="Remove {name}'s presence" icon={X} size="sm" disabled={presenceBusy !== null} onclick={() => removePresence(char)} />{/if}
											</span>
										{/each}
									</div>
								</div>
							{/each}
						</div>
					</Section>
				{/if}
			{/if}
		{:else if currentTab === 'plot'}
			<PlotDirectorPanel />
			<ThreadManager />
			<CommitmentManager />
		{:else if currentTab === 'world'}
			<WorldChroniclePanel {open} />
			<section class="living-world" aria-labelledby="gm-living-world-title">
				<div class="living-world-head">
					<h3 id="gm-living-world-title" class="living-world-title"><span>Living World</span><Pill>{feedCounts.all}</Pill></h3>
				</div>
				<p class="ui-hint">Faction moves, rumors, world events and lore changes, newest first.</p>
				<div class="chip-row ui-scroll-x">
					{#each FEED_FILTERS as filter (filter.id)}
						<button type="button" class="chip" aria-pressed={feedFilter === filter.id} onclick={() => chooseFeedFilter(filter.id)}>{filter.label}<span class="chip-count">{feedCounts[filter.id]}</span></button>
					{/each}
				</div>
				{#if visibleFeed.length}
					<ul class="feed">
						{#each visibleFeed as row (row.key)}
							<li class="feed-row">
								<p class="ui-meta"><span>{FEED_KIND_LABEL[row.kind]}</span><span>{formatDay(row.when)}</span></p>
								{#if row.title}<p class="feed-title">{row.title}</p>{/if}
								{#if row.note}<p class="ui-hint">{row.note}</p>{/if}
								{#if row.body}<p class="feed-body line-clamp-3">{row.body}</p>{/if}
								{#if row.detail}<p class="feed-detail">{row.detail}</p>{/if}
								{#if row.tags.length}<div class="pill-row">{#each row.tags as tag, index (index)}<Pill tone={tag.tone}>{tag.label}</Pill>{/each}</div>{/if}
							</li>
						{/each}
					</ul>
					{#if filteredFeed.length > visibleFeed.length}
						<div><Button variant="ghost" size="sm" onclick={() => feedLimit += FEED_PAGE}>Show {Math.min(FEED_PAGE, filteredFeed.length - visibleFeed.length)} more</Button></div>
					{/if}
				{:else}
					<EmptyState compact title="Nothing here yet." />
				{/if}
			</section>
		{:else if currentTab === 'factions'}
			{#if allFactionEntries.length > 0}
				<Section title="Faction roster" level={3} count={allFactionEntries.length}>
					<div class="stack">
						<div class="roster-tools">
							<SearchInput label="Search factions" placeholder="Search factions" bind:value={() => factionSearch, setFactionSearch} class="roster-search" />
							<select class="ui-select roster-select" aria-label="Filter factions by status" value={factionStatusFilter} onchange={(e) => setFactionStatus(e.currentTarget.value as FactionStatusFilter)}>
								<option value="all">All statuses</option>
								<option value="allied">Allied</option>
								<option value="neutral">Neutral</option>
								<option value="hostile">Hostile</option>
								<option value="unknown">Unknown</option>
							</select>
							<select class="ui-select roster-select" aria-label="Sort factions" value={factionSortMode} onchange={(e) => setFactionSort(e.currentTarget.value as FactionSortMode)}>
								<option value="relevance">Relevance</option>
								<option value="standing">Standing</option>
								<option value="resources">Resources</option>
								<option value="name">Name</option>
							</select>
						</div>
						{#if factionSearch || factionStatusFilter !== 'all'}
							<p class="roster-matches">
								<span class="ui-hint">{filteredFactionEntries.length} match{filteredFactionEntries.length === 1 ? '' : 'es'} · showing {visibleFactionEntries.length}</span>
								<Button variant="ghost" size="sm" onclick={() => { factionSearch = ''; factionStatusFilter = 'all'; resetFactionRosterLimit(); }}>Clear filters</Button>
							</p>
						{/if}

						<div class="faction-list">
							{#each visibleFactionEntries as faction (faction.id)}
								{@const fs = faction.state as FactionEntryState}
								{@const unresolvedMembers = fs.unresolvedKnownMembers ?? []}
								{@const topGoal = (fs.goals ?? []).filter(g => (g.progress ?? 0) < 100).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0]}
								{@const project = fs.projects?.[0]}
								{@const lastMove = latestFactionAction(faction.name)}
								{@const moveChapter = lastMove?.chapterNumber ?? fs.lastActionChapter ?? null}
								{@const assets = fs.holdings?.assets ?? []}
								{#snippet gmExtras()}
									{#if unresolvedMembers.length > 0}
										<Notice tone="warning" variant="inline">
											Unresolved members: {unresolvedMembers.slice(0, 5).join(', ')}{unresolvedMembers.length > 5 ? ` and ${unresolvedMembers.length - 5} more` : ''}. Named in evidence, not approved as characters.
										</Notice>
									{/if}
									{#if assets.length > 0}
										<div class="gm-block">
											<h5 class="gm-label">Named assets</h5>
											<ul class="asset-list">
												{#each assets.slice(0, 8) as asset (asset.id)}
													<li>
														<span class="asset-name">{asset.name}{#if asset.amount !== null && asset.amount !== 1}<span class="asset-count"> × {formatQuantity(asset.amount)}</span>{/if}</span>
														{#if asset.note}<span class="asset-note">{asset.note}</span>{/if}
													</li>
												{/each}
											</ul>
											{#if assets.length > 8}<p class="ui-hint">+{assets.length - 8} more in Lore</p>{/if}
										</div>
									{/if}
									{#if moveChapter !== null}<p class="ui-hint">Last moved in chapter {moveChapter}</p>{/if}
								{/snippet}
								<FactionCard
									name={faction.name}
									status={fs.status ?? 'unknown'}
									disposition={fs.disposition}
									description={faction.description}
									leader={fs.leaderName}
									territory={factionTerritory(fs)}
									holdings={fs.holdings}
									resources={fs.resources}
									showNotes
									standing={fs.playerStanding}
									goal={topGoal ? { text: topGoal.description, progress: topGoal.progress ?? 0 } : null}
									project={project ? { text: project.project, progress: progressPercent(project.progress, 'fraction') } : null}
									pressure={fs.pressure}
									people={factionPeople(fs)}
									move={lastMove ? { action: lastMove.action, motivation: lastMove.motivation } : null}
									gm={unresolvedMembers.length > 0 || assets.length > 0 || moveChapter !== null ? gmExtras : undefined}
								>
									{#snippet actions()}<IconButton label="Open {faction.name} in Lore" icon={Database} size="sm" onclick={() => openInLore('factions', faction)} />{/snippet}
								</FactionCard>
							{/each}
						</div>

						{#if filteredFactionEntries.length === 0}
							<EmptyState compact title="No factions match the current filters." />
						{:else if hiddenFactionCount > 0 || factionDisplayLimit > FACTION_PAGE_SIZE}
							<div class="roster-paging">
								{#if hiddenFactionCount > 0}
									<Button variant="secondary" size="sm" onclick={() => factionDisplayLimit = Math.min(filteredFactionEntries.length, factionDisplayLimit + FACTION_PAGE_SIZE)}>Show {Math.min(FACTION_PAGE_SIZE, hiddenFactionCount)} more</Button>
									<Button variant="ghost" size="sm" onclick={() => factionDisplayLimit = filteredFactionEntries.length}>Show all {filteredFactionEntries.length}</Button>
								{/if}
								{#if factionDisplayLimit > FACTION_PAGE_SIZE}
									<Button variant="ghost" size="sm" onclick={resetFactionRosterLimit}>Collapse</Button>
								{/if}
							</div>
						{/if}
					</div>
				</Section>
			{:else}
				<EmptyState title="No factions yet" description="Factions appear here once the story records them in Lore." />
			{/if}

			{#if alliances.length > 0}
				<Section title="Alliances" level={3} count={alliances.length} collapsible bind:open={alliancesOpen} description="Strong ties between factions, merged where both sides record the relation.">
					<ul class="alliances">
						{#each alliances as r (`${r.a}|${r.b}`)}
							<li class="alliance">
								<div class="alliance-head">
									<span class="alliance-emblems"><FactionEmblem name={r.a} size={24} /><FactionEmblem name={r.b} size={24} /></span>
									<p class="alliance-pair">{r.a} <span class="alliance-and">and</span> {r.b}</p>
									<Pill tone={standingTone(r.standing)}>{relationLabel(r.standing)}</Pill>
								</div>
								<StandingBar label="Standing between them" value={r.standing} />
								<p class="ui-hint">Affinity {signedStanding(r.affinity)}</p>
								{#if r.recent}<p class="ui-hint line-clamp-1">Chapter {r.recent.chapter}: {r.recent.event}</p>{/if}
							</li>
						{/each}
					</ul>
				</Section>
			{/if}
		{:else if currentTab === 'explore'}
			<WikiBrowser storyId={story.currentStory?.serverStoryId ?? null} />
		{:else}
			{#if story.currentStory?.serverStoryId}
				<MemoryProcessingStatus storyId={story.currentStory.serverStoryId} />
			{/if}

			{#if story.currentStory}
				<StatRow items={[{ label: 'Last recorded request', value: !story.currentStory.serverStoryId ? 'Not recorded for browser-only saves' : recordedRequestTokens ? `About ${formatTokens(recordedRequestTokens)} tokens` : 'No saved receipt' }]} />
			{/if}

			{#if lastTurnPerformance}
				<Section title="Last Turn" level={3}>
					{#snippet actions()}
						<Pill tone={lastTurnPerformance.preparedCacheHit ? 'success' : 'warning'}>Prepared {lastTurnPerformance.preparedCacheHit ? 'hit' : 'miss'}</Pill>
					{/snippet}
					<div class="stack">
						<StatRow layout="tiles" items={[
							{ label: 'Prompt', value: formatTokens(lastTurnPerformance.prompt.tokenEstimate) },
							{ label: 'Generation', value: formatDurationMs(lastTurnPerformance.generation.durationMs) },
							{ label: 'Tokens', value: formatOptionalTokens(lastTurnPerformance.generation.totalTokens) },
							{ label: 'Provider cost', value: formatUsd(lastTurnPerformance.generation.providerCostUsd) },
						]} />
						<p class="ui-meta">
							<span>{lastTurnPerformance.prompt.messageCount} messages</span>
							<span>{lastTurnPerformance.prompt.totalChars} chars</span>
							<span>Provider cache read {formatOptionalTokens(lastTurnPerformance.generation.cachedInputTokens)}</span>
							<span>write {formatOptionalTokens(lastTurnPerformance.generation.cacheWriteTokens)}</span>
							{#if lastTurnPerformance.cache}
								<span>Cache {lastTurnPerformance.cache.hitCount}/{lastTurnPerformance.cache.hitCount + lastTurnPerformance.cache.missCount}</span>
								<span>{lastTurnPerformance.cache.segmentCount} segments</span>
							{/if}
						</p>
						{#if lastTurnPerformance.slowTimings.length}
							<div class="pill-row">
								{#each lastTurnPerformance.slowTimings.slice(0, 3) as timing, index (index)}
									<Pill tone="warning" title={timing.operation}>{timing.operation.replace('turn.', '')} {formatDurationMs(timing.durationMs)}</Pill>
								{/each}
							</div>
						{/if}
					</div>
				</Section>
			{/if}

			{#if lastContextReceipt}
				<Section title="Context Receipt" level={3}>
					{#snippet actions()}
						<Pill tone={lastContextReceipt.truncated ? 'warning' : 'success'}>{lastContextReceipt.truncated ? 'Budget trimmed' : 'Within budget'}</Pill>
					{/snippet}
					<div class="stack">
						<StatRow layout="tiles" items={[
							{ label: 'Recent', value: lastContextReceipt.included.recentEntries },
							{ label: 'Memory', value: lastContextReceipt.included.memoryNodes },
							{ label: 'Wiki blocks', value: lastContextReceipt.included.wikiChunks },
							{ label: 'Timeline', value: lastContextReceipt.included.timelineEvents },
							{ label: 'Facts', value: lastContextReceipt.included.facts },
							{ label: 'Patch proposals', value: lastContextReceipt.included.patchProposals, tone: lastContextReceipt.included.patchProposals > 0 ? 'warning' : 'neutral' },
							{ label: 'Unresolved refs', value: lastContextReceipt.included.unresolvedCharacterReferences, tone: lastContextReceipt.included.unresolvedCharacterReferences > 0 ? 'warning' : 'neutral' },
							{ label: 'Warnings', value: lastContextReceipt.included.continuityWarnings, tone: lastContextReceipt.included.continuityWarnings > 0 ? 'danger' : 'neutral' },
						]} />
						<p class="ui-meta">
							<span>Memory {formatTokens(lastContextReceipt.budgets.memoryTokensUsed)} / {formatTokens(lastContextReceipt.budgets.memoryTokensMax)}</span>
							<span>Wiki {lastContextReceipt.budgets.wikiCharsUsed} / {lastContextReceipt.budgets.wikiCharsMax} chars</span>
							<span>Chapters {lastContextReceipt.included.chaptersSent} sent, {lastContextReceipt.included.chaptersSuppressedByArc} suppressed</span>
							<span>Arcs {lastContextReceipt.included.arcsSent} sent</span>
							<span>Prompt {lastContextReceipt.included.totalChars} chars, {formatOptionalTokens(lastContextReceipt.included.totalTokens)} tokens</span>
							{#if lastContextReceipt.included.factionSheets.length}
								<span>{lastContextReceipt.included.factionSheets.length} faction sheets</span>
							{/if}
						</p>
						{#if lastContextReceipt.unresolvedCharacterReferences.length}
							<div class="receipt-group">
								<p class="ui-label">Character refs kept</p>
								<div class="pill-row">
									{#each lastContextReceipt.unresolvedCharacterReferences.slice(0, 4) as reference, index (index)}
										<Pill tone="warning" title={`${reference.name}: ${reference.reason}${reference.contextLabel ? ` | ${reference.contextLabel}` : ''}${reference.sourceEntryIds.length ? ` | source ${reference.sourceEntryIds.join(', ')}` : ''}`}>
											{reference.name}{reference.contextLabel ? ` (${reference.contextLabel})` : ''}
										</Pill>
									{/each}
								</div>
							</div>
						{/if}
						{#if lastContextReceipt.continuityLedger.facts.length || lastContextReceipt.continuityLedger.patchProposals.length || lastContextReceipt.continuityLedger.warnings.length}
							<div class="receipt-group">
								<p class="ui-label">Ledger evidence</p>
								<div class="pill-row">
									{#each lastContextReceipt.continuityLedger.facts.slice(0, 2) as fact, index (index)}
										<Pill tone="info" title={`${fact.statement}${fact.sourceEntryIds.length ? ` | source ${fact.sourceEntryIds.join(', ')}` : ''}${fact.sourcePatchIds.length ? ` | patches ${fact.sourcePatchIds.join(', ')}` : ''}`}>Fact {formatHash(fact.id)}</Pill>
									{/each}
									{#each lastContextReceipt.continuityLedger.patchProposals.slice(0, 2) as proposal, index (index)}
										<Pill tone="warning" title={`${proposal.proposalType} ${proposal.status}: ${proposal.reason}${proposal.sourceEntryIds.length ? ` | source ${proposal.sourceEntryIds.join(', ')}` : ''}${proposal.sourcePatchIds.length ? ` | patches ${proposal.sourcePatchIds.join(', ')}` : ''}`}>Proposal {formatHash(proposal.id)}</Pill>
									{/each}
									{#each lastContextReceipt.continuityLedger.warnings.slice(0, 2) as warning, index (index)}
										<Pill tone="danger" title={`${warning.level}/${warning.status}: ${warning.title}${warning.sourceEntryIds.length ? ` | source ${warning.sourceEntryIds.join(', ')}` : ''}${warning.sourcePatchIds.length ? ` | patches ${warning.sourcePatchIds.join(', ')}` : ''}`}>Warning {formatHash(warning.id)}</Pill>
									{/each}
								</div>
							</div>
						{/if}
						{#if lastContextReceipt.cacheSegments.length}
							<div class="receipt-group">
								<p class="ui-label">Cache segments</p>
								<div class="pill-row">
									{#each lastContextReceipt.cacheSegments.slice(0, 4) as segment, index (index)}
										<Pill tone={segment.hit ? 'success' : 'info'} title={`${segment.kind}: ${segment.cacheKey} | ${segment.tokenEstimate} tokens | ${segment.dependencyCount} dependencies | ${segment.invalidated ? 'invalidated' : 'fresh'} | hash ${formatHash(segment.contentHash)}`}>
											{segment.hit ? 'Hit' : 'Miss'} {segment.kind.replaceAll('_', ' ')} {formatHash(segment.contentHash)}
										</Pill>
									{/each}
								</div>
							</div>
						{/if}
						{#if lastContextReceipt.skipped.length}
							<div class="receipt-group">
								<p class="ui-label">Skipped</p>
								<div class="pill-row">
									{#each lastContextReceipt.skipped.slice(0, 3) as item, index (index)}
										<Pill tone="warning" title={`${item.source}: ${item.reason}`}>Skipped {item.source}</Pill>
									{/each}
								</div>
							</div>
						{/if}
						<div><Button variant="secondary" size="sm" icon={ScrollText} onclick={() => storyUi.requestTurnDetails()}>Open latest turn details</Button></div>
					</div>
				</Section>
			{/if}

			{#if hasServerStory}
				<Section title="Engine core" level={3}>
					{#snippet actions()}
						<IconButton label="Refresh terminal engine projection" icon={RefreshCw} size="sm" disabled={engineProjectionLoading} onclick={() => refreshEngineProjection()} />
					{/snippet}
					<div class="stack">
						<StatRow layout="tiles" items={[
							{ label: 'Transcript', value: `${story.entries.length}/${engineProjection?.counts.entries ?? story.entryCount}` },
							{ label: 'Entities', value: engineProjection?.counts.entities ?? story.lorebookEntries.length },
							{ label: 'Vault files', value: engineProjection?.vault.fileCount ?? 0, tone: engineProjection?.vault.fileCount ? 'neutral' : 'warning' },
							{ label: 'Cache hit', value: formatCacheRate(engineCacheHitRate), tone: engineCacheHitRate !== null && engineCacheHitRate < 50 ? 'warning' : 'neutral' },
							{ label: 'Version', value: `v${engineProjection?.vault.lastIndexedVersion ?? story.currentStory?.serverVersion ?? 0}` },
							{ label: 'Segments', value: engineProjection?.cache.entryCount ?? 0 },
							{ label: 'Cached tokens', value: formatTokens(engineProjection?.cache.tokenEstimate ?? 0) },
						]} />
						{#if engineProjection?.cache.byKind?.length}
							<div class="pill-row">
								{#each engineProjection.cache.byKind as kind, index (index)}
									<Pill tone={kind.invalidatedCount > 0 ? 'warning' : 'neutral'} title={`${kind.kind}: ${kind.hitCount} hits, ${kind.missCount} misses, ${kind.invalidatedCount} invalidations`}>
										{kind.kind.replaceAll('_', ' ')} {kind.hitCount}/{kind.hitCount + kind.missCount}{kind.invalidatedCount > 0 ? ` · ${kind.invalidatedCount} invalidated` : ''}
									</Pill>
								{/each}
							</div>
						{/if}
						{#if engineCacheSegments.length}
							<ul class="segments">
								{#each engineCacheSegments as segment, index (index)}
									<li title={cacheSegmentTitle(segment)}>
										<span class="segment-name">{segment.kind.replaceAll('_', ' ')}</span>
										<span class="ui-meta">
											<span>{formatTokens(segment.tokenEstimate)} tokens</span>
											<span>Hit {segment.hitCount}/{segment.hitCount + segment.missCount}</span>
											<span class={segment.invalidatedCount > 0 ? 'tone-warning' : ''}>Invalidated {segment.invalidatedCount}</span>
											<span>Deps {segment.dependencyHashes.length}</span>
											<span>Hash {formatHash(segment.contentHash)}</span>
										</span>
									</li>
								{/each}
							</ul>
						{:else if (engineProjection?.cache.entryCount ?? 0) > 0}
							<p class="ui-hint">Segment diagnostics pending refresh</p>
						{/if}
						<p class="ui-meta">
							<span title={engineProjection?.vault.vaultPath ?? ''}>{shortPath(engineProjection?.vault.vaultPath) || 'campaign vault pending'}</span>
							<span>Projection {engineProjection?.mode ?? 'loading'}</span>
							<span>Manifest {engineProjection?.vault.manifestHash ? engineProjection.vault.manifestHash.slice(0, 8) : 'none'}</span>
							<span>Invalidations {engineCacheInvalidations}</span>
							<span>Updated {formatIso(engineProjection?.vault.updatedAt)}</span>
						</p>
						{#if engineProjectionError}<Notice tone="danger">{engineProjectionError}</Notice>{/if}
					</div>
				</Section>

				<Section title="Terminal Sync" level={3}>
					{#snippet actions()}
						<IconButton label="Refresh local terminal sync outbox" icon={RefreshCw} size="sm" disabled={syncOutboxLoading} onclick={() => refreshSyncOutbox()} />
					{/snippet}
					<div class="stack">
						<div class="sync-status">
							<StatusDot state={terminalSyncDotState(terminalSync.tone)} label="Sync status: {terminalSync.label}" />
							<span class="sync-label">{terminalSync.label.charAt(0).toUpperCase() + terminalSync.label.slice(1)}</span>
							<StatRow items={[
								{ label: 'Pending', value: pendingSyncOps.length, tone: pendingSyncOps.length > 0 ? 'warning' : 'neutral' },
								{ label: 'Repair', value: repairSyncOps.length, tone: repairSyncOps.length > 0 ? 'danger' : 'neutral' },
							]} />
						</div>
						{#if syncOutboxError}<Notice tone="danger">{syncOutboxError}</Notice>{/if}
						{#if repairSyncOps.length > 0}
							<ul class="repairs">
								{#each repairSyncOps.slice(0, 3) as op (op.id)}
									<li class="repair">
										<p class="ui-meta"><span class="repair-title">{syncOpTitle(op)}</span><span>{formatTimeMs(op.repairCreatedAt ?? op.updatedAt)}</span></p>
										<p class="repair-reason line-clamp-2" title={op.repairReason ?? op.error ?? ''}>{op.repairReason ?? op.error ?? 'Terminal rejected this queued command.'}</p>
										<div class="row-actions">
											<Button variant="secondary" size="sm" icon={RotateCcw} loading={syncRepairAction === repairActionKey('retry', op.id)} disabled={Boolean(syncRepairAction)} title="Put this command back in the terminal sync queue and try it now" onclick={() => retrySyncRepair(op.id)}>Retry</Button>
											<Button variant="ghost" size="sm" icon={X} class="is-danger" loading={syncRepairAction === repairActionKey('discard', op.id)} disabled={Boolean(syncRepairAction)} title="Discard this queued local command and keep terminal canon" onclick={() => discardSyncRepair(op.id)}>Discard</Button>
										</div>
									</li>
								{/each}
							</ul>
							{#if repairSyncOps.length > 3}
								<p class="ui-hint">+{repairSyncOps.length - 3} more repair items</p>
							{/if}
						{:else if pendingSyncOps.length > 0}
							<p class="ui-hint">{pendingSyncOps.length} queued command{pendingSyncOps.length === 1 ? '' : 's'} will push before the next backend turn or projection refresh.</p>
						{:else}
							<p class="ui-hint">Local cache is caught up with terminal canon.</p>
						{/if}
					</div>
				</Section>
			{/if}
		{/if}
	</div>
</div>

<style>
	/* minmax(0, 1fr): an implicit auto column grows to the tab row's full width on a phone. */
	.world-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
	.gm-mast {
		display: flex; align-items: end; justify-content: space-between; flex-wrap: wrap; gap: var(--space-4);
		padding: clamp(18px, 3vw, 30px); overflow: hidden; border-radius: var(--r-lg);
		background: linear-gradient(92deg, color-mix(in srgb, var(--cover-ink) 96%, transparent) 4%, color-mix(in srgb, var(--cover-ink) 76%, transparent) 42%, color-mix(in srgb, var(--cover-ink) 12%, transparent)), linear-gradient(0deg, color-mix(in srgb, var(--cover-ink) 60%, transparent), transparent), url('/journal/scriptorium.webp') 65% 56% / cover;
		border: 1px solid var(--border-primary); color: var(--cover-title);
	}
	.gm-title { min-width: 0; display: grid; gap: var(--space-2); }
	.gm-title h2 { color: inherit; font: 600 clamp(28px, 3vw, 40px)/1.08 var(--font-display); overflow-wrap: anywhere; }
	.gm-title p, .gm-note, .gm-tools, .gm-thought small { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
	.gm-title p { font-size: var(--fs-13); color: var(--cover-text); }
	.gm-note { color: var(--cover-gold); font: 600 var(--fs-12)/1.4 var(--font-ui); letter-spacing: .12em; }
	.gm-brief { display: grid; grid-template-columns: minmax(0, 1.12fr) minmax(0, 1fr); align-items: start; gap: var(--space-4); }
	.gm-column { display: grid; min-width: 0; gap: var(--space-4); }
	.gm-card { min-width: 0; border-radius: var(--r-lg); background: var(--bg-secondary); padding: var(--space-5); border: 1px solid var(--border-secondary); }
	.gm-memory { display: flex; gap: var(--space-3); padding: var(--space-3) 0; text-align: left; align-items: start; color: var(--text-secondary); cursor: pointer; }
	.gm-memory + .gm-memory { border-top: 1px solid var(--border-primary); }
	.gm-memory:hover strong { color: var(--text-accent); }
	.gm-thought { display: grid; gap: var(--space-1); overflow-wrap: anywhere; font: 400 var(--fs-14)/1.55 var(--font-story); }
	.gm-thought strong { font: 600 var(--fs-18)/1.25 var(--font-display); color: var(--text-primary); }
	.gm-thought small { color: var(--text-accent); font: 500 var(--fs-12)/1.6 var(--font-ui); margin-top: var(--space-1); }
	.gm-people { grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); }
	.gm-people > :global(*) { border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--bg-secondary); padding: var(--space-2); }
	@media(max-width: 839px) {
		.gm-brief { grid-template-columns: minmax(0, 1fr); }
		.gm-voices { grid-row: 1; }
		.gm-card { padding: var(--space-4); }
	}
	@media(max-width: 639px) {
		.gm-mast { gap: var(--space-3); padding: var(--space-4); }
		.gm-tools { gap: var(--space-1); }
		.gm-note { letter-spacing: .06em; }
	}
	/* Sticky under the sheet header, across the body's side padding. */
	.world-tabbar { position: sticky; top: 0; z-index: 2; margin-inline: calc(var(--space-5) * -1); padding: var(--space-1) var(--space-5) 0; background: var(--bg-primary); }
	/* Block flow: direct children, Sections included, sit --section-gap apart (Section adds no margin itself). */
	.world-panel { min-width: 0; padding-top: var(--space-2); }
	.world-panel > :global(*) + :global(*) { margin-top: var(--section-gap); }
	.stack { display: grid; gap: var(--space-3); min-width: 0; }
	.row-list { display: grid; gap: var(--space-1); min-width: 0; }
	.pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
	.row-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }

	.detail { display: grid; gap: var(--space-4); min-width: 0; }
	.detail-head { display: flex; align-items: flex-start; gap: var(--space-4); min-width: 0; }
	.detail-head-text { display: grid; flex: 1 1 auto; align-content: start; gap: var(--space-2); min-width: 0; }
	.detail-head-row { display: flex; align-items: flex-start; gap: var(--space-2); min-width: 0; }
	.detail-title { flex: 1 1 auto; min-width: 0; color: var(--text-primary); font: var(--weight-medium) 1.25rem / var(--lh-tight) var(--font-display); overflow-wrap: anywhere; }
	.detail-title:focus { outline: none; }
	.detail-title:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }

	.presence { display: grid; gap: var(--space-2); }
	.presence-place { display: flex; align-items: center; gap: 6px; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.presence-chip { display: inline-flex; align-items: center; gap: 2px; min-height: 32px; padding: 0 2px 0 10px; border-radius: var(--r-full); background: var(--tint-1); color: var(--text-secondary); font-size: var(--fs-13); }
	.presence-chip.has-avatar { gap: 6px; padding-left: 4px; }
	.presence-face { display: inline-flex; flex-shrink: 0; }

	.living-world { display: grid; gap: var(--space-3); min-width: 0; }
	.living-world-head { display: flex; align-items: center; min-height: 28px; }
	.living-world-title { display: flex; align-items: center; gap: var(--space-2); color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.chip-row { display: flex; gap: var(--space-2); }
	.chip-row .chip { flex-shrink: 0; }
	.chip-count { color: var(--text-muted); font-variant-numeric: tabular-nums; }
	.feed { display: grid; gap: var(--space-4); }
	.feed-row { display: grid; gap: 2px; min-width: 0; }
	.feed-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); overflow-wrap: anywhere; }
	.feed-body { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.feed-detail { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.feed-row .pill-row { margin-top: var(--space-1); }

	.roster-tools { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.roster-tools :global(.roster-search) { flex: 1 1 14rem; }
	.roster-select { width: auto; flex: 0 1 10rem; }
	.roster-matches { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.roster-paging { display: flex; flex-wrap: wrap; gap: var(--space-1); }
	.faction-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
	.gm-block { display: grid; gap: var(--space-2); min-width: 0; }
	.gm-label { color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.asset-list { display: grid; gap: var(--space-1); min-width: 0; }
	.asset-list li { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
	.asset-name { color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.asset-count { color: var(--text-secondary); font-variant-numeric: tabular-nums; }
	.asset-note { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }

	.alliances { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
	.alliance { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3) var(--space-4); border: 1px solid var(--border-secondary); border-radius: var(--r-lg); background: var(--tint-1); }
	.alliance-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
	.alliance-emblems { display: inline-flex; flex-shrink: 0; gap: var(--space-1); }
	.alliance-pair { flex: 1 1 8rem; min-width: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); overflow-wrap: anywhere; }
	.alliance-and { color: var(--text-muted); font-weight: var(--weight-regular); }

	.receipt-group { display: grid; gap: 6px; }
	.segments { display: grid; gap: var(--space-2); }
	.segments li { display: grid; gap: 2px; min-width: 0; }
	.segment-name { color: var(--text-primary); font-size: var(--fs-13); text-transform: capitalize; }
	.sync-status { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); }
	.sync-label { color: var(--text-primary); font-size: var(--fs-14); }
	.repairs { display: grid; gap: var(--space-4); }
	.repair { display: grid; gap: var(--space-1); min-width: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--danger); }
	.repair-title { color: var(--danger); font-weight: var(--weight-medium); }
	.repair-reason { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.tone-warning { color: var(--warning); }

	@media (max-width: 639px) {
		.world-tabbar { margin-inline: calc(var(--space-4) * -1); padding-inline: var(--space-4); }
		.roster-select { flex: 1 1 8rem; }
		.presence-chip { min-height: 44px; }
		.detail-head { gap: var(--space-3); }
	}
</style>
