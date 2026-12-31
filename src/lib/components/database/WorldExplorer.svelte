<script lang="ts">
	import { CHARACTER_MARKDOWN_TEMPLATE, exportCharacterMarkdown, parseCharacterMarkdown } from '$lib/utils/characterMarkdown';
	import { characterStateView, editCharacterState } from '$lib/utils/characterState';
	import { NPC_AGENCY_FIELDS } from '$lib/contracts/npcAgency';
	import { onMount, onDestroy, tick, untrack } from 'svelte';
	import LoreEntryPreview from './LoreEntryPreview.svelte';
	import HeritageWorkspace from './HeritageWorkspace.svelte';
	import ReligionWorkspace from './ReligionWorkspace.svelte';
	import RelationshipsWorkspace from './RelationshipsWorkspace.svelte';
	import PersonalLoreWorkspace from './PersonalLoreWorkspace.svelte';
	import { runEngineCommand } from './loreCommand';
	import { isLoreEditor } from '$lib/contracts/loreEditors';
	import { assignmentSummary } from './heritageEditor';
	import { HERITAGE_STALE, type HeritageChange, type HeritagePreview, type HeritageView } from '$lib/contracts/heritage';
	import CharacterContinuityReview from '$lib/components/canon/CharacterContinuityReview.svelte';
	import FactionProfileEditor from '$lib/components/content/FactionProfileEditor.svelte';
	import LocationWorkspace from './LocationWorkspace.svelte';
	import { app, type LoreTarget } from '$lib/stores/app.svelte';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import WorldPlanningView from './WorldPlanningView.svelte';
	import { usablePortrait } from '../story/sceneCast';
	import { Avatar, Button, CodeBlock, Disclosure, EmptyState, Field, IconButton, Menu, MenuItem, MenuSeparator, NavItem, Notice, PageHeader, Pill, SearchInput, Sheet, Switch } from '$lib/components/ui';
	import {
		Activity,
		ArrowLeft,
		ArrowUpRight,
		BookOpen,
		Brain,
		CalendarClock,
		Check,
		ChevronDown,
		ChevronRight,
		ClipboardCheck,
		Coins,
		Cpu,
		Dna,
		Flame,
		ContactRound,
		Waypoints,
		FileClock,
		Flag,
		GitBranch,
		Network,
		Handshake,
		History,
		Lightbulb,
		Loader2,
		MapPin,
		MessageSquareText,
		Package,
		Pencil,
		Play,
		Plus,
		RefreshCw,
		Rows3,
		Save,
		ScrollText,
		Search,
		SearchCheck,
		ServerCog,
		Settings2,
		Shapes,
		Sparkles,
		Target,
		UserPlus,
		UserRound,
		UserSearch,
		Users,
		X,
	} from 'lucide-svelte';
	import { formatProposalDescription, formatProposalSummary, proposalRecordView } from '$lib/services/canonProposalDisplay';

	type JsonRecord = Record<string, unknown>;
	function stableJson(value: unknown): string {
		if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
		if (value && typeof value === 'object') {
			return `{${Object.entries(value as JsonRecord)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
				.join(',')}}`;
		}
		return JSON.stringify(value) ?? 'undefined';
	}

	// Sending the entire editor snapshot can re-apply stale fields from a detail
	// view when the user only changed one control. The engine already accepts a
	// partial record patch, so submit only the actual top-level changes.
	function changedRecordUpdates(baseline: JsonRecord, next: JsonRecord): JsonRecord {
		const updates: JsonRecord = {};
		for (const key of new Set([...Object.keys(baseline), ...Object.keys(next)])) {
			const before = baseline[key];
			const after = next[key];
			if (stableJson(before) !== stableJson(after)) updates[key] = key in next ? after : null;
		}
		return updates;
	}

	type SectionEntry = {
		id: string;
		label: string;
		isAdvanced?: boolean;
	};
	type StorySummary = {
		id: string;
		title?: string | null;
		shelfId?: string | null;
		serverVersion?: number | null;
		updatedAt?: string | null;
	};

	let { storyId: fixedStoryId = null, shelfId = null, title = 'People and places', onDirtyChange } = $props<{
		storyId?: string | null;
		shelfId?: string | null;
		title?: string;
		onDirtyChange?: (dirty: boolean) => void;
	}>();

	const sections: SectionEntry[] = [
		{ id: 'transcript', label: 'Transcript' },
		{ id: 'characters', label: 'Characters' },
		{ id: 'heritage', label: 'Races & cultures' },
		{ id: 'religion', label: 'Religion' },
		{ id: 'relationships', label: 'Relationships' },
		{ id: 'personal', label: 'Personal lore' },
		{ id: 'locations', label: 'Locations' },
		{ id: 'items', label: 'Items' },
		{ id: 'concepts', label: 'Concepts' },
		{ id: 'entities', label: 'Entities' },
		{ id: 'factions', label: 'Factions' },
		{ id: 'factionGoals', label: 'Goals' },
		{ id: 'factionResources', label: 'Resources' },
		{ id: 'factionMemberships', label: 'Members' },
		{ id: 'agreements', label: 'Agreements' },
		{ id: 'threads', label: 'Threads' },
		{ id: 'events', label: 'Events' },
		{ id: 'chapters', label: 'Chapters' },
		{ id: 'arcs', label: 'Arcs' },
		{ id: 'memoryNodes', label: 'What I remember' },
		{ id: 'npcCandidates', label: 'NPC Candidates', isAdvanced: true },
		{ id: 'patchProposals', label: 'Reviews', isAdvanced: true },
		{ id: 'patches', label: 'Patch Log', isAdvanced: true },
		{ id: 'searchIndex', label: 'Index', isAdvanced: true },
		{ id: 'apiCallLogs', label: 'API Calls', isAdvanced: true },
		{ id: 'llmSettings', label: 'LLM service (legacy)', isAdvanced: true },
	];

	let stories = $state<StorySummary[]>([]);
	let selectedStoryId = $state('');
	let activeSection = $state('characters');
	let query = $state('');
	let records = $state<JsonRecord[]>([]);
	let selectedRecord = $state<JsonRecord | null>(null);
	let detail = $state<JsonRecord | null>(null);
	let editorText = $state('');
	let editorBaseline = $state('');
	let isDetailLoading = $state(false);
	let showMobileDetail = $state(false);
	let editMode = $state(false);
	const uid = $props.id();
	const markdownHintId = `${uid}-portrayal-hint`;
	let markdownInput = $state<HTMLTextAreaElement>();
	let markdownBaseline = $state<string | null>(null);
	let markdownDraft = $state('');
	let markdownError = $state('');
	const markdownPending = $derived(markdownBaseline !== null && markdownDraft !== markdownBaseline);
	let locationWorkspaceDirty = $state(false);
	let factionProfileDirty = $state(false);
	let factionProfileBusy = $state(false);
	let heritageView = $state<HeritageView | null>(null);
	let heritageDirty = $state(false);
	let heritageError = $state('');
	let heritageFocus = $state('');
	let editorPerson = $state('');
	let heritageRequest = 0;
	const hasUnsavedChanges = $derived(editorText !== editorBaseline || markdownPending || locationWorkspaceDirty || factionProfileDirty || factionProfileBusy || heritageDirty);
	let recordHistory = $state<Array<{ section: string; id: string; title: string }>>([]);
	let focusedRecord = $state(false);
	$effect(() => onDirtyChange?.(hasUnsavedChanges || saving));
	onDestroy(() => onDirtyChange?.(false));
	function protectDraft(event: BeforeUnloadEvent) {
		if (!hasUnsavedChanges && !saving) return;
		event.preventDefault();
		event.returnValue = '';
	}
	let listRequest = 0;
	let detailRequest = 0;
	let searchRequest = 0;
	let loadedStoryId = '';
	let loadedSection = '';
	let loadedQuery = '';
	let status = $state('');
	let loading = $state(false);
	let saving = $state(false);
	let nextCursor = $state<string | null>(null);
	let llmSettings = $state<JsonRecord[]>([]);
	let searchResults = $state<JsonRecord[]>([]);
	let showDiagnostics = $state(false);
	let isMobile = $state(false);
	let draftingCharacter = $state(false);
	let reviewingProposal = $state(false);
	let identityReviewNotes = $state('');
	$effect(() => { selectedRecord?.id; identityReviewNotes = ''; });
	let newDatabaseTitle = $state('');
	let creatingDatabase = $state(false);
	let characterDraftInstructions = $state('Update this NPC from recent story context.');
	let showGmToolkit = $state(false);
	let gmTool = $state<'actor' | 'scene' | 'relationships' | 'threads' | 'planning'>('actor');
	let gmTarget = $state('');
	let gmActors = $state('');
	let gmAvailableMinutes = $state('');
	let gmToolResult = $state<JsonRecord | null>(null);
	let gmToolBusy = $state(false);
	let newCharacterName = $state('');
	let newCharacterRole = $state('');
	let newCharacterBackstory = $state('');
	let newCharacterPurpose = $state('');
	let newCharacterDesire = $state('');
	let newCharacterFear = $state('');
	let newCharacterFaction = $state('');
	let newCharacterLocation = $state('');
	let creatingCharacterDraft = $state(false);
	let draftingCandidateId = $state('');
	let findingCandidates = $state(false);
	// null follows the active category; true or false is the reader's own choice.
	let storyRecordsOpen = $state<boolean | null>(null);
	let showCreateStory = $state(false);
	let storyPickerButton = $state<HTMLElement | null>(null);
	let gmToolkitFocus = $state<'explore' | 'create'>('explore');
	// Lore targets wait until the first story list and section load have settled.
	let loreReady = $state(false);

	const visibleSections = $derived.by(() => {
		return sections.filter((section) => !section.isAdvanced || showDiagnostics);
	});
	const sectionGroups = [
		{ label: 'World', ids: ['characters', 'heritage', 'religion', 'relationships', 'personal', 'locations', 'items', 'concepts', 'entities'] },
		{ label: 'Powers & alliances', ids: ['factions', 'factionGoals', 'factionResources', 'factionMemberships', 'agreements'] },
		{ label: 'Story records', ids: ['transcript', 'chapters', 'arcs', 'memoryNodes', 'threads', 'events'], collapsible: true },
		{ label: 'Review', ids: ['npcCandidates', 'patchProposals'] },
		{ label: 'Advanced', ids: sections.filter((item) => item.isAdvanced).map((item) => item.id) },
	];
	const sectionIcons: Record<string, typeof BookOpen> = {
		transcript: MessageSquareText, characters: Users, heritage: Dna, religion: Flame, relationships: Waypoints, personal: ContactRound,
		locations: MapPin, items: Package, concepts: Lightbulb, entities: Shapes,
		factions: Flag, factionGoals: Target, factionResources: Coins, factionMemberships: UserRound, agreements: Handshake,
		threads: GitBranch, events: CalendarClock, chapters: ScrollText, arcs: BookOpen, memoryNodes: Brain,
		npcCandidates: UserSearch, patchProposals: ClipboardCheck,
		patches: FileClock, searchIndex: SearchCheck, apiCallLogs: Activity, llmSettings: Cpu,
	};
	const activeSectionLabel = $derived(sections.find((item) => item.id === activeSection)?.label ?? activeSection);
	let showTable = $state(false);

	const selectedStory = $derived(fixedStoryId && shelfId ? { id: fixedStoryId, shelfId, title } : stories.find((story) => story.id === selectedStoryId) ?? null);
	const isStoryLocked = $derived(Boolean(fixedStoryId));
	const inEditor = $derived(isLoreEditor(activeSection));
	const isRecordSection = $derived(activeSection !== 'llmSettings' && !inEditor);
	const isReadOnlySection = $derived(activeSection === 'apiCallLogs');
	const selectedApiCallRecord = $derived.by(() => {
		if (activeSection !== 'apiCallLogs') return null;
		const record = asRecord(detail)?.record;
		return asRecord(record) ?? selectedRecord;
	});
	const apiDebugSnapshot = $derived.by(() => {
		const metadata = asRecord(selectedApiCallRecord?.metadata);
		return asRecord(metadata?.debugSnapshot);
	});
	const columns = $derived.by(() => {
		if (isNpcCandidateSection()) return ['candidate', 'confidence', 'status', 'reason', 'source'];
		if (isReviewSection()) return ['summary', 'status', 'proposalType', 'targetRecordId', 'reason'];
		const keys = new Set<string>();
		for (const row of records.slice(0, 8)) {
			for (const key of Object.keys(row)) {
				if (keys.size >= 8) break;
				keys.add(key);
			}
		}
		return [...keys];
	});
	const visibleColumns = $derived.by(() => isMobile ? columns.slice(0, 4) : columns);
	const editorRecord = $derived.by(() => {
		try {
			return asRecord(JSON.parse(editorText));
		} catch {
			return null;
		}
	});
	const characterState = $derived.by(() => characterStateView(editorRecord?.state));
	const characterMarkdownExport = $derived(exportCharacterMarkdown(asRecord(editorRecord?.state) ?? {}));
	const characterRelationship = $derived.by(() => asRecord(characterState.relationship) ?? {});
	const conceptState = $derived.by(() => asRecord(editorRecord?.state) ?? {});
	const conceptRelatedIds = $derived.by(() => stringArrayValue(conceptState.relatedEntries));
	const sourceLinks = $derived.by(() => {
		const current = asRecord(detail);
		return [
			...asRecordArray(current?.sourceEntries).map((record) => ({ section: 'transcript', id: stringValue(record.id), label: stringValue(record.content || record.id) })),
			...asRecordArray(current?.sourceEvents).map((record) => ({ section: 'events', id: stringValue(record.id), label: stringValue(record.title || record.id) })),
			...asRecordArray(current?.sourcePatches).map((record) => ({ section: 'patches', id: stringValue(record.id), label: stringValue(record.reason || record.id) })),
		].filter((link) => link.id);
	});
	const isReviewablePatch = $derived(isReviewSection()
		&& Boolean(selectedRecord?.id)
		&& ['pending', 'needs_review'].includes(String((editorRecord?.status ?? selectedRecord?.status) ?? '')));
	const isCharacterCreationProposal = $derived.by(() => {
		const proposal = proposalRecordView(editorRecord ?? selectedRecord ?? {});
		return isReviewSection() && proposal.proposalType === 'character_reference_review';
	});
	const characterCreationPreview = $derived(isCharacterCreationProposal && editorRecord ? proposalOperationValue(editorRecord) : null);
	const isSourceCharacterCandidate = $derived(isCharacterCreationProposal && proposalRecordView(editorRecord ?? selectedRecord ?? {}).proposedBy !== 'gm_character_draft');
	const characterSourceFacts = $derived(asRecordArray(asRecord(asRecord(editorRecord?.metadata)?.sourceDraft)?.evidence));
	const sourceCharacterBefore = $derived(asRecord(asRecord(asRecord(editorRecord?.metadata)?.sourceDraft)?.currentCharacter));
	const sourceDraftReady = $derived(Boolean(asRecord(asRecord(editorRecord?.metadata)?.sourceDraft)?.sourceSnapshot) && characterSourceFacts.some((fact) => {
		const value = fact.field === 'description' ? characterCreationPreview?.description : asRecord(characterCreationPreview?.state)?.[stringValue(fact.field)];
		return typeof value === 'string' ? Boolean(value.trim()) : Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim());
	}) && (Boolean(sourceCharacterBefore) || Boolean(stringValue(asRecord(characterCreationPreview?.state)?.bio).trim())
		&& stringValue(asRecord(characterCreationPreview?.state)?.bio).trim().toLowerCase() !== stringValue(characterCreationPreview?.name).trim().toLowerCase()));
	const candidateManuallyReady = $derived(asRecord(asRecord(editorRecord?.metadata)?.sourceDraft)?.mode === 'manual_review'
		&& (Boolean(sourceCharacterBefore) || Boolean(stringValue(asRecord(characterCreationPreview?.state)?.bio).trim())
			&& stringValue(asRecord(characterCreationPreview?.state)?.bio).trim().toLowerCase() !== stringValue(characterCreationPreview?.name).trim().toLowerCase()));
	const candidateAlreadyPopulated = $derived(isSourceCharacterCandidate
		&& !['evidence_only', 'manual_review'].includes(stringValue(asRecord(asRecord(editorRecord?.metadata)?.sourceDraft)?.mode))
		&& (stringArrayValue(editorRecord?.sourceEntryIds ?? editorRecord?.source_entry_ids).length > 0 || stringArrayValue(editorRecord?.sourceEventIds ?? editorRecord?.source_event_ids).length > 0)
		&& stringValue(characterCreationPreview?.description).trim().length >= 24
		&& !/\bis important in this chapter checkpoint\.?$/i.test(stringValue(characterCreationPreview?.description).trim()));
	const candidateReady = $derived(sourceDraftReady || candidateManuallyReady || candidateAlreadyPopulated);

	function asRecord(value: unknown): JsonRecord | null {
		return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
	}

	function asRecordArray(value: unknown): JsonRecord[] {
		return Array.isArray(value) ? value.map(asRecord).filter((item): item is JsonRecord => Boolean(item)) : [];
	}

	function stringValue(value: unknown): string {
		if (typeof value === 'string') return value;
		if (value == null) return '';
		return JSON.stringify(value, null, 2);
	}

	function stringArrayValue(value: unknown): string[] {
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
	}

	function textValue(event: Event): string {
		return (event.currentTarget as HTMLInputElement | HTMLTextAreaElement).value;
	}

	function linesValue(value: unknown): string {
		return Array.isArray(value) ? value.filter((item) => typeof item === 'string').join('\n') : stringValue(value);
	}

	function lineArray(value: string): string[] {
		return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	}

	function commaArray(value: string): string[] {
		return value.split(',').map((item) => item.trim()).filter(Boolean);
	}

	function nullableTextValue(value: string): string | null {
		const clean = value.trim();
		return clean ? clean : null;
	}

	function numberInputValue(event: Event, fallback: number, min: number, max: number, integer = false): number {
		const parsed = Number(textValue(event));
		const bounded = Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
		return integer ? Math.round(bounded) : bounded;
	}

	function nullableNumberInputValue(event: Event, min: number, max: number, integer = false): number | null {
		const text = textValue(event).trim();
		if (!text) return null;
		const parsed = Number(text);
		if (!Number.isFinite(parsed)) return null;
		const bounded = Math.min(max, Math.max(min, parsed));
		return integer ? Math.round(bounded) : bounded;
	}

	function updateLlmSetting(index: number, key: string, value: unknown) {
		const next = llmSettings.map((setting, itemIndex) => itemIndex === index ? { ...setting, [key]: value } : setting);
		llmSettings = next;
		records = next;
		selectedRecord = next[index] ?? selectedRecord;
		detail = selectedRecord;
		editorText = JSON.stringify(next, null, 2);
	}

	function preview(value: unknown): string {
		if (value == null) return '';
		if (typeof value === 'string') return value.length > 140 ? `${value.slice(0, 137)}...` : value;
		if (typeof value === 'number' || typeof value === 'boolean') return String(value);
		const text = JSON.stringify(value);
		return text.length > 140 ? `${text.slice(0, 137)}...` : text;
	}

	function cacheStatusClass(value: unknown): string {
		return value === true ? 'text-success' : 'text-warning';
	}

	function humanize(value: unknown): string {
		const text = stringValue(value).replaceAll('_', ' ').trim();
		return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
	}

	function statusTone(value: unknown): 'neutral' | 'success' | 'warning' | 'danger' {
		const text = String(value ?? '');
		if (['pending', 'needs_review', 'retry', 'running', 'queued'].includes(text)) return 'warning';
		if (['failed', 'rejected', 'error'].includes(text)) return 'danger';
		if (['approved', 'applied', 'completed', 'succeeded'].includes(text)) return 'success';
		return 'neutral';
	}

	/** Most records are active and player known; only a status or visibility that differs earns a pill. */
	function notableStatus(value: unknown): boolean {
		return typeof value === 'string' && Boolean(value) && !(isRecordSection && value === 'active');
	}

	function notableVisibility(value: unknown): boolean {
		return typeof value === 'string' && Boolean(value) && value !== 'player_known';
	}

	const SECTION_KINDS: Record<string, string> = {
		characters: 'Character', locations: 'Place', items: 'Item', concepts: 'Concept', factions: 'Faction', entities: 'Record',
		factionGoals: 'Faction goal', factionResources: 'Faction resource', factionMemberships: 'Membership', agreements: 'Agreement',
	};

	/** "Character · Prince of the Blood": what the entry is, above its name. */
	function recordEyebrow(row: JsonRecord): string {
		const kind = SECTION_KINDS[activeSection] ?? '';
		if (!kind) return '';
		const state = asRecord(row.state);
		const detail = stringValue(state?.rank || state?.region || '').trim();
		return detail && detail.length <= 80 ? `${kind} · ${detail}` : kind;
	}

	function visibilityLabel(value: unknown): string {
		return value === 'gm' ? 'GM only' : humanize(value);
	}

	function sectionsIn(ids: string[]): SectionEntry[] {
		return ids.map((id) => visibleSections.find((item) => item.id === id)).filter((item): item is SectionEntry => Boolean(item));
	}

	// The search field's setter: clearing it restores the unfiltered list, as the old clear button did.
	function setQuery(next: string) {
		query = next;
		if (!next && loadedQuery) {
			searchResults = [];
			loadSection();
		}
	}

	function recordCommandType(sectionId = activeSection): string {
		return sectionId === 'npcCandidates' ? 'patchProposals' : sectionId;
	}

	function isNpcCandidateSection(sectionId = activeSection): boolean {
		return sectionId === 'npcCandidates';
	}

	function isReviewSection(sectionId = activeSection): boolean {
		return sectionId === 'patchProposals' || isNpcCandidateSection(sectionId);
	}

	function proposalOperationValue(row: JsonRecord): JsonRecord | null {
		for (const rawOperation of Array.isArray(row.operations) ? row.operations : []) {
			const operation = asRecord(rawOperation);
			const value = asRecord(operation?.value);
			if (value) return value;
		}
		return null;
	}

	function npcCandidateName(row: JsonRecord | null): string {
		if (!row) return '';
		row = proposalRecordView(row);
		const metadata = asRecord(row.metadata);
		const value = proposalOperationValue(row);
		return stringValue(metadata?.sourceName || value?.name || row.targetRecordId);
	}

	function npcCandidateSource(row: JsonRecord): string {
		row = proposalRecordView(row);
		const metadata = asRecord(row.metadata);
		const chapterNumber = metadata?.chapterNumber;
		if (typeof chapterNumber === 'number' || typeof chapterNumber === 'string') return `Chapter ${chapterNumber}`;
		return stringValue(metadata?.sourceType || row.proposedBy);
	}

	function isNpcCandidateProposal(row: JsonRecord): boolean {
		row = proposalRecordView(row);
		const status = String(row.status ?? '');
		return row.proposalType === 'character_reference_review' && ['pending', 'needs_review'].includes(status);
	}

	function cellValue(row: JsonRecord, column: string): unknown {
		if (isNpcCandidateSection()) {
			if (column === 'candidate') return npcCandidateName(row);
			if (column === 'source') return npcCandidateSource(row);
		}
		if (isReviewSection()) {
			if (column === 'summary') return formatProposalSummary(row);
			if (column === 'reason') return formatProposalDescription(row);
			return proposalRecordView(row)[column];
		}
		return row[column];
	}

	function recordSubtitle(row: JsonRecord): string {
		if (isNpcCandidateSection()) return formatProposalDescription(row);
		if (isReviewSection()) return formatProposalDescription(row);
		const state = asRecord(row.state);
		return preview(state?.bio || row.description || row.summary || row.content || row.reason || state?.rank || '');
	}

	function recordTitle(row: JsonRecord): string {
		if (activeSection === 'transcript' && typeof row.position === 'number') {
			const kind = row.type === 'user_action' ? 'Player move' : row.type === 'narration' ? 'Narration' : humanize(row.type);
			return 'Entry ' + (row.position + 1) + ' · ' + kind;
		}
		if (isNpcCandidateSection()) return npcCandidateName(row) || formatProposalSummary(row);
		if (isReviewSection() || row.proposalType) return formatProposalSummary(row);
		for (const key of ['title', 'name', 'goal', 'terms', 'summary', 'content', 'description', 'serviceId', 'type', 'id']) {
			const value = row[key];
			if (typeof value === 'string' && value.trim()) return value.trim();
		}
		return 'Record';
	}

	function updateEditor(mutator: (record: JsonRecord) => void) {
		const record = editorRecord ? { ...editorRecord } : {};
		const state = asRecord(record.state) ?? {};
		record.state = { ...state };
		mutator(record);
		editorText = JSON.stringify(record, null, 2);
	}

	function updateCandidateDetail(field: 'bio' | 'rank' | 'appearance' | 'description', value: string) {
		updateEditor((record) => {
			const operations = asRecordArray(record.operations).map((operation) => ({ ...operation }));
			const index = operations.findIndex((operation) => operation.op === 'review' && operation.path === '/entities/character');
			if (index < 0) return;
			const payload = { ...asRecord(operations[index].value) };
			if (field === 'description') payload.description = value;
			else payload.state = { ...asRecord(payload.state), [field]: value };
			operations[index].value = payload;
			record.operations = operations;
			const metadata = { ...asRecord(record.metadata) };
			const sourceDraft = { ...asRecord(metadata.sourceDraft) };
			if (sourceDraft.mode === 'evidence_only') sourceDraft.evidence = asRecordArray(sourceDraft.evidence).filter((fact) => fact.field !== field);
			sourceDraft.mode = 'manual_review';
			metadata.sourceDraft = sourceDraft;
			record.metadata = metadata;
		});
	}

	function setEditor(value: unknown) {
		closeCharacterMarkdown();
		editorText = value == null ? '' : JSON.stringify(value, null, 2);
		editorBaseline = editorText;
	}

	function resetEditor() {
		if (saving) return;
		closeCharacterMarkdown();
		editorText = editorBaseline;
		if (activeSection === 'llmSettings') {
			llmSettings = JSON.parse(editorBaseline || '[]') as JsonRecord[];
			records = llmSettings;
			selectedRecord = llmSettings.find((setting) => setting.serviceId === selectedRecord?.serviceId) ?? llmSettings[0] ?? null;
			detail = selectedRecord;
		}
		editMode = false;
	}

	function clearSelection() {
		detailRequest += 1;
		selectedRecord = null;
		detail = null;
		setEditor(null);
		isDetailLoading = false;
		showMobileDetail = false;
		editMode = false;
	}

	function updateCharacterState(key: string, value: unknown) {
		updateEditor((record) => {
			const state = asRecord(record.state) ?? {};
			record.state = editCharacterState(state, key, value);
		});
	}

	async function openCharacterMarkdown() {
		if (saving || editorRecord?.type !== 'character' || !characterMarkdownExport.ok) return;
		markdownDraft = characterMarkdownExport.markdown;
		markdownBaseline = markdownDraft;
		markdownError = '';
		await tick();
		markdownInput?.focus();
	}

	function closeCharacterMarkdown() {
		markdownBaseline = null;
		markdownDraft = '';
		markdownError = '';
	}

	async function copyCharacterMarkdown() {
		if (markdownBaseline === null || !characterMarkdownExport.ok) return;
		try {
			await navigator.clipboard.writeText(markdownDraft);
			status = 'Markdown copied.';
		} catch {
			status = 'Clipboard unavailable. Select and copy the text in the Markdown draft.';
		}
	}

	function applyCharacterMarkdown() {
		if (!markdownPending || saving || editorRecord?.type !== 'character') return;
		const result = parseCharacterMarkdown(markdownDraft, asRecord(editorRecord.state) ?? {});
		if (!result.ok) { markdownError = result.error; return; }
		const changed = Object.keys(result.patch).length > 0;
		if (changed) updateEditor(record => { record.state = { ...asRecord(record.state), ...result.patch }; });
		closeCharacterMarkdown();
		status = changed ? 'Portrayal applied to this entry draft. Save changes to keep it.' : 'No portrayal fields changed.';
	}

	function updateCharacterRelationship(key: string, value: unknown) {
		updateEditor((record) => {
			const state = asRecord(record.state) ?? {};
			const relationship = asRecord(state.relationship) ?? {};
			record.state = {
				...state,
				relationship: { level: 0, status: 'unknown', history: [], ...relationship, [key]: value },
			};
		});
	}

	function updateConceptState(key: string, value: unknown) {
		updateEditor((record) => {
			const state = asRecord(record.state) ?? {};
			record.state = { ...state, type: 'concept', [key]: value };
		});
	}

	function setActiveSection(sectionId: string, characterId = '') {
		if (hasUnsavedChanges || saving) return;
		if (activeSection === sectionId) {
			if (focusedRecord) void browseAllRecords();
			return;
		}
		recordHistory = [];
		const selectedCharacterId = activeSection === 'characters' && selectedRecord?.id ? String(selectedRecord.id) : '';
		heritageFocus = isLoreEditor(sectionId) ? characterId || selectedCharacterId || editorPerson : '';
		editorPerson = heritageFocus;
		activeSection = sectionId;
		query = '';
		searchResults = [];
		loadSection();
	}

	function ensureActiveSectionVisible() {
		if (!visibleSections.some((section) => section.id === activeSection)) {
			activeSection = visibleSections[0]?.id ?? 'entities';
		}
	}



	async function loadHeritage(storyId: string) {
		const request = ++heritageRequest;
		heritageView = null;
		heritageError = '';
		if (!storyId) return;
		try {
			const result = await runEngineCommand<HeritageView>(storyId, 'lore.heritage.get');
			if (request === heritageRequest && storyId === selectedStoryId) heritageView = result;
		} catch (error) {
			if (request === heritageRequest && storyId === selectedStoryId) {
				heritageError = error instanceof Error ? error.message : 'Could not load the story library.';
			}
		}
	}

	async function saveHeritage(expectedRevision: number, change: HeritageChange) {
		const storyId = selectedStoryId;
		const request = ++heritageRequest;
		const current = () => request === heritageRequest && storyId === selectedStoryId;
		try {
			const result = await runEngineCommand<HeritageView>(storyId, 'lore.heritage.save', {expectedRevision, change});
			if (current()) heritageView = result;
			return result;
		} catch (error) {
			if (asRecord(error)?.message !== HERITAGE_STALE || !current() || !heritageView) throw error;
			// A turn can advance the story without touching any of these fields.
			// A second write always requires review and a fresh click on Save.
			const latest = await runEngineCommand<HeritageView>(storyId, 'lore.heritage.get');
			if (!current()) throw error;
			if (stableJson({...latest, revision:0}) !== stableJson({...heritageView, revision:0})) {
				throw new Error('Someone changed this library. Your edits are still here. Discard your draft and reload the library before editing again.');
			}
			heritageView = latest;
			throw new Error('The story advanced while you were editing. Your draft is intact. Review it and save again.');
		}
	}

	// One story-level read supplies both the character summary and the editor.
	// Only load the public summary here. Private details load in their own author editors.
	$effect(() => {
		const storyId = selectedStoryId;
		if (!loreReady || !storyId || !['characters','heritage'].includes(activeSection)) return;
		untrack(() => void loadHeritage(storyId));
		return () => { heritageRequest += 1; };
	});

	async function loadStories() {
		status = '';
		if (fixedStoryId && shelfId) {
			selectedStoryId = fixedStoryId;
			return;
		}
		const body = await runEngineCommand('__app__', 'story.list');
		stories = Array.isArray(body.stories) ? body.stories as StorySummary[] : [];
		if (fixedStoryId) selectedStoryId = fixedStoryId;
		else if (!selectedStoryId && stories[0]) selectedStoryId = stories[0].id;
	}

	async function createDatabase() {
		const title = newDatabaseTitle.trim();
		if (!title || creatingDatabase || isStoryLocked) return;
		creatingDatabase = true;
		status = '';
		try {
			const body = await runEngineCommand('__app__', 'story.create', {
				title,
				mode: 'adventure',
			});
			const storyId = typeof body.storyId === 'string' ? body.storyId : '';
			newDatabaseTitle = '';
			showCreateStory = false;
			await loadStories();
			if (storyId) selectedStoryId = storyId;
			await loadSection();
			status = `Created story ${title}.`;
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		} finally {
			creatingDatabase = false;
		}
	}

	function chooseStory(storyId: string) {
		if (hasUnsavedChanges || saving || storyId === selectedStoryId) return;
		selectedStoryId = storyId;
		ensureActiveSectionVisible();
		loadSection();
	}

	function openCreateStory() {
		if (isStoryLocked) return;
		status = '';
		showCreateStory = true;
	}

	function cancelCreateStory() {
		if (creatingDatabase) return;
		showCreateStory = false;
		newDatabaseTitle = '';
		storyPickerButton?.focus();
	}

	function focusOnMount(node: HTMLElement) {
		node.focus();
	}

	function openGmToolkit(focus: 'explore' | 'create' = 'explore') {
		if (focus === 'create') status = '';
		gmToolkitFocus = focus;
		showGmToolkit = true;
		gmToolResult = null;
	}

	function toggleAdvanced() {
		if (hasUnsavedChanges || saving) return;
		showDiagnostics = !showDiagnostics;
		if (!visibleSections.some((item) => item.id === activeSection)) {
			ensureActiveSectionVisible();
			loadSection();
		} else if (showDiagnostics) void loadSection();
	}

	function selectCategory(event: Event) {
		const select = event.currentTarget as HTMLSelectElement;
		setActiveSection(select.value);
		// A refused change (unsaved edits) leaves the picker on the current category.
		select.value = activeSection;
	}

	// Applies a deep link from app.openLore. The caller reads and clears the store target,
	// so this function only sees the plain object.
	async function applyLoreTarget(target: LoreTarget) {
		if (hasUnsavedChanges || saving) {
			status = 'Save or discard your changes before opening another entry.';
			return;
		}
		if (!isStoryLocked && target.storyId && target.storyId !== selectedStoryId) {
			if (!stories.some((item) => item.id === target.storyId)) {
				status = 'That story is not in Lore.';
				return;
			}
			selectedStoryId = target.storyId;
		}
		const sectionId = sections.some((item) => item.id === target.section) ? String(target.section) : activeSection;
		if (isLoreEditor(sectionId)) {
			activeSection = sectionId;
			query = '';
			const load = loadSection();
			heritageFocus = target.recordId ?? '';
			editorPerson = heritageFocus;
			await load;
			return;
		}
		if (sections.find((item) => item.id === sectionId)?.isAdvanced) showDiagnostics = true;
		recordHistory = [];
		searchResults = [];
		if (target.recordId) {
			if (await openRecord(sectionId, target.recordId, {}, false)) return;
			// World rows pass client ids, which are not always this section's record id
			// (factions are listed by entity id), so fall back to the section and a name search.
			if (!target.query?.trim()) return;
		}
		activeSection = sectionId;
		query = '';
		await loadSection();
		const searchText = target.query?.trim() ?? '';
		if (!searchText || sectionId !== activeSection) return;
		query = searchText;
		if (await loadSection()) await searchStory();
	}

	async function loadSection(cursor: string | null = null): Promise<boolean> {
		const storyId = selectedStoryId;
		const sectionId = activeSection;
		const scopeChanged = storyId !== loadedStoryId || sectionId !== loadedSection;
		if (!cursor && !scopeChanged && hasUnsavedChanges) return false;
		if (storyId !== loadedStoryId) {
			recordHistory = [];
			heritageFocus = '';
			editorPerson = '';
		}
		if (!cursor) focusedRecord = false;
		if (storyId !== loadedStoryId) query = '';
		const searchQuery = query;
		const contextChanged = scopeChanged || searchQuery !== loadedQuery;
		if (contextChanged) {
			cursor = null;
			records = [];
			nextCursor = null;
			clearSelection();
		}
		loadedStoryId = storyId;
		loadedSection = sectionId;
		loadedQuery = searchQuery;
		searchResults = [];
		searchRequest += 1;
		const requestId = ++listRequest;
		const isCurrent = () => requestId === listRequest && storyId === selectedStoryId && sectionId === activeSection && searchQuery === query;
		if (isLoreEditor(sectionId)) {
			loading = false;
			status = '';
			return !!storyId;
		}
		if (!storyId && sectionId !== 'llmSettings') {
			loading = false;
			return false;
		}
		loading = true;
		status = '';
		try {
			let body: JsonRecord;
			if (sectionId === 'llmSettings') body = await runEngineCommand('__app__', 'settings.llm.list');
			else if (sectionId === 'apiCallLogs') body = await runEngineCommand(storyId, 'apiCallLogs.list', { limit: 60 });
			else {
				const args: JsonRecord = { type: recordCommandType(sectionId), q: searchQuery, limit: sectionId === 'npcCandidates' ? 100 : 60, view: showDiagnostics ? 'full' : 'list' };
				if (cursor) args.cursor = cursor;
				if (!cursor && !isMobile && !showDiagnostics && !selectedRecord) args.firstDetail = true;
				body = await runEngineCommand(storyId, 'world.records', args);
			}
			if (!isCurrent()) return false;
			const rawRecords = body.settings ?? body.logs ?? body.records;
			let pageRecords = Array.isArray(rawRecords) ? rawRecords as JsonRecord[] : [];
			if (sectionId === 'npcCandidates') pageRecords = pageRecords.filter(isNpcCandidateProposal);
			records = cursor ? [...records, ...pageRecords] : pageRecords;
			nextCursor = typeof body.nextCursor === 'string' ? body.nextCursor : null;
			if (sectionId === 'llmSettings') llmSettings = records;
			// Paging must not replace the editor or discard an unfinished edit.
			const currentRecord = records.find((record) => sectionId === 'llmSettings'
				? record.serviceId === selectedRecord?.serviceId
				: record.id === selectedRecord?.id);
			if (currentRecord && (cursor || hasUnsavedChanges)) return true;
			const nextRecord = currentRecord ?? records[0];
			if (nextRecord && (!isMobile || showMobileDetail || currentRecord)) await selectRecord(nextRecord, false, asRecord(body.firstDetail));
			else clearSelection();
			return isCurrent();
		} catch (error) {
			if (isCurrent()) status = error instanceof Error ? error.message : String(error);
			return false;
		} finally {
			if (requestId === listRequest) loading = false;
		}
	}

	async function selectRecord(row: JsonRecord, openDetail = true, bundled?: JsonRecord | null) {
		if (openDetail && (hasUnsavedChanges || saving)) return;
		const storyId = selectedStoryId;
		const sectionId = activeSection;
		const requestId = ++detailRequest;
		const isCurrent = () => requestId === detailRequest && storyId === selectedStoryId && sectionId === activeSection && selectedRecord?.id === row.id;
		selectedRecord = row;
		detail = null;
		setEditor(null);
		editMode = false;
		if (openDetail) showMobileDetail = true;
		if (sectionId === 'llmSettings' || !row.id) {
			detail = row;
			setEditor(sectionId === 'llmSettings' ? llmSettings : row);
			isDetailLoading = false;
			return;
		}
		isDetailLoading = true;
		try {
			const body = bundled && asRecord(bundled.record)?.id === row.id ? bundled : await runEngineCommand(storyId || '__app__', 'world.record.get', {
				type: recordCommandType(sectionId),
				sourceView: showDiagnostics ? 'full' : 'links',
				recordId: String(row.id),
			});
			if (!isCurrent()) return;
			detail = body;
			setEditor(body.record ?? row);
		} catch (error) {
			if (isCurrent()) status = error instanceof Error ? error.message : String(error);
		} finally {
			if (isCurrent()) isDetailLoading = false;
		}
	}

	async function openRecord(sectionId: string, recordId: string, fallback: JsonRecord = {}, remember = true): Promise<boolean> {
		if (hasUnsavedChanges || saving) return false;
		const previous = selectedRecord?.id ? { section: activeSection, id: String(selectedRecord.id), title: recordTitle(selectedRecord) } : null;
		const storyId = selectedStoryId;
		const requestId = ++detailRequest;
		listRequest += 1;
		searchRequest += 1;
		loading = false;
		isDetailLoading = true;
		status = '';
		searchResults = [];
		query = '';
		try {
			const body = await runEngineCommand(storyId || '__app__', 'world.record.get', {
				type: recordCommandType(sectionId),
				sourceView: showDiagnostics ? 'full' : 'links',
				recordId,
			});
			if (requestId !== detailRequest || storyId !== selectedStoryId) return false;
			const record = asRecord(body.record) ?? { ...fallback, id: recordId };
			if (remember && previous && (previous.section !== sectionId || previous.id !== recordId)) recordHistory = [...recordHistory.slice(-19), previous];
			focusedRecord = true;
			activeSection = sectionId === 'entities' && record.type === 'concept' ? 'concepts' : sectionId;
			loadedStoryId = storyId;
			loadedSection = activeSection;
			loadedQuery = '';
			records = [record];
			selectedRecord = record;
			detail = body;
			setEditor(record);
			editMode = false;
			showMobileDetail = true;
			nextCursor = null;
			return true;
		} catch (error) {
			if (requestId === detailRequest && storyId === selectedStoryId) status = error instanceof Error ? error.message : String(error);
			return false;
		} finally {
			if (requestId === detailRequest) isDetailLoading = false;
		}
	}

	async function openEntityReference(recordId: string) {
		try {
			await openRecord('entities', recordId);
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		}
	}

	async function openSearchResult(result: JsonRecord) {
		const sectionId = String(result.recordType ?? activeSection);
		const recordId = String(result.recordId ?? '');
		if (!recordId) {
			setActiveSection(sectionId);
			return;
		}
		try {
			await openRecord(sectionId, recordId, { id: recordId, title: result.title });
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		}
	}

	async function saveRecord() {
		if (!selectedRecord?.id || !isRecordSection || isReadOnlySection || isDetailLoading || saving || markdownPending || editorRecord?.id !== selectedRecord.id) return;
		const storyId = selectedStoryId;
		const sectionId = activeSection;
		const recordId = String(selectedRecord.id);
		const submittedText = editorText;
		saving = true;
		status = '';
		try {
			const parsed = JSON.parse(submittedText) as JsonRecord;
			const baseline = JSON.parse(editorBaseline) as JsonRecord;
			const updates = changedRecordUpdates(baseline, parsed);
			if (Object.keys(updates).length === 0) {
				editorBaseline = submittedText;
				status = 'No record fields changed.';
				return;
			}
			await runEngineCommand(storyId || '__app__', 'world.record.patch', {
				type: recordCommandType(sectionId),
				recordId,
				updates,
				expectedVersion: typeof baseline.server_version === 'number' ? baseline.server_version : undefined,
				expectedUpdatedAt: baseline.updated_at,
				jsonMode: 'replace',
				reason: 'Manual explorer edit.',
			});
			if (storyId !== selectedStoryId || sectionId !== activeSection || selectedRecord?.id !== recordId) return;
			editorBaseline = submittedText;
			if (!hasUnsavedChanges) await loadSection();
			if (storyId === selectedStoryId && sectionId === activeSection) status = 'Changes saved.';
		} catch (error) {
			if (storyId === selectedStoryId && sectionId === activeSection) status = error instanceof Error ? error.message : String(error);
		} finally {
			saving = false;
		}
	}

	async function draftCharacterUpdate() {
		if (!selectedStoryId || !selectedRecord?.id || hasUnsavedChanges || saving || isDetailLoading || draftingCharacter) return;
		const storyId = selectedStoryId;
		const recordId = String(selectedRecord.id);
		draftingCharacter = true;
		status = '';
		try {
			const body = await runEngineCommand(storyId, 'world.character.draftUpdate', {
				recordId,
				instructions: characterDraftInstructions,
				recentLimit: 30,
			});
			if (storyId !== selectedStoryId || selectedRecord?.id !== recordId) return;
			if (body.status === 'skipped') {
				status = stringValue(body.reason) || 'No supported character changes found.';
				return;
			}
			if (typeof body.proposalId === 'string') {
				status = `Draft proposal ${body.proposalId} created.`;
				await openRecord('patchProposals', body.proposalId);
			} else {
				status = 'No draft proposal was returned.';
			}
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		} finally {
			draftingCharacter = false;
		}
	}

	async function runGmTool() {
		if (!selectedStoryId || gmToolBusy) return;
		gmToolBusy = true;
		gmToolResult = null;
		status = '';
		try {
			const actorNames = commaArray(gmActors);
			let command = 'world.actor.brief';
			let args: JsonRecord = { name: gmTarget.trim() };
			if (gmTool === 'scene') {
				command = 'world.scene.check';
				args = { locationName: gmTarget.trim(), actorNames };
				const availableMinutes = Number(gmAvailableMinutes);
				if (gmAvailableMinutes.trim() && Number.isFinite(availableMinutes) && availableMinutes >= 0) args.availableMinutes = Math.round(availableMinutes);
			} else if (gmTool === 'relationships') {
				command = 'world.relationship.web';
				args = { actorNames: commaArray(gmTarget || gmActors), depth: 2 };
			} else if (gmTool === 'threads') {
				command = 'plot.thread.board';
				args = { query: gmTarget.trim(), limit: 12 };
			} else if (gmTool === 'planning') {
				command = 'world.planning.status';
				args = {};
			}
			gmToolResult = await runEngineCommand(selectedStoryId, command, args);
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		} finally {
			gmToolBusy = false;
		}
	}

	async function createCharacterDraft() {
		if (!selectedStoryId || creatingCharacterDraft || hasUnsavedChanges || saving) return;
		if (![newCharacterName, newCharacterRole, newCharacterBackstory, newCharacterPurpose].every((value) => value.trim())) {
			status = 'Add a name, role, backstory, and narrative purpose before preparing the character.';
			return;
		}
		const storyId = selectedStoryId;
		creatingCharacterDraft = true;
		const characterName = newCharacterName.trim();
		status = '';
		try {
			const body = await runEngineCommand(storyId, 'world.character.draftCreate', {
				name: characterName,
				role: newCharacterRole.trim(),
				backstory: newCharacterBackstory.trim(),
				narrativePurpose: newCharacterPurpose.trim(),
				desire: newCharacterDesire.trim() || undefined,
				fear: newCharacterFear.trim() || undefined,
				faction: newCharacterFaction.trim() || undefined,
				location: newCharacterLocation.trim() || undefined,
			});
			if (storyId !== selectedStoryId) return;
			if (body.status === 'existing' && typeof body.recordId === 'string') {
				if (!await openRecord('characters', body.recordId)) return;
				showGmToolkit = false;
				status = stringValue(body.reason) || `${characterName} already exists.`;
				return;
			}
			const proposalId = typeof body.proposalId === 'string' ? body.proposalId : '';
			if (!proposalId) throw new Error('The character draft did not return a review proposal.');
			if (!await openRecord('patchProposals', proposalId)) return;
			showGmToolkit = false;
			if (storyId === selectedStoryId) status = `${characterName} is ready to preview. Choose Create character to add them to this story.`;
		} catch (error) {
			if (storyId === selectedStoryId) status = error instanceof Error ? error.message : String(error);
		} finally {
			creatingCharacterDraft = false;
		}
	}

	async function createCharacterDirect() {
		const storyId = selectedStoryId;
		const projectId = selectedStory?.shelfId;
		const name = newCharacterName.trim();
		if (!storyId || !projectId || !name || creatingCharacterDraft) {
			status = 'Select a story and enter a character name.';
			return;
		}
		creatingCharacterDraft = true;
		status = '';
		try {
			const state: JsonRecord = { type: 'character' };
			if (newCharacterBackstory.trim()) state.bio = newCharacterBackstory.trim();
			if (newCharacterRole.trim()) state.rank = newCharacterRole.trim();
			if (newCharacterDesire.trim() || newCharacterFear.trim()) state.motivations = [newCharacterDesire.trim(), newCharacterFear.trim() && `Fear: ${newCharacterFear.trim()}`].filter(Boolean);
			if (newCharacterFaction.trim()) state.factionTags = [newCharacterFaction.trim()];
			if (newCharacterLocation.trim()) state.currentLocation = newCharacterLocation.trim();
			const body = await runEngineCommand(storyId, 'content.canonical.create', {
				projectId, gameId: storyId, kind: 'characters',
				fields: { name, description: [newCharacterRole.trim(), newCharacterBackstory.trim()].filter(Boolean).join('. '), status: 'active', visibility: 'gm', state,
					metadata: newCharacterPurpose.trim() ? { narrativePurpose: newCharacterPurpose.trim() } : {} },
			});
			if (storyId !== selectedStoryId) return;
			const recordId = stringValue(asRecord(body.record)?.id);
			if (!recordId || !await openRecord('characters', recordId)) throw new Error('Character was saved, but its entry could not be opened.');
			showGmToolkit = false;
			status = `${name} is now a character in this story.`;
		} catch (error) {
			if (storyId === selectedStoryId) status = error instanceof Error ? error.message : String(error);
		} finally { creatingCharacterDraft = false; }
	}

	async function findCharacterCandidates() {
		if (!selectedStoryId || activeSection !== 'npcCandidates' || findingCandidates || hasUnsavedChanges || saving || draftingCandidateId || reviewingProposal) return;
		const storyId = selectedStoryId;
		findingCandidates = true;
		status = '';
		try {
			const body = await runEngineCommand(storyId, 'world.character.findCandidates', { chapterLimit: 8 });
			if (storyId !== selectedStoryId || activeSection !== 'npcCandidates') return;
			if (await loadSection()) status = stringValue(body.reason) || `Scanned ${stringValue(body.chaptersScanned)} chapters: ${stringValue(body.created)} new candidates, ${stringValue(body.updated)} refreshed. Review candidates before saving canon.`;
		} catch (error) {
			if (storyId === selectedStoryId && activeSection === 'npcCandidates') status = error instanceof Error ? error.message : String(error);
		} finally { findingCandidates = false; }
	}

	async function goBackToRecord() {
		const previous = recordHistory.at(-1);
		if (!previous || isDetailLoading) return;
		if (await openRecord(previous.section, previous.id, {}, false)) recordHistory = recordHistory.slice(0, -1);
	}

	async function browseAllRecords() {
		if (hasUnsavedChanges || saving) return;
		query = '';
		searchResults = [];
		if (await loadSection()) showMobileDetail = false;
	}

	async function draftCandidateFromSources() {
		if (!selectedStoryId || !selectedRecord?.id || !isSourceCharacterCandidate || !isReviewablePatch || draftingCandidateId || hasUnsavedChanges || saving || isDetailLoading || reviewingProposal) return;
		const storyId = selectedStoryId;
		const sectionId = activeSection;
		const proposalId = String(selectedRecord.id);
		const expectedProposalVersion = editorRecord?.serverVersion ?? editorRecord?.server_version ?? selectedRecord.serverVersion ?? selectedRecord.server_version;
		const isCurrent = () => storyId === selectedStoryId && selectedRecord?.id === proposalId && activeSection === sectionId;
		draftingCandidateId = proposalId;
		status = '';
		try {
			const body = await runEngineCommand(storyId, 'world.character.draftFromSources', {
				proposalId,
				...(typeof expectedProposalVersion === 'number' ? { expectedProposalVersion } : {}),
			});
			if (!isCurrent()) return;
			if (body.status === 'skipped') { status = stringValue(body.reason) || 'No supported character details found.'; return; }
			if (body.status === 'existing' && typeof body.recordId === 'string') {
				if (await openRecord('characters', body.recordId)) status = stringValue(body.reason) || 'This character already exists.';
				return;
			}
			if (body.status !== 'pending' || body.proposalId !== proposalId) throw new Error('The source draft did not return this review candidate.');
			if (await openRecord(sectionId, proposalId) && await loadSection()) status = 'Extracted details are ready for review. Check each source quotation, its context and who it describes before saving the character.';
		} catch (error) {
			if (isCurrent()) status = error instanceof Error ? error.message : String(error);
		} finally {
			if (draftingCandidateId === proposalId) draftingCandidateId = '';
		}
	}

	async function reviewPatchProposal(decision: 'approved' | 'rejected') {
		if (!selectedStoryId || !selectedRecord?.id || hasUnsavedChanges || saving || isDetailLoading || reviewingProposal || draftingCandidateId) return;
		if (decision === 'approved' && isSourceCharacterCandidate && !candidateReady) { status = 'Add a real biography and save the candidate, or build details from story sources first.'; return; }
		const storyId = selectedStoryId;
		const proposalId = String(selectedRecord.id);
		const creatingCharacter = isCharacterCreationProposal;
		const updatingCharacter = Boolean(sourceCharacterBefore);
		const characterName = stringValue(characterCreationPreview?.name) || 'Character';
		const expectedProposalVersion = editorRecord?.serverVersion ?? editorRecord?.server_version ?? selectedRecord.serverVersion ?? selectedRecord.server_version;
		reviewingProposal = true;
		status = '';
		try {
			const body = await runEngineCommand(storyId, 'patchProposal.review', {
				proposalId,
				decision,
				reviewer: 'human',
				notes: identityReviewNotes.trim() || undefined,
				...(typeof expectedProposalVersion === 'number' ? { expectedProposalVersion } : {}),
			});
			if (storyId !== selectedStoryId || selectedRecord?.id !== proposalId) return;
			const application = asRecord(body.application);
			const affectedEntityIds = Array.isArray(application?.affectedEntityIds) ? application.affectedEntityIds : [];
			const firstEntityId = affectedEntityIds.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
			const appliedCount = typeof application?.appliedCount === 'number' ? application.appliedCount : 0;
			if (decision === 'approved' && (body.status === 'rejected' || (creatingCharacter && (body.status !== 'applied' || appliedCount < 1 || !firstEntityId)))) {
				const reason = stringValue(asRecord(application?.metadata)?.rejectionReason || asRecord(asRecord(body.proposal)?.metadata)?.rejectionReason);
				await openRecord('patchProposals', proposalId);
				if (storyId === selectedStoryId) status = reason || (creatingCharacter ? 'Character was not created. The backend did not apply this draft.' : 'The backend rejected this proposal. No changes were applied.');
				return;
			}
			if (decision === 'approved' && firstEntityId) {
				if (!await openRecord('characters', firstEntityId)) return;
				if (!await loadSection()) return;
			} else if (!await loadSection()) return;
			if (storyId === selectedStoryId) status = creatingCharacter
				? decision === 'approved' ? updatingCharacter ? `${characterName} was updated in this story.` : `${characterName} is now a character in this story.` : 'Character draft discarded.'
				: `Proposal ${stringValue(body.status) || decision}.`;
		} catch (error) {
			if (storyId === selectedStoryId && selectedRecord?.id === proposalId) status = error instanceof Error ? error.message : String(error);
		} finally {
			reviewingProposal = false;
		}
	}

	async function saveLlmSettings() {
		if (saving) return;
		saving = true;
		status = '';
		try {
			const parsed = JSON.parse(editorText);
			if (!Array.isArray(parsed)) throw new Error('LLM settings must be a JSON array. No settings were saved.');
			const settings = parsed;
			const body = await runEngineCommand('__app__', 'settings.llm.save', { settings });
			llmSettings = Array.isArray(body.settings) ? body.settings as JsonRecord[] : [];
			records = llmSettings;
			selectedRecord = llmSettings.find((setting) => setting.serviceId === selectedRecord?.serviceId) ?? llmSettings[0] ?? null;
			detail = selectedRecord;
			setEditor(llmSettings);
			status = 'LLM settings saved.';
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		} finally {
			saving = false;
		}
	}

	async function reindexStory(runNow = false) {
		if (!selectedStoryId) return;
		status = '';
		try {
			const body = await runEngineCommand(selectedStoryId, 'jobs.reindexStory', { runNow });
			const job = body.job as { completed?: boolean } | undefined;
			status = runNow
				? `Index job ${body.jobId ?? ''} ${job?.completed ? 'completed' : 'queued'}`
				: `Queued index job ${body.jobId ?? ''}`;
			if (activeSection === 'searchIndex') await loadSection();
		} catch (error) {
			status = error instanceof Error ? error.message : String(error);
		}
	}

	async function searchStory() {
		if (!selectedStoryId || hasUnsavedChanges || saving) return;
		const storyId = selectedStoryId;
		const sectionId = activeSection;
		const searchQuery = query;
		const requestId = ++searchRequest;
		const isCurrent = () => requestId === searchRequest && storyId === selectedStoryId && sectionId === activeSection && searchQuery === query;
		status = '';
		try {
			const args: JsonRecord = { q: searchQuery, limit: 12 };
			if (isRecordSection && sectionId !== 'apiCallLogs') args.type = recordCommandType(sectionId);
			const body = await runEngineCommand(storyId, 'world.search', args);
			if (isCurrent()) searchResults = Array.isArray(body.results) ? body.results as JsonRecord[] : [];
		} catch (error) {
			if (isCurrent()) status = error instanceof Error ? error.message : String(error);
		}
	}

	onMount(() => {
		const mediaQuery = window.matchMedia('(max-width: 768px)');
		const syncViewport = () => {
			isMobile = mediaQuery.matches;
		};
		syncViewport();
		mediaQuery.addEventListener('change', syncViewport);

		(async () => {
			try {
				await loadStories();
				ensureActiveSectionVisible();
				await loadSection();
			} catch (error) {
				status = error instanceof Error ? error.message : String(error);
			} finally {
				loreReady = true;
			}
		})();

		return () => {
			listRequest += 1;
			detailRequest += 1;
			searchRequest += 1;
			mediaQuery.removeEventListener('change', syncViewport);
		};
	});

	$effect(() => {
		if (!loreReady || !fixedStoryId || selectedStoryId === fixedStoryId) return;
		selectedStoryId = fixedStoryId;
		void loadSection();
	});

	// app.openLore deep links (World's 'Open in Lore'). The store is read
	// only here: the lifecycle test runs this script with every import stubbed as a function.
	$effect(() => {
		const target = app.loreTarget;
		if (!target || !loreReady) return;
		app.loreTarget = null;
		untrack(() => void applyLoreTarget(target));
	});
</script>

<svelte:window onbeforeunload={protectDraft} />

{#snippet toolkitButtons()}
	{#if runnerDesk.toolsVisible}
		<Button icon={Sparkles} class="lore-tool-btn" aria-label="GM Toolkit" onclick={() => openGmToolkit()} disabled={!selectedStoryId || hasUnsavedChanges || saving}>GM Toolkit</Button>
		<Button variant="ghost" icon={Settings2} class="lore-tool-btn" aria-label="Advanced" aria-pressed={showDiagnostics} onclick={toggleAdvanced} disabled={hasUnsavedChanges || saving}>Advanced</Button>
	{/if}
{/snippet}

{#snippet createStoryForm()}
	<form class="create-story" onsubmit={(event) => { event.preventDefault(); void createDatabase(); }}>
		<Field label="Story title" hint="Creates an empty story without the setup wizard.">
			{#snippet children(field)}
				<input class="ui-input" id={field.id} aria-describedby={field.describedBy} bind:value={newDatabaseTitle} disabled={creatingDatabase} placeholder="Untitled story" autocomplete="off" use:focusOnMount onkeydown={(event) => { if (event.key === 'Escape') { event.preventDefault(); cancelCreateStory(); } }} />
			{/snippet}
		</Field>
		<div class="create-story-actions">
			<Button variant="ghost" onclick={cancelCreateStory} disabled={creatingDatabase}>Cancel</Button>
			<Button type="submit" variant="primary" loading={creatingDatabase} disabled={!newDatabaseTitle.trim() || creatingDatabase || hasUnsavedChanges}>Create story</Button>
		</div>
	</form>
{/snippet}

{#snippet clearSearchAction()}
	<Button size="sm" onclick={() => { query = ''; loadSection(); }}>Clear search</Button>
{/snippet}

{#snippet noStoriesAction()}
	<Button size="sm" icon={Plus} onclick={openCreateStory}>Create empty story…</Button>
{/snippet}

<div class="lore-workspace">
	{#if isStoryLocked}
		<h2 class="sr-only">{title}</h2>
	{:else}
		<div class="lore-header">
			<PageHeader {title} below={showCreateStory ? createStoryForm : undefined}>
				{#snippet actions()}
					<div class="lore-header-actions">
						<Menu label="Choose story">
							{#snippet trigger({ props })}
								<Button {...props} bind:element={storyPickerButton} iconEnd={ChevronDown} class="story-picker" title={selectedStory?.title ?? undefined} disabled={hasUnsavedChanges || saving}>
									<span class="sr-only">{'Story: '}</span>{selectedStory ? selectedStory.title ?? selectedStory.id : stories.length ? 'Choose story' : 'No stories yet'}
								</Button>
							{/snippet}
							{#each stories as item (item.id)}
								<MenuItem label={item.title ?? item.id} checked={item.id === selectedStoryId} onselect={() => chooseStory(item.id)} />
							{/each}
							{#if stories.length}<MenuSeparator />{/if}
							<MenuItem label="Create empty story…" icon={Plus} onselect={openCreateStory} />
						</Menu>
						{@render toolkitButtons()}
					</div>
				{/snippet}
			</PageHeader>
		</div>
	{/if}

	<div class="lore-toolbar">
		<label class="lore-category">
			<span class="sr-only">Category</span>
			<select class="ui-select" value={activeSection} onchange={selectCategory} disabled={hasUnsavedChanges || saving}>
				{#each sectionGroups as group (group.label)}
					{@const items = sectionsIn(group.ids)}
					{#if items.length}
						<optgroup label={group.label}>{#each items as item (item.id)}<option value={item.id}>{item.label}</option>{/each}</optgroup>
					{/if}
				{/each}
			</select>
		</label>
		{#if inEditor}
			{@const EditorIcon = sectionIcons[activeSection]}
			<h2 class="heritage-heading"><EditorIcon size={21} aria-hidden="true" />{activeSectionLabel}</h2>
		{:else}
		<fieldset class="lore-search" disabled={hasUnsavedChanges || saving}>
			<SearchInput bind:value={() => query, setQuery} label={`Search ${activeSectionLabel.toLowerCase()}`} placeholder={`Search ${activeSectionLabel.toLowerCase()}…`} onsubmit={() => loadSection()} />
		</fieldset>
		{/if}
		<div class="toolbar-actions">
			{#if !inEditor}
			<Menu label="New">
				{#snippet trigger({ props })}
					<Button {...props} icon={Plus} iconEnd={ChevronDown} disabled={!selectedStoryId || hasUnsavedChanges || saving}>New</Button>
				{/snippet}
				<MenuItem label="Character…" icon={UserPlus} onselect={() => openGmToolkit('create')} />
				<MenuItem label="Races & cultures…" icon={Dna} onselect={() => setActiveSection('heritage')} />
				<MenuItem label="Religion…" icon={Flame} onselect={() => setActiveSection('religion')} />
				<MenuItem label="Relationship…" icon={Waypoints} onselect={() => setActiveSection('relationships')} />
			</Menu>
			{/if}
			{#if isStoryLocked}{@render toolkitButtons()}{/if}
		</div>
	</div>

	{#if status || (hasUnsavedChanges && !inEditor)}
		<div class="lore-notices">
			{#if status}<Notice onDismiss={() => { status = ''; }}>{status}</Notice>{/if}
			{#if hasUnsavedChanges}<Notice tone="warning">Unsaved changes. Save or discard before opening another entry.</Notice>{/if}
		</div>
	{/if}

	<div class="lore-body">
		<nav class="lore-navigation" aria-label="People and places categories">
			{#each sectionGroups as group (group.label)}
				{@const items = sectionsIn(group.ids)}
				{#if items.length}
					{@const holdsActive = items.some((item) => item.id === activeSection)}
					{@const expanded = !group.collapsible || (storyRecordsOpen ?? holdsActive)}
					<div class="nav-group">
						{#if group.collapsible}
							<button type="button" class="nav-group-label nav-group-toggle" aria-expanded={expanded} onclick={() => { storyRecordsOpen = !expanded; }}><ChevronRight size={14} aria-hidden="true" />{group.label}</button>
						{:else}
							<h3 class="nav-group-label">{group.label}</h3>
						{/if}
						{#if expanded}
							{#each items as item (item.id)}
								<NavItem icon={sectionIcons[item.id] ?? BookOpen} label={item.label} active={activeSection === item.id} disabled={hasUnsavedChanges || saving} onclick={() => setActiveSection(item.id)} />
							{/each}
							{#if group.collapsible && isStoryLocked}
								<p class="nav-group-note">Chapters and arcs are managed in the <button type="button" class="ui-link" onclick={() => app.selectStoryTab('chapters')}>Chapters tab</button>.</p>
							{/if}
						{/if}
					</div>
				{/if}
			{/each}
		</nav>
		<section class="lore-content" aria-label={activeSectionLabel}>
			{#if inEditor}
				{#if !selectedStoryId}
					<EmptyState icon={BookOpen} title="Choose a story first" description="Each story keeps its own character details." />
				{:else if activeSection !== 'heritage'}
					{#key selectedStoryId + '/' + heritageFocus + '/' + activeSection}
						{@const Editor = activeSection === 'religion' ? ReligionWorkspace : activeSection === 'relationships' ? RelationshipsWorkspace : PersonalLoreWorkspace}
						<Editor storyId={selectedStoryId} focusId={heritageFocus} onDirty={(value: boolean) => { heritageDirty = value; }}
							onSelect={(id: string) => { editorPerson = id; }}
							onOpen={(id: string) => void openRecord('characters', id)} />
					{/key}
				{:else if heritageError}
					<Notice tone="danger">
						{heritageError}
						{#snippet actions()}<Button size="sm" onclick={() => void loadHeritage(selectedStoryId)}>Try again</Button>{/snippet}
					</Notice>
				{:else if !heritageView}
					<p class="lore-loading" role="status"><Loader2 size={16} class="animate-spin" aria-hidden="true" />Loading story library…</p>
				{:else if !heritageView.enabled}
					<Notice>Scene evidence is turned off on this server. Saved assignments are unchanged.</Notice>
				{:else}
					{#key selectedStoryId + '/' + heritageFocus}
						<HeritageWorkspace view={heritageView} focusId={heritageFocus} onDirty={value => { heritageDirty = value; }}
							onSelect={id => { editorPerson = id; }} onPersonal={id => setActiveSection('personal', id)}
							onSave={saveHeritage} onPreview={source => runEngineCommand<HeritagePreview>(selectedStoryId, 'lore.heritage.preview', source)}
							onRefresh={id => { heritageFocus = id; void loadHeritage(selectedStoryId); }} onOpen={id => void openRecord('characters', id)} />
					{/key}
				{/if}
			{:else}
			<div class="lore-panes" class:detail-open={showMobileDetail}>
				<div class="lore-list-pane">
					<div class="lore-list-header">
						<div class="list-heading">
							<h3 class="list-title">{activeSectionLabel}</h3>
							<Pill>{records.length}{nextCursor ? '+' : ''}</Pill>
							{#if loading}<Loader2 size={14} class="animate-spin list-spinner" aria-hidden="true" />{/if}
							<span class="list-heading-end">
								<IconButton size="sm" label="Refresh entries" icon={RefreshCw} onclick={() => loadSection()} disabled={loading || hasUnsavedChanges || saving} />
							</span>
						</div>
						{#if activeSection === 'npcCandidates'}
							<div class="list-actions">
								<Button size="sm" icon={Search} onclick={findCharacterCandidates} disabled={!selectedStoryId || findingCandidates || Boolean(draftingCandidateId) || reviewingProposal || hasUnsavedChanges || saving}>{findingCandidates ? 'Reading chapters…' : 'Find from chapters'}</Button>
							</div>
						{/if}
						{#if isStoryLocked && (activeSection === 'chapters' || activeSection === 'arcs')}
							<p class="list-note">Chapters and arcs are managed in the <button type="button" class="ui-link" onclick={() => app.selectStoryTab('chapters')}>Chapters tab</button>.</p>
						{/if}
						{#if showDiagnostics}
							<div class="list-actions">
								<Button variant="ghost" size="sm" icon={Rows3} aria-pressed={showTable} onclick={() => { showTable = !showTable; }}>{showTable ? 'Cards' : 'Table'}</Button>
								<Button variant="ghost" size="sm" icon={Search} onclick={searchStory} disabled={!query.trim() || hasUnsavedChanges || saving}>Hybrid search</Button>
								<Button variant="ghost" size="sm" icon={History} title="Queue reindex" onclick={() => reindexStory(false)}>Reindex</Button>
								<Button variant="ghost" size="sm" icon={Play} title="Run reindex now" onclick={() => reindexStory(true)}>Run now</Button>
							</div>
						{/if}
					</div>
					<div class="lore-entry-list" aria-busy={loading}>
						{#if searchResults.length > 0}
							<div class="search-results">
								<p class="ui-label search-results-label">Search results</p>
								{#each searchResults as result}
									<button type="button" class="lore-entry" disabled={hasUnsavedChanges || saving} onclick={() => openSearchResult(result)}>
										<span class="entry-kind">{humanize(result.recordType ?? 'record')}</span>
										<span class="entry-title">{result.title ?? result.recordId}</span>
										{#if result.source}<span class="entry-excerpt">{result.source}</span>{/if}
									</button>
								{/each}
							</div>
						{/if}
						{#if records.length === 0 && (loading || !loreReady)}
							<p class="lore-loading" role="status"><Loader2 size={16} class="animate-spin" aria-hidden="true" />Loading {activeSectionLabel.toLowerCase()}…</p>
						{:else if !selectedStoryId && !isStoryLocked && activeSection !== 'llmSettings'}
							<EmptyState icon={BookOpen} title="No stories yet" description="Lore holds the records of a story. Start one from the Library, or create an empty story here." actions={noStoriesAction} />
						{:else if records.length === 0}
							<EmptyState icon={BookOpen} title={query ? 'No matching entries' : 'Nothing here yet'} description={query ? 'Try another name or clear your search.' : `This story’s ${activeSectionLabel.toLowerCase()} will appear here.`} actions={query ? clearSearchAction : undefined} />
						{:else if showTable && showDiagnostics}
							<div class="lore-table">
								<div class="table-head" style={`grid-template-columns: repeat(${Math.max(visibleColumns.length, 1)}, minmax(120px, 1fr));`}>{#each visibleColumns as column}<span>{column}</span>{/each}</div>
								{#each records as row}<button type="button" class="table-row" disabled={hasUnsavedChanges || saving} style={`grid-template-columns: repeat(${Math.max(visibleColumns.length, 1)}, minmax(120px, 1fr));`} onclick={() => selectRecord(row)}>{#each visibleColumns as column}<span title={preview(cellValue(row, column))}>{preview(cellValue(row, column))}</span>{/each}</button>{/each}
							</div>
						{:else}
							{#each records as row}
								{@const isSelected = selectedRecord === row || Boolean(row.id && selectedRecord?.id === row.id)}
								{@const inactive = isRecordSection && !isReviewSection() && row.status === 'inactive'}
								{@const rank = activeSection === 'characters' ? stringValue(asRecord(row.state)?.rank).trim() : ''}
								<button type="button" class="lore-entry" class:portrait-entry={activeSection === 'characters'} class:selected={isSelected} class:entry-inactive={inactive} aria-pressed={isSelected} disabled={hasUnsavedChanges || saving} onclick={() => selectRecord(row)}>
									{#if activeSection === 'characters'}
										<span class="entry-face"><Avatar size={40} name={recordTitle(row)} src={usablePortrait(stringValue(asRecord(row.state)?.portrait))} /></span>
									{/if}
									<span class="entry-title"><span class="entry-name">{recordTitle(row)}</span>{#if asRecord(row.state)?.current === true}<Pill tone="accent">Current</Pill>{/if}{#if inactive}<Pill>Inactive</Pill>{/if}</span>
									{#if rank && rank.length <= 90}<span class="entry-meta">{rank}</span>{/if}
									{#if recordSubtitle(row)}<span class="entry-excerpt">{recordSubtitle(row)}</span>{/if}
									{#if isReviewSection() && row.status}<span class="entry-kind">{humanize(row.status)}</span>{/if}
									{#if activeSection === 'factions' && typeof row.holdingsSummary === 'string'}<span class="entry-meta">{row.holdingsSummary}</span>{/if}
								</button>
							{/each}
						{/if}
						{#if nextCursor}<div class="load-more"><Button size="sm" onclick={() => loadSection(nextCursor)} disabled={loading || saving}>{loading ? 'Loading…' : 'Load more entries'}</Button></div>{/if}
					</div>
				</div>
				<aside class="lore-detail" aria-label="Entry details" aria-busy={isDetailLoading}>
					<div class="detail-toolbar">
						<Button variant="ghost" size="sm" icon={ArrowLeft} class="back-to-entries" disabled={hasUnsavedChanges || saving} onclick={() => { showMobileDetail = false; }}>Entries</Button>
						{#if recordHistory.length > 0}<Button variant="ghost" size="sm" icon={ArrowLeft} onclick={goBackToRecord} disabled={hasUnsavedChanges || saving || isDetailLoading} title={`Back to ${recordHistory.at(-1)?.title}`} aria-label={`Back to ${recordHistory.at(-1)?.title}`}>Back</Button>{/if}
						{#if focusedRecord}<Button variant="ghost" size="sm" onclick={browseAllRecords} disabled={hasUnsavedChanges || saving || isDetailLoading}>All entries</Button>{/if}
						<p class="detail-breadcrumb"><span>{activeSectionLabel}</span><ChevronRight size={12} aria-hidden="true" /><span class="crumb-current">{selectedRecord ? recordTitle(selectedRecord) : 'No entry selected'}</span></p>
						<div class="detail-actions">
							{#if activeSection === 'llmSettings'}
								{#if hasUnsavedChanges}<Button variant="ghost" size="sm" onclick={resetEditor} disabled={saving}>Discard</Button>{/if}
								<Button variant="primary" size="sm" icon={ServerCog} onclick={saveLlmSettings} disabled={saving || isDetailLoading}>{saving ? 'Saving…' : 'Save settings'}</Button>
							{:else if isRecordSection && selectedRecord && !isReadOnlySection}
								{#if editMode}
									<Button variant="ghost" size="sm" onclick={() => { resetEditor(); editMode = false; }} disabled={saving}>Discard</Button>
									<Button variant="primary" size="sm" icon={Save} onclick={saveRecord} disabled={saving || isDetailLoading || !hasUnsavedChanges || markdownPending || !editorRecord}>{saving ? 'Saving…' : 'Save changes'}</Button>
								{:else}
									<Button size="sm" icon={Pencil} onclick={() => { editMode = true; }} disabled={isDetailLoading || !editorRecord || hasUnsavedChanges}>Edit entry</Button>
								{/if}
							{/if}
						</div>
					</div>
					<div class="detail-content">
						{#if isDetailLoading}
							<p class="lore-loading" role="status"><Loader2 size={16} class="animate-spin" aria-hidden="true" />Loading entry…</p>
						{:else if !selectedRecord}
							<EmptyState icon={BookOpen} title="No entry selected" description="Choose an entry to see its details." />
						{:else}
							{@const isPerson = activeSection === 'characters'}
							<header class="detail-title" class:character-heading={isPerson}>
								{#if isPerson}
									<span class="detail-face"><Avatar name={recordTitle(selectedRecord)} src={usablePortrait(stringValue(asRecord(editorRecord?.state)?.portrait))} size={96} shape="portrait" /></span>
								{/if}
								{#if recordEyebrow(selectedRecord)}<p class="detail-eyebrow">{recordEyebrow(selectedRecord)}</p>{/if}
								<h2>{recordTitle(selectedRecord)}</h2>
								{#if isStoryLocked && !editMode && ['characters', 'locations', 'items', 'concepts', 'memoryNodes'].includes(activeSection)
										&& ['public', 'player_known'].includes(stringValue(selectedRecord.visibility))}
									<button type="button" class="memory-link" onclick={() => selectedRecord && app.openRelatedMemory(recordTitle(selectedRecord))}>
										<Network size={15} aria-hidden="true" /> Related memories <ArrowUpRight size={13} aria-hidden="true" />
									</button>
								{/if}
								{#if notableStatus(selectedRecord.status) || notableVisibility(selectedRecord.visibility)}
									<div class="detail-pills">
										{#if notableStatus(selectedRecord.status)}<Pill tone={selectedRecord.status === 'inactive' ? 'warning' : statusTone(selectedRecord.status)}>{humanize(selectedRecord.status)}</Pill>{/if}
										{#if notableVisibility(selectedRecord.visibility)}<Pill>{visibilityLabel(selectedRecord.visibility)}</Pill>{/if}
									</div>
								{/if}
							</header>
							{#if isPerson && selectedRecord.id && heritageView?.enabled !== false}
								<button type="button" class="heritage-link" disabled={hasUnsavedChanges || saving}
									onclick={() => setActiveSection('heritage', String(selectedRecord?.id))}>
									<Dna size={19} aria-hidden="true" />
									<span><strong>Races &amp; cultures</strong>
										{#if heritageView}<span>{assignmentSummary(heritageView, String(selectedRecord.id))}</span>
										{:else if heritageError}<span>Open to retry</span>{/if}
									</span>
									<ChevronRight size={16} aria-hidden="true" />
								</button>
								<nav class="person-lore" aria-label="More character details">
									{#each ['religion', 'relationships', 'personal'] as section}
										<Button size="sm" variant="ghost" icon={sectionIcons[section]} disabled={hasUnsavedChanges || saving}
											onclick={() => setActiveSection(section, String(selectedRecord?.id))}>
											{sections.find(row => row.id === section)?.label}
										</Button>
									{/each}
								</nav>
							{/if}
							{#if isReviewablePatch}
								<section class="lore-card" aria-label="Review Proposal">
									<div class="lore-card-text">
										<h3>{isCharacterCreationProposal ? sourceCharacterBefore ? 'Review this character update' : 'Ready to create this character?' : 'Review proposal'}</h3>
										<p>{isSourceCharacterCandidate ? 'Add and save character details yourself, or build details from story evidence. Review the result before saving canon.' : isCharacterCreationProposal ? 'Review the biography and traits below. Create character saves this draft to your story’s characters.' : 'Review the proposed changes before applying them to this story.'}</p>
									</div>
									<CharacterContinuityReview metadata={asRecord(selectedRecord.metadata)} bind:notes={identityReviewNotes} />
									<div class="lore-card-actions">
										{#if isSourceCharacterCandidate && !editMode}<Button icon={Pencil} onclick={() => { editMode = true; }} disabled={Boolean(draftingCandidateId) || reviewingProposal || saving}>Edit details</Button>{/if}
										{#if isSourceCharacterCandidate}<Button icon={Sparkles} onclick={draftCandidateFromSources} disabled={Boolean(draftingCandidateId) || reviewingProposal || hasUnsavedChanges || saving || isDetailLoading}>{draftingCandidateId ? 'Reading sources…' : 'Build from story'}</Button>{/if}
										<Button variant="primary" icon={Check} onclick={() => reviewPatchProposal('approved')} disabled={(isSourceCharacterCandidate && !candidateReady) || Boolean(draftingCandidateId) || reviewingProposal || hasUnsavedChanges || saving || isDetailLoading}>{reviewingProposal ? 'Applying…' : sourceCharacterBefore ? 'Update character' : isCharacterCreationProposal ? 'Create character' : 'Approve'}</Button>
										<Button variant="ghost" icon={X} onclick={() => reviewPatchProposal('rejected')} disabled={Boolean(draftingCandidateId) || reviewingProposal || hasUnsavedChanges || saving || isDetailLoading}>{isCharacterCreationProposal ? 'Discard draft' : 'Reject'}</Button>
									</div>
								</section>
							{/if}
							{#if isSourceCharacterCandidate && editMode && characterCreationPreview}
								<section class="lore-editor" aria-label="Character candidate details">
									<label class="ui-label lore-field"><span>Biography *</span><textarea class="ui-textarea" rows="5" value={stringValue(asRecord(characterCreationPreview.state)?.bio)} oninput={(event) => updateCandidateDetail('bio', textValue(event))}></textarea></label>
									<label class="ui-label lore-field"><span>Role</span><input class="ui-input" value={stringValue(asRecord(characterCreationPreview.state)?.rank)} oninput={(event) => updateCandidateDetail('rank', textValue(event))} /></label>
									<label class="ui-label lore-field"><span>Appearance</span><textarea class="ui-textarea" rows="3" value={stringValue(asRecord(characterCreationPreview.state)?.appearance)} oninput={(event) => updateCandidateDetail('appearance', textValue(event))}></textarea></label>
									<label class="ui-label lore-field"><span>Description</span><textarea class="ui-textarea" rows="3" value={stringValue(characterCreationPreview.description)} oninput={(event) => updateCandidateDetail('description', textValue(event))}></textarea></label>
									<p class="ui-hint">Save changes, then choose Create character. These details are authored by you; Build from story is optional.</p>
								</section>
							{/if}
							{#if characterSourceFacts.length > 0}
								<Disclosure summary="Source quotations" meta={`${characterSourceFacts.length} extracted details`}>
									<div class="source-facts">
										{#each characterSourceFacts as fact}
											<div class="source-fact">
												<p class="ui-label">{humanize(fact.field)}</p>
												<p>{stringValue(fact.value)}</p>
												<blockquote>{stringValue(fact.quote)}</blockquote>
												<div><Button variant="ghost" size="sm" icon={ArrowUpRight} onclick={() => openRecord(stringArrayValue(editorRecord?.sourceEventIds ?? editorRecord?.source_event_ids).includes(stringValue(fact.sourceId)) ? 'events' : 'transcript', stringValue(fact.sourceId))}>Open source</Button></div>
											</div>
										{/each}
									</div>
								</Disclosure>
							{/if}
							{#if sourceCharacterBefore}
								<Disclosure summary="Current character" meta="Compare before applying"><LoreEntryPreview record={sourceCharacterBefore} /></Disclosure>
							{/if}
							{#if editorRecord && !editMode && !['llmSettings', 'apiCallLogs', 'factions'].includes(activeSection)}<LoreEntryPreview record={characterCreationPreview ?? editorRecord} />{/if}
							{#if activeSection === 'factions' && selectedStoryId && selectedRecord?.id && !editMode}
								{#key `${selectedStoryId}:${selectedRecord.id}`}
									<FactionProfileEditor gameId={selectedStoryId} factionId={String(selectedRecord.id)} onDirtyChange={value => factionProfileDirty = value} onBusyChange={value => factionProfileBusy = value} onSaved={() => selectRecord(selectedRecord!, false)} />
								{/key}
							{/if}
							{#if editorRecord?.type === 'location' && !editMode && selectedStoryId}
								{#key `${selectedStoryId}:${editorRecord.id}`}
									<LocationWorkspace locationId={String(editorRecord.id)} gameId={selectedStoryId} runCommand={(command, args) => runEngineCommand(selectedStoryId, command, args)} navigate={(id) => { void openRecord('locations', id); }} openSource={(type, id) => { void openRecord(type, id); }} onDirty={(dirty) => { locationWorkspaceDirty = dirty; }} />
								{/key}
							{/if}
							{#if editMode && editorRecord && ['character', 'location', 'item', 'concept', 'faction'].includes(stringValue(editorRecord.type))}
								<div class="lore-editor">
									<label class="ui-label lore-field"><span>Name</span><input class="ui-input" value={stringValue(editorRecord.name)} oninput={(event) => updateEditor((record) => { record.name = textValue(event); })} /></label>
									{#if editorRecord.type !== 'character'}<label class="ui-label lore-field"><span>Description</span><textarea class="ui-textarea" rows="6" value={stringValue(editorRecord.description)} oninput={(event) => updateEditor((record) => { record.description = nullableTextValue(textValue(event)); })}></textarea></label>{/if}
								</div>
							{/if}
							<div class="lore-editor">
								{#if activeSection === 'apiCallLogs' && apiDebugSnapshot}
									<div class="lore-block">
										<div class="block-head">
											<h3 class="block-title">Prompt audit</h3>
											<span class="block-meta">{humanize(apiDebugSnapshot.kind)}</span>
										</div>

										{#if apiDebugSnapshot.contextCounts}
											<dl class="lore-facts">
												{#each Object.entries(asRecord(apiDebugSnapshot.contextCounts) ?? {}) as [key, value]}
													<div><dt>{key}</dt><dd class="tabular">{stringValue(value)}</dd></div>
												{/each}
											</dl>
										{/if}

										{#if asRecord(apiDebugSnapshot.engineCache)}
											{@const engineCache = asRecord(apiDebugSnapshot.engineCache)}
											{@const cacheSegments = asRecordArray(engineCache?.segments)}
											<div class="audit-group">
												<p class="audit-label"><span class="ui-label">Engine cache</span><span class="block-meta">{stringValue(engineCache?.hitCount)} hits · {stringValue(engineCache?.missCount)} misses · {stringValue(engineCache?.tokenEstimate)} tokens</span></p>
												{#if cacheSegments.length > 0}
													<div class="audit-list">
														{#each cacheSegments as segment}
															<div class="audit-item">
																<div class="audit-row"><span class="audit-name">{humanize(segment.kind)}</span><span class="block-meta tabular">{stringValue(segment.tokenEstimate)} tokens</span></div>
																<div class="audit-facts">
																	<span class={cacheStatusClass(segment.hit)}>Hit {stringValue(segment.hit)}</span>
																	<span class={cacheStatusClass(!segment.invalidated)}>Invalidated {stringValue(segment.invalidated)}</span>
																	<span>Hits {stringValue(segment.hitCount)}</span>
																	<span>Misses {stringValue(segment.missCount)}</span>
																	<span>Deps {stringValue(segment.dependencyCount)}</span>
																	<span>Hash {stringValue(segment.contentHash).slice(0, 8) || 'none'}</span>
																</div>
																<div class="audit-key" title={stringValue(segment.cacheKey)}>{stringValue(segment.cacheKey)}</div>
															</div>
														{/each}
													</div>
												{/if}
											</div>
										{/if}

										{#if apiDebugSnapshot.playerText}<CodeBlock value={stringValue(apiDebugSnapshot.playerText)} label="Player action" collapsed={false} maxHeight="10rem" />{/if}
										{#if apiDebugSnapshot.system}<CodeBlock value={stringValue(apiDebugSnapshot.system)} label="System prompt preview" collapsed={false} maxHeight="18rem" />{/if}
										{#if apiDebugSnapshot.prompt}<CodeBlock value={stringValue(apiDebugSnapshot.prompt)} label="Dynamic context preview" collapsed={false} />{/if}

										{#if asRecordArray(apiDebugSnapshot.messages).length > 0}
											<div class="audit-group">
												<p class="ui-label">Prior messages preview</p>
												<div class="audit-list audit-scroll">
													{#each asRecordArray(apiDebugSnapshot.messages) as message}
														<div class="audit-item">
															<span class="audit-name">{humanize(message.role)}</span>
															<pre class="audit-text">{stringValue(message.content)}</pre>
														</div>
													{/each}
												</div>
											</div>
										{/if}

										{#if asRecord(apiDebugSnapshot.retrievedMemory)}
											{@const retrievedMemory = asRecord(apiDebugSnapshot.retrievedMemory)}
											<div class="audit-group">
												<p class="ui-label">Retrieved memory</p>
												{#if asRecordArray(retrievedMemory?.nodes).length > 0}
													<div class="audit-list audit-scroll">
														{#each asRecordArray(retrievedMemory?.nodes) as node}
															<div class="audit-item">
																<div class="audit-row"><span class="audit-name">{stringValue(node.title)}</span><span class="block-meta">{stringValue(node.type)} {stringValue(node.score)}</span></div>
																<div class="audit-key">{stringValue(node.id)}</div>
															</div>
														{/each}
													</div>
												{/if}
												{#if asRecordArray(retrievedMemory?.retrievalTrace).length > 0}
													<p class="ui-label">Retrieval trace</p>
													<div class="audit-list audit-scroll">
														{#each asRecordArray(retrievedMemory?.retrievalTrace) as trace}
															{@const entityIds = stringArrayValue(trace.entityIds)}
															{@const factionIds = stringArrayValue(trace.factionIds)}
															{@const threadIds = stringArrayValue(trace.threadIds)}
															{@const signals = stringArrayValue(trace.signals)}
															{@const included = Boolean(trace.included)}
															{@const sourceRefs = [
																...stringArrayValue(trace.sourceEventIds).map((id) => `event:${id}`),
																...stringArrayValue(trace.sourceEntryIds).map((id) => `entry:${id}`),
																...stringArrayValue(trace.sourcePatchIds).map((id) => `patch:${id}`),
															]}
															<div class="audit-item">
																<div class="audit-row">
																	<div class="audit-name-stack">
																		<span class="audit-name">#{stringValue(trace.rank)} {stringValue(trace.title)}</span>
																		<span class="audit-key">{stringValue(trace.id)}</span>
																	</div>
																	<div class="audit-score">
																		<span class={included ? 'text-success' : 'text-warning'}>{included ? 'Included' : 'Dropped'} · {stringValue(trace.reason)}</span>
																		<span class="block-meta">Score {stringValue(trace.score)} · {stringValue(trace.tokenEstimate)} tokens</span>
																	</div>
																</div>
																<div class="audit-pills">
																	<Pill>{stringValue(trace.type)}</Pill>
																	<Pill>Age {stringValue(trace.ageDays)}d</Pill>
																	<Pill>Importance {stringValue(trace.importance)}</Pill>
																	{#each entityIds as id}<Pill tone="info">entity:{id}</Pill>{/each}
																	{#each factionIds as id}<Pill>faction:{id}</Pill>{/each}
																	{#each threadIds as id}<Pill tone="accent">thread:{id}</Pill>{/each}
																</div>
																{#if signals.length > 0}
																	<div class="audit-pills">{#each signals as signal}<Pill>{signal}</Pill>{/each}</div>
																{/if}
																{#if sourceRefs.length > 0}<div class="audit-key">{sourceRefs.join(' ')}</div>{/if}
															</div>
														{/each}
													</div>
												{/if}
												<CodeBlock value={stringValue(retrievedMemory?.packet)} label="Memory packet" collapsed={false} maxHeight="18rem" />
											</div>
										{/if}

										{#if asRecord(apiDebugSnapshot.wikiContext)}
											{@const wikiContext = asRecord(apiDebugSnapshot.wikiContext)}
											<div class="audit-group">
												<p class="audit-label"><span class="ui-label">Wiki context</span><span class="block-meta">{stringValue(wikiContext?.pageCount)} pages · {stringValue(wikiContext?.seedCount)} seeds</span></p>
												{#if Array.isArray(wikiContext?.citations) && wikiContext.citations.length > 0}
													<div class="audit-pills">{#each wikiContext.citations as citation}<Pill>{citation}</Pill>{/each}</div>
												{/if}
												<CodeBlock value={stringValue(wikiContext?.markdown)} label="Wiki markdown" collapsed={false} maxHeight="18rem" />
											</div>
										{/if}

										{#if apiDebugSnapshot.output}<CodeBlock value={stringValue(apiDebugSnapshot.output)} label="Model output" collapsed={false} maxHeight="18rem" />{/if}
									</div>
								{/if}

								{#if activeSection === 'llmSettings'}
									<div class="lore-block">
										<h3 class="block-title">LLM Service Settings</h3>
										{#if llmSettings.length === 0}
											<EmptyState compact title="No LLM settings" />
										{:else}
											{#each llmSettings as setting, index (setting.serviceId ?? index)}
												<div class="lore-subcard">
													<div class="lore-grid">
														<label class="ui-label lore-field">
															<span>serviceId</span>
															<input class="ui-input font-mono" value={stringValue(setting.serviceId)} readonly />
														</label>
														<Switch label="Enabled" checked={setting.enabled !== false} onchange={(value) => updateLlmSetting(index, 'enabled', value)} />
													</div>
													<div class="lore-grid">
														<label class="ui-label lore-field">
															<span>providerType</span>
															<input class="ui-input" value={stringValue(setting.providerType)} oninput={(event) => updateLlmSetting(index, 'providerType', textValue(event).trim())} />
														</label>
														<label class="ui-label lore-field">
															<span>model</span>
															<input class="ui-input" value={stringValue(setting.model)} oninput={(event) => updateLlmSetting(index, 'model', nullableTextValue(textValue(event)))} />
														</label>
														<label class="ui-label lore-field">
															<span>baseUrl</span>
															<input class="ui-input" value={stringValue(setting.baseUrl)} oninput={(event) => updateLlmSetting(index, 'baseUrl', nullableTextValue(textValue(event)))} />
														</label>
														<label class="ui-label lore-field">
															<span>apiKeyRef</span>
															<input class="ui-input" value={stringValue(setting.apiKeyRef)} oninput={(event) => updateLlmSetting(index, 'apiKeyRef', nullableTextValue(textValue(event)))} />
														</label>
													</div>
													<div class="lore-grid lore-grid--narrow">
														<label class="ui-label lore-field">
															<span>temperature</span>
															<input class="ui-input" type="number" min="0" max="2" step="0.1" value={Number(setting.temperature ?? 1)} oninput={(event) => updateLlmSetting(index, 'temperature', numberInputValue(event, Number(setting.temperature ?? 1), 0, 2))} />
														</label>
														<label class="ui-label lore-field">
															<span>maxTokens</span>
															<input class="ui-input" type="number" min="128" max="65536" step="256" value={Number(setting.maxTokens ?? 4096)} oninput={(event) => updateLlmSetting(index, 'maxTokens', numberInputValue(event, Number(setting.maxTokens ?? 4096), 128, 65536, true))} />
														</label>
														<label class="ui-label lore-field">
															<span>topP</span>
															<input class="ui-input" type="number" min="0" max="1" step="0.05" value={stringValue(setting.topP)} oninput={(event) => updateLlmSetting(index, 'topP', nullableNumberInputValue(event, 0, 1))} />
														</label>
														<label class="ui-label lore-field">
															<span>contextBudget</span>
															<input class="ui-input" type="number" min="1" step="1024" value={stringValue(setting.contextBudget)} oninput={(event) => updateLlmSetting(index, 'contextBudget', nullableNumberInputValue(event, 1, 1_000_000, true))} />
														</label>
														<label class="ui-label lore-field" title="Use this only when the model registry does not describe the provider's real context window.">
															<span>contextWindowTokens</span>
															<input class="ui-input" type="number" min="1024" step="1024" value={stringValue(setting.contextWindowTokens)} oninput={(event) => updateLlmSetting(index, 'contextWindowTokens', nullableNumberInputValue(event, 1024, 10_000_000, true))} />
														</label>
													</div>
													<label class="ui-label lore-field">
														<span>reasoningEffort</span>
														<input class="ui-input" value={stringValue(setting.reasoningEffort)} oninput={(event) => updateLlmSetting(index, 'reasoningEffort', nullableTextValue(textValue(event)))} />
													</label>
													<label class="ui-label lore-field">
														<span>systemPromptOverride</span>
														<textarea class="ui-code" rows="6" value={stringValue(setting.systemPromptOverride)} oninput={(event) => updateLlmSetting(index, 'systemPromptOverride', nullableTextValue(textValue(event)))}></textarea>
													</label>
												</div>
											{/each}
										{/if}
									</div>
								{/if}

								{#if activeSection === 'npcCandidates'}
									<div class="lore-block">
										<h3 class="block-title">Important NPC Candidates</h3>
										{#if selectedRecord}
											<dl class="lore-facts">
												<div><dt>Candidate</dt><dd>{npcCandidateName(selectedRecord)}</dd></div>
												<div><dt>Confidence</dt><dd class="tabular">{stringValue(selectedRecord.confidence)}</dd></div>
												<div><dt>Source</dt><dd>{npcCandidateSource(selectedRecord)}</dd></div>
											</dl>
											<p class="block-text">{formatProposalDescription(selectedRecord)}</p>
										{:else}
											<EmptyState compact title="No pending NPC candidates" />
										{/if}
									</div>
								{/if}

{#if editMode && editorRecord?.type === 'character'}
								<div class="lore-block">
									<div class="block-head">
										<h3 class="block-title">Character State</h3>
										<Button variant="ghost" size="sm" icon={Sparkles} onclick={draftCharacterUpdate} disabled={draftingCharacter || hasUnsavedChanges || saving} title="Draft an update from recent story context">AI refinement</Button>
									</div>

									<div class="lore-block">
										<div class="lore-card-actions">
											{#if markdownBaseline === null}
												<Button onclick={openCharacterMarkdown} disabled={saving || !characterMarkdownExport.ok}>Edit personality &amp; voice in Markdown</Button>
											{:else}
												<Button onclick={closeCharacterMarkdown} disabled={saving}>{markdownPending ? 'Discard Markdown draft' : 'Back to Classic fields'}</Button>
											{/if}
										</div>
										{#if !characterMarkdownExport.ok}
											<p class="ui-error" role="alert">{characterMarkdownExport.error}</p>
										{:else if markdownBaseline !== null}
											<label class="ui-label lore-field">
												<span>Personality &amp; speech style Markdown draft</span>
												<textarea class="ui-textarea" rows="10" bind:this={markdownInput} bind:value={markdownDraft} oninput={() => { markdownError = ''; }} placeholder={CHARACTER_MARKDOWN_TEMPLATE} aria-describedby={markdownHintId} aria-invalid={Boolean(markdownError)} disabled={saving}></textarea>
											</label>
											<p class="ui-hint" id={markdownHintId}>Type or paste under <code>## Personality</code> (temperament, reactions, boundaries) and <code>## Speech Style</code> (cadence, word choice, sample lines). Use <code>###</code> for nested headings. Only authored text is included, not legacy fallbacks. Omit a section to leave it unchanged; use Classic fields to clear it. Apply to the entry draft, then Save changes.</p>
											{#if markdownError}<p class="ui-error" role="alert">{markdownError}</p>{/if}
											<div class="lore-card-actions">
												<Button onclick={() => { markdownDraft = CHARACTER_MARKDOWN_TEMPLATE; markdownError = ''; }} disabled={saving || Boolean(markdownDraft.trim())}>Insert template</Button>
												<Button onclick={copyCharacterMarkdown} disabled={!markdownDraft.trim()}>Copy Markdown</Button>
												<Button variant="primary" onclick={applyCharacterMarkdown} disabled={saving || !markdownPending}>Apply to draft</Button>
											</div>
										{/if}
									</div>

									<div class="lore-grid">
										<label class="ui-label lore-field">
											<span>Bio</span>
											<textarea class="ui-textarea" rows="4" value={stringValue(characterState.bio)} oninput={(event) => updateCharacterState('bio', nullableTextValue(textValue(event)))}></textarea>
										</label>
										<label class="ui-label lore-field">
											<span>Appearance (stable features)</span>
											<textarea class="ui-textarea" rows="4" value={stringValue(characterState.appearance)} oninput={(event) => updateCharacterState('appearance', nullableTextValue(textValue(event)))}></textarea>
										</label>
										{#if markdownBaseline === null}
											<label class="ui-label lore-field">
												<span>Personality</span>
												<textarea class="ui-textarea" rows="4" value={stringValue(characterState.personality)} oninput={(event) => updateCharacterState('personality', nullableTextValue(textValue(event)))}></textarea>
											</label>
										{/if}
										<label class="ui-label lore-field">
											<span>Current presentation (clothing / injuries)</span>
											<textarea class="ui-textarea" rows="4" value={stringValue(characterState.presentation)} oninput={(event) => updateCharacterState('presentation', nullableTextValue(textValue(event)))}></textarea>
										</label>
										{#if markdownBaseline === null}
											<label class="ui-label lore-field">
												<span>Voice / speech style</span>
												<textarea class="ui-textarea" rows="4" value={stringValue(characterState.speechStyle)} oninput={(event) => updateCharacterState('speechStyle', nullableTextValue(textValue(event)))}></textarea>
											</label>
										{/if}
										<label class="ui-label lore-field">
											<span>Known Facts</span>
											<textarea class="ui-textarea" rows="4" value={linesValue(characterState.knownFacts)} oninput={(event) => updateCharacterState('knownFacts', lineArray(textValue(event)))}></textarea>
										</label>
										<label class="ui-label lore-field">
											<span>Story developments (one per line)</span>
											<textarea class="ui-textarea" rows="4" value={linesValue(characterState.developments)} oninput={(event) => updateCharacterState('developments', lineArray(textValue(event)))}></textarea>
										</label>
									</div>

									<div class="lore-grid lore-grid--narrow">
										<label class="ui-label lore-field">
											<span>Rank</span>
											<input class="ui-input" value={stringValue(characterState.rank)} oninput={(event) => updateCharacterState('rank', nullableTextValue(textValue(event)))} />
										</label>
										<label class="ui-label lore-field">
											<span>Disposition</span>
											<input class="ui-input" value={stringValue(characterState.currentDisposition)} oninput={(event) => updateCharacterState('currentDisposition', nullableTextValue(textValue(event)))} />
										</label>
										<label class="ui-label lore-field">
											<span>Affinity</span>
											<input class="ui-input" type="number" min="-100" max="100" step="1" value={Number(characterRelationship.level ?? 0)} oninput={(event) => updateCharacterRelationship('level', numberInputValue(event, Number(characterRelationship.level ?? 0), -100, 100, true))} />
										</label>
									</div>

									<div class="lore-grid">
										<label class="ui-label lore-field">
											<span>Goals</span>
											<textarea class="ui-textarea" rows="4" value={linesValue(characterState.motivations)} oninput={(event) => updateCharacterState('motivations', lineArray(textValue(event)))}></textarea>
										</label>
										<label class="ui-label lore-field">
											<span>Faction Tags</span>
											<textarea class="ui-textarea" rows="4" value={linesValue(characterState.factionTags)} oninput={(event) => updateCharacterState('factionTags', lineArray(textValue(event)))}></textarea>
										</label>
									</div>

									<div class="lore-subblock">
										<p class="block-subtitle">Intent and initiative</p>
										<p class="ui-hint">Private NPC context. Keep plans separate from completed moves; leave unknown details blank.</p>
										<div class="lore-grid">
											{#each NPC_AGENCY_FIELDS as field}
												<label class="ui-label lore-field">
													<span>{field.label}</span>
													<textarea class="ui-textarea" rows="3" maxlength="600" value={stringValue(characterState[field.key])} oninput={(event) => updateCharacterState(field.key, nullableTextValue(textValue(event)))}></textarea>
												</label>
											{/each}
										</div>
									</div>

									<label class="ui-label lore-field">
										<span>AI Refinement</span>
										<textarea class="ui-textarea" rows="2" bind:value={characterDraftInstructions}></textarea>
									</label>
								</div>
							{/if}

							{#if editMode && editorRecord?.type === 'concept'}
								<div class="lore-block">
									<h3 class="block-title">Concept state</h3>
									<div class="lore-grid">
										<Switch label="Revealed to player" checked={conceptState.revealed === true} onchange={(value) => updateConceptState('revealed', value)} />
										<label class="ui-label lore-field">
											<span>Comprehension</span>
											<select class="ui-select" value={stringValue(conceptState.comprehensionLevel || 'unknown')} onchange={(event) => updateConceptState('comprehensionLevel', textValue(event))}>
												<option value="unknown">Unknown</option>
												<option value="basic">Basic</option>
												<option value="intermediate">Intermediate</option>
												<option value="advanced">Advanced</option>
											</select>
										</label>
									</div>
									<label class="ui-label lore-field">
										<span>Related entry IDs, one per line</span>
										<textarea class="ui-textarea" rows="3" value={linesValue(conceptState.relatedEntries)} oninput={(event) => updateConceptState('relatedEntries', lineArray(textValue(event)))}></textarea>
									</label>
									{#if conceptRelatedIds.length > 0}
										<div class="related-links">
											{#each conceptRelatedIds as entryId}
												<button type="button" class="chip" onclick={() => openEntityReference(entryId)} title="Open linked lore entry"><ArrowUpRight size={14} aria-hidden="true" />{entryId}</button>
											{/each}
										</div>
									{/if}
								</div>
							{/if}

							{#if runnerDesk.toolsVisible}
								<Disclosure summary={isReviewSection() ? 'Proposed changes & record' : 'Raw record'} meta="JSON" open={isReviewSection()}>
									{#if editMode}<p class="ui-hint raw-hint">Advanced editing. Changes here are saved with this entry.</p>{/if}
									<textarea
										aria-label="Raw record JSON"
										bind:value={editorText}
										spellcheck="false"
										readonly={isReadOnlySection || markdownBaseline !== null || (!editMode && activeSection !== 'llmSettings')}
										class="ui-code raw-json"
									></textarea>
								</Disclosure>
							{/if}
							</div>

							{#if sourceLinks.length > 0}
								<Disclosure summary="Sources" meta={String(sourceLinks.length)}>
									<div class="source-links">
										{#each sourceLinks as link}
											<button type="button" class="source-link" disabled={hasUnsavedChanges || saving} onclick={() => openRecord(link.section, link.id).catch((error) => { status = error instanceof Error ? error.message : String(error); })} title="Open source record"><span class="source-kind">{humanize(link.section)}</span><span class="source-text">{preview(link.label)}</span><ChevronRight size={14} aria-hidden="true" /></button>
										{/each}
									</div>
								</Disclosure>
							{/if}
						{/if}
					</div>
				</aside>
			</div>
			{/if}
		</section>
	</div>
</div>

<Sheet open={showGmToolkit} onClose={() => { showGmToolkit = false; }} title="GM Toolkit" subtitle="The AI GM registers named characters and supported factions after each turn. Inspect canon or prepare an extra character here." size="lg">
	<div class="toolkit">
		<section class="toolkit-section" aria-label="Explore the world">
			<div class="toolkit-head">
				<h3 class="toolkit-title">Explore the world</h3>
				<p class="ui-hint">Every result includes source IDs, warnings, and unresolved facts. These tools never write canon.</p>
			</div>
			<Field label="Tool">
				{#snippet children(field)}
					<select class="ui-select" id={field.id} bind:value={gmTool} onchange={() => { gmToolResult = null; }}>
						<option value="actor">Actor brief</option>
						<option value="scene">Scene check</option>
						<option value="relationships">Relationship web</option>
						<option value="threads">Thread board</option>
						<option value="planning">World planning</option>
					</select>
				{/snippet}
			</Field>
{#if gmTool !== 'planning'}
			<Field label={gmTool === 'actor' ? 'Actor name' : gmTool === 'scene' ? 'Scene location' : gmTool === 'relationships' ? 'Actor names, comma separated' : 'Thread search (optional)'}>
				{#snippet children(field)}
					<input class="ui-input" id={field.id} bind:value={gmTarget} onkeydown={(event) => event.key === 'Enter' && runGmTool()} placeholder={gmTool === 'actor' ? 'Mira' : gmTool === 'scene' ? 'Harbor Court' : gmTool === 'relationships' ? 'Mira, Harbor Lord' : 'marriage, missing ledger'} />
				{/snippet}
			</Field>
			{:else}
				<p class="ui-hint">What the background planners last decided for this story, when they run again and what they have cost. Nothing is asked of a model.</p>
			{/if}
			{#if gmTool === 'scene'}
				<div class="toolkit-grid">
					<Field label="Actors, comma separated">
						{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={gmActors} placeholder="Mira, Harbor Lord" />{/snippet}
					</Field>
					<Field label="Available minutes">
						{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={gmAvailableMinutes} type="number" min="0" step="1" placeholder="30" />{/snippet}
					</Field>
				</div>
			{/if}
			<div class="toolkit-actions">
				<Button icon={Search} loading={gmToolBusy} onclick={runGmTool} disabled={gmToolBusy || (gmTool === 'actor' && !gmTarget.trim()) || (gmTool === 'relationships' && !gmTarget.trim() && !gmActors.trim())}>{gmToolBusy ? 'Inspecting canon' : gmTool === 'planning' ? 'Show planning' : 'Run tool'}</Button>
			</div>
			{#if gmToolResult && gmTool === 'planning'}<WorldPlanningView status={gmToolResult} />{/if}
			{#if gmToolResult}<CodeBlock value={gmToolResult} label={gmTool === 'planning' ? 'Raw planning data' : 'Evidence receipt'} />{/if}
		</section>

		<section class="toolkit-section" aria-label="Create a character">
			<div class="toolkit-head">
				<h3 class="toolkit-title">Create a character</h3>
				<p class="toolkit-lead">Enter a name and create directly, or ask for an optional story-based preview.</p>
				<p class="ui-hint">Direct creation saves the details you enter without a model call. Preview character uses story context to suggest more details for your review.</p>
			</div>
			<div class="toolkit-grid">
				<Field label="Name" required>
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterName} placeholder="Tala Venn" data-autofocus={gmToolkitFocus === 'create' ? '' : undefined} />{/snippet}
				</Field>
				<Field label="Role (preview required)">
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterRole} placeholder="Harbor courier" />{/snippet}
				</Field>
			</div>
			<Field label="Backstory seed (preview required)">
				{#snippet children(field)}<textarea class="ui-textarea" id={field.id} rows="3" bind:value={newCharacterBackstory} placeholder="What shaped them before this story?"></textarea>{/snippet}
			</Field>
			<Field label="Narrative purpose (preview required)">
				{#snippet children(field)}<textarea class="ui-textarea" id={field.id} rows="3" bind:value={newCharacterPurpose} placeholder="What pressure, choice, or connection should they bring into this campaign?"></textarea>{/snippet}
			</Field>
			<div class="toolkit-grid">
				<Field label="Desire">
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterDesire} />{/snippet}
				</Field>
				<Field label="Fear">
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterFear} />{/snippet}
				</Field>
				<Field label="Faction hint">
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterFaction} />{/snippet}
				</Field>
				<Field label="Location hint">
					{#snippet children(field)}<input class="ui-input" id={field.id} bind:value={newCharacterLocation} />{/snippet}
				</Field>
			</div>
			<div class="toolkit-actions">
				<Button variant="primary" icon={UserPlus} onclick={createCharacterDirect} disabled={creatingCharacterDraft || !newCharacterName.trim() || !selectedStory?.shelfId}>{creatingCharacterDraft ? 'Saving character…' : 'Create character'}</Button>
				<Button icon={Sparkles} onclick={createCharacterDraft} disabled={creatingCharacterDraft || !newCharacterName.trim() || !newCharacterRole.trim() || !newCharacterBackstory.trim() || !newCharacterPurpose.trim()}>{creatingCharacterDraft ? 'Preparing character preview…' : 'Preview character'}</Button>
			</div>
			{#if status}<Notice>{status}</Notice>{/if}
		</section>
	</div>
</Sheet>

<style>
	.lore-workspace { display: flex; flex-direction: column; container: lore / inline-size; height: 100%; min-height: 0; min-width: 0; background: var(--bg-primary); color: var(--text-primary); }
	.lore-workspace :global(.ui-btn[aria-pressed='true']) { background: var(--tint-2); color: var(--text-primary); }

	/* Global scope: page header with the story picker */
	.lore-header { flex-shrink: 0; padding: var(--space-6) var(--gutter) 0; }
	.lore-header-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-2); min-width: 0; }
	.lore-header-actions :global(.story-picker) { max-width: 16rem; }
	.lore-header-actions :global(.story-picker .ui-btn-label) { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.create-story { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--space-3); max-width: 40rem; }
	.create-story > :global(.field) { flex: 1 1 16rem; }
	.create-story-actions { display: flex; gap: var(--space-2); padding-top: 22px; }

	/* Toolbar: category picker (under 1100px), search, New, and in story scope the tools */
	.lore-toolbar { display: flex; flex-shrink: 0; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-4) var(--gutter) var(--space-3); }
	.lore-category { flex: 0 1 13rem; min-width: 9rem; }
	.lore-search { flex: 1 1 14rem; min-width: 0; max-width: 28rem; margin: 0; padding: 0; border: 0; }
	.toolbar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-left: auto; }
	.lore-notices { display: grid; flex-shrink: 0; gap: var(--space-2); padding: 0 var(--gutter) var(--space-3); }
	.heritage-heading { display: none; align-items: center; gap: var(--space-2); font: 600 var(--fs-26)/1.15 var(--font-display); }
	.heritage-link { display: flex; align-items: center; width: 100%; gap: var(--space-3); padding: var(--space-3); border: 1px solid var(--story-rule); border-radius: var(--r-md); text-align: left; color: var(--text-accent); }
	.heritage-link > span { flex: 1; display: grid; min-width: 0; gap: 3px; }
	.heritage-link strong { font-size: var(--fs-14); }
	.heritage-link span span { color: var(--text-secondary); font-size: var(--fs-13); overflow-wrap: anywhere; }
	.heritage-link:hover:not(:disabled) { background: var(--accent-soft); }
	.person-lore { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1) var(--space-2); }

	/* Panes: three at 1100px of container width, two from 640px, stacked below */
	.lore-body { display: grid; flex: 1 1 auto; grid-template-columns: minmax(0, 1fr); min-height: 0; }
	.lore-navigation { display: none; min-height: 0; overflow-y: auto; padding: var(--space-1) var(--space-3) var(--space-8) var(--gutter); }
	.nav-group { display: grid; gap: 2px; }
	.nav-group + .nav-group { margin-top: var(--space-5); }
	.nav-group-label { display: flex; align-items: center; gap: 4px; min-height: 24px; margin: 0 0 2px; padding: 0 10px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); letter-spacing: 0; text-align: left; }
	.nav-group-toggle { width: 100%; border-radius: var(--r-sm); }
	.nav-group-toggle:hover { color: var(--text-primary); }
	.nav-group-toggle :global(svg) { flex-shrink: 0; margin-left: -4px; transition: transform var(--dur-2) var(--ease-out); }
	.nav-group-toggle[aria-expanded='true'] :global(svg) { transform: rotate(90deg); }
	.nav-group-note { margin: 4px 0 0; padding: 0 10px; color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }

	.lore-content { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
	.lore-panes { display: grid; flex: 1 1 auto; grid-template-columns: minmax(15rem, 34%) minmax(0, 1fr); min-height: 0; }
	.lore-list-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
	.lore-list-header { display: grid; gap: var(--space-2); padding: var(--space-1) var(--space-4) var(--space-3) var(--gutter); }
	.list-heading { display: flex; align-items: center; gap: var(--space-2); min-width: 0; min-height: 30px; }
	.list-title { margin: 0; overflow: hidden; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; text-overflow: ellipsis; white-space: nowrap; }
	.list-heading :global(.list-spinner) { flex-shrink: 0; color: var(--text-muted); }
	.list-heading-end { margin-left: auto; }
	.list-actions { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-2); }
	.list-note { margin: 0; color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.lore-entry-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 var(--space-3) var(--space-8) calc(var(--gutter) - 12px); }
	.search-results { display: grid; gap: 2px; margin-bottom: var(--space-4); }
	.search-results-label { padding: 0 12px 4px; }
	.lore-entry { display: grid; gap: 4px; width: 100%; min-width: 0; padding: 10px 12px; border-radius: var(--r-md); color: var(--text-primary); text-align: left; transition: background-color var(--dur-1) var(--ease-out); }
	.lore-entry + .lore-entry { margin-top: 2px; }
	.lore-entry:hover:not(:disabled) { background: var(--tint-1); }
	.lore-entry.selected { background: var(--bg-tertiary); }
	.lore-entry:disabled { opacity: 0.55; }
	.entry-kind { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.entry-title { display: flex; align-items: center; gap: var(--space-2); min-width: 0; font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.entry-name { min-width: 0; overflow-wrap: anywhere; }
	.entry-meta { color: var(--text-accent); font-size: var(--fs-12); line-height: var(--lh-ui); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	.lore-entry.entry-inactive .entry-name, .lore-entry.entry-inactive .entry-excerpt { color: var(--text-faint); }
	.entry-excerpt { display: -webkit-box; overflow: hidden; color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; }
	.lore-loading { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-6) 12px; color: var(--text-muted); font-size: var(--fs-13); }
	.load-more { display: flex; justify-content: center; padding: var(--space-4) 0; }
	.lore-table { min-width: 760px; }
	.table-head, .table-row { display: grid; width: 100%; text-align: left; }
	.table-head { color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); box-shadow: inset 0 -1px 0 var(--border-secondary); }
	.table-row { border-radius: var(--r-sm); color: var(--text-secondary); font-size: var(--fs-13); }
	.table-row:hover:not(:disabled) { background: var(--tint-1); }
	.table-head span, .table-row span { overflow: hidden; padding: 8px 10px; text-overflow: ellipsis; white-space: nowrap; }

	/* Detail pane */
	.lore-detail { min-width: 0; min-height: 0; overflow-y: auto; border-radius: var(--r-lg) 0 0 0; background: var(--bg-secondary); }
	.detail-toolbar { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-height: 52px; padding: var(--space-2) var(--space-6); background: var(--bg-secondary); }
	.detail-toolbar :global(.back-to-entries) { display: none; }
	.detail-breadcrumb { display: flex; flex: 1 1 8rem; align-items: center; gap: 6px; min-width: 0; margin: 0; color: var(--text-muted); font-size: var(--fs-12); }
	.detail-breadcrumb span { flex-shrink: 0; }
	.detail-breadcrumb .crumb-current { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.detail-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-left: auto; }
	.detail-content { display: grid; align-content: start; gap: var(--space-6); max-width: 52rem; margin: 0 auto; padding: var(--space-4) clamp(20px, 3cqi, 40px) var(--space-12); }
	.detail-content > :global(*) { min-width: 0; }
	.detail-title { display: grid; gap: var(--space-2); }
	.detail-eyebrow { margin: 0 0 -4px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); overflow-wrap: anywhere; }
	.detail-title h2 { margin: 0; font: var(--weight-medium) 1.5rem / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.detail-pills { display: flex; flex-wrap: wrap; gap: 6px; }

	.lore-card { display: grid; gap: var(--space-4); min-width: 0; padding: var(--space-5); border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.lore-card-text { display: grid; gap: 6px; min-width: 0; }
	.lore-card h3 { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.lore-card p { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.lore-card-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }

	/* Editors: literal <span> labels inside .ui-label; controls carry the shared field recipes */
	.lore-editor { display: grid; gap: var(--space-6); min-width: 0; }
	.lore-field { display: grid; gap: 6px; min-width: 0; }
	.lore-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: var(--space-4); align-items: start; }
	.lore-grid--narrow { grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); }
	.lore-block { display: grid; gap: var(--space-4); min-width: 0; }
	.block-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.block-title { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.block-subtitle { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.block-meta { color: var(--text-muted); font-size: var(--fs-12); }
	.block-text { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.lore-subblock { display: grid; gap: var(--space-2); }
	.lore-subcard { display: grid; gap: var(--space-4); padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.lore-facts { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-8); margin: 0; }
	.lore-facts dt { color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.lore-facts dd { margin: 0; color: var(--text-primary); font-size: var(--fs-14); overflow-wrap: anywhere; }
	.tabular { font-variant-numeric: tabular-nums; }
	.related-links { display: flex; flex-wrap: wrap; gap: 6px; }
	.raw-json { height: 34vh; min-height: 10rem; }
	.raw-hint { margin: 0 0 var(--space-2); }

	/* API call audit */
	.audit-group { display: grid; gap: var(--space-2); min-width: 0; }
	.audit-label { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); margin: 0; }
	.audit-list { display: grid; gap: 2px; min-width: 0; }
	.audit-scroll { max-height: 18rem; overflow: auto; }
	.audit-item { display: grid; gap: 4px; min-width: 0; padding: 8px 10px; border-radius: var(--r-md); background: var(--bg-tertiary); font-size: var(--fs-12); }
	.audit-row { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); min-width: 0; }
	.audit-name-stack { display: grid; min-width: 0; }
	.audit-name { min-width: 0; overflow: hidden; color: var(--text-primary); font-weight: var(--weight-medium); text-overflow: ellipsis; white-space: nowrap; }
	.audit-score { display: grid; flex-shrink: 0; justify-items: end; text-align: right; }
	.audit-facts { display: flex; flex-wrap: wrap; gap: 2px 12px; color: var(--text-muted); }
	.audit-key { overflow: hidden; color: var(--text-muted); font-family: var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
	.audit-pills { display: flex; flex-wrap: wrap; gap: 4px; }
	.audit-text { margin: 0; color: var(--text-secondary); font-family: var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }

	/* Evidence and sources */
	.source-facts { display: grid; gap: var(--space-4); }
	.source-fact { display: grid; gap: 4px; min-width: 0; }
	.source-fact p { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.source-fact blockquote { margin: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-reader); font: var(--weight-regular) var(--fs-14) / 1.6 var(--font-story); }
	.source-links { display: grid; gap: 2px; }
	.source-link { display: flex; align-items: center; gap: var(--space-3); min-width: 0; min-height: 40px; padding: 6px 10px; border-radius: var(--r-md); color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); text-align: left; }
	.source-link:hover:not(:disabled) { background: var(--tint-1); color: var(--text-primary); }
	.source-link :global(svg) { flex-shrink: 0; margin-left: auto; color: var(--text-muted); }
	.source-kind { flex-shrink: 0; min-width: 5.5rem; color: var(--text-muted); font-size: var(--fs-12); }
	.source-text { min-width: 0; overflow-wrap: anywhere; }

	/* GM Toolkit sheet */
	.toolkit { display: grid; gap: var(--space-8); }
	.toolkit-section { display: grid; gap: var(--space-3); min-width: 0; }
	.toolkit-section + .toolkit-section { padding-top: var(--space-6); box-shadow: inset 0 1px 0 var(--border-secondary); }
	.toolkit-head { display: grid; gap: 4px; }
	.toolkit-title { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.toolkit-lead { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.toolkit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: var(--space-3); }
	.toolkit-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }

	@container lore (min-width: 1100px) {
		.lore-body { grid-template-columns: 13.5rem minmax(0, 1fr); }
		.lore-navigation { display: block; }
		.lore-category { display: none; }
		.heritage-heading { display: flex; }
		.lore-list-header { padding-left: var(--space-3); }
		.lore-entry-list { padding-left: 0; }
	}
	@container lore (max-width: 639px) {
		.lore-header-actions :global(.story-picker) { max-width: 9.5rem; }
		/* GM Toolkit and Advanced keep their names as aria-labels and drop to icons */
		.lore-workspace :global(.lore-tool-btn) { width: var(--control-h); padding: 0; }
		.lore-workspace :global(.lore-tool-btn .ui-btn-label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
		.create-story-actions { padding-top: 0; }
		.lore-category { flex: 1 1 7rem; min-width: 7rem; }
		.lore-search { flex-basis: 100%; max-width: none; order: -1; }
		.lore-panes { grid-template-columns: minmax(0, 1fr); }
		.lore-list-header { padding-right: var(--gutter); }
		.lore-entry-list { padding-right: calc(var(--gutter) - 12px); }
		.lore-detail { display: none; border-radius: 0; }
		.detail-open .lore-detail { display: block; }
		.detail-open .lore-list-pane { display: none; }
		.detail-toolbar { padding-inline: var(--space-3); }
		.detail-toolbar :global(.back-to-entries) { display: inline-flex; }
		.detail-breadcrumb { display: none; }
		.detail-content { padding: var(--space-3) var(--space-4) var(--space-10); }
	}
	@media (prefers-reduced-motion: reduce) { .lore-entry { transition: none; } }

	.lore-workspace { background: linear-gradient(135deg, var(--well), var(--bg-primary) 68%); }
	.lore-toolbar { border-bottom: 1px solid var(--border-secondary); padding-block: 14px; }
	.lore-header :global(h1) { font: 600 36px/1.1 var(--font-display); }
	@container lore (max-width: 380px) {
		.lore-header :global(h1) { font-size: var(--fs-26); }
		.lore-header-actions :global(.story-picker) { max-width: 6rem; }
		.lore-header-actions { gap: var(--space-1); }
	}
	.lore-body { padding-top: 12px; }
	.nav-group-label { color: var(--text-accent); font: 600 var(--fs-18)/1.4 var(--font-display); margin-bottom: 5px; }
	.lore-navigation :global(.nav-item) { min-height: 38px; }
	.list-title { font: 600 23px/1.15 var(--font-display); }
	.lore-entry { border: 1px solid transparent; padding-block: 13px; }
	.lore-entry.selected { border-color: var(--story-rule); background: linear-gradient(115deg, var(--accent-soft), var(--bg-secondary)); }
	.portrait-entry { grid-template-columns: 40px minmax(0, 1fr); column-gap: 12px; align-content: start; }
	.portrait-entry > span:not(.entry-face) { grid-column: 2; }
	.entry-face { grid-column: 1; grid-row: 1 / 4; display: flex; align-self: start; border-radius: 50%; box-shadow: 0 0 0 1px var(--story-rule); }
	.entry-name, .entry-excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
	.entry-name { font-weight: var(--weight-strong); }
	.lore-detail { background: linear-gradient(160deg, color-mix(in srgb, var(--jade) 4%, var(--bg-secondary)), var(--bg-secondary) 38%); border: 1px solid var(--border-secondary); border-radius: 14px 0 0; }
	.detail-toolbar { border-bottom: 1px solid var(--border-secondary); }
	.detail-content { padding-top: 22px; }
	.detail-title { gap: 5px; border-bottom: 1px solid var(--story-rule); padding-bottom: 20px; }
	.detail-title h2 { font: 600 clamp(30px, 3vw, 39px)/1.1 var(--font-display); }
	.detail-eyebrow { color: var(--text-accent); }
	.character-heading { grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: 20px; }
	.character-heading > :not(.detail-face) { grid-column: 2; }
	.detail-face { grid-row: 1 / span 4; grid-column: 1; display: flex; overflow: hidden; align-self: center; border-radius: 12px; box-shadow: 0 0 0 2px var(--story-rule); }
	.memory-link { display: inline-flex; align-items: center; font-weight: var(--weight-medium); min-height: 32px; padding: 5px 9px; margin-top: 3px; gap: 7px; justify-self: start; border-radius: 6px; background: color-mix(in srgb, var(--jade) 8%, transparent); font-size: var(--fs-12); color: var(--jade); }
	.memory-link:hover { background: var(--tint-2); }
	@container lore (min-width: 640px) {
		.lore-detail { margin-right: 14px; margin-bottom: 12px; border-radius: 14px; }
	}
	@container lore (max-width: 639px) {
		.lore-body { padding-top: 2px; }
		.detail-content { padding-top: 16px; }
		.character-heading { column-gap: 13px; }
		.detail-title h2 { font-size: 27px; }
		.lore-toolbar { padding-block: 9px; }
		.lore-detail { border-radius: 0; }
	}
</style>
